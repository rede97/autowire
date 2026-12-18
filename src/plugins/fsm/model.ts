// Data model shared by the fsm compiler passes (front end → CFG → emit).

import type { ClassMethod, Node } from "@babel/types";
import type { Src } from "./source.ts";

/** SV expression tree. Printing adds parentheses (see svText). */
export type Sv =
	/** `value`: set when the text is a constant (a sized literal, an enum member). */
	| { k: "atom"; text: string; value?: bigint }
	| { k: "un"; op: "!" | "~"; arg: Sv }
	| { k: "bin"; op: string; l: Sv; r: Sv }
	| { k: "tern"; c: Sv; a: Sv; b: Sv }
	/** User SV function call `pkg::fn(args)` (§2.3). */
	| { k: "call"; fn: string; args: Sv[] }
	| { k: "member"; base: Sv; field: string }
	| { k: "bits"; base: Sv; hi: number; lo?: number }
	/** Packed fields in typedef order, not the order of a DSL literal. */
	| { k: "pack"; dtype: StructType; values: Sv[] }
	/** `Select(sel, { KEY: v, ... }, dflt)`: a `case (sel)` (§2.1); inline it reads as a ?: chain. */
	| { k: "sel"; sel: Sv; arms: { key: Sv; v: Sv }[]; dflt: Sv }
	/** `Select(1, { cond: v, ... }, dflt)`: priority `if / else if / else` (X/Z falls through). */
	| { k: "prio"; arms: { c: Sv; v: Sv }[]; dflt: Sv };

/** Source position path: code inlined from a sub-FSM sorts at its call site. */
export type Key = number[];

/** A typed signal value. `value` is set when the signal is a compile-time constant. */
export interface Sig extends Ty {
	sv: Sv;
	fields?: Map<string, number>;
	value?: bigint;
	/** bits() may select from named signals. A user call already has a shared wire. */
	named?: boolean | "call";
}

/** Hardware layout shared by ports, register values, expressions and messages.
 *  With no dtype this is a plain logic vector; named types compare by identity. */
export interface Ty {
	width: number;
	dtype?: NamedType;
}

interface TypeDeclaration {
	cls: string;
	name: string;
	pkg: string;
	width: number;
	comment: string[];
	node: Node;
	src: Src;
	/** Absolute path of the declaring file, whose output holds the package. */
	abs: string;
}

export type NamedType = EnumType | StructType;

export interface EnumType extends TypeDeclaration {
	kind: "enum";
	/** One-hot declarations export indices, but their values are plain vectors. */
	onehot: boolean;
	members: Map<string, { sv: string; value: bigint }>;
}

export interface StructType extends TypeDeclaration {
	kind: "struct";
	/** SV packed order: the first field occupies the most significant bits. */
	fields: Map<string, Ty>;
}

export interface InputPort extends Ty {
	k: "input";
	name: string;
	fields?: Map<string, number>;
	node: Node;
	used: boolean;
	/** `// title` comment lines above the port: group header in the SV port list. */
	group?: string[];
}

export interface OutputPort extends Ty {
	k: "output";
	name: string;
	node: Node;
	sites: Action[];
	group?: string[];
	/** Driven by an instance port instead of this module's actions (§5.3). */
	byInst?: Inst;
}

export interface DffReg extends Ty {
	k: "dff";
	name: string;
	fields?: Map<string, number>;
	reset: bigint;
	/** port: ff_<name> block drives the output port; external: _set/_next/_val
	 *  ports; body: private ff_<name> block on a <name>_val signal. */
	place: "port" | "external" | "body";
	node: Node;
	sites: Action[];
	read: boolean;
	group?: string[];
}

/** A field of a channel message: SV wire <port>_<name>. */
export interface MsgField extends Ty {
	name: string;
}

/** What a channel carries (§6.2): one N-bit `data`, or a record of named fields
 *  (`PushPort({ addr: 8, we: 1 })`; `{}` is a bare token). */
export interface MsgShape {
	k: "data" | "record";
	fields: MsgField[];
}

/** One end of a handshake channel: <name>_vld / _rdy / _<field> (§6.2).
 *  push sends (vld and data out), pop receives (rdy out). */
export interface HsPort {
	k: "push" | "pop";
	name: string;
	msg: MsgShape;
	/** port: a module port (PushPort / PopPort); chan: one end of a Chan. */
	place: "port" | "chan";
	node: Node;
	/** This module's push / pop states on it, source order. */
	sites: HsSite[];
	/** Owned by an instance instead of this module's states (§5.3). */
	byInst?: Inst;
	/** pop: the fields some popped value reads. */
	reads: Set<string>;
	group?: string[];
}

/** `[S:] await x.push(v)` / `[S:] [r =] await x.pop()`: a state held until the handshake. */
export interface HsSite {
	port: HsPort;
	state: State;
	/** push data while waiting in the state, one per message field. */
	values: Sig[];
	text: string;
	key: Key;
}

/** `const c = Chan(N | { ... })` in an @Fsm method: wires between this module and its instances. */
export interface Chan {
	k: "chan";
	name: string;
	msg: MsgShape;
	node: Node;
	/** Push end (into the channel) and pop end (out of it). */
	tx: HsPort;
	rx: HsPort;
}

/** `const reg = Caller(this.sub, { bound ports })`: a generated server process
 *  running the sub-FSM, called through `L: r = await reg.call({ args })` (§5.4). */
export interface CallerBinding {
	k: "caller";
	name: string;
	callee: FsmMethod;
	/** Call arguments: the callee's unbound Inputs, in its port order. */
	args: MsgField[];
	req: Chan;
	rsp: Chan;
	inst: Inst;
	/** Callee parameters bound once in Caller(...), in callee order. */
	bound: string[];
	node: Node;
}

/** One @FsmPort or Bundle parameter; each use owns fresh <name>_<field> ports. */
export interface Iface {
	k: "iface";
	name: string;
	cls: IfaceClass;
	args: bigint[];
	fields: Map<string, Port>;
	node: Node;
}

/** `const c = Wire(expr)`: logic c; assign c = ...; */
export interface Wire extends Ty {
	name: string;
	sv: Sv;
	node: Node;
	key: Key;
	used: boolean;
}

/** A name bound to a signal: a const, a sub-FSM Input argument, an interface method argument. */
export interface SigBinding {
	k: "sig";
	sig: Sig;
	/** Declaration start offset: earlier references are a TDZ error. */
	start: number;
	wire?: Wire;
	/** Argument of an inlined call: marks the callee parameter as read. */
	use?: { used: boolean };
	/** A bare number passed to an interface method: sized where it is used. */
	lit?: bigint;
}

/** Value assigned to a `let`: valid only in the segment its producer ends (§2.4). */
export interface LetSource extends Ty {
	sv: Sv;
	/** For errors: "the pop in state RSP", "the Scan call". */
	what: string;
	/** pop data: reading it marks the port's fields as used. */
	port?: HsPort;
	/** A record message: read r.<field>, not r. */
	fields?: Map<string, Sig>;
}

/** `let r;` assigned once by `r = await x.pop()` or `r = await this.sub({...})` (§2.4). */
export interface LetBinding {
	k: "let";
	name: string;
	node: Node;
	src?: LetSource;
	read: boolean;
}

export type Binding =
	| {
			k: "ports";
			params: FsmMethod["params"];
			fields: ReadonlyMap<string, Binding>;
	  }
	| InputPort
	| OutputPort
	| DffReg
	| HsPort
	| Chan
	| Iface
	| SigBinding
	| LetBinding
	| CallerBinding;

/** A module port as declared; interfaces are flattened into their fields. */
export type Port = InputPort | OutputPort | DffReg | HsPort;

/** `Instance(target, { port: ... })`: one module instance inside an @Fsm (§5.3). */
export interface Inst {
	/** u_<module> or u_<module>_<n>. */
	name: string;
	module: string;
	node: Node;
	/** SV port of the instance → connected expression, in the target's port order. */
	conn: [string, string | Sv][];
}

export type Action =
	| {
			k: "pulse";
			port: OutputPort;
			value: Sig;
			text: string;
			node: Node;
			key: Key;
	  }
	| {
			k: "set";
			dff: DffReg;
			value: Sig;
			text: string;
			node: Node;
			key: Key;
	  };

export interface State {
	/** UPPER_SNAKE name from the label (or <prefix>S<index>); used in enter_* / leave_*. */
	name: string;
	/** enum member: name with the @Fsm statePrefix. */
	member: string;
	/** Author label as written; "" for an anonymous state. */
	label: string;
	/** Inlined call prefixes (SCAN_), for an anonymous state's name. */
	prefix: string;
	/** Source order index (enum order). */
	index: number;
	node: Node;
	key: Key;
	/** Leave condition; true = leaves on the next cycle, false = trap. */
	cond: Sv | boolean;
	/** Code after the await: walked on every leave. */
	next: CNode;
	/** push / pop state: the handshake held while waiting. */
	hs?: HsSite;
	/** pop state with `r =`: the value its leaving segment may read. */
	produces?: LetSource;
	/** The enclosing `Escape(c, task)` calls, outermost first (§3.7). */
	escapes: EscapeExit[];
}

/** One `Escape(c, task)` that covers a state: while c holds, the state leaves to the
 *  statement after the call (§3.7). One object per call, per inlined copy. */
export interface EscapeExit {
	cond: Sv;
	/** The statement after the Escape call. */
	to: CNode;
	node: Node;
	/** The condition signal's name, `not_<signal>` when negated: names the border
	 *  `action.border.<name>` and the gate wire `esc_<name>` (§3.7). */
	name: string;
}

/** Control-flow graph built from the method body. */
export type CNode = WaitNode | ActNode | BrNode | JumpNode | EndNode;
export interface WaitNode {
	k: "wait";
	state: State;
}
export interface ActNode {
	k: "act";
	act: Action;
	next: CNode;
	/** let values this action reads: valid only in their producer's segment. */
	needs: LetSource[];
}
export interface BrNode {
	k: "br";
	cond: Sv;
	yes: CNode;
	no: CNode;
	node: Node;
	needs: LetSource[];
}
export interface JumpNode {
	k: "jump";
	to: CNode;
	node: Node;
	/** Return of an inlined call: from here on its let value is valid. */
	produces?: LetSource;
	/** A path through here is an error (falling off a sub-FSM that returns a value). */
	miss?: string;
	/** let values a return expression reads. */
	needs?: LetSource[];
}
export interface EndNode {
	k: "end";
}

/** One way out of a state: the leave condition plus one branch path. */
export interface Edge {
	from: State;
	to: State;
	acts: Action[];
}

export type Tree =
	| { k: "leaf"; edge: Edge }
	| { k: "if"; cond: Sv; yes: Tree; no: Tree };

/** One distinct (from, to) state transition used by consumers (`action.move.<name>`). */
export interface MoveEdge {
	/** `keep_<S>` for a self-loop, else `<FROM>_to_<TO>` (without statePrefix). */
	name: string;
	from: State;
	to: State;
}

/** One region-level escape exit (`action.border.<name>`): the source states that leave
 *  an Escape region through one escape, or through any escape into one state. */
export interface BorderDef {
	name: string;
	/** Source states leaving through this escape exit. */
	sources: State[];
	/** Target states reached by this escape exit. */
	targets: State[];
	/** Pairs (from, to) covered by this border. */
	pairs: { from: State; to: State }[];
}

/** Tinted per-target write tree under a single transition (from -> to):
 *  conditions stay as SV if/else at the consumer, preserving 4-state X/Z semantics. */
export type TintTree =
	| { k: "none" }
	| { k: "write"; value: Sv; text: string }
	| { k: "if"; cond: Sv; yes: TintTree; no: TintTree };

/** Normalized action drive reference (`action.enter.*`, `action.leave.*`, `action.move.*`, `action.border.*`). */
export type DriveRef =
	| { k: "enter"; state: State }
	| { k: "leave"; state: State }
	| { k: "move"; move: MoveEdge }
	| { k: "border"; border: BorderDef };

/** One case row of a consumer driver: mutually exclusive drives sharing the same TintTree. */
export interface TargetRow {
	drives: DriveRef[];
	tint: TintTree;
}

/** @Fsm({ statePrefix, stateEncoding, stateValues, exportState }) (§6.5). */
export interface FsmOptions {
	/** Prepended to every enum member: <prefix>_<STATE>. */
	statePrefix?: string;
	/** Omitted: no enum values, the synthesizer picks the encoding. */
	stateEncoding?: "binary" | "onehot";
	/** Enum member → value, every state listed; excludes stateEncoding. */
	stateValues?: { values: Map<string, bigint>; node: Node };
	/** Output ports state_set_o / state_next_o / state_val_o. */
	exportState?: boolean;
	/** Output port action_o (the normalized <module>_action_t struct). */
	exportAction?: boolean;
	/** Module name of a wrapper with named types exposed as logic vectors. */
	wrap?: string;
	/** State enum type name; default <module>_state_e. */
	stateType?: string;
	/** Package for the state enum and the action struct: a type package of this
	 *  file or an imported one; default <module>_pkg in this file. */
	pkg?: { name: string; node: Node };
}

/** How a state leaves: its escapes first (higher priority), then its own condition. */
export interface Exit {
	escapes: { cond: Sv; tree: Tree; exit: EscapeExit }[];
	/** null for a trap state. */
	tree: Tree | null;
}

export interface Fsm {
	name: string;
	comment: string[];
	options: FsmOptions;
	ports: Port[];
	/** Body-declared Dffs, declaration order. */
	privateDffs: DffReg[];
	wires: Wire[];
	chans: Chan[];
	insts: Inst[];
	states: State[];
	entry: State;
	/** Per state: how it leaves. */
	exits: Map<State, Exit>;
	/** Per writable target (Output / Dff): tinted conditional drive rows. */
	plans: Map<OutputPort | DffReg, TargetRow[]>;
	/** Distinct (from, to) transitions consumed via `action.move.<name>`. */
	moves: MoveEdge[];
	/** Region-level escape borders consumed via `action.border.<name>`. */
	borders: BorderDef[];
}

/** One function of a user SV package (§2.3). */
export interface SvFn {
	/** Argument types in declaration order. */
	args: Ty[];
	ret: Ty;
}

/** `const x = SvPackage("name", { ... })`: never generated, only called. */
export interface SvPkg {
	name: string;
	fns: Map<string, SvFn>;
}

/** An uninstantiated field: `this.f = Kind(args)` or `f: Kind(args)`. */
export interface IfaceField {
	kind: string;
	args: Node[];
}

/** An @FsmPort class or a Bundle (fields only, no constructor parameters or methods). */
export interface IfaceClass {
	k: "class" | "bundle";
	name: string;
	unit: Unit;
	params: string[];
	fields: Map<string, IfaceField>;
	methods: Map<string, ClassMethod>;
}

/** TypeScript interface fields construct fresh mutable port state for each method. */
export interface PortSchema {
	k: "schema";
	name: string;
	fields: Map<string, () => Port>;
}

/** An @Fsm method (a module) or an undecorated one (a sub-FSM, inlined at each call). */
export interface FsmMethod {
	node: ClassMethod;
	name: string;
	comment: string[];
	/** Parameter name → its port, or the interface it declares. */
	params: Map<string, Port | Iface>;
	/** A handle is lexical only: `p.go` still declares the flat SV port `go`. */
	typed?: { schema: PortSchema; handle?: string };
	/** Flat module ports in declaration order. */
	ports: Port[];
	options: FsmOptions;
	sub: boolean;
	/** Undecorated method without `async`: actions and branches only, no states;
	 *  called as a statement and inlined into the calling segment (§5). */
	sync: boolean;
	group: Group;
}

export interface Group {
	name: string;
	/** Output file stem: `@FsmGroup({ file })`, default the class name. */
	file: string;
	comment: string[];
	exported: boolean;
	methods: FsmMethod[];
	unit: Unit;
}

/** One parsed FSM source: what its names stand for. */
export interface Unit {
	src: Src;
	abs: string;
	/** Local import name → builtin name. */
	builtins: Map<string, string>;
	/** SV packages by local name (declared here or imported) (§2.3). */
	packages: Map<string, SvPkg>;
	/** @FsmPort classes and Bundle consts by local name. */
	ifaces: Map<string, IfaceClass>;
	schemas: Map<string, PortSchema>;
	/** @SvEnum and @SvStruct declarations, including imported aliases. */
	types: Map<string, NamedType>;
	/** Only declarations owned by this file generate packages here. */
	ownTypes: NamedType[];
	/** @FsmGroup classes by local name, imported ones included. */
	groups: Map<string, Group>;
	/** The file's own @FsmGroup class. */
	group?: Group;
	exports: Map<string, Group | IfaceClass | SvPkg | NamedType | PortSchema>;
}
