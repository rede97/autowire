// Editor completion for the autowire fsm DSL (docs/state/async-fsm.md).
// Source files are .mjs and never type-checked: the compiler gives operators
// on signals their meaning (§2.1), which TypeScript cannot express.

export interface Signal {
	/** Bit select: bits(i) or bits(hi, lo) (§2.1). */
	bits(hi: number, lo?: number): Signal;
	bits(field: string): Signal;
	/** Override named bits, preserving the rest of the vector. */
	with(values: Record<string, 0 | 1>): Signal;
	/** Clear the selected named bits. */
	without(mask: Record<string, 1>): Signal;
}

export interface OutputPort {
	/** Output `v` (1 when omitted, 1-bit only) on the move that runs this segment; 0 otherwise (§6.1). */
	pulse(v?: Signal | number): void;
}

export interface DffReg {
	/** Write `v` on the move that runs this segment (§6.5). */
	set(v: Signal | number): void;
	readonly val: Signal;
}

/** A channel message: one N-bit value, or `{ field: value }` for a record channel. */
export type Message = Signal | number | Record<string, Signal | number>;

/** Sending end of a channel: vld / rdy / data or named fields (§6.2). */
export interface PushEnd {
	/** State: hold vld and `v` until rdy; `push()` on a `{}` token channel. */
	push(v?: Message): Promise<void>;
}

/** Receiving end of a channel (§6.2). */
export interface PopEnd {
	/** State: hold rdy until vld; the data (or `r.<field>`) is valid in the segment that follows. */
	pop(): Promise<Signal & Record<string, Signal>>;
}

/** A channel inside an @Fsm: one end for this module, the other for an Instance (§5.3). */
export interface ChanPair extends PushEnd, PopEnd {
	readonly tx: PushEnd;
	readonly rx: PopEnd;
}

/** `Caller(this.sub, { bound })`: a shared server running a sub-FSM (§5.4). */
export interface CallerPort {
	/** Two states, L_REQ then L_RSP: send the unbound Inputs, wait for the result. */
	call(args?: Record<string, Signal | number>): Promise<Signal>;
}

/** An @SvEnum class used as a port, field or register type (§2.8). */
export type EnumClass = abstract new (...args: never[]) => unknown;

/** Width `N` or an @SvEnum class. */
export type Width = number | EnumClass;

/** `N` (or an @SvEnum class) for one data field, or `{ name: width, ... }` (`{}` is a bare token). */
export type Shape = Width | Record<string, Width>;

export interface FsmOptions {
	statePrefix?: string;
	stateEncoding?: "binary" | "onehot";
	exportState?: boolean;
	/** Output port action_o: the action struct, every enter_<S> included. */
	exportAction?: boolean;
	/** Also emit a wrapper module (true: <name>_wrap) whose enum ports (the state type too) are logic. */
	wrap?: boolean | string;
	/** State enum type name; default <module>_state_e. */
	stateType?: string;
	/** @SvEnum package (this file or an imported one) for the state enum and action struct; default <module>_pkg. */
	pkg?: string;
	stateValues?: Record<string, number>;
}

export interface FsmGroupOptions {
	/** Output file stem in plugins_dir/fsm/; default the class name. */
	file?: string;
}

export declare function FsmGroup<T>(cls: T, ctx?: unknown): T;
export declare function FsmGroup(
	options: FsmGroupOptions,
): <T>(cls: T, ctx?: unknown) => T;
export declare function FsmPort<T>(cls: T, ctx?: unknown): T;
export declare function Fsm<T>(method: T, ctx?: unknown): T;
export declare function Fsm(
	options: FsmOptions,
): <T>(method: T, ctx?: unknown) => T;
/** Group flat ports as `<handle>_<field>`; reusable as a parameter default. */
export declare function Bundle<
	T extends Record<string, Signal | OutputPort | DffReg | PushEnd | PopEnd>,
>(ports: T): T;
export declare function Input(
	width: Width,
	options?: { fields: Record<string, number> },
): Signal;
export declare function Output(width: Width): OutputPort;
export declare function Const(width: number, value: number): Signal;
/** A continuous combinational signal; inferred width and type, no storage (§2.4). */
export declare function Wire(expr: Signal | number | boolean): Signal;
/** Hold one state until the one-bit condition is true (§3.1). */
export declare function Wait(
	condition: Signal | number | boolean,
): Promise<void>;
/** `Select(sel, { KEY: v, ... }, dflt)`: one `case (sel)`; keys are members of sel's
 *  enum, or integer literals for a plain selector. `Select(1, { cond: v, ... }, dflt)`
 *  (or `ALWAYS_1`) is a priority `if / else if / else` over 1-bit condition names (§2.1). */
export declare function Select(
	sel: Signal | 1,
	arms: Record<string | number, Signal | number>,
	dflt: Signal | number,
): Signal;
export declare function Dff(
	width: Width,
	options?: {
		reset?: number | Signal;
		external?: boolean;
		fields?: Record<string, number>;
	},
): DffReg;
export declare function PushPort(shape: Shape): PushEnd;
export declare function PopPort(shape: Shape): PopEnd;
export declare function Chan(shape: Shape): ChanPair;
/** An independent process: `Instance(this.fsm, { port: signal | channel end, ... })` (§5.3). */
export declare function Instance(
	target: unknown,
	ports: Record<string, unknown>,
): void;
/** A sub-FSM as a shared server: bound ports are wired once, the rest are call arguments (§5.4). */
export declare function Caller(
	target: unknown,
	bound?: Record<string, unknown>,
): CallerPort;
export declare const ALWAYS_0: Signal;
export declare const ALWAYS_1: Signal;
export declare function SvPackage(
	name: string,
	fns: Record<string, unknown>,
): Record<string, (...args: Signal[]) => Signal>;
export declare function SvFunction(sig: {
	args: Record<string, number>;
	ret: number;
}): unknown;
/** `[r =] await Escape(c, task)`: while `c` holds, every state of `task` leaves to the
 *  statement after the call, before its own condition; `if (c) { ... }` there is the
 *  handler. `task` is a wait / push / pop, a sub-FSM call or another Escape, written
 *  without await. `c` is one named 1-bit signal or its negation and names the border
 *  `action.border.<c>` and the gate wire `esc_<c>`; name a compound condition first:
 *  `const abort = Wire(a | b);` (§3.7). */
export declare function Escape<T>(
	cond: Signal,
	task: Promise<T> | T,
): Promise<T>;
/** `@SvEnum({ pkg: "my_pkg" }) class Op { static IDLE = 0; static GO = 1; }`: the
 *  members become `my_pkg::OP_IDLE` ... of `typedef enum ... op_e` (§2.8). */
export declare function SvEnum(options: {
	pkg: string;
	/** Members are bit indices; DSL reads return masks, SV localparams hold indices. */
	onehot?: boolean;
	name?: string;
	width?: number;
	prefix?: string;
}): <T>(cls: T, ctx?: unknown) => T;
