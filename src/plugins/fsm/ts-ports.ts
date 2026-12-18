// The TypeScript subset is syntax, not an evaluator. Translate just the arguments
// of port types to the nodes the ordinary port checker consumes (§2.2).
import type {
	Expression,
	Identifier,
	Node,
	ObjectPattern,
	ObjectProperty,
	TSInterfaceDeclaration,
	TSType,
	TSTypeElement,
} from "@babel/types";
import type { FsmMethod, NamedType, Port, PortSchema, Unit } from "./model.ts";
import type { Src } from "./source.ts";

export type SchemaDecls = Map<
	string,
	{ decl: TSInterfaceDeclaration; exported: boolean }
>;

function field(src: Src, member: TSTypeElement) {
	if (
		member.type !== "TSPropertySignature" ||
		member.computed ||
		member.optional ||
		member.readonly ||
		member.key.type !== "Identifier" ||
		!member.typeAnnotation
	)
		return src.fail(
			member,
			"expected a required field `name: type` (no optional, computed, readonly or method members)",
		);
	return { key: member.key, type: member.typeAnnotation.typeAnnotation };
}

/** Retain literal nodes (including raw integer spelling) and source locations.
 *  Only an enum's own member may appear as a qualified reset value. */
function argument(unit: Unit, t: TSType, owner?: NamedType): Expression {
	const src: Src = unit.src;
	if (t.type === "TSLiteralType") return t.literal;
	if (t.type === "TSTypeReference" && !t.typeArguments) {
		const name = t.typeName;
		if (name.type === "Identifier") return name;
		if (
			name.type === "TSQualifiedName" &&
			name.left.type === "Identifier" &&
			owner?.kind === "enum" &&
			unit.types.get(name.left.name) === owner
		)
			return {
				type: "MemberExpression",
				object: name.left,
				property: name.right,
				computed: false,
				loc: name.loc,
			};
		return src.fail(
			name,
			"a qualified reset value must name the register's enum",
		);
	}
	if (t.type === "TSTypeLiteral") {
		const properties: ObjectProperty[] = [];
		const seen = new Set<string>();
		for (const member of t.members) {
			const { key, type } = field(src, member);
			if (seen.has(key.name))
				src.fail(key, `field ${key.name} is declared twice`);
			seen.add(key.name);
			properties.push({
				type: "ObjectProperty",
				key,
				value: argument(unit, type, owner),
				computed: false,
				shorthand: false,
				loc: member.loc,
			});
		}
		return { type: "ObjectExpression", properties, loc: t.loc };
	}
	return src.fail(
		t,
		"unsupported port type argument; use a literal width, @SvEnum or @SvStruct name, or a literal record or options type",
	);
}

/** Validate even unused interfaces. Share only the layout, never per-method
 *  state such as use flags, driver sites, or the set of popped fields read. */
function factory(port: Port): () => Port {
	switch (port.k) {
		case "input":
			return () => ({ ...port });
		case "output":
		case "dff":
			return () => ({ ...port, sites: [] });
		case "push":
		case "pop":
			return () => ({ ...port, sites: [], reads: new Set() });
	}
}

/** Resolve forward references and inherited fields in base-list order. An
 *  imported factory already carries the declaring file's names and locations. */
export function resolveSchemas(
	unit: Unit,
	decls: SchemaDecls,
	lower: (
		node: Node,
		name: string,
		callee: Identifier,
		arg: Expression,
		opts?: Expression,
	) => Port,
) {
	const src: Src = unit.src;
	const active = new Set<string>();
	function resolve(id: Identifier): PortSchema {
		const name = id.name;
		const done = unit.schemas.get(name);
		if (done) return done;
		const local = decls.get(name);
		if (!local) return src.fail(id, `unknown port interface ${name}`);
		const { decl, exported } = local;
		if (decl.typeParameters || decl.declare)
			src.fail(decl, "a port interface cannot be generic or ambient");
		if (active.has(name))
			src.fail(id, `port interface inheritance cycle at ${name}`);
		active.add(name);
		const schema: PortSchema = { k: "schema", name, fields: new Map() };
		for (const base of decl.extends ?? []) {
			if (base.expression.type !== "Identifier" || base.typeArguments)
				return src.fail(base, "extends requires a plain port interface name");
			for (const [key, make] of resolve(base.expression).fields) {
				if (schema.fields.has(key))
					src.fail(base, `port ${key} is inherited twice by ${name}`);
				schema.fields.set(key, make);
			}
		}
		for (const member of decl.body.body) {
			const { key, type } = field(src, member);
			if (schema.fields.has(key.name))
				src.fail(key, `port ${key.name} is declared twice in ${name}`);
			if (
				type.type !== "TSTypeReference" ||
				type.typeName.type !== "Identifier"
			)
				return src.fail(
					type,
					"a port field needs Input, Output, Dff, PushPort or PopPort with type arguments",
				);
			const [arg, options, extra] = type.typeArguments?.params ?? [];
			if (!arg || extra)
				return src.fail(
					extra ?? type,
					`${type.typeName.name} needs one width or type and at most one options object`,
				);
			const a0 = argument(unit, arg);
			const opts =
				options &&
				argument(
					unit,
					options,
					a0.type === "Identifier" ? unit.types.get(a0.name) : undefined,
				);
			const port = lower(member, key.name, type.typeName, a0, opts);
			schema.fields.set(key.name, factory(port));
		}
		active.delete(name);
		unit.schemas.set(name, schema);
		if (exported) unit.exports.set(name, schema);
		return schema;
	}
	for (const { decl } of decls.values()) resolve(decl.id);
}

export function typedParameter(
	unit: Unit,
	pat: Identifier | ObjectPattern,
	annotation: Node,
): NonNullable<FsmMethod["typed"]> {
	const src: Src = unit.src;
	const t =
		annotation.type === "TSTypeAnnotation"
			? annotation.typeAnnotation
			: undefined;
	if (
		pat.optional ||
		t?.type !== "TSTypeReference" ||
		t.typeName.type !== "Identifier" ||
		t.typeArguments
	)
		return src.fail(
			pat,
			"ports require one named port interface: (p: Ports) or ({ go, ... }: Ports)",
		);
	const name = t.typeName.name;
	const schema = unit.schemas.get(name);
	if (!schema) return src.fail(t, `unknown port interface ${name}`);
	if (pat.type === "Identifier") {
		if (pat.name === "this") src.fail(pat, "this is not a port handle");
		return { schema, handle: pat.name };
	}
	const missing = new Set(schema.fields.keys());
	for (const p of pat.properties) {
		if (
			p.type !== "ObjectProperty" ||
			!p.shorthand ||
			p.value.type !== "Identifier"
		)
			return src.fail(
				p,
				"typed port destructuring requires shorthand names only (no defaults, renaming or rest)",
			);
		const key = p.value.name;
		if (!schema.fields.has(key)) src.fail(p, `${name} has no port ${key}`);
		if (!missing.delete(key)) src.fail(p, `port ${key} is listed twice`);
	}
	if (missing.size)
		src.fail(
			pat,
			`typed port destructuring must list every port of ${name}; missing ${[...missing].join(", ")}`,
		);
	return { schema };
}
