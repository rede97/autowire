// Compile-time header for the autowire FSM DSL (docs/state/async-fsm.md).
// The compiler reads .mjs and .ts syntax without running or type-checking it.
// Numeric signals support ordinary bitwise expressions in editors; the DSL
// compiler checks widths, directions and hardware operator semantics (§2.1).

export type Signal<Bit extends string = string> = number & {
	/** Bit select: bits(i) or bits(hi, lo) (§2.1). */
	bits(hi: number, lo?: number): Signal;
	bits(field: Bit): Signal;
	/** Override named bits, preserving the rest of the vector. */
	with(values: Partial<Record<Bit, 0 | 1>>): Signal<Bit>;
	/** Clear the selected named bits. */
	without(mask: Partial<Record<Bit, 1>>): Signal<Bit>;
};

export interface OutputPort<V = Message> {
	/** Output `v` (1 when omitted, 1-bit only) on the move that runs this segment; 0 otherwise (§6.1). */
	pulse(v?: V): void;
}

export interface DffReg<T = Signal, V = Message> {
	/** Write `v` on the move that runs this segment (§6.5). */
	set(v: V): void;
	readonly val: T;
}

type Scalar = number | boolean;
/** A signal, a packed value, or the fields of a record channel. */
export type Message = Scalar | { [name: string]: Message };

/** Sending end of a channel: vld / rdy / data or named fields (§6.2). */
export interface PushEnd<V = Message> {
	/** State: hold vld and `v` until rdy; `push()` on a `{}` token channel. */
	push(v?: V): Promise<void>;
}

/** Receiving end of a channel (§6.2). */
export interface PopEnd<T = unknown> {
	/** State: hold rdy until vld; the data (or `r.<field>`) is valid in the segment that follows. */
	pop(): Promise<T>;
}

/** A channel inside an @Fsm: one end for this module, the other for an Instance (§5.3). */
export interface ChanPair<T> extends PushEnd, PopEnd<T> {
	readonly tx: PushEnd;
	readonly rx: PopEnd<T>;
}

/** `Caller(this.sub, { bound })`: a shared server running a sub-FSM (§5.4). */
export interface CallerPort {
	/** Two states, L_REQ then L_RSP: send the unbound Inputs, wait for the result. */
	call(args?: Record<string, Message>): Promise<Signal>;
}

/** Width `N`, @SvEnum or @SvStruct. */
export type Width = number | (abstract new (...args: never[]) => unknown);
export type Shape = Width | Record<string, Width>;

// Value declarations and nested struct initializers use constructors; port
// interfaces use the instance type. @SvEnum has only static members.
type Layout<T> = T extends abstract new (
	...args: never[]
) => infer F
	? Layout<F>
	: T extends number
		? number
		: keyof T extends never
			? number
			: T;
type ReadFields<F> = { readonly [K in keyof F]: SignalOf<F[K]> };
type WriteFields<F> = { [K in keyof F]: ValueOf<F[K]> };
type Packed<F> = ReadFields<F> & {
	with(changes: Partial<WriteFields<F>>): Packed<F>;
} & Signal;
type SignalOf<T, Options = unknown> =
	Layout<T> extends number
		? Signal<Options extends { fields: infer F } ? keyof F & string : string>
		: Packed<Layout<T>>;
type ValueOf<T> = Layout<T> extends number ? Scalar : WriteFields<Layout<T>>;

type InputOptions = { fields: Record<string, number> };
type DffOptions = Partial<InputOptions> & {
	reset?: number;
	external?: boolean;
};
type PortType = number | object;

/** Named interface ports use the same names as the parameter-default functions. */
export type Input<
	T extends PortType,
	Options extends InputOptions = InputOptions,
> = SignalOf<T, Options>;
export type Output<T extends PortType> = OutputPort<ValueOf<T>>;
export type Dff<
	T extends PortType,
	Options extends DffOptions = DffOptions,
> = DffReg<SignalOf<T, Options>, ValueOf<T>>;

/** Inline records have separate channel wires; class instances are packed. */
type Payload<T> =
	T extends Record<string, unknown> ? ReadFields<T> : SignalOf<T>;
export type PushPort<T extends PortType> = PushEnd<
	T extends Record<string, unknown> ? WriteFields<T> : ValueOf<T>
>;
export type PopPort<T extends PortType> = PopEnd<Payload<T>>;

export interface FsmOptions {
	statePrefix?: string;
	stateEncoding?: "binary" | "onehot";
	exportState?: boolean;
	/** Output port action_o: the action struct, every enter_<S> included. */
	exportAction?: boolean;
	/** Also emit a wrapper module (true: <name>_wrap) with logic ports for enums and packed structs. */
	wrap?: boolean | string;
	/** State enum type name; default <module>_state_e. */
	stateType?: string;
	/** Type package (this file or an imported one) for state and action; default <module>_pkg. */
	pkg?: string;
	stateValues?: Record<string, number>;
}

export interface FsmGroupOptions {
	/** Output file stem in plugins_dir/fsm/; default the class name. */
	file?: string;
}

export declare function FsmGroup(
	options: FsmGroupOptions,
): <T>(cls: T, ctx?: unknown) => T;
export declare function FsmGroup<T>(cls: T, ctx?: unknown): T;
export declare function FsmPort<T>(cls: T, ctx?: unknown): T;
export declare function Fsm(
	options: FsmOptions,
): <T>(method: T, ctx?: unknown) => T;
export declare function Fsm<T>(method: T, ctx?: unknown): T;
/** Group flat ports as `<handle>_<field>`; reusable as a parameter default. */
export declare function Bundle<
	T extends Record<string, Signal | OutputPort | DffReg | PushEnd | PopEnd>,
>(ports: T): T;
export declare const Input: <
	T extends Width,
	Options extends InputOptions = InputOptions,
>(
	width: T,
	options?: Options,
) => Input<T, Options>;
export declare const Output: <T extends Width>(width: T) => Output<T>;
export declare function Const(width: number, value: number): Signal;
/** A continuous combinational signal; inferred width and type, no storage (§2.4). */
export declare function Wire<T extends Scalar>(
	expr: T,
): T extends Signal ? T : Signal;
/** Hold one state until the one-bit condition is true (§3.1). */
export declare function Wait(condition: Scalar): Promise<void>;
/** `Select(sel, { KEY: v, ... }, dflt)`: one `case (sel)`; keys are members of sel's
 *  enum, or integer literals for a plain selector. `Select(1, { cond: v, ... }, dflt)`
 *  (or `ALWAYS_1`) is a priority `if / else if / else` over 1-bit condition names (§2.1). */
export declare function Select(
	sel: Signal | 1,
	arms: Record<string | number, Scalar>,
	dflt: Scalar,
): Signal;
export declare const Dff: <
	T extends Width,
	Options extends DffOptions = DffOptions,
>(
	width: T,
	options?: Options,
) => Dff<T, Options>;
export declare const PushPort: <T extends Shape>(shape: T) => PushPort<T>;
export declare const PopPort: <T extends Shape>(shape: T) => PopPort<T>;
export declare function Chan<T extends Shape>(shape: T): ChanPair<Payload<T>>;
/** An independent process: `Instance(this.fsm, { port: signal | channel end, ... })` (§5.3). */
export declare function Instance(target: unknown, ports: object): void;
/** A sub-FSM as a shared server: bound ports are wired once, the rest are call arguments (§5.4). */
export declare function Caller(target: unknown, bound?: object): CallerPort;
export declare const ALWAYS_0: Signal;
export declare const ALWAYS_1: Signal;
export declare function SvPackage<
	T extends Record<string, (...args: Message[]) => Signal>,
>(name: string, fns: T): T;
export declare function SvFunction<T extends Width>(sig: {
	args: Record<string, Width>;
	ret: T;
}): (...args: Message[]) => SignalOf<T>;
/** `[r =] await Escape(c, task)`: while `c` holds, every state of `task` leaves to the
 *  statement after the call, before its own condition; `if (c) { ... }` there is the
 *  handler. `task` is a wait / push / pop, a sub-FSM call or another Escape, written
 *  without await. `c` is one named 1-bit signal or its negation and names the border
 *  `action.border.<c>` and the gate wire `esc_<c>`; name a compound condition first:
 *  `const abort = Wire(a | b);` (§3.7). */
export declare function Escape<T>(
	cond: Signal | boolean,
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
/** Instance fields in declaration order become a packed SystemVerilog typedef (§2.10). */
export declare function SvStruct(options: {
	pkg: string;
	name?: string;
}): <T>(cls: T, ctx?: unknown) => T;
