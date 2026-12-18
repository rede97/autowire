// Builtins of the autowire fsm DSL (docs/state/async-fsm.md). The compiler
// reads the .mjs source and never runs it; these no-ops only keep an
// accidental run (Bun turns decorators into real calls) from crashing.

function signal() {
	const c = {
		bits: () => signal(),
		with: () => signal(),
		without: () => signal(),
		pulse() {},
		set() {},
		push: async () => {},
		pop: async () => c,
	};
	c.val = c;
	c.tx = c;
	c.rx = c;
	return c;
}

/** `@FsmGroup` or `@FsmGroup({ file })`. */
export function FsmGroup(target) {
	return typeof target === "function" ? target : (c) => c;
}

export function FsmPort(cls) {
	return cls;
}

/** `@Fsm` or `@Fsm({ ... })`. */
export function Fsm(target) {
	return typeof target === "function" ? target : (m) => m;
}

export function Bundle(ports) {
	return ports;
}

export const Input = signal;
export const Output = signal;
export const Const = signal;
export const Wire = signal;
export async function Wait() {}
export const Select = signal;
export const Dff = signal;
export const PushPort = signal;
export const PopPort = signal;
export const Chan = signal;
export const ALWAYS_0 = signal();
export const ALWAYS_1 = signal();

export function Instance() {}

export function Caller() {
	return { call: async () => signal() };
}

export function SvPackage() {
	return new Proxy({}, { get: () => signal });
}

export function SvFunction() {
	return {};
}

/** `await Escape(c, task)`: the task's value passes through. */
export function Escape(_cond, task) {
	return task;
}

/** `@SvEnum({ pkg, name, width, prefix })` on a class of static members. */
export function SvEnum() {
	return (cls) => cls;
}

/** `@SvStruct({ pkg, name })` on a class of ordered packed fields. */
export function SvStruct() {
	return (cls) => cls;
}
