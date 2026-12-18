// Method body → control-flow graph (§3): states are awaits, everything else
// is a path between two awaits. Sub-FSM and interface calls are inlined:
// their states join the caller's state register (§5).

import type {
	ClassMethod,
	Expression,
	Node,
	Statement,
	VariableDeclaration,
} from "@babel/types";
import {
	AWAIT_IS_STATE,
	atom,
	condSignal,
	type ExprCx,
	evalSig,
	intLit,
	isMethodCall,
	lit,
	svText,
} from "./expr.ts";
import {
	dffDecl,
	hsPort,
	msgShape,
	notYet,
	parseSynthetic,
	reservedName,
	tyOf,
} from "./front.ts";
import type {
	Action,
	Binding,
	BrNode,
	CallerBinding,
	Chan,
	CNode,
	DffReg,
	EscapeExit,
	FsmMethod,
	Group,
	HsPort,
	Iface,
	Inst,
	JumpNode,
	Key,
	LetBinding,
	LetSource,
	MsgField,
	MsgShape,
	NamedType,
	Port,
	Sig,
	State,
	Sv,
	Ty,
	Unit,
	Wire,
} from "./model.ts";
import { checkSvId, Src, upperSnake } from "./source.ts";

type Call = Expression & { type: "CallExpression" };

function oneArgument(src: Src, call: Call, form: string): Expression {
	const [arg] = call.arguments;
	if (
		call.arguments.length !== 1 ||
		!arg ||
		arg.type === "SpreadElement" ||
		arg.type === "ArgumentPlaceholder"
	)
		return src.fail(call, `${form} takes one expression`);
	return arg;
}

const ESCAPE_FORM =
	"await Escape(c, task) takes a 1-bit signal and one task: Wait(condition), x.push(v), x.pop(), a sub-FSM call or another Escape (§3.7)";
const NO_TRY =
	"try / catch is gone (2.10.0): write await Escape(c, task); every state of the task leaves to the next statement while c holds, and if (c) { ... } there is the handler (§3.7)";
const NO_RAISE =
	"throw Raise() is gone (2.10.0): branch around the Escape call, or return from the guarded sub-FSM (§3.7)";

interface Frame {
	kind: "loop" | "block";
	label?: string;
	breakTo: CNode;
	continueTo?: CNode;
}

class Scope {
	readonly map = new Map<string, Binding>();
	constructor(readonly parent?: Scope) {}
	get(name: string): Binding | undefined {
		return this.map.get(name) ?? this.parent?.get(name);
	}

	/** The formal names stay private to the object unless explicitly destructured. */
	forMethod(m: FsmMethod): Scope {
		const handle = m.typed?.handle;
		if (!handle) return this;
		const scope = new Scope();
		scope.map.set(handle, { k: "ports", params: m.params, fields: this.map });
		return scope;
	}
}

/** A call the compiler inlines: a sub-FSM (`this.m({...})`) or an interface method (`x.m(a)`). */
type Callee =
	| { k: "sub"; m: FsmMethod }
	| { k: "iface"; x: Iface; m: ClassMethod; name: string };

/** Where `return` goes inside an inlined call (§5). */
interface Ret {
	to: CNode;
	callee: string;
	/** The caller's `r =`: filled by the first return with a value. */
	result?: LetSource;
	type?: Ty;
	values: { node: Node; value: boolean }[];
}

/** Everything the body pass collects for one @Fsm method. */
export interface Body {
	states: State[];
	actions: Action[];
	wires: Wire[];
	privateDffs: DffReg[];
	chans: Chan[];
	insts: Inst[];
	/** Caller servers this method declares, compiled as their own modules (§5.4). */
	servers: FsmMethod[];
	/** Head of the while (true) loop. */
	head: JumpNode;
}

/** State shared by every compile of one group. */
export interface Shared {
	/** Sub-FSMs inlined anywhere (for "never called"). */
	used: Set<Node>;
	/** A missing entry has not yet been compiled; null means no result. */
	results: Map<Node, Ty | null>;
}

const byKey = (a: { key: Key }, b: { key: Key }) => {
	const n = Math.min(a.key.length, b.key.length);
	for (let i = 0; i < n; i++) {
		const d = (a.key[i] ?? 0) - (b.key[i] ?? 0);
		if (d !== 0) return d;
	}
	return a.key.length - b.key.length;
};

/** SV names a port takes in the module. */
export function portNames(p: Port): string[] {
	if (p.k === "push" || p.k === "pop")
		return [
			`${p.name}_vld`,
			`${p.name}_rdy`,
			...p.msg.fields.map((f) => `${p.name}_${f.name}`),
		];
	if (p.k === "dff" && p.place === "external")
		return [`${p.name}_set`, `${p.name}_next`, `${p.name}_val`];
	if (p.k === "dff" && p.place === "port") return [p.name, `u_${p.name}`];
	return [p.name];
}

const LET_LATE =
	"a let value is valid only in the segment its producer ends; latch it with Dff.set(r) (§2.4)";

const KIND_TEXT: Record<string, string> = {
	input: "Input",
	output: "Output",
	dff: "Dff",
	push: "PushPort",
	pop: "PopPort",
};

/** Constructor arguments of an interface: equal ones mean equal widths. */
const svArgs = (x: Iface) => x.args.join(", ");

/** Message fields of a pop end that nothing reads (unused input wires in the SV). */
export const unread = (p: HsPort): string[] =>
	p.msg.fields.map((f) => f.name).filter((n) => !p.reads.has(n));

const sameType = (a: Ty, b: Ty) => a.width === b.width && a.dtype === b.dtype;
const typeText = (t: Ty) =>
	t.dtype ? `${t.dtype.pkg}::${t.dtype.name}` : `${t.width}-bit`;

const msgText = (m: MsgShape) =>
	m.k === "data"
		? typeText(m.fields[0] as MsgField)
		: `{ ${m.fields.map((f) => `${f.name}: ${f.dtype ? typeText(f) : f.width}`).join(", ")} }`;

function sameMsg(a: MsgShape, b: MsgShape): boolean {
	if (a.k !== b.k || a.fields.length !== b.fields.length) return false;
	return a.fields.every((f, i) => {
		const g = b.fields[i];
		return f.name === g?.name && sameType(f, g);
	});
}

function fieldsMatch(
	actual?: Map<string, number>,
	expected?: Map<string, number>,
): boolean {
	if (actual === expected) return true;
	if (!actual || !expected || actual.size !== expected.size) return false;
	for (const [name, bit] of expected)
		if (actual.get(name) !== bit) return false;
	return true;
}

/** Bundle declarations are structural. Only a module boundary turns a Dff into an output. */
function bundleFieldMatches(p: Port, b: Port, module: boolean): boolean {
	if ("msg" in p || "msg" in b)
		return "msg" in p && "msg" in b && p.k === b.k && sameMsg(p.msg, b.msg);
	if (!sameType(p, b)) return false;
	if (p.k === "input")
		return b.k === "input" && fieldsMatch(b.fields, p.fields);
	if (p.k === "output" || (module && p.place === "port"))
		return b.k === "output";
	return (
		b.k === "dff" &&
		p.place === b.place &&
		p.reset === b.reset &&
		fieldsMatch(b.fields, p.fields)
	);
}

/** Width or message shape of a port, for "same kind of port" checks. */
function shapeOf(x: Binding): string {
	switch (x.k) {
		case "push":
		case "pop":
			return msgText(x.msg);
		case "input":
		case "output":
		case "dff":
			return typeText(x);
		default:
			return x.k;
	}
}

export class BodyCompiler {
	readonly states: State[] = [];
	readonly actions: Action[] = [];
	readonly wires: Wire[] = [];
	readonly privateDffs: DffReg[] = [];
	readonly chans: Chan[] = [];
	readonly insts: Inst[] = [];
	/** SV names in the module scope (ports, wires, regs, states). */
	private readonly svNames = new Map<string, Node>();
	/** State, loop and block labels of the method being compiled: one namespace (§3.6). */
	private labels = new Set<string>();
	private frames: Frame[] = [];
	private scope = new Scope();
	private readonly ecx: ExprCx;
	/** Distinct user function calls; wire names are given in source order after compile. */
	private readonly calls = new Map<
		string,
		{ wire: Wire; ref: { k: "atom"; text: string }; fn: string }
	>();
	private prioCount = 0;
	/** let values read by the expression being compiled. */
	private touched: LetSource[] = [];
	private readonly lets: { b: LetBinding; src: Src }[] = [];
	/** Inlining context: the file, `this.m` group, return target, name prefixes, sort key. */
	private unit: Unit;
	private group?: Group;
	private ret?: Ret;
	private statePrefix = "";
	private svPrefix = "";
	private key: Key = [];
	/** Inside a sync interface method: actions only. */
	private sync = false;
	private readonly stack: Node[] = [];
	private readonly instCount = new Map<string, number>();
	private readonly callers: CallerBinding[] = [];
	private readonly servers: FsmMethod[] = [];
	private methodName = "";
	/** Enclosing Escape calls, outermost first (§3.7). */
	private regions: EscapeExit[] = [];
	/** Escape names whose gate wire name `esc_<name>` is claimed. */
	private readonly escNames = new Set<string>();

	constructor(
		unit: Unit,
		private readonly shared: Shared,
	) {
		this.unit = unit;
		const self = this;
		this.ecx = {
			get src() {
				return self.unit.src;
			},
			lookup: (n) => this.scope.get(n),
			ref: (n) => this.ref(n),
			builtin: (n) =>
				this.scope.get(n) ? undefined : this.unit.builtins.get(n),
			pkg: (n) => this.unit.packages.get(n),
			namedType: (n) => this.unit.types.get(n),
			priority: (sig, node) => {
				const name = `state_sel_${this.prioCount++}`;
				this.claim(name, node);
				this.wires.push({
					name,
					width: sig.width,
					dtype: sig.dtype,
					sv: sig.sv,
					node,
					key: this.at(node),
					used: true,
				});
				return {
					sv: atom(name),
					width: sig.width,
					dtype: sig.dtype,
					named: true,
				};
			},
			userCall: (pkg, fn, args, ret, node) => {
				const sv: Sv = {
					k: "call",
					fn: `${pkg.name}::${fn}`,
					args: args.map((a) => a.sv),
				};
				const key = svText(sv);
				const at = this.at(node);
				let c = this.calls.get(key);
				if (!c) {
					const ref = { k: "atom" as const, text: `fn#${this.calls.size}` };
					c = {
						wire: { name: ref.text, ...ret, sv, node, key: at, used: true },
						ref,
						fn,
					};
					this.calls.set(key, c);
					this.wires.push(c.wire);
				} else if (byKey({ key: at }, c.wire) < 0) {
					c.wire.node = node;
					c.wire.key = at;
				}
				return {
					sv: c.ref,
					width: c.wire.width,
					dtype: c.wire.dtype,
					named: "call",
				};
			},
			useLet: (b, field, node) => {
				const src = b.src;
				if (!src)
					return this.src.fail(
						node,
						`let ${b.name} is read before it is assigned (§2.4)`,
					);
				b.read = true;
				this.touched.push(src);
				if (src.fields) {
					const f = field === undefined ? undefined : src.fields.get(field);
					if (!f)
						return this.src.fail(
							node,
							`${b.name} is a message: read one of its fields (${[...src.fields.keys()].map((k) => `${b.name}.${k}`).join(", ")})`,
						);
					src.port?.reads.add(field as string);
					return f;
				}
				if (field !== undefined)
					return this.src.fail(node, `${b.name} has no field ${field}`);
				src.port?.reads.add("data");
				return {
					sv: src.sv,
					width: src.width,
					named: src.sv.k === "atom" || src.sv.k === "member",
					dtype: src.dtype,
				};
			},
			macro: (node) => this.macro(node),
		};
	}

	private get src(): Src {
		return this.unit.src;
	}

	private at(node: Node): Key {
		return [...this.key, node.start ?? 0];
	}

	claim(name: string, node: Node) {
		if (this.svNames.has(name))
			this.src.fail(node, `name ${name} is already used in this module`);
		this.svNames.set(name, node);
	}

	/** One @Fsm method: optional const / let / Instance lines, then `while (true) { ... }`. */
	compile(m: FsmMethod): Body {
		this.group = m.group;
		this.methodName = m.name;
		for (const [name, p] of m.params) this.scope.map.set(name, p);
		this.scope = this.scope.forMethod(m);
		for (const p of m.ports)
			for (const n of portNames(p)) this.claim(n, p.node);
		const stmts = m.node.body.body;
		const last = stmts.at(-1);
		const top = last?.type === "LabeledStatement" ? last.body : last;
		if (
			top?.type !== "WhileStatement" ||
			top.test.type !== "BooleanLiteral" ||
			!top.test.value
		)
			return this.src.fail(
				last ?? m.node,
				"a top-level @Fsm body is one `while (true) { ... }` (§3.4)",
			);
		for (const s of stmts.slice(0, -1)) {
			if (s.type === "VariableDeclaration") this.declare(s, true);
			else if (
				s.type === "ExpressionStatement" &&
				s.expression.type === "CallExpression" &&
				s.expression.callee.type === "Identifier" &&
				this.unit.builtins.get(s.expression.callee.name) === "Instance"
			)
				this.instance(s.expression);
			else
				this.src.fail(
					s,
					"only const / let declarations and Instance(...) may come before the while (true) loop (§3.4)",
				);
		}
		const label = last?.type === "LabeledStatement" ? last.label : undefined;
		if (label) this.label(label.name, label);
		const end: CNode = { k: "end" };
		const head: JumpNode = { k: "jump", to: end, node: top };
		this.frames.push({
			kind: "loop",
			label: label?.name,
			breakTo: end,
			continueTo: head,
		});
		head.to = this.body(top.body, head);
		this.frames.pop();
		this.finish(m);
		return {
			states: this.states,
			actions: this.actions,
			wires: this.wires,
			privateDffs: this.privateDffs,
			chans: this.chans,
			insts: this.insts,
			servers: this.servers,
			head,
		};
	}

	/** Source order, generated names and the checks that need the whole body. */
	private finish(m: FsmMethod) {
		this.unit = m.group.unit;
		for (const c of this.callers) this.serve(c);
		this.states.sort(byKey);
		this.actions.sort(byKey);
		for (const p of [...m.ports, ...this.privateDffs])
			if (p.k === "output" || p.k === "dff") p.sites.sort(byKey);
		for (const c of this.chans)
			for (const e of [c.tx, c.rx]) e.sites.sort(byKey);
		for (const p of m.ports)
			if (p.k === "push" || p.k === "pop") p.sites.sort(byKey);
		// fn_<fn>_<n>: numbered per function in source order.
		const perFn = new Map<string, number>();
		for (const c of [...this.calls.values()].sort((a, b) =>
			byKey(a.wire, b.wire),
		)) {
			const n = perFn.get(c.fn) ?? 0;
			perFn.set(c.fn, n + 1);
			c.ref.text = c.wire.name = `fn_${c.fn}_${n}`;
			this.claim(c.wire.name, c.wire.node);
		}
		this.wires.sort(byKey);
		const upper = new Map<string, string>();
		this.states.forEach((s, i) => {
			s.index = i;
			if (s.name === "") s.name = `${s.prefix}S${i}`;
			const prev = upper.get(s.name);
			if (prev !== undefined)
				this.src.fail(
					s.node,
					prev === s.label
						? `state ${s.name} is declared twice: label the call that inlines it, its states become <LABEL>_${upperSnake(s.label)} (§5)`
						: `state ${prev || s.name} and this state both become ${s.name} in upper case`,
				);
			upper.set(s.name, s.label);
			s.member = m.options.statePrefix
				? `${m.options.statePrefix}_${s.name}`
				: s.name;
			this.claim(s.member, s.node);
		});
		for (const c of this.chans) {
			if (c.tx.sites.length > 0 && c.rx.sites.length > 0)
				this.src.fail(
					c.node,
					`${c.name}: this module pushes and pops on one channel; connect one end to an Instance (§5.3)`,
				);
			if (c.tx.sites.length === 0 && !c.tx.byInst)
				this.src.fail(c.node, `nobody pushes into channel ${c.name}`);
			if (c.rx.sites.length === 0 && !c.rx.byInst)
				this.src.fail(c.node, `nobody pops from channel ${c.name}`);
			const missed = unread(c.rx);
			if (c.rx.sites.length > 0 && missed.length > 0)
				this.src.fail(
					c.node,
					`the data popped from ${c.name} is never read (${missed.join(", ")})`,
				);
		}
		for (const { b, src } of this.lets)
			if (!b.read)
				src.fail(
					b.node,
					b.src
						? `let ${b.name} is never read; drop \`${b.name} =\``
						: `let ${b.name} is never assigned`,
				);
	}

	private label(name: string, node: Node) {
		if (this.labels.has(name))
			this.src.fail(node, `label ${name} is already used in this method`);
		this.labels.add(name);
	}

	/** A name, `this`, an interface field (`x.f`, `this.f`) or a Chan end (`c.tx`). */
	private ref(e: Node): Binding | undefined {
		if (e.type === "Identifier") return this.scope.get(e.name);
		if (e.type === "ThisExpression") return this.scope.get("this");
		if (
			e.type !== "MemberExpression" ||
			e.computed ||
			e.property.type !== "Identifier"
		)
			return undefined;
		const base = this.ref(e.object);
		const f = e.property.name;
		if (base?.k === "ports")
			return (
				base.fields.get(f) ??
				this.src.fail(e.property, `port object has no field ${f}`)
			);
		if (base?.k === "iface") {
			const field = base.fields.get(f);
			if (!field && base.cls.k === "bundle")
				this.src.fail(e.property, `Bundle ${base.name} has no field ${f}`);
			return field;
		}
		if (base?.k === "chan")
			return f === "tx" ? base.tx : f === "rx" ? base.rx : undefined;
		return undefined;
	}

	private builtinCall(e: Expression) {
		return e.type === "CallExpression" && e.callee.type === "Identifier"
			? this.ecx.builtin(e.callee.name)
			: undefined;
	}

	/** `top`: the @Fsm head before while (true), where Chan is allowed. */
	private declare(d: VariableDeclaration, top: boolean) {
		const src: Src = this.src;
		if (this.sync)
			src.fail(d, "a sync method holds actions only; no declarations");
		if (d.kind === "let") {
			for (const x of d.declarations) {
				if (x.id.type !== "Identifier")
					return src.fail(x.id, "destructuring is not supported");
				if (x.init)
					src.fail(
						x,
						"a `let` cannot take a value here; a value that changes needs a Dff (§2.4)",
					);
				const lb: LetBinding = {
					k: "let",
					name: x.id.name,
					node: x,
					read: false,
				};
				this.lets.push({ b: lb, src });
				this.scope.map.set(lb.name, lb);
			}
			return;
		}
		if (d.kind !== "const") src.fail(d, "declare signals with const (§2.4)");
		for (const x of d.declarations) {
			if (x.id.type === "ObjectPattern" && x.init?.type === "Identifier") {
				const obj = this.scope.get(x.init.name);
				if (obj?.k !== "ports")
					return src.fail(
						x.init,
						"only a typed port object can be destructured",
					);
				for (const p of x.id.properties) {
					if (
						p.type !== "ObjectProperty" ||
						p.computed ||
						p.key.type !== "Identifier" ||
						p.value.type !== "Identifier"
					)
						return src.fail(
							p,
							"destructure ports by name: const { go, done } = p",
						);
					const field = obj.fields.get(p.key.name);
					if (!field)
						return src.fail(p.key, `port object has no field ${p.key.name}`);
					this.scope.map.set(p.value.name, field);
				}
				continue;
			}
			if (x.id.type !== "Identifier")
				return src.fail(x.id, "destructuring is not supported");
			const name = x.id.name;
			const sv = this.svPrefix + name;
			const init = x.init;
			if (!init) return src.fail(x, "const needs a value");
			const kind = this.builtinCall(init);
			if (
				kind === "Input" ||
				kind === "Output" ||
				kind === "PushPort" ||
				kind === "PopPort"
			)
				src.fail(
					init,
					`${kind}(...) declares a port; write it in the method parameters`,
				);
			if (kind === "Instance")
				src.fail(init, "Instance(...) is a statement, not a value (§5.3)");
			if (kind === "Caller" && init.type === "CallExpression") {
				if (!top)
					src.fail(
						x,
						"a Caller belongs before while (true) of an @Fsm method (§5.4)",
					);
				// The name only prefixes SV names (u_reg, reg_req_vld): `reg` itself is fine.
				checkSvId(src, x.id, `u_${name}`, "Caller instance");
				if (reservedName(name))
					src.fail(x.id, `name ${name} is reserved by the generator`);
				this.callerDecl(name, init, x);
				continue;
			}
			if (
				(kind === "Dff" || kind === "Chan") &&
				init.type === "CallExpression"
			) {
				checkSvId(src, x.id, name, kind === "Dff" ? "register" : "channel");
				if (reservedName(name))
					src.fail(x.id, `name ${name} is reserved by the generator`);
				const [a0, a1] = init.arguments;
				if (kind === "Dff") {
					const reg = dffDecl(src, sv, x, tyOf(this.unit, a0), a1, false);
					this.claim(`${sv}_val`, x);
					this.claim(`u_${sv}`, x);
					this.privateDffs.push(reg);
					this.scope.map.set(name, reg);
					continue;
				}
				if (!top)
					src.fail(
						x,
						"a Chan belongs before while (true) of an @Fsm method (§5.3)",
					);
				if (a1)
					src.fail(a1, "Chan takes one width or one { field: width } object");
				const msg = msgShape(src, a0, (n) => tyOf(this.unit, n));
				const c: Chan = {
					k: "chan",
					name: sv,
					msg,
					node: x,
					tx: hsPort("push", sv, msg, "chan", x),
					rx: hsPort("pop", sv, msg, "chan", x),
				};
				for (const n of portNames(c.tx)) this.claim(n, x);
				this.chans.push(c);
				this.scope.map.set(name, c);
				continue;
			}
			const expr =
				kind === "Wire" && init.type === "CallExpression"
					? oneArgument(src, init, "Wire(expr)")
					: init;
			this.touched = [];
			const sig = evalSig(this.ecx, expr, { keepPrio: true });
			if (this.touched.length > 0) src.fail(expr, LET_LATE);
			const start = x.start ?? 0;
			if (
				kind !== "Wire" &&
				!(sig.sv.k === "atom" && sig.sv.value !== undefined)
			)
				src.fail(
					init,
					`implicit combinational declaration; write const ${name} = Wire(${src.textOf(init)}); (§2.4)`,
				);
			// Constants need no net. Identical SV function calls already share a wire.
			if (kind !== "Wire" || sig.named === "call") {
				this.scope.map.set(name, { k: "sig", sig, start });
				continue;
			}
			checkSvId(src, x.id, name, "const");
			if (reservedName(name))
				src.fail(x.id, `name ${name} is reserved by the generator`);
			this.claim(sv, x);
			const wire: Wire = {
				name: sv,
				width: sig.width,
				dtype: sig.dtype,
				sv: sig.sv,
				node: x,
				key: this.at(x),
				used: false,
			};
			this.wires.push(wire);
			this.scope.map.set(name, {
				k: "sig",
				sig: {
					sv: atom(sv),
					width: sig.width,
					named: true,
					dtype: sig.dtype,
					fields: sig.fields,
				},
				start,
				wire,
			});
		}
	}

	/** Forward only the requested names. Keep the actual bindings so an unused
	 *  field is not counted as a read, and all writes reach the same driver. */
	private forwarded(arg: Node | undefined, target: FsmMethod, module: boolean) {
		const obj =
			arg?.type === "Identifier" ? this.scope.get(arg.name) : undefined;
		if (obj?.k !== "ports") return undefined;
		for (const [name, want] of target.params) {
			const got = obj.params.get(name);
			if (!got)
				return this.src.fail(
					arg,
					`port object is missing ${name} for ${target.name}`,
				);
			if (
				want.k === "iface" ||
				got.k === "iface" ||
				!bundleFieldMatches(want, got, module)
			)
				this.src.fail(
					arg,
					`incompatible port ${name} of ${target.name}: expected ${KIND_TEXT[want.k] ?? "interface"} (${shapeOf(want)})`,
				);
		}
		return obj.fields;
	}

	/** `Instance(this.m | Group.m, { port: ..., ... })`: an independent process (§5.3). */
	private instance(e: Expression & { type: "CallExpression" }) {
		const src: Src = this.src;
		const [t, conns] = e.arguments;
		const target = t?.type === "MemberExpression" ? this.method(t) : undefined;
		if (
			!target ||
			e.arguments.length !== 2 ||
			(conns?.type !== "ObjectExpression" && conns?.type !== "Identifier")
		)
			return src.fail(
				e,
				"Instance(this.fsm | Group.fsm, { port: signal or channel, ... })",
			);
		if (target.sub)
			src.fail(
				t,
				target.sync
					? `${target.name} is a sync method: call it as a statement this.${target.name}({...}) (§5); Instance takes an @Fsm method`
					: `${target.name} is a sub-FSM: call it with await this.${target.name}({...}) (§5); Instance takes an @Fsm method`,
			);
		const n = this.instCount.get(target.name) ?? 0;
		this.instCount.set(target.name, n + 1);
		const inst: Inst = {
			name: n === 0 ? `u_${target.name}` : `u_${target.name}_${n}`,
			module: target.name,
			node: e,
			conn: [],
		};
		this.claim(inst.name, e);
		if (conns.type === "Identifier") {
			const fields = this.forwarded(conns, target, true);
			if (!fields)
				return src.fail(
					conns,
					"Instance expects a port object or named connections",
				);
			for (const [name, p] of target.params)
				this.connect(inst, p as Port, conns, fields.get(name));
		} else {
			const given = this.args(conns, target.name, [...target.params.keys()]);
			for (const [name, p] of target.params)
				this.connectParam(inst, p, given.get(name) as Expression, "connect");
		}
		this.insts.push(inst);
	}

	/** Bind the handle, not a copy: every inlined call updates the original ports. */
	private ifaceArg(
		p: Iface,
		v: Expression,
		verb: "pass" | "connect" | "bind",
	): Iface {
		const src: Src = this.src;
		const b = this.ref(v);
		if (p.cls.k === "class") {
			if (b?.k !== "iface" || b.cls !== p.cls || svArgs(b) !== svArgs(p))
				return src.fail(
					v,
					`${p.name} is a ${p.cls.name}(${svArgs(p)}): ${verb} an interface of the same class and arguments`,
				);
			return b;
		}
		if (b?.k !== "iface" || b.cls.k !== "bundle")
			return src.fail(v, `${p.name} is a Bundle: ${verb} a Bundle handle`);
		if (b.cls === p.cls) return b;
		for (const [key, want] of p.fields) {
			const got = b.fields.get(key);
			if (!got)
				return src.fail(
					v,
					`Bundle ${b.name} is missing field ${key} of ${p.name}`,
				);
			if (!bundleFieldMatches(want, got, verb !== "pass"))
				src.fail(
					v,
					`incompatible Bundle field ${p.name}.${key}: expected ${KIND_TEXT[want.k]} (${shapeOf(want)}); port types and options must match`,
				);
		}
		if (b.fields.size !== p.fields.size)
			for (const key of b.fields.keys())
				if (!p.fields.has(key))
					src.fail(
						v,
						`Bundle ${b.name} has extra field ${key} not in ${p.name}`,
					);
		return b;
	}

	private connectParam(
		inst: Inst,
		p: Port | Iface,
		v: Expression,
		verb: "connect" | "bind",
	) {
		if (p.k !== "iface") return this.connect(inst, p, v);
		const b = this.ifaceArg(p, v, verb);
		for (const [f, q] of p.fields) this.connect(inst, q, v, b.fields.get(f));
	}

	/** `{ port: value, ... }` checked against the callee's port names. */
	private args(
		o: Expression & { type: "ObjectExpression" },
		callee: string,
		names: string[],
	): Map<string, Expression> {
		const src: Src = this.src;
		const given = new Map<string, Expression>();
		for (const p of o.properties) {
			if (
				p.type !== "ObjectProperty" ||
				p.key.type !== "Identifier" ||
				p.computed ||
				p.value.type === "AssignmentPattern"
			)
				return src.fail(p, "each connection is port: value");
			const key = p.key.name;
			if (!names.includes(key)) src.fail(p.key, `${callee} has no port ${key}`);
			if (given.has(key)) src.fail(p.key, `port ${key} is connected twice`);
			given.set(key, p.value as Expression);
		}
		for (const n of names)
			if (!given.has(n)) src.fail(o, `port ${n} of ${callee} is not connected`);
		return given;
	}

	/** One instance port: a signal into an Input, this module's Output out of an
	 *  Output, a channel end or a forwarded channel port for PushPort / PopPort. */
	private connect(inst: Inst, p: Port, v: Node, given?: Binding) {
		const src: Src = this.src;
		if (p.k === "input") {
			const b = given;
			let text: string | Sv;
			if (b) {
				if (b.k !== "input" || !sameType(b, p))
					return src.fail(v, `${p.name} of ${inst.module} is an Input`);
				b.used = true;
				text = b.name;
			} else {
				this.touched = [];
				text = evalSig(this.ecx, v as Expression, p).sv;
				if (this.touched.length > 0) src.fail(v, LET_LATE);
			}
			inst.conn.push([p.name, text]);
			return;
		}
		const b = given ?? this.ref(v);
		if (p.k === "output" || (p.k === "dff" && p.place === "port")) {
			if (b?.k !== "output" || !sameType(b, p))
				return src.fail(
					v,
					`${p.name} is a ${typeText(p)} output of ${inst.module}: connect an Output of this method of that type`,
				);
			if (b.byInst)
				src.fail(v, `${b.name} is already driven by ${b.byInst.name}`);
			b.byInst = inst;
			inst.conn.push([p.name, b.name]);
			return;
		}
		if (p.k === "dff")
			return notYet(src, v, "connecting an external Dff port of an instance");
		const end = b?.k === "chan" ? (p.k === "push" ? b.tx : b.rx) : b;
		const kind = p.k === "push" ? "PushPort" : "PopPort";
		if (
			(end?.k !== "push" && end?.k !== "pop") ||
			end.k !== p.k ||
			!sameMsg(end.msg, p.msg)
		)
			return src.fail(
				v,
				`${p.name} is a ${msgText(p.msg)} ${kind} of ${inst.module}: connect a Chan of that shape or a ${kind} of this method`,
			);
		if (end.byInst)
			src.fail(v, `${end.name} is already connected to ${end.byInst.name}`);
		end.byInst = inst;
		for (const f of p.msg.fields) end.reads.add(f.name);
		for (const s of ["vld", "rdy", ...p.msg.fields.map((f) => f.name)])
			inst.conn.push([`${p.name}_${s}`, `${end.name}_${s}`]);
	}

	/** `this.m` / `Group.m`: a method of this group or an imported one. */
	private method(
		e: Expression & { type: "MemberExpression" },
	): FsmMethod | undefined {
		if (e.computed || e.property.type !== "Identifier") return undefined;
		const g =
			e.object.type === "ThisExpression" && !this.scope.get("this")
				? this.group
				: e.object.type === "Identifier" && !this.scope.get(e.object.name)
					? this.unit.groups.get(e.object.name)
					: undefined;
		if (!g) return undefined;
		const name = e.property.name;
		const m = g.methods.find((x) => x.name === name);
		return (
			m ?? this.src.fail(e.property, `no method ${name} in @FsmGroup ${g.name}`)
		);
	}

	/** Statements compile front to back: each one continues at a jump patched to the next. */
	private block(list: Statement[], k: CNode): CNode {
		const outer = this.scope;
		this.scope = new Scope(outer);
		try {
			list.forEach((s, i) => {
				if (
					(s.type === "BreakStatement" ||
						s.type === "ContinueStatement" ||
						s.type === "ReturnStatement" ||
						s.type === "ThrowStatement") &&
					i + 1 < list.length
				)
					this.src.fail(
						list[i + 1],
						"unreachable statement after break / continue / return",
					);
				if (s.type === "VariableDeclaration") this.declare(s, false);
			});
			let entry = k;
			let tail: JumpNode | undefined;
			for (const s of list) {
				const ph: JumpNode = { k: "jump", to: k, node: s };
				const n = this.stmt(s, ph);
				if (tail) tail.to = n;
				else entry = n;
				tail = ph;
			}
			return entry;
		} finally {
			this.scope = outer;
		}
	}

	private body(s: Statement, k: CNode): CNode {
		return s.type === "BlockStatement"
			? this.block(s.body, k)
			: this.stmt(s, k);
	}

	/** Escape exits of a new state: every enclosing Escape call, outermost first (§3.7). */
	private escapes(): EscapeExit[] {
		return [...this.regions];
	}

	/** `[L:] [r =] await Escape(c, task)` (§3.7): every state of the task leaves to the
	 *  statement after this one while c holds, before its own condition. c still holds
	 *  in that cycle, so `if (c) { ... }` right after the call is the handler. */
	private escape(
		a: Call,
		e: Expression,
		stmt: Node,
		k: CNode,
		label: (Node & { type: "LabeledStatement" }) | undefined,
		to: LetBinding | undefined,
	): CNode {
		const src: Src = this.src;
		const [c, task] = a.arguments;
		if (a.arguments.some((x) => x.type === "StringLiteral"))
			return src.fail(
				a,
				"an Escape has no name argument: its name is its condition signal (§3.7)",
			);
		if (
			a.arguments.length !== 2 ||
			!c ||
			!task ||
			c.type === "SpreadElement" ||
			c.type === "ArgumentPlaceholder" ||
			task.type === "SpreadElement" ||
			task.type === "ArgumentPlaceholder"
		)
			return src.fail(a, ESCAPE_FORM);
		if (task.type === "AwaitExpression")
			return src.fail(
				task,
				"pass the task itself, without await: await Escape(c, Wait(x)) (§3.7)",
			);
		const [cond, needs] = this.cond(c);
		if (needs.length > 0) src.fail(c, LET_LATE);
		if (typeof cond === "boolean")
			return src.fail(c, "the Escape condition is a constant");
		const sig = condSignal(cond);
		if (!sig)
			return src.fail(
				c,
				"an Escape condition is one named 1-bit signal or its negation; name a compound condition first: const abort = Wire(a | b); (§3.7)",
			);
		const name = sig.neg ? `not_${sig.name}` : sig.name;
		if (!this.escNames.has(name)) {
			this.escNames.add(name);
			this.claim(`esc_${name}`, c);
		}
		this.regions.push({ cond, to: k, node: a, name });
		let entry: CNode;
		try {
			entry = this.awaitArg(task, e, stmt, k, label, to, true);
		} finally {
			this.regions.pop();
		}
		// The code after the call reads c to tell an escape from a normal end, so the
		// task must not end in the cycle it starts in (c may hold there by chance).
		const seen = new Set<CNode>();
		const ends = (n: CNode): boolean => {
			if (n === k) return true;
			if (n.k === "wait" || n.k === "end" || seen.has(n)) return false;
			seen.add(n);
			return n.k === "act"
				? ends(n.next)
				: n.k === "br"
					? ends(n.yes) || ends(n.no)
					: ends(n.to);
		};
		if (ends(entry))
			src.fail(
				task,
				"a path through the guarded task has no state: the statements after the call could not tell it from an escape; guard only what always waits (§3.7)",
			);
		return entry;
	}

	/** Condition plus the let values it reads (checked when the state's exits expand). */
	private cond(test: Expression, wait = false): [Sv | boolean, LetSource[]] {
		this.touched = [];
		const sig = evalSig(this.ecx, test);
		const needs = this.touched;
		this.touched = [];
		if (sig.dtype?.kind === "struct")
			this.src.fail(
				test,
				`a condition needs a 1-bit field, not ${typeText(sig)}`,
			);
		if (wait && sig.dtype)
			this.src.fail(
				test,
				`compare an enum with a member: await Wait(x === ${sig.dtype.cls}.<MEMBER>) (§2.8)`,
			);
		if (sig.width !== 1)
			this.src.fail(
				test,
				`a condition is 1 bit, got ${sig.width}; compare with === (§2.1)`,
			);
		return [sig.value !== undefined ? sig.value === 1n : sig.sv, needs];
	}

	private stmt(s: Statement, k: CNode): CNode {
		const src: Src = this.src;
		switch (s.type) {
			case "EmptyStatement":
			case "VariableDeclaration":
				return k;
			case "BlockStatement":
				return this.block(s.body, k);
			case "LabeledStatement":
				return this.labeled(s, k);
			case "ExpressionStatement":
				return this.expression(s.expression, s, k, undefined);
			case "IfStatement": {
				const [c, needs] = this.cond(s.test);
				const yes = c === false ? k : this.body(s.consequent, k);
				const no = s.alternate && c !== true ? this.body(s.alternate, k) : k;
				if (typeof c === "boolean") return c ? yes : no;
				return { k: "br", cond: c, yes, no, node: s, needs };
			}
			case "WhileStatement":
			case "DoWhileStatement":
				return this.loop(s, k, undefined);
			case "BreakStatement":
			case "ContinueStatement": {
				const brk = s.type === "BreakStatement";
				const name = s.label?.name;
				const f = [...this.frames]
					.reverse()
					.find((x) => (name ? x.label === name : x.kind === "loop"));
				const to = brk ? f?.breakTo : f?.continueTo;
				if (!to) return src.fail(s, "no matching loop or block for this jump");
				return { k: "jump", to, node: s };
			}
			case "ReturnStatement":
				return this.return(s);
			case "TryStatement":
				return src.fail(s, NO_TRY);
			case "ThrowStatement":
				return src.fail(s, NO_RAISE);
			case "ForStatement":
			case "ForInStatement":
			case "ForOfStatement":
				return src.fail(
					s,
					"for loops are not supported (§3.6); use while / do ... while",
				);
			case "SwitchStatement":
				return src.fail(s, "switch is not supported (§11); use if / else");
			default:
				return src.fail(s, `unsupported statement (${s.type})`);
		}
	}

	private loop(
		s: Statement & { type: "WhileStatement" | "DoWhileStatement" },
		k: CNode,
		label: string | undefined,
	): CNode {
		if (s.test.type === "BooleanLiteral" && !s.test.value)
			this.src.fail(s.test, "the loop condition is always false");
		const forever = s.test.type === "BooleanLiteral";
		if (s.type === "DoWhileStatement") {
			// The body may assign a let the condition reads: compile it first.
			const head: JumpNode = { k: "jump", to: k, node: s };
			this.frames.push({ kind: "loop", label, breakTo: k, continueTo: head });
			const entry = this.body(s.body, head);
			this.frames.pop();
			const [c, needs] = forever ? [true, []] : this.cond(s.test);
			if (c === false)
				return this.src.fail(s.test, "the loop condition is always false");
			head.to =
				c === true
					? entry
					: { k: "br", cond: c, yes: entry, no: k, node: s, needs };
			return entry;
		}
		const [c, needs] = forever ? [true, []] : this.cond(s.test);
		if (c === false)
			return this.src.fail(s.test, "the loop condition is always false");
		const head: JumpNode | BrNode =
			c === true
				? { k: "jump", to: k, node: s }
				: { k: "br", cond: c, yes: k, no: k, node: s, needs };
		this.frames.push({ kind: "loop", label, breakTo: k, continueTo: head });
		const entry = this.body(s.body, head);
		this.frames.pop();
		if (head.k === "jump") head.to = entry;
		else head.yes = entry;
		return head;
	}

	private labeled(
		s: Statement & { type: "LabeledStatement" },
		k: CNode,
	): CNode {
		const src: Src = this.src;
		const name = s.label.name;
		const b = s.body;
		if (b.type === "LabeledStatement")
			return src.fail(b, "one label per statement (§3.5)");
		if (b.type === "WhileStatement" || b.type === "DoWhileStatement") {
			this.label(name, s.label);
			return this.loop(b, k, name);
		}
		if (b.type === "BlockStatement") {
			this.label(name, s.label);
			this.frames.push({ kind: "block", label: name, breakTo: k });
			const entry = this.block(b.body, k);
			this.frames.pop();
			return entry;
		}
		if (
			b.type === "ExpressionStatement" &&
			(b.expression.type === "AwaitExpression" ||
				(b.expression.type === "AssignmentExpression" &&
					b.expression.right.type === "AwaitExpression"))
		)
			return this.expression(b.expression, b, k, s);
		return src.fail(
			s,
			"a label names an await state, a call, a loop or a block (§3.5)",
		);
	}

	private expression(
		e: Expression,
		stmt: Node,
		k: CNode,
		label: (Node & { type: "LabeledStatement" }) | undefined,
	): CNode {
		const src: Src = this.src;
		this.touched = [];
		const assign =
			e.type === "AssignmentExpression" && e.right.type === "AwaitExpression";
		const awaited = assign ? e.right : e;
		if (awaited.type === "AwaitExpression") {
			const to = assign ? this.letTarget(e) : undefined;
			return this.awaitArg(awaited.argument, e, stmt, k, label, to, false);
		}
		const kind = this.builtinCall(e);
		if (kind === "Escape")
			src.fail(e, `an Escape guards a task and is awaited: ${ESCAPE_FORM}`);
		if (kind === "Wait")
			src.fail(e, "Wait is a state: write await Wait(condition)");
		if (kind === "Wire")
			src.fail(e, "declare a wire with const name = Wire(expr)");
		if (e.type === "CallExpression") {
			const callee = this.callee(e);
			if (callee) {
				if (callee.k === "sub" ? !callee.m.sync : callee.m.async)
					src.fail(e, "an async call is a state: write await (§5)");
				if (label) src.fail(label, "a sync method has no states to name");
				return this.inline(callee, e, undefined, k, undefined, false, false);
			}
		}
		if (isMethodCall(e)) {
			const verb = e.callee.property.name;
			const b = this.ref(e.callee.object);
			if (verb === "pulse" && b?.k === "output") {
				const arg = e.arguments[0];
				if (
					e.arguments.length > 1 ||
					arg?.type === "SpreadElement" ||
					arg?.type === "ArgumentPlaceholder"
				)
					return src.fail(e, "pulse() or pulse(v)");
				if (b.byInst) src.fail(e, `${b.name} is driven by ${b.byInst.name}`);
				if (!arg && (b.width > 1 || b.dtype?.kind === "struct"))
					src.fail(
						e,
						`${b.name} is ${b.width} bits: write ${src.textOf(e.callee.object)}.pulse(value)`,
					);
				const value = arg
					? evalSig(this.ecx, arg, b)
					: { sv: lit(1, 1n), width: 1, value: 1n };
				const act: Action = {
					k: "pulse",
					port: b,
					value,
					text: src.textOf(e),
					node: e,
					key: this.at(e),
				};
				b.sites.push(act);
				return this.act(act, k);
			}
			if (verb === "set" && b?.k === "dff") {
				const v = e.arguments[0];
				if (
					e.arguments.length !== 1 ||
					!v ||
					v.type === "SpreadElement" ||
					v.type === "ArgumentPlaceholder"
				)
					return src.fail(e, "set(v) takes one value");
				const value = evalSig(this.ecx, v, b);
				const act: Action = {
					k: "set",
					dff: b,
					value,
					text: src.textOf(e),
					node: e,
					key: this.at(e),
				};
				b.sites.push(act);
				return this.act(act, k);
			}
			if (verb === "push" || verb === "pop")
				notYet(src, e, "a push / pop without await (a Future, §6.3)");
		}
		if (kind === "Instance")
			src.fail(
				e,
				"Instance(...) belongs before while (true) of an @Fsm method (§5.3)",
			);
		if (e.type === "AssignmentExpression")
			src.fail(
				e,
				"assignment is not supported; a value that changes needs a Dff (§2.4)",
			);
		return src.fail(
			e,
			"unsupported statement: expected an await, x.pulse(), d.set(v) or an interface method call",
		);
	}

	/** What `[L:] [r =] await <a>` waits for: a wait, a handshake, a call, or one of
	 *  them under Escape (`guarded`: a sub-FSM call may then go without a label). */
	private awaitArg(
		a: Expression,
		e: Expression,
		stmt: Node,
		k: CNode,
		label: (Node & { type: "LabeledStatement" }) | undefined,
		to: LetBinding | undefined,
		guarded: boolean,
	): CNode {
		const src: Src = this.src;
		const kind = this.builtinCall(a);
		if (kind === "Escape" && a.type === "CallExpression")
			return this.escape(a, e, stmt, k, label, to);
		const callee = a.type === "CallExpression" ? this.callee(a) : undefined;
		if (callee && a.type === "CallExpression") {
			if (callee.k === "sub" && callee.m.sync)
				src.fail(
					a,
					`${callee.m.name} is not async: it has no states, call it as a statement without await or a label (§5)`,
				);
			return this.inline(callee, a, label, k, to, true, guarded);
		}
		if (isMethodCall(a, "call")) {
			const cb = this.ref(a.callee.object);
			if (cb?.k === "caller") return this.callerCall(cb, a, label, k, to);
		}
		if (isMethodCall(a, "push") || isMethodCall(a, "pop"))
			return this.hs(a, stmt, k, label, to);
		if (to)
			src.fail(
				e,
				"only a pop or a sub-FSM call gives a value: r = await x.pop()",
			);
		if (kind === "Wait" && a.type === "CallExpression") {
			const arg = oneArgument(src, a, "Wait(condition)");
			const [cond, needs] = this.cond(arg, true);
			if (needs.length) src.fail(arg, LET_LATE);
			return { k: "wait", state: this.newState(label, stmt, cond, k) };
		}
		if (isMethodCall(a, "wait"))
			src.fail(
				a,
				"x.wait(v) has been removed; use Wait(x), Wait(!x) or Wait(x === v) (§3.1)",
			);
		if (
			isMethodCall(a) &&
			a.callee.object.type === "Identifier" &&
			a.callee.object.name === "Promise"
		)
			notYet(src, a, "Promise.all (§6.3)");
		return src.fail(e, AWAIT_IS_STATE);
	}

	/** `r = await ...`: r must be a `let` assigned only here. */
	private letTarget(e: Expression): LetBinding {
		const src: Src = this.src;
		if (
			e.type !== "AssignmentExpression" ||
			e.operator !== "=" ||
			e.left.type !== "Identifier"
		)
			return src.fail(e, "write r = await ... with `let r;` (§2.4)");
		const b = this.scope.get(e.left.name);
		if (b?.k !== "let")
			return src.fail(
				e.left,
				`${e.left.name} must be declared with \`let ${e.left.name};\` before (§2.4)`,
			);
		if (b.src)
			src.fail(
				e.left,
				`let ${b.name} is assigned twice; a value that changes needs a Dff (§2.4)`,
			);
		return b;
	}

	private act(act: Action, k: CNode): CNode {
		this.actions.push(act);
		const needs = this.touched;
		this.touched = [];
		return { k: "act", act, next: k, needs };
	}

	private newState(
		label: (Node & { type: "LabeledStatement" }) | undefined,
		stmt: Node,
		cond: Sv | boolean,
		k: CNode,
	): State {
		const src: Src = this.src;
		let name = "";
		if (label) {
			checkSvId(src, label.label, label.label.name, "state");
			this.label(label.label.name, label.label);
			name = this.statePrefix + upperSnake(label.label.name);
		}
		const node = label ?? stmt;
		const state: State = {
			name,
			member: "",
			label: label?.label.name ?? "",
			prefix: this.statePrefix,
			index: -1,
			node,
			key: this.at(node),
			cond,
			next: k,
			escapes: this.escapes(),
		};
		this.states.push(state);
		return state;
	}

	/** `[S:] await x.push(v)` / `[S:] [r =] await x.pop()`: held in S until the handshake (§6.2). */
	private hs(
		a: Expression & { type: "CallExpression" },
		stmt: Node,
		k: CNode,
		label: (Node & { type: "LabeledStatement" }) | undefined,
		to: LetBinding | undefined,
	): CNode {
		const src: Src = this.src;
		if (a.callee.type !== "MemberExpression") return src.fail(a, "x.push(v)");
		const push = isMethodCall(a, "push");
		const b = this.ref(a.callee.object);
		const port = b?.k === "chan" ? (push ? b.tx : b.rx) : b;
		const verb = push ? "push" : "pop";
		if (port?.k !== verb)
			return src.fail(
				a.callee.object,
				`${verb} needs a ${push ? "PushPort" : "PopPort"} or a Chan`,
			);
		if (port.byInst)
			src.fail(
				a,
				`${port.name} is connected to ${port.byInst.name}; this module cannot ${verb} on it`,
			);
		let values: Sig[] = [];
		if (push) {
			const v = a.arguments[0];
			if (
				a.arguments.length > 1 ||
				v?.type === "SpreadElement" ||
				v?.type === "ArgumentPlaceholder"
			)
				return src.fail(a, "push(v) takes one value");
			values = this.msgValues(port.msg, v, a);
		} else if (a.arguments.length > 0) src.fail(a, "pop() takes no argument");
		let name = "";
		if (label) {
			checkSvId(src, label.label, label.label.name, "state");
			this.label(label.label.name, label.label);
			name = this.statePrefix + upperSnake(label.label.name);
		}
		const what = `the pop in state ${label?.label.name ?? "(unnamed)"}`;
		return this.hsState(
			port,
			values,
			label ?? stmt,
			name,
			label?.label.name ?? "",
			k,
			to,
			src.textOf(a),
			what,
		);
	}

	/** The value of `push(v)`: one data signal, or `{ field: v, ... }` for a record. */
	private msgValues(msg: MsgShape, v: Expression | undefined, at: Node): Sig[] {
		const src: Src = this.src;
		this.touched = [];
		let out: Sig[];
		if (msg.k === "data") {
			const f = msg.fields[0] as MsgField;
			if (!v) return src.fail(at, "push(v) takes the data");
			out = [evalSig(this.ecx, v, f)];
		} else if (
			msg.fields.length === 0 &&
			(!v || (v.type === "ObjectExpression" && v.properties.length === 0))
		) {
			out = [];
		} else {
			if (v?.type !== "ObjectExpression")
				return src.fail(
					v ?? at,
					`push a message: { ${msg.fields.map((f) => `${f.name}: ...`).join(", ")} }`,
				);
			const given = this.args(
				v,
				"the message",
				msg.fields.map((f) => f.name),
			);
			out = msg.fields.map((f) =>
				evalSig(this.ecx, given.get(f.name) as Expression, f),
			);
		}
		if (this.touched.length > 0) src.fail(v ?? at, LET_LATE);
		return out;
	}

	/** A push / pop waiting state on `port` (§6.2). */
	private hsState(
		port: HsPort,
		values: Sig[],
		node: Node,
		name: string,
		label: string,
		k: CNode,
		to: LetBinding | undefined,
		text: string,
		what: string,
	): CNode {
		const push = port.k === "push";
		const state: State = {
			name,
			member: "",
			label,
			prefix: this.statePrefix,
			index: -1,
			node,
			key: this.at(node),
			cond: atom(`${port.name}_${push ? "rdy" : "vld"}`),
			next: k,
			escapes: this.escapes(),
		};
		this.states.push(state);
		state.hs = { port, state, values, text, key: state.key };
		port.sites.push(state.hs);
		if (to) {
			const msg = port.msg;
			if (msg.k === "record" && msg.fields.length === 0)
				this.src.fail(
					node,
					`${port.name} carries no data; drop \`${to.name} =\``,
				);
			const fieldSig = (f: MsgField) => ({
				sv: atom(`${port.name}_${f.name}`),
				width: f.width,
				named: true,
				dtype: f.dtype,
			});
			to.src =
				msg.k === "data"
					? {
							sv: atom(`${port.name}_data`),
							width: msg.fields[0]?.width ?? 0,
							dtype: msg.fields[0]?.dtype,
							what,
							port,
						}
					: {
							sv: atom(""),
							width: 0,
							what,
							port,
							fields: new Map(msg.fields.map((f) => [f.name, fieldSig(f)])),
						};
			state.produces = to.src;
		}
		return { k: "wait", state };
	}

	/** `this.m(...)` / `Group.m(...)` (sub-FSM) or `x.m(...)` (interface method), else undefined. */
	private callee(
		a: Expression & { type: "CallExpression" },
	): Callee | undefined {
		const c = a.callee;
		if (
			c.type !== "MemberExpression" ||
			c.computed ||
			c.property.type !== "Identifier"
		)
			return undefined;
		const name = c.property.name;
		const b = this.ref(c.object);
		if (b?.k === "iface") {
			const m = b.cls.methods.get(name);
			if (!m)
				return this.src.fail(c.property, `${b.cls.name} has no method ${name}`);
			return { k: "iface", x: b, m, name };
		}
		if (b) return undefined;
		const m = this.method(c);
		if (!m) return undefined;
		if (!m.sub)
			this.src.fail(
				a,
				`${m.name} is an @Fsm method: instantiate it with Instance(...) and talk over channels (§5.3)`,
			);
		return { k: "sub", m };
	}

	private calleeName(c: Callee): string {
		return c.k === "sub" ? c.m.name : `${c.x.cls.name}.${c.name}`;
	}

	/** The callee's parameter scope; `checks` report unused parameters afterwards. */
	private bindArgs(
		c: Callee,
		call: Expression & { type: "CallExpression" },
	): { scope: Scope; checks: (() => void)[] } {
		const src: Src = this.src;
		const name = this.calleeName(c);
		const scope = new Scope();
		const checks: (() => void)[] = [];
		const calleeSrc = c.k === "sub" ? c.m.group.unit.src : c.x.cls.unit.src;
		const value = (
			pname: string,
			v: Expression,
			pnode: Node,
			ty?: Ty & { fields?: Map<string, number> },
		) => {
			const width = ty?.width;
			const lb = this.ref(v);
			if (lb?.k === "let") {
				if (lb.src && ty && !sameType(lb.src, ty))
					src.fail(
						v,
						`type mismatch: expected ${typeText(ty)}, got ${typeText(lb.src)}`,
					);
				scope.map.set(pname, lb);
				return;
			}
			const use = { used: false };
			const bare =
				width !== undefined
					? undefined
					: v.type === "NumericLiteral"
						? intLit(src, v, "number")
						: lb?.k === "sig"
							? lb.lit
							: undefined;
			if (bare !== undefined) {
				const sig = { sv: lit(1, 0n), width: 1 };
				scope.map.set(pname, { k: "sig", sig, start: 0, use, lit: bare });
			} else {
				this.touched = [];
				let sig = evalSig(this.ecx, v, ty ?? {});
				if (this.touched.length > 0) src.fail(v, LET_LATE);
				if (ty?.fields) {
					if (sig.fields && !fieldsMatch(sig.fields, ty.fields))
						src.fail(v, `bit fields of ${pname} do not match ${name}`);
					if (!sig.fields) sig = { ...sig, fields: ty.fields };
				}
				scope.map.set(pname, { k: "sig", sig, start: 0, use });
			}
			if (lb?.k === "sig" && lb.use) lb.use.used = true;
			checks.push(() => {
				if (!use.used)
					calleeSrc.fail(pnode, `${pname} of ${name} is never read`);
			});
		};
		if (c.k === "iface") {
			scope.map.set("this", c.x);
			const ps = c.m.params;
			if (call.arguments.length !== ps.length)
				src.fail(call, `${name} takes ${ps.length} argument(s)`);
			for (const [i, v] of call.arguments.entries()) {
				const p = ps[i];
				if (
					p?.type !== "Identifier" ||
					v.type === "SpreadElement" ||
					v.type === "ArgumentPlaceholder"
				)
					return src.fail(v, "unsupported argument");
				value(p.name, v, p);
			}
			return { scope, checks };
		}
		const arg = call.arguments[0];
		if (call.arguments.length === 1) {
			const fields = this.forwarded(arg, c.m, false);
			if (fields) {
				for (const key of c.m.params.keys())
					scope.map.set(key, fields.get(key) as Binding);
				return { scope: scope.forMethod(c.m), checks };
			}
		}
		if (call.arguments.length !== 1 || arg?.type !== "ObjectExpression")
			return src.fail(
				call,
				`connect ${name}'s ports with one object: this.${name}({ port: value, ... })`,
			);
		const given = this.args(arg, name, [...c.m.params.keys()]);
		for (const [pname, p] of c.m.params) {
			const v = given.get(pname) as Expression;
			if (p.k === "input") {
				value(pname, v, p.node, p);
				continue;
			}
			if (p.k === "iface") {
				scope.map.set(pname, this.ifaceArg(p, v, "pass"));
				continue;
			}
			const b = this.ref(v);
			const end = b?.k === "chan" ? (p.k === "push" ? b.tx : b.rx) : b;
			if (
				!end ||
				end.k !== p.k ||
				("msg" in p
					? !("msg" in end && sameMsg(end.msg, p.msg))
					: !("width" in end && sameType(end, p)))
			)
				return src.fail(
					v,
					`${pname} of ${name} is a ${shapeOf(p)} ${KIND_TEXT[p.k]}: pass a ${shapeOf(p)} ${KIND_TEXT[p.k]}${p.k === "push" || p.k === "pop" ? " or Chan" : ""} of this method`,
				);
			if ((end.k === "push" || end.k === "pop") && end.byInst)
				src.fail(v, `${end.name} is connected to ${end.byInst.name}`);
			scope.map.set(pname, end);
			// A Dff parameter may be only read, which a caller read hides: not checked.
			if (end.k === "dff") {
				if (p.k === "dff" && p.fields && !fieldsMatch(end.fields, p.fields))
					src.fail(v, `bit fields of ${pname} do not match ${name}`);
				continue;
			}
			const before = end.sites.length;
			checks.push(() => {
				if (end.sites.length === before)
					calleeSrc.fail(p.node, `${pname} of ${name} is never used`);
			});
		}
		return { scope: scope.forMethod(c.m), checks };
	}

	/** `const reg = Caller(this.sub, { bound })`: channels and an instance of a
	 *  generated server; the server source is written at finish (§5.4). */
	private callerDecl(
		name: string,
		init: Expression & { type: "CallExpression" },
		x: Node,
	) {
		const src: Src = this.src;
		const [t, binds, extra] = init.arguments;
		const callee = t?.type === "MemberExpression" ? this.method(t) : undefined;
		const fields = callee && this.forwarded(binds, callee, true);
		if (
			!callee ||
			extra ||
			(binds && binds.type !== "ObjectExpression" && !fields)
		)
			return src.fail(init, "Caller(this.sub | Group.sub, { port: ..., ... })");
		if (!callee.sub)
			src.fail(
				t,
				`${callee.name} is an @Fsm method: instantiate it with Instance (§5.3); Caller takes a sub-FSM`,
			);
		if (callee.sync)
			src.fail(t, `${callee.name} is not async: Caller takes an async sub-FSM`);
		for (const p of callee.params.keys())
			if (p === "req" || p === "rsp" || p === "result" || p.startsWith("arg_"))
				src.fail(
					callee.params.get(p)?.node,
					`port name ${p} is reserved for the Caller server of ${callee.name}`,
				);
		const given = new Map<string, Expression>();
		for (const p of binds?.type === "ObjectExpression"
			? binds.properties
			: []) {
			if (
				p.type !== "ObjectProperty" ||
				p.key.type !== "Identifier" ||
				p.computed ||
				p.value.type === "AssignmentPattern"
			)
				return src.fail(p, "each binding is port: value");
			if (!callee.params.has(p.key.name))
				src.fail(p.key, `${callee.name} has no port ${p.key.name}`);
			if (given.has(p.key.name))
				src.fail(p.key, `port ${p.key.name} is bound twice`);
			given.set(p.key.name, p.value as Expression);
		}
		const args: MsgField[] = [];
		for (const [pname, p] of callee.params) {
			if (fields || given.has(pname)) continue;
			if (p.k !== "input")
				src.fail(
					binds ?? init,
					`${pname} of ${callee.name} is not an Input: bind it in Caller(...); only Inputs are call arguments`,
				);
			else args.push({ name: pname, width: p.width, dtype: p.dtype });
		}
		const result = this.resultType(callee);
		const inst: Inst = {
			name: `u_${name}`,
			module: `${this.methodName}_${name}`,
			node: init,
			conn: [],
		};
		this.claim(inst.name, x);
		const chan = (cname: string, msg: MsgShape): Chan => {
			const c: Chan = {
				k: "chan",
				name: cname,
				msg,
				node: x,
				tx: hsPort("push", cname, msg, "chan", x),
				rx: hsPort("pop", cname, msg, "chan", x),
			};
			for (const n of portNames(c.tx)) this.claim(n, x);
			this.chans.push(c);
			return c;
		};
		const req = chan(`${name}_req`, { k: "record", fields: args });
		const rsp = chan(
			`${name}_rsp`,
			result
				? { k: "data", fields: [{ name: "data", ...result }] }
				: { k: "record", fields: [] },
		);
		// The server owns req's pop end and rsp's push end.
		req.rx.byInst = inst;
		for (const f of args) req.rx.reads.add(f.name);
		rsp.tx.byInst = inst;
		const bound: string[] = [];
		for (const [pname, p] of callee.params) {
			if (fields && binds) {
				bound.push(pname);
				this.connect(inst, p as Port, binds, fields.get(pname));
				continue;
			}
			const v = given.get(pname);
			if (!v) continue;
			bound.push(pname);
			this.connectParam(inst, p, v, "bind");
		}
		const cb: CallerBinding = {
			k: "caller",
			name,
			callee,
			args,
			req,
			rsp,
			inst,
			bound,
			node: x,
		};
		this.insts.push(inst);
		this.callers.push(cb);
		this.scope.map.set(name, cb);
	}

	/** `L: [r =] await reg.call({ args })`: L_REQ pushes the arguments, L_RSP pops the result. */
	private callerCall(
		cb: CallerBinding,
		a: Expression & { type: "CallExpression" },
		label: (Node & { type: "LabeledStatement" }) | undefined,
		k: CNode,
		to: LetBinding | undefined,
	): CNode {
		const src: Src = this.src;
		if (!label)
			return src.fail(
				a,
				`label the call: its states are <LABEL>_REQ / <LABEL>_RSP (§5.4)`,
			);
		if (this.regions.length > 0)
			src.fail(
				a,
				`a Caller call cannot sit under an Escape: the escape would leave ${cb.name}'s server mid-call (§3.7, §5.4)`,
			);
		if (a.arguments.length > 1)
			src.fail(a, `${cb.name}.call({ args }) takes one object`);
		const v = a.arguments[0];
		if (v?.type === "SpreadElement" || v?.type === "ArgumentPlaceholder")
			return src.fail(v, "unsupported argument");
		if (to && cb.rsp.msg.k === "record")
			src.fail(a, `${cb.callee.name} returns no value`);
		checkSvId(src, label.label, label.label.name, "call label");
		this.label(label.label.name, label.label);
		const p = this.statePrefix + upperSnake(label.label.name);
		const values = this.msgValues(cb.req.msg, v, a);
		const text = src.textOf(a);
		const then: JumpNode = { k: "jump", to: k, node: a };
		const req = this.hsState(
			cb.req.tx,
			values,
			label,
			`${p}_REQ`,
			label.label.name,
			then,
			undefined,
			text,
			"",
		);
		then.to = this.hsState(
			cb.rsp.rx,
			[],
			label,
			`${p}_RSP`,
			label.label.name,
			k,
			to,
			text,
			`the ${label.label.name} call`,
		);
		return req;
	}

	/** Parameter declarations of a sub-FSM as written (`rd_req = Output(1)`), by name. */
	private paramText(m: FsmMethod): Map<string, string> {
		const out = new Map<string, string>();
		const pat = m.node.params[0];
		const text = m.group.unit.src.text;
		if (pat?.type === "ObjectPattern")
			for (const p of pat.properties)
				if (
					p.type === "ObjectProperty" &&
					p.value.type === "AssignmentPattern" &&
					p.value.left.type === "Identifier"
				)
					out.set(p.value.left.name, text.slice(p.start ?? 0, p.end ?? 0));
		return out;
	}

	/** Typed declarations have no parameter source text to splice into the
	 *  generated Caller method. Instantiate them from the owning interface. */
	private typedParams(m: FsmMethod, target: FsmMethod, names: string[]) {
		if (!m.typed || !names.length) return;
		const params = new Map<string, Port | Iface>();
		const ports: Port[] = [];
		for (const name of names) {
			const make = m.typed.schema.fields.get(name);
			if (!make) return this.src.fail(m.node, `unknown interface port ${name}`);
			const p = make();
			params.set(name, p);
			ports.push(p);
		}
		for (const [key, value] of target.params) params.set(key, value);
		target.params = params;
		target.ports.unshift(...ports);
	}

	/** Result type of a sub-FSM: known once inlined, else inferred once by a probe. */
	private resultType(m: FsmMethod): Ty | null {
		const known = this.shared.results.get(m.node);
		if (known !== undefined) return known;
		const decls = this.paramText(m);
		const names = [...m.params.keys()];
		const text = [
			"@FsmGroup",
			"export class __Probe {",
			"  @Fsm",
			"  async __probe({",
			...(m.typed ? [] : names.map((n) => `    ${decls.get(n)},`)),
			"  }) {",
			"    while (true) {",
			`      Run: await ${m.group.name}.${m.name}({ ${names.join(", ")} });`,
			"      Stop: await Wait(ALWAYS_0);",
			"    }",
			"  }",
			"}",
			"",
		].join("\n");
		const unit = parseSynthetic(
			new Src(`${m.group.unit.src.file} (probe of ${m.name})`, text),
			m.group.unit,
		);
		const probe = unit.group?.methods[0];
		if (probe) {
			this.typedParams(m, probe, names);
			new BodyCompiler(unit, this.shared).compile(probe);
		}
		return this.shared.results.get(m.node) ?? null;
	}

	/** Write and parse the server of a Caller, then connect its channel ports (§5.4).
	 *  A result nobody reads is dropped: the response becomes a bare token. */
	private serve(cb: CallerBinding) {
		const m = cb.callee;
		if (cb.rsp.msg.k === "data" && !cb.rsp.rx.reads.has("data")) {
			cb.rsp.msg.k = "record";
			cb.rsp.msg.fields = [];
		}
		// Synthetic code needs the actual nominal types, including ones reached
		// through an imported bundle or returned from a nested field.
		const types = new Map<string, NamedType>();
		const typeArg = (t: Ty): string => {
			if (!t.dtype) return String(t.width);
			let name = `__type_${types.size}`;
			while (m.group.unit.types.has(name) || types.has(name)) name += "_";
			types.set(name, t.dtype);
			return name;
		};
		const response = cb.rsp.msg.fields[0];
		const result = response && typeArg(response);
		const decls = this.paramText(m);
		const args = cb.args;
		const conn = [
			...cb.bound,
			...args.map((a) => `${a.name}: arg_${a.name}.val`),
		].join(", ");
		const typedArgs = args.map((a) => ({ name: a.name, type: typeArg(a) }));
		const record = `{ ${typedArgs.map((a) => `${a.name}: ${a.type}`).join(", ")} }`;
		const text = [
			"@FsmGroup",
			"export class __Caller {",
			`  /** Caller server of ${m.name}: one call per request (generated, §5.4). */`,
			"  @Fsm",
			`  async ${cb.inst.module}({`,
			...(cb.bound.length && !m.typed
				? ["    // bound ports", ...cb.bound.map((n) => `    ${decls.get(n)},`)]
				: []),
			"    // call",
			`    req = PopPort(${args.length > 0 ? record : "{}"}),`,
			`    rsp = PushPort(${result ?? "{}"}),`,
			"  }) {",
			...typedArgs.map((a) => `    const arg_${a.name} = Dff(${a.type});`),
			...(result ? [`    const result = Dff(${result});`] : []),
			...(args.length > 0 ? ["    let m;"] : []),
			...(result ? ["    let r;"] : []),
			"    while (true) {",
			...(args.length > 0
				? [
						"      Idle: m = await req.pop();",
						...args.map((a) => `      arg_${a.name}.set(m.${a.name});`),
						"      Load: await Wait(ALWAYS_1);",
					]
				: ["      Idle: await req.pop();"]),
			`      Run: ${result ? "r = " : ""}await ${m.group.name}.${m.name}({ ${conn} });`,
			...(result
				? ["      result.set(r);", "      Done: await rsp.push(result.val);"]
				: ["      Done: await rsp.push();"]),
			"    }",
			"  }",
			"}",
			"",
		].join("\n");
		const unit = parseSynthetic(
			new Src(`${this.unit.src.file} (Caller ${cb.name})`, text),
			m.group.unit,
			types,
		);
		const server = unit.group?.methods[0];
		if (server) {
			this.typedParams(m, server, cb.bound);
			this.servers.push(server);
		}
		for (const [port, c, end] of [
			["req", cb.req, cb.req.rx],
			["rsp", cb.rsp, cb.rsp.tx],
		] as const)
			for (const s of ["vld", "rdy", ...end.msg.fields.map((f) => f.name)])
				cb.inst.conn.push([`${port}_${s}`, `${c.name}_${s}`]);
	}

	/** Inline a call: the callee's states join this module, named <LABEL>_<STATE> (§5). */
	private inline(
		c: Callee,
		call: Expression & { type: "CallExpression" },
		label: (Node & { type: "LabeledStatement" }) | undefined,
		k: CNode,
		to: LetBinding | undefined,
		awaited: boolean,
		/** Under Escape: without a label the callee's states keep their own names. */
		guarded: boolean,
	): CNode {
		const src: Src = this.src;
		const name = this.calleeName(c);
		const node = c.k === "sub" ? c.m.node : c.m;
		if (awaited && !label && !guarded)
			src.fail(
				call,
				`label the call: its states are named <LABEL>_<STATE> (§5)`,
			);
		if (this.stack.includes(node))
			src.fail(call, `recursive sub-FSM call: ${name}`);
		const { scope, checks } = this.bindArgs(c, call);
		let prefix = "";
		if (label) {
			checkSvId(src, label.label, label.label.name, "call label");
			this.label(label.label.name, label.label);
			prefix = upperSnake(label.label.name);
		}
		const ret: Ret = {
			to: k,
			callee: name,
			values: [],
			result: to
				? {
						sv: atom(""),
						width: 0,
						what: `the ${label?.label.name ?? name} call`,
					}
				: undefined,
		};
		const fall: JumpNode = { k: "jump", to: k, node: call };
		const saved = {
			unit: this.unit,
			group: this.group,
			scope: this.scope,
			frames: this.frames,
			labels: this.labels,
			ret: this.ret,
			statePrefix: this.statePrefix,
			svPrefix: this.svPrefix,
			key: this.key,
			sync: this.sync,
		};
		this.key = this.at(call);
		this.unit = c.k === "sub" ? c.m.group.unit : c.x.cls.unit;
		this.group = c.k === "sub" ? c.m.group : undefined;
		this.scope = scope;
		this.frames = [];
		this.labels = new Set();
		this.ret = ret;
		if (prefix) {
			this.statePrefix += `${prefix}_`;
			this.svPrefix += `${prefix.toLowerCase()}_`;
		}
		this.sync = !awaited;
		this.stack.push(node);
		let entry: CNode;
		try {
			entry = this.block(node.body.body, fall);
			for (const f of checks) f();
			const valued = ret.values.find((v) => v.value);
			if (valued) {
				for (const v of ret.values)
					if (!v.value)
						this.src.fail(v.node, `every return of ${name} gives a value`);
				fall.miss = `a path reaches the end of ${name} without return <value>`;
			}
			this.shared.results.set(node, ret.type ?? null);
		} finally {
			Object.assign(this, saved);
			this.stack.pop();
		}
		if (to) {
			if (!ret.result || ret.result.width === 0)
				src.fail(call, `${name} returns no value`);
			to.src = ret.result;
		}
		if (c.k === "sub") this.shared.used.add(node);
		return entry;
	}

	private return(s: Statement & { type: "ReturnStatement" }): CNode {
		const src: Src = this.src;
		const r = this.ret;
		if (!r)
			return src.fail(
				s,
				"a top-level @Fsm never returns (§3.4); end a one-shot flow in a trap state: await Wait(ALWAYS_0)",
			);
		const v = s.argument;
		this.touched = [];
		if (v) {
			const sig = evalSig(this.ecx, v, r.type);
			r.type ??= { width: sig.width, dtype: sig.dtype };
			const res = r.result;
			if (res && res.width === 0) {
				res.sv = sig.sv;
				res.width = sig.width;
				res.dtype = sig.dtype;
			} else if (res && svText(res.sv) !== svText(sig.sv))
				src.fail(
					v,
					`the returns of ${r.callee} give different values (${svText(res.sv)} elsewhere); an inlined call has one result: latch it in a Dff (§5)`,
				);
		}
		r.values.push({ node: s, value: Boolean(v) });
		const needs = this.touched;
		this.touched = [];
		return {
			k: "jump",
			to: r.to,
			node: s,
			produces: v ? r.result : undefined,
			needs,
		};
	}

	/** `x.m(a)` in an expression: an interface method whose body is `return <expr>` (§2.6). */
	private macro(
		node: Expression & { type: "CallExpression" },
	): Sig | undefined {
		const c = this.callee(node);
		if (!c) return undefined;
		const name = this.calleeName(c);
		if (c.k === "sub" || c.m.async)
			return this.src.fail(
				node,
				c.k === "sub" && c.m.sync
					? `${name} is a sync method: call it as a statement, not as a value (§5)`
					: `${name} is async: a call is a state, write it as a statement with await (§5)`,
			);
		const [only, extra] = c.m.body.body;
		if (only?.type !== "ReturnStatement" || !only.argument || extra)
			return this.src.fail(
				node,
				`${name} is used as a value: its body must be one return <expr> (§2.6)`,
			);
		const { scope, checks } = this.bindArgs(c, node);
		const saved = { unit: this.unit, group: this.group, scope: this.scope };
		this.unit = c.x.cls.unit;
		this.group = undefined;
		this.scope = scope;
		try {
			const sig = evalSig(this.ecx, only.argument);
			for (const f of checks) f();
			return sig;
		} finally {
			Object.assign(this, saved);
		}
	}
}
