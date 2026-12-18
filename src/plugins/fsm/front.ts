// Front end: parse the .mjs or .ts, resolve imports (the fsm DSL, other fsm sources),
// read the @FsmGroup class, port interfaces and the method ports (§2.2, §2.6).

import { dirname, resolve } from "node:path";
import type { parse as babelParse } from "@babel/parser";
import type {
	ClassDeclaration,
	ClassMethod,
	Expression,
	File,
	Node,
} from "@babel/types";
import { intLit, widthLit } from "./expr.ts";
import type {
	DffReg,
	FsmMethod,
	FsmOptions,
	Group,
	HsPort,
	Iface,
	IfaceClass,
	MsgField,
	MsgShape,
	NamedType,
	Port,
	SvFn,
	SvPkg,
	Ty,
	Unit,
} from "./model.ts";
import { checkSvId, FsmError, type Src, upperSnake } from "./source.ts";
import {
	resolveSchemas,
	type SchemaDecls,
	typedParameter,
} from "./ts-ports.ts";

const BUILTINS: Record<string, true> = {
	FsmGroup: true,
	Fsm: true,
	FsmPort: true,
	Bundle: true,
	Input: true,
	Output: true,
	Const: true,
	Wire: true,
	Wait: true,
	Select: true,
	Dff: true,
	PushPort: true,
	PopPort: true,
	Chan: true,
	Instance: true,
	Caller: true,
	SvPackage: true,
	SvFunction: true,
	Escape: true,
	SvEnum: true,
	SvStruct: true,
	ALWAYS_0: true,
	ALWAYS_1: true,
};

/** Port declarations a parameter default or an interface field may use. */
const PORT_KINDS: Record<string, true> = {
	Input: true,
	Output: true,
	Dff: true,
	PushPort: true,
	PopPort: true,
};

export function notYet(src: Src, node: Node, what: string): never {
	return src.fail(node, `${what} is not implemented yet`);
}

/** Paths compare case-insensitively on Windows. */
const samePath = (a: string, b: string) =>
	process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Loads another fsm source by absolute path (cached by the caller). */
export type Loader = (abs: string, from: Src, node: Node) => Promise<Unit>;

let parser: typeof babelParse | undefined;

function parseText(src: Src): File {
	if (!parser) throw new Error("fsm: the parser is not loaded");
	try {
		return parser(src.text, {
			sourceType: "module",
			sourceFilename: src.file,
			plugins: src.file.endsWith(".ts")
				? ["decorators", "typescript"]
				: ["decorators"],
		});
	} catch (e) {
		const msg = (e instanceof Error ? e.message : String(e)).replace(
			/ \(\d+:\d+\)$/,
			"",
		);
		const loc =
			e &&
			typeof e === "object" &&
			"loc" in e &&
			e.loc &&
			typeof e.loc === "object"
				? e.loc
				: null;
		const at =
			loc && "line" in loc && "column" in loc
				? `:${loc.line}:${Number(loc.column) + 1}`
				: "";
		throw new FsmError(`${src.file}${at}: ${msg}`);
	}
}

const emptyUnit = (src: Src, abs: string): Unit => ({
	src,
	abs,
	builtins: new Map(),
	packages: new Map(),
	ifaces: new Map(),
	schemas: new Map(),
	types: new Map(),
	ownTypes: [],
	groups: new Map(),
	exports: new Map(),
});

/** Parse one source. Imports other than the DSL are fsm sources loaded through `load`. */
export async function parseUnit(
	src: Src,
	o: { abs: string; dsl: string; load: Loader },
): Promise<Unit> {
	// Lazy: the parser loads only for `plugin fsm run` (§8.2), like exceljs.
	parser ??= (await import("@babel/parser")).parse;
	const file = parseText(src);
	const unit = emptyUnit(src, o.abs);
	// A type-only Dff import describes ports, but does not declare a Dff() builtin.
	const portTypes = src.file.endsWith(".ts")
		? new Map<string, string>()
		: undefined;
	// Imports first, as ES hoists them: classes below resolve the names they bring.
	for (const stmt of file.program.body)
		if (stmt.type === "ImportDeclaration")
			await importDecl(unit, stmt, o, portTypes);
	fillUnit(unit, file, portTypes);
	return unit;
}

/** Source the compiler writes itself (a Caller server, §5.4): every builtin is
 *  in scope under its own name, plus the names of the file it was made for. */
export function parseSynthetic(
	src: Src,
	from: Unit,
	extraTypes?: ReadonlyMap<string, NamedType>,
): Unit {
	const unit = emptyUnit(src, from.abs);
	for (const b of Object.keys(BUILTINS)) unit.builtins.set(b, b);
	for (const [k, v] of from.builtins)
		if (!unit.builtins.has(k)) unit.builtins.set(k, v);
	for (const [k, v] of from.packages) unit.packages.set(k, v);
	for (const [k, v] of from.ifaces) unit.ifaces.set(k, v);
	for (const [k, v] of from.schemas) unit.schemas.set(k, v);
	for (const [k, v] of from.types) unit.types.set(k, v);
	if (extraTypes) for (const [k, v] of extraTypes) unit.types.set(k, v);
	for (const [k, v] of from.groups) unit.groups.set(k, v);
	fillUnit(unit, parseText(src));
	return unit;
}

const TOP_CONST =
	"top-level declarations are const x = Bundle({ ... }) or const x = SvPackage(...)";

function fillUnit(unit: Unit, file: File, portTypes?: Map<string, string>) {
	const src: Src = unit.src;
	let schemas: SchemaDecls | undefined;
	// Typedefs (null) and enum members (their class) share the package namespace.
	const names = new Map<string, string | null>();
	function claim(t: NamedType, member?: string) {
		const name = member ?? t.name;
		const key = `${t.pkg}::${name}`;
		const prev = names.get(key);
		if (prev !== undefined) {
			if (prev && member)
				src.fail(
					t.node,
					`${key} is a member of ${prev} too; give one of them a prefix`,
				);
			if (!prev && !member) src.fail(t.node, `${key} is declared twice`);
			src.fail(t.node, `package ${t.pkg} declares ${name} twice`);
		}
		names.set(key, member ? t.cls : null);
	}
	let groupDecl:
		| {
				decl: ClassDeclaration;
				outer: Node;
				exported: boolean;
				deco: Expression | undefined;
		  }
		| undefined;
	for (const stmt of file.program.body) {
		if (stmt.type === "ImportDeclaration") continue;
		const exported = stmt.type === "ExportNamedDeclaration";
		const decl = exported ? stmt.declaration : stmt;
		if (exported && (stmt.specifiers.length > 0 || stmt.source))
			src.fail(
				stmt,
				"export a declaration: export class ... / export const ... / export interface ...",
			);
		if (decl?.type === "TSInterfaceDeclaration") {
			const name = decl.id.name;
			schemas ??= new Map();
			if (schemas.has(name) || unit.schemas.has(name))
				src.fail(decl.id, `port interface ${name} is declared twice`);
			schemas.set(name, { decl, exported });
			continue;
		}
		if (decl?.type === "VariableDeclaration") {
			const [x, extra] = decl.declarations;
			const init = x?.init;
			if (
				decl.kind !== "const" ||
				extra ||
				x?.id.type !== "Identifier" ||
				init?.type !== "CallExpression" ||
				init.callee.type !== "Identifier"
			)
				return src.fail(decl, TOP_CONST);
			const name = x.id.name;
			const kind = unit.builtins.get(init.callee.name);
			if (kind === "Bundle") {
				const c = ifaceClass(unit, init, name);
				unit.ifaces.set(name, c);
				if (exported) unit.exports.set(name, c);
			} else if (kind === "SvPackage") {
				const pkg = svPackage(unit, init);
				unit.packages.set(name, pkg);
				if (exported) unit.exports.set(name, pkg);
			} else src.fail(init, TOP_CONST);
			continue;
		}
		if (decl?.type !== "ClassDeclaration")
			return src.fail(
				stmt,
				"the top level holds imports, port interfaces, Bundle / SvPackage consts, @SvEnum / @SvStruct / @FsmPort classes and one @FsmGroup class",
			);
		if (decl.typeParameters || decl.implements || decl.declare || decl.abstract)
			src.fail(
				decl,
				"fsm classes do not take type parameters, implements, declare or abstract",
			);
		const decos = decl.decorators ?? [];
		const deco = decos[0]?.expression;
		const head = deco?.type === "CallExpression" ? deco.callee : deco;
		const kind =
			head?.type === "Identifier" ? unit.builtins.get(head.name) : undefined;
		if (
			decos.length !== 1 ||
			(kind !== "FsmGroup" &&
				kind !== "FsmPort" &&
				kind !== "SvEnum" &&
				kind !== "SvStruct") ||
			(kind === "FsmPort" && deco?.type === "CallExpression")
		)
			src.fail(
				decl,
				"a class needs exactly one decorator: @FsmGroup[({ file })], @FsmPort, @SvEnum({...}) or @SvStruct({...})",
			);
		if (decl.superClass)
			src.fail(decl.superClass, "an fsm class cannot extend");
		if (!decl.id) return src.fail(decl, "the class needs a name");
		if (kind === "SvEnum" || kind === "SvStruct") {
			const t = svType(unit, kind, decl, deco, stmt);
			if (t.kind === "struct" || !t.onehot) claim(t);
			if (t.kind === "enum") for (const m of t.members.values()) claim(t, m.sv);
			unit.types.set(t.cls, t);
			unit.ownTypes.push(t);
			if (exported) unit.exports.set(t.cls, t);
			continue;
		}
		if (kind === "FsmPort") {
			const c = ifaceClass(unit, decl, decl.id.name);
			unit.ifaces.set(c.name, c);
			if (exported) unit.exports.set(c.name, c);
			continue;
		}
		if (groupDecl) src.fail(stmt, "one @FsmGroup class per file");
		groupDecl = { decl, outer: stmt, exported, deco };
	}
	// Resolve interfaces after all named hardware types, before any method uses them.
	if (schemas) {
		for (const [name, { decl }] of schemas) {
			if (
				name === groupDecl?.decl.id?.name ||
				unit.groups.has(name) ||
				unit.builtins.has(name) ||
				portTypes?.has(name) ||
				unit.types.has(name) ||
				unit.ifaces.has(name) ||
				unit.packages.has(name)
			)
				src.fail(
					decl.id,
					`port interface ${name} conflicts with another declaration`,
				);
		}
		resolveSchemas(unit, schemas, (node, name, callee, a0, opts) => {
			checkPortName(src, node, name);
			const kind =
				portTypes?.get(callee.name) ?? unit.builtins.get(callee.name);
			if (!kind || !Object.hasOwn(PORT_KINDS, kind))
				return src.fail(
					callee,
					`unknown port type ${callee.name}; import Input, Output, Dff, PushPort or PopPort from the fsm DSL`,
				);
			const port = portDecl(src, kind, name, a0, opts, node, (n) =>
				tyOf(unit, n),
			);
			const group = portGroup(src, node);
			if (group.length) port.group = group;
			return port;
		});
	}
	if (groupDecl) {
		const g = group(
			unit,
			groupDecl.decl,
			groupDecl.outer,
			groupDecl.exported,
			groupDecl.deco,
		);
		unit.group = g;
		unit.groups.set(g.name, g);
		if (groupDecl.exported) unit.exports.set(g.name, g);
	}
}

async function importDecl(
	unit: Unit,
	stmt: Node & { type: "ImportDeclaration" },
	o: { abs: string; dsl: string; load: Loader },
	portTypes: Map<string, string> | undefined,
) {
	const src: Src = unit.src;
	const target = resolve(dirname(o.abs), stmt.source.value);
	const dsl = samePath(target, resolve(o.dsl));
	if (!dsl && samePath(target, resolve(dirname(o.dsl), "dsl.mjs")))
		src.fail(
			stmt.source,
			"the FSM header is now dsl.ts; import from .autowire/dsl/fsm/dsl.ts",
		);
	if (!dsl && !target.endsWith(".mjs") && !target.endsWith(".ts"))
		src.fail(
			stmt.source,
			`import the fsm DSL (${o.dsl}) or another fsm .mjs or .ts source; the source is never executed`,
		);
	const from = dsl ? undefined : await o.load(target, src, stmt.source);
	for (const s of stmt.specifiers) {
		if (s.type !== "ImportSpecifier" || s.imported.type !== "Identifier")
			return src.fail(s, "import by name: import { Fsm, ... } from ...");
		const name = s.imported.name;
		const local = s.local.name;
		const typeOnly = stmt.importKind === "type" || s.importKind === "type";
		if (!from) {
			if (name === "Raise")
				src.fail(
					s,
					"Raise is gone (2.10.0): branch around the guarded task instead, if (!bad) await Escape(c, task); (§3.7)",
				);
			if (!Object.hasOwn(BUILTINS, name))
				src.fail(s, `${name} is not an fsm builtin`);
			if (typeOnly && portTypes) {
				if (!Object.hasOwn(PORT_KINDS, name))
					src.fail(s, `${name} is not a port type; use a value import`);
				portTypes.set(local, name);
			} else unit.builtins.set(local, name);
			continue;
		}
		const x = from.exports.get(name);
		if (!x)
			src.fail(
				s,
				`${stmt.source.value} exports no @FsmGroup, @FsmPort, Bundle, @SvEnum, @SvStruct, port interface or SvPackage named ${name}`,
			);
		if ("k" in x && x.k === "schema") unit.schemas.set(local, x);
		else if ("kind" in x) unit.types.set(local, x);
		else if (typeOnly)
			src.fail(s, `${name} is not a port interface, @SvEnum or @SvStruct`);
		else if ("fns" in x) unit.packages.set(local, x);
		else if ("fields" in x) unit.ifaces.set(local, x);
		else unit.groups.set(local, x);
	}
}

function group(
	unit: Unit,
	decl: ClassDeclaration,
	outer: Node,
	exported: boolean,
	deco: Expression | undefined,
): Group {
	const src: Src = unit.src;
	const name = decl.id?.name ?? "";
	const g: Group = {
		name,
		file: deco ? groupFile(src, deco, name) : name,
		comment: docComment(src, outer),
		exported,
		methods: [],
		unit,
	};
	for (const m of decl.body.body) {
		if (
			m.type !== "ClassMethod" ||
			m.kind !== "method" ||
			m.static ||
			m.computed ||
			m.key.type !== "Identifier"
		)
			return src.fail(
				m,
				"an @FsmGroup class holds only methods (no constructor, fields, static, getters or setters)",
			);
		if (m.generator) src.fail(m, "a state machine method is not a generator");
		const name = m.key.name;
		checkSvId(src, m.key, name, "module name");
		const [d0, d1] = m.decorators ?? [];
		if (d1) src.fail(d1, "one @Fsm decorator per method");
		if (d0 && !m.async) src.fail(m, "an @Fsm method must be `async`");
		const bindings = methodPorts(unit, m);
		g.methods.push({
			node: m,
			name,
			comment: docComment(src, m),
			options: d0 ? fsmOptions(src, d0.expression, unit.builtins, name) : {},
			sub: !d0,
			sync: !m.async,
			...bindings,
			group: g,
		});
	}
	if (!g.methods.some((m) => !m.sub) && !exported)
		src.fail(decl, "the @FsmGroup class has no @Fsm method");
	return g;
}

/** `@FsmGroup({ file: "stem" })`: the output file stem, default the class name. */
function groupFile(src: Src, e: Expression, name: string): string {
	if (e.type !== "CallExpression") return name;
	const [a0, a1] = e.arguments;
	const fail = (n: Node) =>
		src.fail(n, '@FsmGroup takes no argument or { file: "stem" }');
	if (a1) return fail(a1);
	if (!a0) return name;
	if (a0.type !== "ObjectExpression") return fail(a0);
	let file = name;
	for (const p of a0.properties) {
		if (
			p.type !== "ObjectProperty" ||
			p.computed ||
			p.key.type !== "Identifier" ||
			p.key.name !== "file"
		)
			return fail(p);
		const v = p.value;
		if (v.type !== "StringLiteral" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.value))
			return src.fail(
				v,
				'file is a file stem string of letters, digits and _, e.g. "dphy_rdi_sm"',
			);
		file = v.value;
	}
	return file;
}

function fsmOptions(
	src: Src,
	e: Expression,
	builtins: Map<string, string>,
	name: string,
): FsmOptions {
	if (e.type === "Identifier" && builtins.get(e.name) === "Fsm") return {};
	if (
		e.type !== "CallExpression" ||
		e.callee.type !== "Identifier" ||
		builtins.get(e.callee.name) !== "Fsm"
	)
		return src.fail(e, "a state machine method takes @Fsm or @Fsm({...})");
	const out: FsmOptions = {};
	if (e.arguments.length === 0) return out;
	const opts = e.arguments[0];
	if (e.arguments.length > 1 || opts?.type !== "ObjectExpression")
		return src.fail(e, "@Fsm takes one options object");
	for (const p of opts.properties) {
		if (p.type !== "ObjectProperty" || p.key.type !== "Identifier")
			return src.fail(p, "unknown @Fsm option");
		const key = p.key.name;
		const v = p.value;
		if (key === "statePrefix") {
			if (
				v.type !== "StringLiteral" ||
				!/^[A-Z][A-Z0-9_]*[A-Z0-9]$|^[A-Z]$/.test(v.value)
			)
				src.fail(
					v,
					'statePrefix is an upper-case SV identifier string, e.g. "LPDDRPHY"',
				);
			out.statePrefix = v.value;
		} else if (key === "stateEncoding") {
			if (
				v.type !== "StringLiteral" ||
				(v.value !== "binary" && v.value !== "onehot")
			)
				return src.fail(
					v,
					'stateEncoding is "binary" or "onehot" (omit it to let synthesis choose)',
				);
			out.stateEncoding = v.value;
		} else if (key === "exportState") {
			if (v.type !== "BooleanLiteral")
				return src.fail(v, "exportState is true or false");
			if (v.value) out.exportState = true;
		} else if (key === "exportAction") {
			if (v.type !== "BooleanLiteral")
				return src.fail(v, "exportAction is true or false");
			if (v.value) out.exportAction = true;
		} else if (key === "stateValues") {
			if (v.type !== "ObjectExpression")
				return src.fail(
					v,
					"stateValues maps every enum member to a number: { IDLE: 0, ... }",
				);
			const values = new Map<string, bigint>();
			for (const q of v.properties) {
				if (
					q.type !== "ObjectProperty" ||
					q.key.type !== "Identifier" ||
					q.value.type !== "NumericLiteral" ||
					!Number.isInteger(q.value.value) ||
					q.value.value < 0
				)
					return src.fail(
						q,
						"stateValues entry: MEMBER: <non-negative integer>",
					);
				if (values.has(q.key.name))
					src.fail(q, `stateValues lists ${q.key.name} twice`);
				values.set(q.key.name, BigInt(q.value.value));
			}
			out.stateValues = { values, node: v };
		} else if (key === "wrap") {
			if (v.type === "BooleanLiteral") {
				if (v.value) out.wrap = `${name}_wrap`;
			} else if (v.type === "StringLiteral") {
				checkSvId(src, v, v.value, "wrap module name");
				out.wrap = v.value;
			} else
				return src.fail(
					v,
					'wrap is true (module <name>_wrap) or a module name string, e.g. "dphy_rdi_sm_top"',
				);
		} else if (key === "stateType") {
			if (v.type !== "StringLiteral")
				return src.fail(
					v,
					'stateType is an SV type name string, e.g. "rdi_sm_state_e"',
				);
			checkSvId(src, v, v.value, "state type name");
			out.stateType = v.value;
		} else if (key === "pkg") {
			if (v.type !== "StringLiteral")
				return src.fail(
					v,
					'pkg is the name of an @SvEnum or @SvStruct package, e.g. "dphy_rdi_fsm_pkg"',
				);
			checkSvId(src, v, v.value, "package name");
			out.pkg = { name: v.value, node: v };
		} else {
			src.fail(p, `unknown @Fsm option ${key}`);
		}
	}
	if (out.stateValues && out.stateEncoding)
		src.fail(
			out.stateValues.node,
			"stateValues and stateEncoding exclude each other (§6.5)",
		);
	return out;
}

/** Names the generator owns; an author name must not take them (comb_ / ff_ name the
 *  always blocks, esc_ the escape gate wires). */
export function reservedName(name: string): boolean {
	return (
		name === "clk" ||
		name === "rst_n" ||
		name.startsWith("state_") ||
		name === "action" ||
		name === "action_o" ||
		name.startsWith("comb_") ||
		name.startsWith("ff_") ||
		name.startsWith("fn_") ||
		name.startsWith("esc_")
	);
}

function checkPortName(src: Src, node: Node, name: string) {
	checkSvId(src, node, name, "port");
	if (reservedName(name))
		src.fail(node, `port name ${name} is reserved by the generator`);
}

/** Standalone // lines above a port become group headers; trailing comments do not. */
function portGroup(src: Src, node: Node) {
	return (node.leadingComments ?? [])
		.filter(
			(c) =>
				c.type === "CommentLine" &&
				src.text
					.slice(
						src.text.lastIndexOf("\n", (c.start ?? 1) - 1) + 1,
						c.start ?? 0,
					)
					.trim() === "",
		)
		.map((c) => c.value.trim());
}

/** A named TS port interface, or destructuring defaults (§2.2). */
function methodPorts(
	unit: Unit,
	m: ClassMethod,
): Pick<FsmMethod, "params" | "ports" | "typed"> {
	const src: Src = unit.src;
	if (m.typeParameters || m.optional || m.returnType)
		src.fail(
			m,
			"fsm methods do not take type parameters, ? or a return annotation",
		);
	const params = new Map<string, Port | Iface>();
	const ports: Port[] = [];
	function bind(name: string, value: Port | Iface) {
		params.set(name, value);
		if (value.k === "iface") {
			for (const field of value.fields.values()) ports.push(field);
		} else ports.push(value);
	}
	const pat = m.params[0];
	if (!pat) return { params, ports };
	if (
		pat.type === "AssignmentPattern" &&
		(pat.left.type === "Identifier" || pat.left.type === "ObjectPattern") &&
		pat.left.typeAnnotation
	)
		src.fail(pat, "a typed port parameter cannot have a default");
	if (
		(pat.type === "Identifier" || pat.type === "ObjectPattern") &&
		pat.typeAnnotation
	) {
		if (m.params.length !== 1)
			src.fail(m, "a port interface must be the only parameter");
		const typed = typedParameter(unit, pat, pat.typeAnnotation);
		for (const [name, make] of typed.schema.fields) bind(name, make());
		return { params, ports, typed };
	}
	if (m.params.length > 1 || pat.type !== "ObjectPattern")
		return src.fail(
			m,
			"ports are one destructured parameter: ({ go = Input(1), ... })",
		);
	let prevLine = pat.loc?.start.line ?? 0;
	for (const p of pat.properties) {
		const line = p.loc?.start.line ?? 0;
		if (line === prevLine)
			src.fail(p, "one port per line (group ports with // comment lines)");
		const group = portGroup(src, p);
		prevLine = p.loc?.end.line ?? line;
		if (
			p.type !== "ObjectProperty" ||
			!p.shorthand ||
			p.value.type !== "AssignmentPattern" ||
			p.value.left.type !== "Identifier"
		)
			return src.fail(
				p,
				"each port is `name = Input(N)` / `Output(N)` / `Dff(N)` / `PushPort(N)` / `PopPort(N)` / `Bundle({...})` / a Bundle const / `new Iface(...)`",
			);
		const name = p.value.left.name;
		checkPortName(src, p, name);
		const init = p.value.right;
		if (
			(init.type === "CallExpression" || init.type === "NewExpression") &&
			init.typeArguments
		)
			src.fail(
				init.typeArguments,
				"port defaults use value arguments, not type arguments",
			);
		const start = ports.length;
		const kind =
			init.type === "CallExpression" && init.callee.type === "Identifier"
				? unit.builtins.get(init.callee.name)
				: undefined;
		if (init.type === "CallExpression" && kind && PORT_KINDS[kind]) {
			const [a0, a1] = init.arguments;
			const port = portDecl(src, kind, name, a0, a1, p, (n) => tyOf(unit, n));
			bind(name, port);
		} else bind(name, instantiate(unit, name, init, p, kind));
		const first = ports[start];
		if (first && group.length > 0) first.group = group;
	}
	return { params, ports };
}

function portDecl(
	src: Src,
	kind: string,
	name: string,
	a0: Node | undefined,
	opts: Node | undefined,
	node: Node,
	tyOfArg: (n: Node | undefined) => Ty,
): Port {
	if (kind === "PushPort" || kind === "PopPort") {
		if (opts)
			src.fail(opts, `${kind} takes one width or one { field: width } object`);
		return hsPort(
			kind === "PushPort" ? "push" : "pop",
			name,
			msgShape(src, a0, tyOfArg),
			"port",
			node,
		);
	}
	const ty = tyOfArg(a0);
	if (kind === "Dff") return dffDecl(src, name, node, ty, opts, true);
	if (kind === "Input") {
		let fields: Map<string, number> | undefined;
		if (opts) {
			const p =
				opts.type === "ObjectExpression" && opts.properties.length === 1
					? opts.properties[0]
					: undefined;
			if (
				p?.type !== "ObjectProperty" ||
				p.computed ||
				p.key.type !== "Identifier" ||
				p.key.name !== "fields"
			)
				return src.fail(
					opts,
					"Input options are { fields: { name: bit, ... } }",
				);
			fields = bitFields(src, p.value, ty);
		}
		return { k: "input", ...ty, fields, name, node, used: false };
	}
	if (opts) src.fail(opts, `${kind}(N) takes one width`);
	return { k: "output", ...ty, name, node, sites: [] };
}

/** A width literal or a named type. One-hot masks are plain vectors (§2.9). */
export function tyOf(unit: Unit, n: Node | undefined): Ty {
	if (n?.type !== "Identifier") return { width: widthLit(unit.src, n) };
	const t = unit.types.get(n.name);
	if (!t)
		return unit.src.fail(
			n,
			`unknown type ${n.name}; import or declare an @SvEnum or @SvStruct before use`,
		);
	return t.kind === "enum" && t.onehot
		? { width: t.width }
		: { width: t.width, dtype: t };
}

/** `N` (one data field) or `{ addr: 8, we: 1 }` (named fields; `{}` is a token) (§6.2). */
export function msgShape(
	src: Src,
	a0: Node | undefined,
	tyOfArg: (n: Node | undefined) => Ty,
): MsgShape {
	if (a0?.type !== "ObjectExpression")
		return { k: "data", fields: [{ name: "data", ...tyOfArg(a0) }] };
	const fields: MsgField[] = [];
	for (const p of a0.properties) {
		if (
			p.type !== "ObjectProperty" ||
			p.key.type !== "Identifier" ||
			p.computed
		)
			return src.fail(p, "each message field is name: width");
		const name = p.key.name;
		checkSvId(src, p.key, name, "message field");
		if (name === "vld" || name === "rdy")
			src.fail(p.key, `field name ${name} is the handshake itself`);
		if (fields.some((f) => f.name === name))
			src.fail(p.key, `field ${name} is declared twice`);
		fields.push({ name, ...tyOfArg(p.value) });
	}
	return { k: "record", fields };
}

export function hsPort(
	k: "push" | "pop",
	name: string,
	msg: MsgShape,
	place: "port" | "chan",
	node: Node,
): HsPort {
	return { k, name, msg, place, node, sites: [], reads: new Set() };
}

function addField(
	c: IfaceClass,
	key: Node & { type: "Identifier" },
	value: Node,
) {
	const src: Src = c.unit.src;
	const kind =
		value.type === "CallExpression" && value.callee.type === "Identifier"
			? c.unit.builtins.get(value.callee.name)
			: undefined;
	if (value.type !== "CallExpression" || !kind || !PORT_KINDS[kind])
		return src.fail(
			value,
			`${c.k === "bundle" ? "Bundle" : "@FsmPort"} fields must be Input, Output, Dff, PushPort or PopPort declarations`,
		);
	if (!value.arguments.length || value.arguments.length > 2)
		src.fail(
			value,
			`${kind} takes a width or type and at most one options object`,
		);
	checkSvId(src, key, key.name, "field");
	if (c.fields.has(key.name))
		src.fail(key, `field ${key.name} is declared twice`);
	c.fields.set(key.name, { kind, args: value.arguments });
}

/** `Bundle({ f: Kind(...) })` or an @FsmPort class with `this.f = Kind(...)`. */
function ifaceClass(
	unit: Unit,
	decl: ClassDeclaration | (Node & { type: "CallExpression" }),
	name: string,
): IfaceClass {
	const src: Src = unit.src;
	const c: IfaceClass = {
		k: decl.type === "CallExpression" ? "bundle" : "class",
		name,
		unit,
		params: [],
		fields: new Map(),
		methods: new Map(),
	};
	if (decl.type === "CallExpression") {
		const table = decl.arguments[0];
		if (decl.arguments.length !== 1 || table?.type !== "ObjectExpression")
			return src.fail(
				decl,
				"Bundle takes one object: Bundle({ name: Input(N), ... })",
			);
		if (!table.properties.length)
			src.fail(table, "Bundle needs at least one field");
		for (const p of table.properties) {
			if (
				p.type !== "ObjectProperty" ||
				p.key.type !== "Identifier" ||
				p.computed
			)
				return src.fail(p, "each Bundle field is name: port declaration");
			addField(c, p.key, p.value);
		}
		return c;
	}
	for (const m of decl.body.body) {
		if (
			m.type !== "ClassMethod" ||
			m.static ||
			m.computed ||
			m.key.type !== "Identifier" ||
			(m.kind !== "method" && m.kind !== "constructor")
		)
			return src.fail(
				m,
				"an @FsmPort class holds a constructor and methods only",
			);
		if (m.decorators?.length) src.fail(m, "@FsmPort methods take no decorator");
		const ids = m.params.map((p) =>
			p.type === "Identifier"
				? p.name
				: src.fail(p, "interface method parameters are plain names"),
		);
		if (m.kind === "method") {
			if (m.generator) src.fail(m, "generators are not supported");
			c.methods.set(m.key.name, m);
			continue;
		}
		c.params = ids;
		for (const s of m.body.body) {
			const e = s.type === "ExpressionStatement" ? s.expression : undefined;
			if (
				e?.type !== "AssignmentExpression" ||
				e.operator !== "=" ||
				e.left.type !== "MemberExpression" ||
				e.left.object.type !== "ThisExpression" ||
				e.left.property.type !== "Identifier"
			)
				return src.fail(
					s,
					"the constructor declares fields only: this.f = Input(N) / Output(N) / Dff(N) / PushPort(N) / PopPort(N)",
				);
			addField(c, e.left.property, e.right);
		}
	}
	if (c.fields.size === 0)
		src.fail(decl, "an @FsmPort class declares its fields in the constructor");
	return c;
}

/** `new C(8, ...)`, `Bundle({...})` or a Bundle const: fresh ports <name>_<field>. */
function instantiate(
	unit: Unit,
	name: string,
	e: Expression,
	node: Node,
	kind: string | undefined,
): Iface {
	const src: Src = unit.src;
	let cls: IfaceClass | undefined;
	let args: bigint[] = [];
	if (e.type === "NewExpression") {
		if (e.callee.type === "Identifier") cls = unit.ifaces.get(e.callee.name);
		if (cls?.k !== "class")
			return src.fail(e.callee, "new takes an @FsmPort class");
		if (e.arguments.length !== cls.params.length)
			src.fail(e, `${cls.name} takes ${cls.params.length} argument(s)`);
		args = e.arguments.map((a) => intLit(src, a, "an interface argument"));
	} else if (e.type === "Identifier") {
		cls = unit.ifaces.get(e.name);
		if (cls?.k !== "bundle")
			return src.fail(
				e,
				`${e.name} is not a Bundle const; use new for an @FsmPort class`,
			);
	} else if (e.type === "CallExpression" && kind === "Bundle") {
		cls = ifaceClass(unit, e, name);
	} else {
		return src.fail(
			e,
			"a port default is a port declaration: Input(N), Output(N), Dff(N), PushPort(N), PopPort(N), Bundle({...}), a Bundle const or new Iface(...)",
		);
	}
	const owner = cls.unit;
	const env = args.length
		? new Map(cls.params.map((p, i) => [p, args[i]]))
		: undefined;
	const tyOfArg = (n: Node | undefined): Ty => {
		const v = n?.type === "Identifier" ? env?.get(n.name) : undefined;
		if (v === undefined) return tyOf(owner, n);
		const width = Number(v);
		if (width < 1 || width > 4096) src.fail(n, "width must be 1..4096");
		return { width };
	};
	const fields = new Map<string, Port>();
	for (const [key, f] of cls.fields) {
		const flat = `${name}_${key}`;
		if (reservedName(flat))
			src.fail(node, `port name ${flat} is reserved by the generator`);
		const [w, opts] = f.args;
		fields.set(key, portDecl(owner.src, f.kind, flat, w, opts, node, tyOfArg));
	}
	return { k: "iface", name, cls, args, fields, node };
}

function bitFields(src: Src, node: Node, ty: Ty): Map<string, number> {
	if (ty.dtype)
		src.fail(node, "fields require a plain vector, not an enum or struct");
	if (node.type !== "ObjectExpression" || !node.properties.length)
		return src.fail(
			node,
			"fields must be a nonempty { name: bit, ... } object",
		);
	const fields = new Map<string, number>();
	const used = new Set<number>();
	for (const p of node.properties) {
		if (
			p.type !== "ObjectProperty" ||
			p.computed ||
			p.key.type !== "Identifier"
		)
			return src.fail(p, "each bit field is name: bit");
		const name = p.key.name;
		if (fields.has(name)) src.fail(p, `bit field ${name} is declared twice`);
		const bit = Number(intLit(src, p.value, "bit index"));
		if (bit >= ty.width)
			src.fail(p, `bit field ${name} is out of range for ${ty.width} bits`);
		if (used.has(bit)) src.fail(p, `bit ${bit} is already named`);
		fields.set(name, bit);
		used.add(bit);
	}
	return fields;
}

/** Dff(N, { reset?, external?, fields? }) as a port (`param`) or in the method body. */
export function dffDecl(
	src: Src,
	name: string,
	node: Node,
	ty: Ty,
	opts: Node | undefined,
	param: boolean,
): DffReg {
	const { width } = ty;
	let reset = 0n;
	let external = false;
	let resetNode: Node | undefined;
	let fields: Map<string, number> | undefined;
	if (opts) {
		if (opts.type !== "ObjectExpression")
			src.fail(opts, "Dff options are an object: { reset, external, fields }");
		for (const p of opts.properties) {
			const key =
				p.type === "ObjectProperty" && p.key.type === "Identifier"
					? p.key.name
					: "";
			if (key === "fields" && p.type === "ObjectProperty" && !p.computed) {
				if (fields) src.fail(p, "fields is declared twice");
				fields = bitFields(src, p.value, ty);
			} else if (key === "reset" && p.type === "ObjectProperty") {
				const v = p.value;
				if (ty.dtype?.kind === "enum") {
					const m =
						v.type === "MemberExpression" &&
						!v.computed &&
						v.property.type === "Identifier"
							? ty.dtype.members.get(v.property.name)
							: undefined;
					if (!m)
						return src.fail(
							v,
							`reset of a ${ty.dtype.name} register is ${ty.dtype.cls}.<MEMBER>`,
						);
					reset = m.value;
				} else {
					reset = intLit(src, v, "reset value");
					if (ty.dtype?.kind === "struct" && reset !== 0n)
						src.fail(v, "an @SvStruct Dff only supports reset: 0");
				}
				resetNode = p;
				if (reset >= 1n << BigInt(width))
					src.fail(p.value, `reset value does not fit in ${width} bit(s)`);
			} else if (key === "external" && p.type === "ObjectProperty") {
				if (p.value.type !== "BooleanLiteral")
					src.fail(p.value, "external: true | false");
				if (!param) src.fail(p, "only a port Dff can be external");
				external = p.value.value;
			} else {
				src.fail(p, "unknown Dff option");
			}
		}
	}
	if (external && resetNode)
		src.fail(
			resetNode,
			"an external Dff takes its reset value from its owner; drop reset",
		);
	return {
		k: "dff",
		name,
		...ty,
		fields,
		reset,
		place: external ? "external" : param ? "port" : "body",
		node,
		sites: [],
		read: false,
	};
}

/** `const pkg = SvPackage("pkg", { fn: SvFunction({ args: { a: 8 }, ret: 1 }) })` (§2.3). */
function svPackage(unit: Unit, init: Node & { type: "CallExpression" }): SvPkg {
	const src: Src = unit.src;
	const shape =
		'const x = SvPackage("pkg", { fn: SvFunction({ args: { a: 8 }, ret: 1 }) })';
	const [name, table] = init.arguments;
	if (
		name?.type !== "StringLiteral" ||
		table?.type !== "ObjectExpression" ||
		init.arguments.length !== 2
	)
		return src.fail(init, shape);
	checkSvId(src, name, name.value, "package");
	const fns = new Map<string, SvFn>();
	for (const p of table.properties) {
		const sig = p.type === "ObjectProperty" ? p.value : undefined;
		if (
			p.type !== "ObjectProperty" ||
			p.key.type !== "Identifier" ||
			sig?.type !== "CallExpression" ||
			sig.callee.type !== "Identifier" ||
			unit.builtins.get(sig.callee.name) !== "SvFunction" ||
			sig.arguments[0]?.type !== "ObjectExpression"
		)
			return src.fail(
				p,
				"each function is fn: SvFunction({ args: { a: N, ... }, ret: N })",
			);
		checkSvId(src, p.key, p.key.name, "function");
		let args: Ty[] | undefined;
		let ret: Ty | undefined;
		for (const q of sig.arguments[0].properties) {
			const key =
				q.type === "ObjectProperty" && q.key.type === "Identifier"
					? q.key.name
					: "";
			if (q.type !== "ObjectProperty") return src.fail(q, "args / ret");
			if (key === "ret") ret = tyOf(unit, q.value);
			else if (key === "args" && q.value.type === "ObjectExpression")
				args = q.value.properties.map((a) =>
					a.type === "ObjectProperty"
						? tyOf(unit, a.value)
						: src.fail(a, "argument width or type"),
				);
			else
				src.fail(
					q,
					"SvFunction takes { args: { name: width or type, ... }, ret: width or type }",
				);
		}
		if (!args || ret === undefined)
			return src.fail(sig, "SvFunction needs args and ret");
		fns.set(p.key.name, { args, ret });
	}
	return { name: name.value, fns };
}

/** A package declaration. Register it only after resolving its field types. */
function svType(
	unit: Unit,
	kind: "SvEnum" | "SvStruct",
	decl: ClassDeclaration,
	deco: Expression | undefined,
	outer: Node,
): NamedType {
	const src: Src = unit.src;
	const cls = decl.id?.name ?? "";
	const isEnum = kind === "SvEnum";
	const shape = isEnum
		? '@SvEnum({ pkg: "my_pkg" }) class Op { static IDLE = 0; static GO = 1; }'
		: '@SvStruct({ pkg: "my_pkg" }) class Request { valid = 1; op = Op; }';
	const opts =
		deco?.type === "CallExpression" && deco.arguments.length === 1
			? deco.arguments[0]
			: undefined;
	if (opts?.type !== "ObjectExpression")
		return src.fail(
			deco ?? decl,
			`@${kind} takes one options object: ${shape}`,
		);
	let pkg = "";
	let name: string | undefined;
	const stem = upperSnake(cls);
	let prefix = stem;
	let width: number | undefined;
	let onehot = false;
	const options = new Set<string>();
	for (const p of opts.properties) {
		if (
			p.type !== "ObjectProperty" ||
			p.computed ||
			p.key.type !== "Identifier"
		)
			return src.fail(
				p,
				isEnum
					? "@SvEnum options: pkg, name, width, prefix, onehot"
					: "@SvStruct options: pkg, name",
			);
		const key = p.key.name;
		if (options.has(key)) src.fail(p, `@${kind} lists ${key} twice`);
		options.add(key);
		const v = p.value;
		if (isEnum && key === "width") width = widthLit(src, v);
		else if (isEnum && key === "onehot") {
			if (v.type !== "BooleanLiteral")
				return src.fail(v, "@SvEnum onehot: true | false");
			onehot = v.value;
		} else if (
			key === "pkg" ||
			key === "name" ||
			(isEnum && key === "prefix")
		) {
			if (v.type !== "StringLiteral")
				return src.fail(v, `@${kind} ${key} is a string`);
			if (key !== "prefix" || v.value !== "")
				checkSvId(src, v, v.value, `${isEnum ? "enum" : "struct"} ${key}`);
			if (key === "pkg") pkg = v.value;
			else if (key === "name") name = v.value;
			else prefix = v.value;
		} else src.fail(p, `unknown @${kind} option ${key}`);
	}
	if (!pkg) src.fail(opts, `@${kind} names its SV package: ${shape}`);
	if (onehot && name !== undefined)
		src.fail(opts, "@SvEnum onehot: true emits no typedef; drop name");
	if (name === undefined) {
		name = `${stem.toLowerCase()}_${isEnum ? "e" : "t"}`;
		if (!onehot)
			checkSvId(
				src,
				decl.id ?? decl,
				name,
				isEnum ? "enum name" : "struct name",
			);
	}
	const common = {
		cls,
		name,
		pkg,
		comment: docComment(src, outer),
		node: decl,
		src,
		abs: unit.abs,
	};
	if (!isEnum) {
		const fields = new Map<string, Ty>();
		let bits = 0;
		for (const m of decl.body.body) {
			if (
				m.type !== "ClassProperty" ||
				m.static ||
				m.computed ||
				m.decorators?.length ||
				m.key.type !== "Identifier" ||
				(m.value?.type !== "NumericLiteral" && m.value?.type !== "Identifier")
			)
				return src.fail(
					m,
					`an @SvStruct class holds only non-static fields initialized with a width or type: ${shape}`,
				);
			const key = m.key.name;
			checkSvId(src, m.key, key, "struct field");
			if (fields.has(key)) src.fail(m.key, `${cls}.${key} is declared twice`);
			if (m.value.type === "Identifier" && m.value.name === cls)
				src.fail(m.value, `recursive @SvStruct field ${cls}.${key}`);
			const ty = tyOf(unit, m.value);
			bits += ty.width;
			if (bits > 4096) src.fail(m, `@SvStruct ${cls} width exceeds 4096 bits`);
			fields.set(key, ty);
		}
		if (!fields.size)
			src.fail(decl, `an @SvStruct class needs at least one field: ${shape}`);
		return { ...common, kind: "struct", width: bits, fields };
	}
	const members = new Map<string, { sv: string; value: bigint }>();
	const seen = new Map<bigint, string>();
	let max = 0n;
	for (const m of decl.body.body) {
		if (
			m.type !== "ClassProperty" ||
			!m.static ||
			m.computed ||
			m.key.type !== "Identifier"
		)
			return src.fail(
				m,
				`an @SvEnum class holds static members only: ${shape}`,
			);
		const key = m.key.name;
		if (members.has(key)) src.fail(m.key, `${cls}.${key} is declared twice`);
		const value = intLit(src, m.value ?? m, `${cls}.${key}`);
		if (onehot && value >= (width ?? 4096))
			src.fail(
				m.value,
				`${cls}.${key} bit index ${value} is out of range for ${width ?? 4096} bits`,
			);
		if (value > max) max = value;
		const other = seen.get(value);
		if (other)
			src.fail(m, `${cls}.${other} and ${cls}.${key} are both ${value}`);
		seen.set(value, key);
		const sv = prefix ? `${prefix}_${key}` : key;
		checkSvId(src, m.key, sv, "enum member");
		members.set(key, { sv, value });
	}
	if (members.size === 0)
		src.fail(decl, `an @SvEnum class needs members: ${shape}`);
	const need = onehot ? Number(max) + 1 : max.toString(2).length;
	if (width !== undefined && width < need)
		src.fail(
			opts,
			`${cls} needs ${need} bits for value ${max}, width is ${width}`,
		);
	return {
		...common,
		kind: "enum",
		width: width ?? need,
		onehot,
		members,
	};
}

/** `/** ... *\/` directly above `node` (only whitespace between) as comment lines (§7.1). */
function docComment(src: Src, node: Node): string[] {
	const c = node.leadingComments?.at(-1);
	if (
		c?.type !== "CommentBlock" ||
		!c.value.startsWith("*") ||
		src.text.slice(c.end ?? 0, node.start ?? 0).trim() !== ""
	)
		return [];
	const lines = c.value
		.slice(1)
		.split(/\r?\n/)
		.map((l) =>
			l
				.replace(/^\s*\*?/, "")
				.replace(/^ /, "")
				.trimEnd(),
		);
	// `/** Text` with continuation lines ` *  more`: the continuation indent only
	// aligns with the text after `/** `, so it is dropped (deeper indents stay relative).
	if (lines[0]?.trim()) {
		const rest = lines.slice(1).filter((l) => l.trim() !== "");
		const cut = Math.min(...rest.map((l) => l.length - l.trimStart().length));
		if (rest.length > 0 && cut > 0)
			for (let i = 1; i < lines.length; i++)
				lines[i] = (lines[i] as string).slice(
					Math.min(cut, lines[i]?.length ?? 0),
				);
	}
	while (lines.length > 0 && lines[0]?.trim() === "") lines.shift();
	while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
	return lines;
}
