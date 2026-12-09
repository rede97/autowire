// Expand each state's exit paths into a decision tree (§3.2, §3.6), tint each
// writable target under each distinct (from -> to) transition, and cover each
// target's rows with normalized action.{enter, leave, move, border} references.

import type { Node } from "@babel/types";
import { type Body, unread } from "./cfg.ts";
import { svText, unNot } from "./expr.ts";
import type {
	Action,
	BorderDef,
	CNode,
	DffReg,
	DriveRef,
	Edge,
	EscapeExit,
	Exit,
	Fsm,
	FsmMethod,
	LetSource,
	MoveEdge,
	OutputPort,
	Port,
	State,
	Sv,
	TargetRow,
	TintTree,
	Tree,
} from "./model.ts";
import type { Src } from "./source.ts";

const target = (a: Action) => (a.k === "pulse" ? a.port : a.dff);

/** Conditions with a known value on a path, by the text of the tested expression. A
 *  segment runs in one cycle, so a condition tested twice has one value: the escape
 *  that left the state holds, the escapes before it and (on the normal exit) all of
 *  them do not, the state's own leave condition holds. */
type Known = ReadonlyMap<string, boolean>;

function knowing(known: Known, cond: Sv, value: boolean): Known {
	const { e, neg } = unNot(cond);
	return new Map([...known, [svText(e), value !== neg]]);
}

/** `live`: let values produced earlier in this segment (a pop state, an inlined return). */
function expand(
	src: Src,
	method: Node,
	n: CNode,
	from: State,
	acts: Action[],
	path: Set<CNode>,
	last: Node | undefined,
	edges: Edge[],
	live: ReadonlySet<LetSource>,
	known: Known,
	escaped: boolean,
): Tree {
	if (n.k === "wait") {
		const edge: Edge = { from, to: n.state, acts };
		edges.push(edge);
		return { k: "leaf", edge };
	}
	if (n.k === "end")
		return src.fail(
			last ?? method,
			"this path reaches the end of the method; a top-level @Fsm runs forever (§3.4): end a one-shot flow in a trap state, await ALWAYS_0.wait(1)",
		);
	const at = n.k === "act" ? n.act.node : n.node;
	if (path.has(n))
		src.fail(
			at,
			"this loop can repeat without passing an await: a combinational loop (§3.6)",
		);
	path.add(n);
	const needs = n.k === "jump" ? (n.needs ?? []) : n.needs;
	for (const s of needs)
		if (!live.has(s))
			src.fail(
				at,
				escaped
					? `an escape leaves ${from.name} without the value of ${s.what}: read it where the Escape condition is tested false, if (c) { ... } else { ... } (§3.7)`
					: `this reads the value of ${s.what} outside the segment that follows it; latch it with Dff.set(r) (§2.4)`,
			);
	if (n.k === "jump" && n.miss) src.fail(n.node, n.miss);
	let t: Tree;
	if (n.k === "act") {
		const dup = acts.find((a) => target(a) === target(n.act));
		if (dup)
			src.fail(
				n.act.node,
				`${target(n.act).name} is written twice in one segment (§6.1)`,
			);
		t = expand(
			src,
			method,
			n.next,
			from,
			[...acts, n.act],
			path,
			last,
			edges,
			live,
			known,
			escaped,
		);
	} else if (n.k === "br") {
		const { e, neg } = unNot(n.cond);
		const value = known.get(svText(e));
		const go = (to: CNode, k: Known) =>
			expand(src, method, to, from, acts, path, last, edges, live, k, escaped);
		t =
			value !== undefined
				? go(value !== neg ? n.yes : n.no, known)
				: {
						k: "if",
						cond: n.cond,
						yes: go(n.yes, knowing(known, n.cond, true)),
						no: go(n.no, knowing(known, n.cond, false)),
					};
	} else {
		const next = n.produces ? new Set([...live, n.produces]) : live;
		t = expand(
			src,
			method,
			n.to,
			from,
			acts,
			path,
			n.node,
			edges,
			next,
			known,
			escaped,
		);
	}
	path.delete(n);
	return t;
}

type TintResult = TintTree | { k: "unreachable" };

function tintKey(t: TintTree): string {
	if (t.k === "none") return "N";
	if (t.k === "write") return `W(${svText(t.value)})`;
	return `I(${svText(t.cond)}?${tintKey(t.yes)}:${tintKey(t.no)})`;
}

/** `sig == CONST`: CONST is a sized literal or an enum member, compared by value. */
function eqConst(e: Sv): { lhs: string; val: bigint } | null {
	if (e.k !== "bin" || e.op !== "==") return null;
	const value = (x: Sv) => (x.k === "atom" ? x.value : undefined);
	const l = value(e.l);
	const r = value(e.r);
	if (r !== undefined && l === undefined) return { lhs: svText(e.l), val: r };
	if (l !== undefined && r === undefined) return { lhs: svText(e.r), val: l };
	return null;
}

/** True when every non-`none` path in `t` is guarded by `lhs == V` with `V != val`.
 *  Then `if (lhs == val) none else t` is 4-state identical to `t`. */
function guardedByOtherConst(t: TintTree, lhs: string, val: bigint): boolean {
	if (t.k === "none") return true;
	if (t.k === "write") return false;
	const eq = eqConst(t.cond);
	if (eq && eq.lhs === lhs && eq.val !== val) {
		return guardedByOtherConst(t.no, lhs, val);
	}
	return (
		guardedByOtherConst(t.yes, lhs, val) && guardedByOtherConst(t.no, lhs, val)
	);
}

/** Simplify a TintTree while preserving exact 4-state X/Z if/else semantics. */
function simplifyTint(t: TintTree): TintTree {
	if (t.k !== "if") return t;
	const yes = simplifyTint(t.yes);
	const no = simplifyTint(t.no);
	if (tintKey(yes) === tintKey(no)) return yes;
	if (yes.k === "none") {
		const eq = eqConst(t.cond);
		if (eq && guardedByOtherConst(no, eq.lhs, eq.val)) return no;
	}
	return { k: "if", cond: t.cond, yes, no };
}

/** Project one state's decision tree onto (tgt, to): branches that cannot reach `to`
 *  are pruned as unreachable, so outer await conditions disappear automatically. */
function tintTree(
	t: Tree,
	tgt: OutputPort | DffReg,
	to: State,
	keepZero: boolean,
): TintResult {
	if (t.k === "leaf") {
		if (t.edge.to !== to) return { k: "unreachable" };
		const a = t.edge.acts.find((x) => target(x) === tgt);
		if (!a) return { k: "none" };
		if (!keepZero && a.value.value === 0n) return { k: "none" };
		return { k: "write", value: a.value.sv, text: a.text };
	}
	const y = tintTree(t.yes, tgt, to, keepZero);
	const n = tintTree(t.no, tgt, to, keepZero);
	if (y.k === "unreachable") return n;
	if (n.k === "unreachable") return y;
	if (tintKey(y) === tintKey(n)) return y;
	return simplifyTint({ k: "if", cond: t.cond, yes: y, no: n });
}

/** Project a state's full exit (escapes in priority order, then normal exit) onto (tgt, to). */
function tintExit(
	exit: Exit,
	tgt: OutputPort | DffReg,
	to: State,
	keepZero: boolean,
): TintResult {
	let res: TintResult = exit.tree
		? tintTree(exit.tree, tgt, to, keepZero)
		: { k: "unreachable" };
	// Escape conditions have higher priority than the normal exit; wrap from innermost out.
	for (let i = exit.escapes.length - 1; i >= 0; i--) {
		const e = exit.escapes[i] as Exit["escapes"][number];
		const ey = tintTree(e.tree, tgt, to, keepZero);
		if (ey.k === "unreachable") continue;
		if (res.k === "unreachable") {
			res = ey;
			continue;
		}
		if (tintKey(ey) === tintKey(res)) continue;
		res = simplifyTint({ k: "if", cond: e.cond, yes: ey, no: res });
	}
	return res;
}

const subset = (a: Set<string>, b: Set<string>) =>
	[...a].every((x) => b.has(x));
const pairKey = (from: State, to: State) => `${from.index}:${to.index}`;
const moveName = (from: State, to: State) =>
	from === to ? `keep_${from.name}` : `${from.name}_to_${to.name}`;

export function lower(src: Src, m: FsmMethod, body: Body): Fsm {
	const { states, actions } = body;
	// Entry: the first await of the while (true) body, reached without actions or branches.
	let n: CNode = body.head;
	const seen = new Set<CNode>();
	while (n.k === "jump") {
		if (seen.has(n))
			src.fail(body.head.node, "the while (true) body has no await");
		seen.add(n);
		n = n.to;
	}
	if (n.k === "act")
		src.fail(
			n.act.node,
			"no action before the first await of while (true): reset enters without a move cycle (§3.4)",
		);
	if (n.k === "br")
		src.fail(
			n.node,
			"no branch or loop before the first await of while (true) (§3.4, §3.6)",
		);
	if (n.k !== "wait")
		return src.fail(body.head.node, "the while (true) body has no await");
	const entry = n.state;

	const exits = new Map<State, Exit>();
	const edges: Edge[] = [];
	const queue = [entry];
	const reached = new Set([entry]);
	while (queue.length > 0) {
		const s = queue.shift() as State;
		const before = edges.length;
		// An escape leaves without the handshake: no let value of S is live (§3.7).
		let known: Known = new Map();
		const escapes = s.escapes.map((e) => {
			const tree = expand(
				src,
				m.node,
				e.to,
				s,
				[],
				new Set(),
				e.node,
				edges,
				new Set(),
				knowing(known, e.cond, true),
				true,
			);
			known = knowing(known, e.cond, false);
			return { cond: e.cond, exit: e, tree };
		});
		if (typeof s.cond !== "boolean") known = knowing(known, s.cond, true);
		const tree =
			s.cond === false
				? null
				: expand(
						src,
						m.node,
						s.next,
						s,
						[],
						new Set(),
						undefined,
						edges,
						new Set(s.produces ? [s.produces] : []),
						known,
						false,
					);
		exits.set(s, { escapes, tree });
		for (const e of edges.slice(before))
			if (!reached.has(e.to)) {
				reached.add(e.to);
				queue.push(e.to);
			}
	}
	for (const s of states)
		if (!reached.has(s))
			src.fail(s.node, `state ${s.label || s.name} is unreachable`);

	// Every authored action must execute on at least one reachable edge.
	const executed = new Set<Action>();
	for (const e of edges) for (const a of e.acts) executed.add(a);
	for (const a of actions)
		if (!executed.has(a)) src.fail(a.node, "this action never runs");

	// Distinct (from, to) transition pairs present in the CFG.
	const allPairs = new Map<string, { from: State; to: State }>();
	const intoPairs = new Map<State, Set<string>>(
		states.map((s) => [s, new Set()]),
	);
	const outPairs = new Map<State, Set<string>>(
		states.map((s) => [s, new Set()]),
	);
	for (const e of edges) {
		const k = pairKey(e.from, e.to);
		if (!allPairs.has(k)) allPairs.set(k, { from: e.from, to: e.to });
		intoPairs.get(e.to)?.add(k);
		outPairs.get(e.from)?.add(k);
	}

	// Region-level border candidates. Per Escape call: every pair it leaves by, and
	// its pairs into one state when it reaches several. Per state: the pairs every
	// escape enters it by, when two or more escapes do (one landing point in the source).
	interface BorderCand {
		key: string;
		baseName: string;
		pairs: Set<string>;
	}
	const byEscape = new Map<
		EscapeExit,
		{ name: string; byTo: Map<State, Set<string>>; all: Set<string> }
	>();
	const collectLeaves = (t: Tree, out: Set<State>) => {
		if (t.k === "leaf") out.add(t.edge.to);
		else {
			collectLeaves(t.yes, out);
			collectLeaves(t.no, out);
		}
	};
	for (const s of states) {
		const exit = exits.get(s);
		if (!exit) continue;
		for (const e of exit.escapes) {
			let rec = byEscape.get(e.exit);
			if (!rec) {
				rec = { name: e.exit.name, byTo: new Map(), all: new Set() };
				byEscape.set(e.exit, rec);
			}
			const tos = new Set<State>();
			collectLeaves(e.tree, tos);
			for (const to of tos) {
				const pk = pairKey(s, to);
				rec.all.add(pk);
				let set = rec.byTo.get(to);
				if (!set) {
					set = new Set();
					rec.byTo.set(to, set);
				}
				set.add(pk);
			}
		}
	}
	const borderCands: BorderCand[] = [];
	// One candidate per distinct set of pairs: the first name wins.
	const addCand = (baseName: string, pairs: Set<string>) => {
		if (pairs.size < 2) return;
		const key = [...pairs].sort().join(",");
		if (!borderCands.some((c) => c.key === key))
			borderCands.push({ key, baseName, pairs });
	};
	const into = new Map<State, { pairs: Set<string>; escapes: number }>();
	for (const rec of byEscape.values()) {
		addCand(rec.name, rec.all);
		for (const [to, set] of rec.byTo) {
			if (rec.byTo.size > 1) addCand(`${rec.name}_to_${to.name}`, set);
			const u = into.get(to) ?? { pairs: new Set<string>(), escapes: 0 };
			for (const pk of set) u.pairs.add(pk);
			u.escapes++;
			into.set(to, u);
		}
	}
	for (const [to, u] of into)
		if (u.escapes >= 2) addCand(`esc_to_${to.name}`, u.pairs);
	// Larger region covers first.
	borderCands.sort((a, b) => b.pairs.size - a.pairs.size);

	const borderMap = new Map<string, BorderDef>();
	const takenBorderNames = new Set<string>();
	const getBorder = (cand: BorderCand): BorderDef => {
		let b = borderMap.get(cand.key);
		if (!b) {
			let name = cand.baseName;
			for (let i = 1; takenBorderNames.has(name); i++)
				name = `${cand.baseName}_${i}`;
			takenBorderNames.add(name);
			const pairs = [...cand.pairs]
				.map((pk) => allPairs.get(pk) as { from: State; to: State })
				.sort((x, y) => x.from.index - y.from.index || x.to.index - y.to.index);
			const sources = [...new Set(pairs.map((p) => p.from))].sort(
				(x, y) => x.index - y.index,
			);
			const targets = [...new Set(pairs.map((p) => p.to))].sort(
				(x, y) => x.index - y.index,
			);
			b = { name, sources, targets, pairs };
			borderMap.set(cand.key, b);
		}
		return b;
	};

	const plans = new Map<OutputPort | DffReg, TargetRow[]>();
	const moveMap = new Map<string, MoveEdge>();
	const getMove = (from: State, to: State): MoveEdge => {
		const name = moveName(from, to);
		let mv = moveMap.get(name);
		if (!mv) {
			mv = { name, from, to };
			moveMap.set(name, mv);
		}
		return mv;
	};

	const targets: (OutputPort | DffReg)[] = [];
	for (const p of [...m.ports, ...body.privateDffs]) {
		if (p.k === "output" && !p.byInst) targets.push(p);
		else if (p.k === "dff") targets.push(p);
	}

	for (const tgt of targets) {
		const keepZero = tgt.k === "dff";
		const byTint = new Map<string, { tint: TintTree; pairs: Set<string> }>();
		for (const s of states) {
			const exit = exits.get(s);
			if (!exit) continue;
			for (const pk of outPairs.get(s) ?? []) {
				const { to } = allPairs.get(pk) as { from: State; to: State };
				const res = tintExit(exit, tgt, to, keepZero);
				if (res.k === "unreachable" || res.k === "none") continue;
				const tk = tintKey(res);
				let grp = byTint.get(tk);
				if (!grp) {
					grp = { tint: res, pairs: new Set() };
					byTint.set(tk, grp);
				}
				grp.pairs.add(pk);
			}
		}

		const rows: TargetRow[] = [];
		for (const { tint, pairs } of byTint.values()) {
			const rest = new Set(pairs);
			const drives: DriveRef[] = [];
			// Exact single enter or leave first.
			const exactEnter = states.find((s) => {
				const set = intoPairs.get(s) as Set<string>;
				return set.size === rest.size && subset(set, rest);
			});
			if (exactEnter) {
				drives.push({ k: "enter", state: exactEnter });
				rest.clear();
			} else {
				const exactLeave = states.find((s) => {
					const set = outPairs.get(s) as Set<string>;
					return set.size === rest.size && subset(set, rest);
				});
				if (exactLeave) {
					drives.push({ k: "leave", state: exactLeave });
					rest.clear();
				}
			}
			// Greedy cover: whole enter.<S>, whole leave.<S>, region border.<name>, then single move.<A>_to_<B>.
			if (rest.size > 0) {
				for (const s of states) {
					const set = intoPairs.get(s) as Set<string>;
					if (set.size > 0 && subset(set, rest)) {
						drives.push({ k: "enter", state: s });
						for (const pk of set) rest.delete(pk);
					}
				}
				for (const s of states) {
					const set = outPairs.get(s) as Set<string>;
					if (set.size > 0 && subset(set, rest)) {
						drives.push({ k: "leave", state: s });
						for (const pk of set) rest.delete(pk);
					}
				}
				for (const cand of borderCands) {
					if (cand.pairs.size >= 2 && subset(cand.pairs, rest)) {
						drives.push({ k: "border", border: getBorder(cand) });
						for (const pk of cand.pairs) rest.delete(pk);
					}
				}
				for (const pk of [...rest]) {
					const { from, to } = allPairs.get(pk) as { from: State; to: State };
					drives.push({ k: "move", move: getMove(from, to) });
				}
			}
			rows.push({ drives, tint });
		}
		plans.set(tgt, rows);
	}

	const borders: BorderDef[] = [...borderMap.values()];
	checkValues(src, m, states);
	checkUse(src, m.ports, body);
	return {
		name: m.name,
		comment: m.comment,
		options: m.options,
		ports: m.ports,
		privateDffs: body.privateDffs,
		wires: body.wires,
		chans: body.chans,
		insts: body.insts,
		states,
		entry,
		exits,
		plans,
		moves: [...moveMap.values()],
		borders,
	};
}

/** stateValues lists every enum member once, each value fits the enum width (§6.5). */
function checkValues(src: Src, m: FsmMethod, states: State[]) {
	const sv = m.options.stateValues;
	if (!sv) return;
	const bits = Math.max(1, Math.ceil(Math.log2(states.length)));
	const members = new Set(states.map((s) => s.member));
	for (const [name, v] of sv.values) {
		if (!members.has(name))
			src.fail(
				sv.node,
				`stateValues: ${name} is not a state of ${m.name} (members: ${[...members].join(", ")})`,
			);
		if (v >= 1n << BigInt(bits))
			src.fail(
				sv.node,
				`stateValues: ${name} = ${v} does not fit ${bits} bits`,
			);
	}
	const missing = [...members].filter((n) => !sv.values.has(n));
	if (missing.length > 0)
		src.fail(sv.node, `stateValues misses ${missing.join(", ")}`);
	const seen = new Map<bigint, string>();
	for (const [name, v] of sv.values) {
		const other = seen.get(v);
		if (other)
			src.fail(sv.node, `stateValues: ${other} and ${name} are both ${v}`);
		seen.set(v, name);
	}
}

/** Unused ports and names would be -Wall warnings in the SV; reject them at the source. */
function checkUse(src: Src, ports: Port[], body: Body) {
	for (const w of body.wires)
		if (!w.used) src.fail(w.node, `const ${w.name} is never used`);
	for (const p of [...ports, ...body.privateDffs]) {
		if (p.k === "input" && !p.used)
			src.fail(p.node, `input ${p.name} is never read`);
		if (p.k === "output" && p.sites.length === 0 && !p.byInst)
			src.fail(p.node, `output ${p.name} is never pulsed`);
		if (p.k === "output" && p.sites.length > 0 && p.byInst)
			src.fail(
				p.node,
				`output ${p.name} is driven by both pulse() and ${p.byInst.name}`,
			);
		if (p.k === "dff" && p.sites.length === 0)
			src.fail(p.node, `Dff ${p.name} is never set`);
		if (p.k === "dff" && p.place === "body" && !p.read)
			src.fail(p.node, `Dff ${p.name} is never read (.val)`);
		if ((p.k === "push" || p.k === "pop") && p.sites.length === 0 && !p.byInst)
			src.fail(
				p.node,
				`${p.name} is never ${p.k === "push" ? "pushed" : "popped"}`,
			);
		if (p.k === "pop" && p.sites.length > 0 && unread(p).length > 0)
			src.fail(
				p.node,
				`the data popped from ${p.name} is never read (${unread(p).join(", ")})`,
			);
	}
}
