// Signal expressions (§2.1): typing, width rules, SV printing.

import type { Expression, Node, ObjectExpression } from "@babel/types";
import type {
	Binding,
	DffReg,
	LetBinding,
	NamedType,
	Sig,
	StructType,
	Sv,
	SvPkg,
	Ty,
} from "./model.ts";
import type { Src } from "./source.ts";

export function lit(width: number, v: bigint): Sv {
	if (width === 1) return { k: "atom", text: `1'b${v}`, value: v };
	const digits = Math.ceil(width / 4);
	return {
		k: "atom",
		text: `${width}'h${v.toString(16).padStart(digits, "0")}`,
		value: v,
	};
}

/** `!c` stripped of its negations: the tested expression and whether it is negated. */
export function unNot(c: Sv): { e: Sv; neg: boolean } {
	let e = c;
	let neg = false;
	while (e.k === "un" && e.op === "!") {
		neg = !neg;
		e = e.arg;
	}
	return { e, neg };
}

/** A condition that is one named signal or its negation (an Escape condition, §3.7). */
export function condSignal(c: Sv): { name: string; neg: boolean } | undefined {
	const { e, neg } = unNot(c);
	return e.k === "atom" &&
		e.value === undefined &&
		/^[A-Za-z_]\w*$/.test(e.text)
		? { name: e.text, neg }
		: undefined;
}

export function constSig(width: number, v: bigint): Sig {
	return { sv: lit(width, v), width, value: v };
}

export function atom(text: string): Sv {
	return { k: "atom", text };
}

const ASSOC: Record<string, true> = {
	"&": true,
	"|": true,
	"^": true,
	"&&": true,
	"||": true,
};

/** `(sel == k0) ? v0 : (sel == k1) ? v1 : dflt`: a Select written inline. */
function selTern(e: Sv & { k: "sel" }): Sv {
	return e.arms.reduceRight<Sv>(
		(b, a) => ({
			k: "tern",
			c: { k: "bin", op: "==", l: e.sel, r: a.key },
			a: a.v,
			b,
		}),
		e.dflt,
	);
}

/** Associative chains of one operator print flat; any other nesting is parenthesized. */
export function svText(e: Sv): string {
	if (e.k === "sel") return svText(selTern(e));
	if (e.k === "prio")
		throw new Error("Select(1, ...) must be bound to a combinational wire");
	const nested = (c: Sv) => c.k === "tern" || c.k === "sel";
	const wrap = (c: Sv) =>
		c.k === "bin" || nested(c) ? `(${svText(c)})` : svText(c);
	if (e.k === "atom") return e.text;
	if (e.k === "member") return `${svText(e.base)}.${e.field}`;
	if (e.k === "bits")
		return `${svText(e.base)}[${e.hi}${e.lo === undefined ? "" : `:${e.lo}`}]`;
	if (e.k === "pack")
		return `${e.dtype.pkg}::${e.dtype.name}'({${e.values.map(svText).join(", ")}})`;
	if (e.k === "call") return `${e.fn}(${e.args.map(svText).join(", ")})`;
	if (e.k === "un") return `${e.op}${wrap(e.arg)}`;
	if (e.k === "tern")
		return `${wrap(e.c)} ? ${nested(e.a) ? wrap(e.a) : svText(e.a)} : ${nested(e.b) ? wrap(e.b) : svText(e.b)}`;
	const side = (c: Sv) =>
		(c.k === "bin" && !(c.op === e.op && ASSOC[e.op])) || nested(c)
			? `(${svText(c)})`
			: svText(c);
	return `${side(e.l)} ${e.op} ${side(e.r)}`;
}

export function valName(d: DffReg): string {
	return d.place === "port" ? d.name : `${d.name}_val`;
}

export interface ExprCx {
	src: Src;
	/** Lexical binding, or undefined. */
	lookup(name: string): Binding | undefined;
	/** Binding of a name, `this`, an interface field or a Chan end, or undefined. */
	ref(node: Node): Binding | undefined;
	/** Builtin name an imported local name stands for. */
	builtin(name: string): string | undefined;
	/** User SV package declared at the top level (§2.3). */
	pkg(name: string): SvPkg | undefined;
	/** @SvEnum or @SvStruct class by local name. */
	namedType(name: string): NamedType | undefined;
	/** One wire per distinct call: `fn_<fn>_<n> = pkg::fn(args)`. */
	userCall(pkg: SvPkg, fn: string, args: Sig[], ret: Ty, node: Node): Sig;
	/** Bind an inline priority `Select(1, ...)` to a combinational wire. */
	priority(sig: Sig, node: Node): Sig;
	/** `let r` (or `r.<field>` of a record message): the popped data or inlined
	 *  result, valid in its producer's segment. */
	useLet(b: LetBinding, field: string | undefined, node: Node): Sig;
	/** `x.m(a)` with m an interface method `return <expr>`: the expression (§2.6). */
	macro(node: Expression & { type: "CallExpression" }): Sig | undefined;
}

/** An unsized number literal: takes the width of the other operand. */
type Val = Sig | { lit: bigint; node: Node };

const isLit = (v: Val): v is { lit: bigint; node: Node } => "lit" in v;

/** Non-negative integer literal (widths, indices, reset values). */
export function intLit(src: Src, node: Node | undefined, what: string): bigint {
	if (node?.type !== "NumericLiteral")
		return src.fail(node, `${what} must be an integer literal`);
	const raw = (node.extra?.raw as string | undefined) ?? String(node.value);
	try {
		return BigInt(raw.replaceAll("_", ""));
	} catch {
		return src.fail(node, `${what} must be an integer literal`);
	}
}

export function widthLit(src: Src, node: Node | undefined): number {
	const w = intLit(src, node, "width");
	if (w < 1n || w > 4096n) src.fail(node, "width must be 1..4096");
	return Number(w);
}

/** Literal sized to `width`; errors when it does not fit. */
function sized(src: Src, node: Node, v: bigint, width: number): Sig {
	if (v >= 1n << BigInt(width))
		src.fail(node, `value ${v} does not fit in ${width} bit(s)`);
	return constSig(width, v);
}

/** `await` is a state; anything else awaited is an error (§3.1, §2.5). */
export const AWAIT_IS_STATE =
	"await marks a state: use await Wait(condition), a handshake, a sub-FSM call, Caller or Escape (§3.1); a branch or loop condition is a plain signal expression, e.g. if (a & b) (§2.5)";

/** `width` sizes literals; a named target requires a value of that exact type. */
export function evalSig(
	cx: ExprCx,
	node: Expression,
	o: Partial<Ty> & { keepPrio?: boolean } = {},
): Sig {
	const v = evalVal(cx, node, o, o.keepPrio);
	const target = o.dtype;
	if (target && (isLit(v) || v.dtype !== target)) {
		const expected =
			target.kind === "enum"
				? `a ${target.cls} value (${target.cls}.<MEMBER>)`
				: `a ${target.cls} struct value`;
		const got = isLit(v)
			? "not a number"
			: v.dtype
				? `got a ${v.dtype.cls} value`
				: `got a ${v.width}-bit signal`;
		cx.src.fail(node, `expected ${expected}, ${got}`);
	}
	if (!isLit(v)) {
		if (o.width !== undefined && !target && v.dtype?.kind === "struct")
			cx.src.fail(
				node,
				`expected a ${o.width}-bit signal, got a ${v.dtype.cls} struct value`,
			);
		if (o.width !== undefined && v.width !== o.width)
			cx.src.fail(node, `width mismatch: expected ${o.width}, got ${v.width}`);
		return v;
	}
	if (o.width === undefined)
		cx.src.fail(
			node,
			"a bare number has no width here; write Const(N, v) or compare it with a signal",
		);
	return sized(cx.src, node, v.lit, o.width);
}

function noOperator(dtype: NamedType): string {
	return dtype.kind === "enum"
		? "an enum value only compares (=== / !==) and selects (?:) (§2.8)"
		: `read a field of ${dtype.cls}; a struct value only compares (=== / !==) and selects (?:)`;
}

const BIT_OPS: Record<string, true> = { "&": true, "|": true, "^": true };
const CMP_OPS: Record<string, string> = {
	"===": "==",
	"!==": "!=",
	"<": "<",
	">": ">",
	"<=": "<=",
	">=": ">=",
};

/** A contextual target sizes bare numbers and types object literals. */
function evalVal(
	cx: ExprCx,
	node: Expression,
	hint?: Partial<Ty>,
	keepPrio = false,
): Val {
	const src: Src = cx.src;
	switch (node.type) {
		case "ObjectExpression":
			if (hint?.dtype?.kind !== "struct")
				return src.fail(node, "an object literal needs an @SvStruct target");
			return packStruct(cx, hint.dtype, node);
		case "NumericLiteral":
			return { lit: intLit(src, node, "number"), node };
		case "BooleanLiteral":
			return src.fail(node, "use ALWAYS_1 / ALWAYS_0 for constant conditions");
		case "Identifier": {
			const b = cx.lookup(node.name);
			if (b?.k === "sig" && b.lit !== undefined) {
				if (b.use) b.use.used = true;
				return { lit: b.lit, node };
			}
			if (b) return bindingSig(cx, b, node.name, node);
			const bi = cx.builtin(node.name);
			if (bi === "ALWAYS_0") return constSig(1, 0n);
			if (bi === "ALWAYS_1") return constSig(1, 1n);
			const dtype = cx.namedType(node.name);
			if (dtype?.kind === "struct")
				return src.fail(node, `${node.name} is a struct type, not a value`);
			if (dtype)
				return src.fail(
					node,
					`${node.name} is an enum type; its values are ${node.name}.<MEMBER>`,
				);
			return src.fail(
				node,
				bi ? `${node.name} is not a signal` : `unknown name ${node.name}`,
			);
		}
		case "ThisExpression":
			return src.fail(node, "read a field of this interface: this.<field>");
		case "MemberExpression": {
			if (
				node.object.type === "Identifier" &&
				node.property.type === "Identifier" &&
				!node.computed &&
				!cx.lookup(node.object.name)
			) {
				const t = cx.namedType(node.object.name);
				if (t?.kind === "enum") {
					const m = t.members.get(node.property.name);
					if (!m)
						return src.fail(
							node.property,
							`${t.cls} has no member ${node.property.name} (${[...t.members.keys()].join(", ")})`,
						);
					const member = `${t.pkg}::${m.sv}`;
					if (t.onehot) {
						const value = 1n << m.value;
						const text = `(${t.width}'h1 << ${member})`;
						return { sv: { k: "atom", text, value }, width: t.width, value };
					}
					return {
						sv: { k: "atom", text: member, value: m.value },
						width: t.width,
						dtype: t,
					};
				}
			}
			if (node.property.type === "Identifier" && !node.computed) {
				const f = node.property.name;
				const b = cx.ref(node.object);
				if (b?.k === "dff" && f === "val") {
					b.read = true;
					return {
						sv: atom(valName(b)),
						width: b.width,
						fields: b.fields,
						named: true,
						dtype: b.dtype,
					};
				}
				if (b?.k === "let" && b.src?.fields) return cx.useLet(b, f, node);
				if (b?.k === "iface" || b?.k === "chan" || b?.k === "ports") {
					const field = cx.ref(node);
					if (field) return bindingSig(cx, field, src.textOf(node), node);
				} else if (node.object.type !== "Super") {
					const base =
						b?.k === "let"
							? cx.useLet(b, undefined, node)
							: evalVal(cx, node.object);
					if (!isLit(base) && base.dtype?.kind === "struct") {
						const ty = base.dtype.fields.get(f);
						if (!ty)
							return src.fail(
								node.property,
								`${base.dtype.cls} has no field ${f}`,
							);
						const sv = member(base.sv, f);
						const named =
							sv.k === "member" || (sv.k === "atom" && sv.value === undefined);
						return { sv, width: ty.width, dtype: ty.dtype, named };
					}
					if (b?.k === "let")
						return src.fail(node, `${b.name} has no field ${f}`);
				}
			}
			return src.fail(
				node,
				"only <Dff>.val, interface fields, struct fields and message fields (r.<field>) can be read from an object",
			);
		}
		case "AwaitExpression":
			return src.fail(node, AWAIT_IS_STATE);
		case "CallExpression": {
			const sig = call(cx, node, hint);
			return sig.sv.k === "prio" && !keepPrio ? cx.priority(sig, node) : sig;
		}
		case "UnaryExpression": {
			if (node.operator !== "!" && node.operator !== "~")
				src.fail(node, `operator ${node.operator} is not supported (§2.1)`);
			const arg = evalVal(cx, node.argument);
			if (isLit(arg))
				src.fail(node, `${node.operator} on a bare number; write Const(N, v)`);
			if (arg.dtype) src.fail(node, noOperator(arg.dtype));
			if (node.operator === "!" && arg.width !== 1)
				src.fail(node, `! needs a 1-bit operand, got ${arg.width} bits`);
			return {
				sv: { k: "un", op: node.operator, arg: arg.sv },
				width: arg.width,
			};
		}
		case "LogicalExpression": {
			if (node.operator === "??")
				src.fail(node, "operator ?? is not supported");
			const l = evalSig(cx, node.left, { width: 1 });
			const r = evalSig(cx, node.right, { width: 1 });
			if (l.dtype) src.fail(node.left, noOperator(l.dtype));
			if (r.dtype) src.fail(node.right, noOperator(r.dtype));
			return {
				sv: { k: "bin", op: node.operator, l: l.sv, r: r.sv },
				width: 1,
			};
		}
		case "ConditionalExpression": {
			const c = evalVal(cx, node.test);
			if (isLit(c) || c.width !== 1)
				src.fail(node.test, "the ?: condition is a 1-bit channel");
			if (c.dtype) src.fail(node.test, noOperator(c.dtype));
			const { sigs, width, dtype } = selectionValues(
				cx,
				node,
				[node.consequent, node.alternate],
				hint,
			);
			const [a, b] = sigs as [Sig, Sig];
			return {
				sv: { k: "tern", c: c.sv, a: a.sv, b: b.sv },
				width,
				dtype,
			};
		}
		case "BinaryExpression": {
			const op = node.operator;
			if (op === "==" || op === "!=")
				src.fail(node, `use ${op}= instead of ${op} (§2.1)`);
			if (!BIT_OPS[op] && !(op in CMP_OPS))
				src.fail(
					node,
					`operator ${op} is not supported (§2.1); write it as a user SV function`,
				);
			if (node.left.type === "PrivateName")
				return src.fail(node, "unsupported operand");
			// A struct on either side can supply the type of an object literal.
			const left =
				node.left.type === "ObjectExpression"
					? undefined
					: evalVal(cx, node.left);
			const rv = evalVal(
				cx,
				node.right,
				left && !isLit(left) ? left : undefined,
			);
			const lv = left ?? evalVal(cx, node.left, isLit(rv) ? undefined : rv);
			if (isLit(lv) && isLit(rv))
				src.fail(node, "both operands are bare numbers");
			const w = isLit(lv) ? (rv as Sig).width : lv.width;
			const l = isLit(lv) ? sized(src, lv.node, lv.lit, w) : lv;
			const r = isLit(rv) ? sized(src, rv.node, rv.lit, w) : rv;
			if (l.width !== r.width)
				src.fail(node, `width mismatch: ${l.width} vs ${r.width} bits`);
			const dtype = l.dtype ?? r.dtype;
			if (dtype) {
				if (op !== "===" && op !== "!==") src.fail(node, noOperator(dtype));
				if (l.dtype !== r.dtype)
					src.fail(
						node,
						dtype.kind === "enum"
							? `compare a ${dtype.cls} value with another one (${dtype.cls}.<MEMBER>)`
							: `compare a ${dtype.cls} struct value with another ${dtype.cls} value`,
					);
			}
			const cmp = CMP_OPS[op];
			return cmp
				? { sv: { k: "bin", op: cmp, l: l.sv, r: r.sv }, width: 1 }
				: { sv: { k: "bin", op, l: l.sv, r: r.sv }, width: w };
		}
		case "ArrayExpression":
			return src.fail(
				node,
				"concatenation is not supported (§2.1); write a user SV function",
			);
		default:
			return src.fail(node, `unsupported expression (${node.type})`);
	}
}

function bindingSig(cx: ExprCx, b: Binding, name: string, node: Node): Sig {
	const src: Src = cx.src;
	switch (b.k) {
		case "input":
			b.used = true;
			return {
				sv: atom(b.name),
				width: b.width,
				named: true,
				dtype: b.dtype,
				fields: b.fields,
			};
		case "output":
			return src.fail(
				node,
				`${name} is an output; outputs cannot be read (§6.5)`,
			);
		case "dff":
			return src.fail(node, `read the register through ${name}.val`);
		case "push":
		case "pop":
			return src.fail(
				node,
				`${name} is a channel end; move data with await ${name}.push(v) / ${name}.pop() (§6.2)`,
			);
		case "chan":
			return src.fail(
				node,
				`${name} is a channel; move data with await ${name}.push(v) / ${name}.pop() (§6.2)`,
			);
		case "ports":
			return src.fail(
				node,
				`${name} is a port object, not a signal; select a field or pass the object to a method`,
			);
		case "iface":
			return src.fail(
				node,
				b.cls.k === "bundle"
					? `${name} is a Bundle; read one of its fields (§2.9)`
					: `${name} is an interface; read its fields or call its methods (§2.6)`,
			);
		case "caller":
			return src.fail(
				node,
				`${name} is a Caller; call it with L: r = await ${name}.call({...}) (§5.4)`,
			);
		case "sig":
			if (b.start > (node.start ?? 0))
				src.fail(node, `${name} is used before its declaration`);
			if (b.wire) b.wire.used = true;
			if (b.use) b.use.used = true;
			return b.sig;
		case "let":
			return cx.useLet(b, undefined, node);
	}
}

/** Keep .field on named signals. Project an inlined literal or mux before printing:
 *  not all SV tools allow a member select directly on a cast or expression. */
function member(base: Sv, field: string, index?: number): Sv {
	if (base.k === "pack") {
		if (index === undefined) {
			index = 0;
			for (const name of base.dtype.fields.keys()) {
				if (name === field) break;
				index++;
			}
		}
		return base.values[index] as Sv;
	}
	if (base.k === "sel") return member(selTern(base), field, index);
	if (base.k === "tern")
		return {
			k: "tern",
			c: base.c,
			a: member(base.a, field, index),
			b: member(base.b, field, index),
		};
	return { k: "member", base, field };
}

/** A literal supplies all fields; .with supplies replacements and retains the rest. */
function packStruct(
	cx: ExprCx,
	dtype: StructType,
	obj: ObjectExpression,
	base?: Sv,
): Sig {
	const src = cx.src;
	const given = new Map<string, Sv>();
	for (const p of obj.properties) {
		if (
			p.type !== "ObjectProperty" ||
			p.computed ||
			p.key.type !== "Identifier"
		)
			return src.fail(p, "each struct field is name: value");
		const name = p.key.name;
		const ty = dtype.fields.get(name);
		if (!ty) return src.fail(p.key, `${dtype.cls} has no field ${name}`);
		if (given.has(name))
			src.fail(p.key, `duplicate field ${name} of ${dtype.cls}`);
		given.set(name, evalSig(cx, p.value as Expression, ty).sv);
	}
	const values: Sv[] = [];
	for (const name of dtype.fields.keys()) {
		const value = given.get(name);
		if (value) values.push(value);
		else if (base) values.push(member(base, name, values.length));
		else return src.fail(obj, `missing field ${name} of ${dtype.cls}`);
	}
	return { sv: { k: "pack", dtype, values }, width: dtype.width, dtype };
}

function fieldBit(src: Src, sig: Sig, name: string, node: Node): number {
	const bit = sig.fields?.get(name);
	if (bit === undefined) return src.fail(node, `unknown bit field ${name}`);
	return bit;
}

function updateFields(cx: ExprCx, node: MethodCall, clear: boolean): Sig {
	const src: Src = cx.src;
	const sig = evalSig(cx, node.callee.object);
	const [obj] = node.arguments;
	const struct = sig.dtype?.kind === "struct" ? sig.dtype : undefined;
	if (struct && clear)
		return src.fail(
			node,
			"without() cannot clear struct fields; use with({ field: value })",
		);
	if (
		node.arguments.length !== 1 ||
		obj?.type !== "ObjectExpression" ||
		!obj.properties.length
	)
		return src.fail(
			node,
			struct
				? "with() expects one nonempty { field: value, ... } object"
				: "expected one nonempty { field: 1, ... } object",
		);
	if (struct) return packStruct(cx, struct, obj, sig.sv);

	// Full-width masks preserve all unnamed bits, including above bit 31.
	let set = 0n;
	let unset = 0n;
	for (const p of obj.properties) {
		if (
			p.type !== "ObjectProperty" ||
			p.computed ||
			p.key.type !== "Identifier"
		)
			return src.fail(p, "each bit update is field: 1 or field: 0");
		const name = p.key.name;
		const mask = 1n << BigInt(fieldBit(src, sig, name, p.key));
		if ((set | unset) & mask) src.fail(p, `bit field ${name} is updated twice`);
		const value = intLit(src, p.value, "bit value");
		if (clear && value !== 1n)
			src.fail(p, "without selects bits to clear with field: 1");
		if (value > 1n) src.fail(p, "bit value must be 0 or 1");
		if (clear || !value) unset |= mask;
		else set |= mask;
	}
	const { width, fields } = sig;
	let sv = sig.sv;
	if (unset)
		sv = {
			k: "bin",
			op: "&",
			l: sv,
			r: lit(width, BigInt.asUintN(width, ~unset)),
		};
	if (set) sv = { k: "bin", op: "|", l: sv, r: lit(width, set) };
	return { sv, width, fields };
}

function call(
	cx: ExprCx,
	node: Expression & { type: "CallExpression" },
	hint?: Partial<Ty>,
): Sig {
	const src: Src = cx.src;
	const kind =
		node.callee.type === "Identifier"
			? cx.builtin(node.callee.name)
			: undefined;
	if (kind === "Wire")
		src.fail(
			node,
			"Wire is a declaration: write const name = Wire(expr) or use the expression directly",
		);
	if (kind === "Wait") src.fail(node, AWAIT_IS_STATE);
	if (kind === "Const") {
		const [w, v] = node.arguments;
		if (node.arguments.length !== 2)
			src.fail(node, "Const(N, v) takes two arguments");
		const width = widthLit(src, w);
		return sized(src, v as Node, intLit(src, v, "Const value"), width);
	}
	if (kind === "Select") return select(cx, node, hint);
	const callee = node.callee;
	if (
		callee.type === "MemberExpression" &&
		callee.object.type === "Identifier" &&
		callee.property.type === "Identifier" &&
		!callee.computed &&
		!cx.lookup(callee.object.name)
	) {
		const pkg = cx.pkg(callee.object.name);
		if (pkg) {
			const fn = pkg.fns.get(callee.property.name);
			if (!fn)
				return src.fail(
					callee.property,
					`${pkg.name} declares no function ${callee.property.name}`,
				);
			if (node.arguments.length !== fn.args.length)
				src.fail(
					node,
					`${pkg.name}::${callee.property.name} takes ${fn.args.length} argument(s)`,
				);
			const args = node.arguments.map((a, i) =>
				a.type === "SpreadElement" || a.type === "ArgumentPlaceholder"
					? src.fail(a, "unsupported argument")
					: evalSig(cx, a, fn.args[i]),
			);
			return cx.userCall(pkg, callee.property.name, args, fn.ret, node);
		}
	}
	if (
		(isMethodCall(node, "with") || isMethodCall(node, "without")) &&
		cx.ref(node.callee.object)?.k !== "iface"
	)
		return updateFields(cx, node, node.callee.property.name === "without");
	if (isMethodCall(node, "bits")) {
		const obj = evalVal(cx, node.callee.object as Expression);
		if (isLit(obj) || !obj.named)
			src.fail(
				node,
				"bits() selects from a named signal: an Input, a Wire, or a Dff .val",
			);
		if (obj.dtype) src.fail(node, noOperator(obj.dtype));
		const args = node.arguments;
		if (args.length < 1 || args.length > 2)
			src.fail(node, "bits(i) or bits(hi, lo)");
		const hi =
			args.length === 1 && args[0]?.type === "StringLiteral"
				? fieldBit(src, obj, args[0].value, args[0])
				: Number(intLit(src, args[0], "bit index"));
		const lo =
			args.length === 2 ? Number(intLit(src, args[1], "bit index")) : hi;
		if (!(obj.width > hi && hi >= lo && lo >= 0))
			src.fail(
				node,
				`bits(${hi}, ${lo}) is out of range for ${obj.width} bits`,
			);
		if (obj.width === 1 && args[0]?.type === "StringLiteral")
			return { sv: obj.sv, width: 1 };
		return {
			sv: {
				k: "bits",
				base: obj.sv,
				hi,
				lo: args.length === 2 ? lo : undefined,
			},
			width: hi - lo + 1,
		};
	}
	return cx.macro(node) ?? src.fail(node, "unsupported call in an expression");
}

/** `Select(sel, { KEY: v, ... }, dflt)` (§2.1): keys are members of sel's enum, or
 *  integer literals when sel is a plain signal; the values and dflt share one type. */
function select(
	cx: ExprCx,
	node: Expression & { type: "CallExpression" },
	hint?: Partial<Ty>,
): Sig {
	const src: Src = cx.src;
	const [s, m, d] = node.arguments;
	if (
		node.arguments.length !== 3 ||
		s?.type === "SpreadElement" ||
		s?.type === "ArgumentPlaceholder" ||
		m?.type !== "ObjectExpression" ||
		d?.type === "SpreadElement" ||
		d?.type === "ArgumentPlaceholder" ||
		!d
	)
		return src.fail(
			node,
			"Select(sel, { KEY: value, ... }, default) takes a selector, an object literal and a default",
		);
	const sel = evalVal(cx, s as Expression);
	if (!isLit(sel) && sel.dtype?.kind === "struct")
		return src.fail(
			s,
			"the Select selector cannot be a struct; select a field",
		);
	const isPrio =
		(isLit(sel) && sel.lit === 1n) ||
		(!isLit(sel) && sel.width === 1 && sel.value === 1n);
	if (isPrio) {
		const keys = new Set<string>();
		const arms: { c: Sv; node: Expression }[] = [];
		for (const p of m.properties) {
			if (
				p.type !== "ObjectProperty" ||
				p.computed ||
				p.key.type !== "Identifier"
			)
				return src.fail(
					p,
					"a Select(1, ...) arm is condition_name: value; name a compound condition with Wire first",
				);
			const key = p.key.name;
			if (keys.has(key)) src.fail(p.key, `Select key ${key} appears twice`);
			keys.add(key);
			const cond = evalVal(cx, p.key);
			if (isLit(cond) || cond.width !== 1)
				return src.fail(
					p.key,
					"a Select(1, ...) condition is a 1-bit signal (width mismatch or bare number)",
				);
			if (cond.dtype)
				src.fail(
					p.key,
					cond.dtype.kind === "enum"
						? "a Select(1, ...) condition is a 1-bit signal, not an enum"
						: "a Select(1, ...) condition is a 1-bit signal, not a struct",
				);
			arms.push({ c: cond.sv, node: p.value as Expression });
		}
		if (arms.length === 0)
			src.fail(m, "Select needs at least one condition: value arm");
		const values = arms.map((a) => a.node);
		values.push(d as Expression);
		const { sigs, width, dtype } = selectionValues(cx, node, values, hint);
		return {
			sv: {
				k: "prio",
				arms: arms.map((a, i) => ({ c: a.c, v: (sigs[i] as Sig).sv })),
				dflt: (sigs[sigs.length - 1] as Sig).sv,
			},
			width,
			dtype,
		};
	}
	if (isLit(sel))
		return src.fail(s, "the Select selector is a signal or 1, not a number");
	const keys = new Set<string>();
	const arms: { key: Sv; node: Expression }[] = [];
	for (const p of m.properties) {
		if (p.type !== "ObjectProperty" || p.computed)
			return src.fail(p, "a Select arm is KEY: value");
		const k = p.key;
		let key: Sig;
		if (sel.dtype?.kind === "enum") {
			const t = sel.dtype;
			if (k.type !== "Identifier")
				return src.fail(k, `a Select key is a ${t.cls} member name`);
			const mem = t.members.get(k.name);
			if (!mem)
				return src.fail(
					k,
					`${t.cls} has no member ${k.name} (${[...t.members.keys()].join(", ")})`,
				);
			key = {
				sv: { k: "atom", text: `${t.pkg}::${mem.sv}`, value: mem.value },
				width: sel.width,
			};
		} else {
			if (k.type !== "NumericLiteral")
				return src.fail(
					k,
					"a Select key of a plain selector is an integer literal",
				);
			key = sized(src, k, intLit(src, k, "Select key"), sel.width);
		}
		const t = svText(key.sv);
		if (keys.has(t)) src.fail(k, `Select key ${t} appears twice`);
		keys.add(t);
		arms.push({ key: key.sv, node: p.value as Expression });
	}
	if (arms.length === 0)
		src.fail(m, "Select needs at least one KEY: value arm");
	const values = arms.map((a) => a.node);
	values.push(d as Expression);
	const { sigs, width, dtype } = selectionValues(cx, node, values, hint);
	return {
		sv: {
			k: "sel",
			sel: sel.sv,
			arms: arms.map((a, i) => ({ key: a.key, v: (sigs[i] as Sig).sv })),
			dflt: (sigs[sigs.length - 1] as Sig).sv,
		},
		width,
		dtype,
	};
}

/** Both ?: and Select infer one type from their arms. Defer untyped object
 *  literals until a sibling (possibly the default) supplies their struct type. */
function selectionValues(
	cx: ExprCx,
	node: Node,
	arms: Expression[],
	hint?: Partial<Ty>,
): Ty & { sigs: Sig[] } {
	const src = cx.src;
	const tern = node.type === "ConditionalExpression";
	let typed: Sig | undefined;
	const vals = arms.map((n) => {
		if (n.type === "ObjectExpression" && !hint?.dtype) return undefined;
		const v = evalVal(cx, n, hint);
		if (!typed && !isLit(v)) typed = v;
		return v;
	});
	const width = typed?.width ?? hint?.width;
	if (width === undefined) {
		if (vals.includes(undefined))
			src.fail(node, "an object literal needs an @SvStruct target");
		return src.fail(
			node,
			tern
				? "both ?: arms are bare numbers; write Const(N, v) for one of them"
				: "every Select value is a bare number; write Const(N, v) for one of them",
		);
	}
	const dtype = typed?.dtype;
	const sigs = vals.map((v, i) => {
		const n = arms[i] as Expression;
		const x =
			v === undefined
				? evalSig(cx, n, typed)
				: isLit(v)
					? sized(src, v.node, v.lit, width)
					: v;
		if (x.width !== width)
			src.fail(tern ? node : n, `width mismatch: ${width} vs ${x.width} bits`);
		if (x.dtype !== dtype) {
			if (dtype?.kind === "struct" || x.dtype?.kind === "struct")
				src.fail(
					tern ? node : n,
					`all ${tern ? "?:" : "Select"} values must have the same struct type`,
				);
			src.fail(
				tern ? node : n,
				tern
					? "both ?: arms are values of the same enum, or neither is (§2.8)"
					: "every Select value is a value of the same enum, or none is (§2.8)",
			);
		}
		return x;
	});
	return { sigs, width, dtype };
}

type MethodCall = Expression & {
	type: "CallExpression";
	callee: {
		type: "MemberExpression";
		object: Expression;
		property: { type: "Identifier"; name: string };
	};
};

/** `<obj>.<name>(...)` with a plain identifier property. */
export function isMethodCall(
	n: Node | null | undefined,
	name?: string,
): n is MethodCall {
	return (
		n?.type === "CallExpression" &&
		n.callee.type === "MemberExpression" &&
		!n.callee.computed &&
		n.callee.property.type === "Identifier" &&
		(name === undefined || n.callee.property.name === name)
	);
}
