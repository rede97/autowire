// Fsm → SystemVerilog (§6.5, §7). One file per @FsmGroup: per state machine a
// package with the state enum, the normalized action struct and its builder, and a
// module with one always_comb (next state and state_move), one always_ff for the
// state register and one per Dff. Every always block is named: comb_<x> / ff_<x>.

import { lit, svText, valName } from "./expr.ts";
import type {
	Action,
	BorderDef,
	DriveRef,
	Fsm,
	HsPort,
	NamedType,
	State,
	Sv,
	TargetRow,
	TintTree,
	Tree,
	Ty,
} from "./model.ts";
import { FsmError } from "./source.ts";

const logic = (w: number) => (w === 1 ? "logic" : `logic [${w - 1}:0]`);

/** Only a typedef in the same package can use an unqualified type name. */
function typeText(t: Ty, pkg?: string): string {
	const d = t.dtype;
	if (!d) return logic(t.width);
	return d.pkg === pkg ? d.name : `${d.pkg}::${d.name}`;
}

const castTo = (t: Ty, expr: string) =>
	t.dtype ? `${typeText(t)}'(${expr})` : expr;

type St =
	| { k: "asg"; lhs: string; rhs: string }
	| { k: "if"; arms: { cond: string | null; body: St[] }[] };

const asg = (lhs: string, rhs: string): St => ({ k: "asg", lhs, rhs });

function printSts(sts: St[], ind: string, out: string[]) {
	let run: { lhs: string; rhs: string }[] = [];
	const flush = () => {
		if (run.length === 0) return;
		const w = Math.max(...run.map((a) => a.lhs.length));
		for (const a of run)
			out.push(...wrapRhs(`${ind}${a.lhs.padEnd(w)} = `, a.rhs));
		run = [];
	};
	for (const s of sts) {
		if (s.k === "asg") {
			run.push(s);
			continue;
		}
		flush();
		s.arms.forEach((a, j) => {
			const pre = `${ind}${j === 0 ? "" : "end else "}`;
			if (a.cond === null) out.push(`${ind}end else begin`);
			else ifHead(`${pre}if (`, a.cond, out);
			printSts(a.body, `${ind}  `, out);
		});
		out.push(`${ind}end`);
	}
	flush();
}

/** The DSL text a statement comes from, as comment lines above it. Several actions
 *  are separated by ` / `; a long list wraps there, each unfinished line ends in `/`. */
function above(c?: string): string[] {
	if (!c) return [];
	const out: string[] = [];
	let line = "";
	for (const part of c.split(" / ")) {
		if (line === "") line = part;
		else if (`  // ${line} / ${part} /`.length < 100)
			line = `${line} / ${part}`;
		else {
			out.push(`  // ${line} /`);
			line = part;
		}
	}
	out.push(`  // ${line}`);
	return out;
}

const ors = (sigs: string[]) => [...new Set(sigs)].join(" | ");
const paren = (s: string) => (/[ ]/.test(s) ? `(${s})` : s);

/** Normalized action reference (§3.6). */
function driveText(d: DriveRef): string {
	if (d.k === "enter") return `action.enter.${d.state.member}`;
	if (d.k === "leave") return `action.leave.${d.state.member}`;
	if (d.k === "border") return `action.border.${d.border.name}`;
	return `action.move.${d.move.name}`;
}

/** `if (<cond>) begin`, wrapped like a right-hand side when it would pass 100 columns. */
function ifHead(head: string, cond: string, out: string[], tail = ") begin") {
	out.push(...wrapRhs(head, cond, tail));
}

/** `always_ff ... begin : ff_<name>`: reset value, then `next` when `set` (no `set`: every cycle). */
function ffBlock(
	name: string,
	q: string,
	rst: string,
	set: string | null,
	next: string,
	c?: string,
): string[] {
	const out = [
		...above(c),
		`  always_ff @(posedge clk or negedge rst_n) begin : ff_${name}`,
		"    if (!rst_n) begin",
		`      ${q} <= ${rst};`,
	];
	if (set) ifHead("    end else if (", set, out);
	else out.push("    end else begin");
	out.push(...wrapRhs(`      ${q} <= `, next), "    end", "  end");
	return out;
}

/** Struct resets and inactive values are always all-zero. Prefer a named enum member. */
function constOf(t: Ty, v: bigint): string {
	const d = t.dtype;
	if (d?.kind === "struct") return castTo(t, "'0");
	if (d)
		for (const m of d.members.values())
			if (m.value === v) return `${d.pkg}::${m.sv}`;
	return castTo(t, svText(lit(t.width, v)));
}

/** Project actions away before reducing identical state decisions. Shared Escape
 *  regions are hoisted via nested multi-label `unique case (state_val)` blocks so
 *  each escape check is written once per region instead of once per state. */
function nextState(f: Fsm, needMove: boolean): string[] {
	type Decision =
		| { id: number; k: "leaf"; state: State }
		| { id: number; k: "if"; cond: Sv; yes: Decision; no: Decision };
	const leaves = new Map<State, Decision>();
	const branches = new Map<string, Decision>();
	const project = (t: Tree): Decision => {
		if (t.k === "leaf") {
			let d = leaves.get(t.edge.to);
			if (!d) {
				d = { id: leaves.size + branches.size, k: "leaf", state: t.edge.to };
				leaves.set(t.edge.to, d);
			}
			return d;
		}
		const yes = project(t.yes);
		const no = project(t.no);
		if (yes === no) return yes;
		const key = `${svText(t.cond)}:${yes.id}:${no.id}`;
		let d = branches.get(key);
		if (!d) {
			d = { id: leaves.size + branches.size, k: "if", cond: t.cond, yes, no };
			branches.set(key, d);
		}
		return d;
	};
	const emitDecision = (d: Decision): St[] => {
		if (d.k === "leaf")
			return needMove
				? [asg("{state_move, state_next}", `{1'b1, ${d.state.member}}`)]
				: [asg("state_next", d.state.member)];
		const yes = { cond: svText(d.cond), body: emitDecision(d.yes) };
		const no = emitDecision(d.no);
		const only = no.length === 1 ? no[0] : undefined;
		const tail = only?.k === "if" ? only.arms : [{ cond: null, body: no }];
		return [{ k: "if", arms: [yes, ...tail] }];
	};

	const emitSingle = (s: State, depth: number, ind: string, out: string[]) => {
		const exit = f.exits.get(s);
		const arms: { cond: string | null; body: St[] }[] = (
			exit?.escapes.slice(depth) ?? []
		).map((e) => ({
			cond: svText(e.cond),
			body: emitDecision(project(e.tree)),
		}));
		let body: St[];
		if (!exit?.tree)
			body =
				arms.length > 0 ? [{ k: "if", arms }] : [asg("state_next", s.member)];
		else {
			const inner = emitDecision(project(exit.tree));
			if (typeof s.cond !== "boolean")
				arms.push({ cond: svText(s.cond), body: inner });
			else if (arms.length > 0) arms.push({ cond: null, body: inner });
			body = arms.length > 0 ? [{ k: "if", arms }] : inner;
		}
		out.push(`${ind}${s.member}:`);
		printSts(body, `${ind}  `, out);
	};

	/** Group states sharing the same escape at `depth` (same cond and projected decision)
	 *  when >= 2 states share it; emit nested `unique case (state_val)` for the group. */
	const emitGroup = (
		group: State[],
		depth: number,
		ind: string,
		isTop: boolean,
		out: string[],
	) => {
		out.push(`${ind}unique case (state_val)`);
		const sigOf = (
			s: State,
		): { sig: string; cond: Sv; dec: Decision } | null => {
			const e = f.exits.get(s)?.escapes[depth];
			if (!e) return null;
			const dec = project(e.tree);
			return { sig: `${svText(e.cond)} => ${dec.id}`, cond: e.cond, dec };
		};
		// Count occurrences per escape signature at this depth.
		const buckets = new Map<
			string,
			{ cond: Sv; dec: Decision; states: State[] }
		>();
		for (const s of group) {
			const info = sigOf(s);
			if (!info) continue;
			let b = buckets.get(info.sig);
			if (!b) {
				b = { cond: info.cond, dec: info.dec, states: [] };
				buckets.set(info.sig, b);
			}
			b.states.push(s);
		}
		const emitted = new Set<string>();
		for (const s of group) {
			const info = sigOf(s);
			const b = info ? buckets.get(info.sig) : undefined;
			if (info && b && b.states.length >= 2) {
				if (emitted.has(info.sig)) continue;
				emitted.add(info.sig);
				const labels = b.states.map((x) => x.member);
				const oneLine = `${ind}  ${labels.join(", ")}:`;
				if (oneLine.length < 100) {
					out.push(oneLine);
				} else {
					for (let i = 0; i < labels.length; i++)
						out.push(
							`${ind}  ${labels[i]}${i + 1 < labels.length ? "," : ":"}`,
						);
				}
				ifHead(`${ind}    if (`, svText(b.cond), out);
				printSts(emitDecision(b.dec), `${ind}      `, out);
				out.push(`${ind}    end else begin`);
				emitGroup(b.states, depth + 1, `${ind}      `, false, out);
				out.push(`${ind}    end`);
				continue;
			}
			emitSingle(s, depth, `${ind}  `, out);
		}
		if (isTop) {
			out.push(
				`${ind}  default:`,
				`${ind}    state_next = ${f.entry.member};`,
				`${ind}endcase`,
			);
		} else {
			out.push(`${ind}  default: ;`, `${ind}endcase`);
		}
	};

	const out = [
		"  always_comb begin : comb_state",
		needMove
			? "    {state_move, state_next} = {1'b0, state_val};"
			: "    state_next = state_val;",
	];
	emitGroup(f.states, 0, "    ", true, out);
	out.push("  end");
	return out;
}

/** One assignment of a driver; `lhs` may carry its alignment padding. */
type Asg = { lhs: string; op: "=" | "<="; rhs: string };

const asgText = (a: Asg) => `${a.lhs} ${a.op} ${a.rhs};`;
const asgLines = (ind: string, a: Asg) =>
	wrapRhs(`${ind}${a.lhs} ${a.op} `, a.rhs);

/** Print a tinted write tree as standard SV if / else if / else statements. */
function printTint(
	t: TintTree,
	stmt: (v: string) => Asg[],
	ind: string,
	out: string[],
) {
	if (t.k === "none") return;
	if (t.k === "write") {
		for (const a of stmt(svText(t.value))) out.push(...asgLines(ind, a));
		return;
	}
	// Flatten else-if chains.
	const arms: { cond: Sv | null; body: TintTree }[] = [];
	let cur: TintTree = t;
	while (cur.k === "if") {
		arms.push({ cond: cur.cond, body: cur.yes });
		cur = cur.no;
	}
	if (cur.k !== "none") arms.push({ cond: null, body: cur });
	arms.forEach((a, i) => {
		const prevNone = i > 0 && arms[i - 1]?.body.k === "none";
		const pre = `${ind}${i === 0 || prevNone ? "" : "end "}`;
		const tail = a.body.k === "none" ? " ;" : " begin";
		if (a.cond === null) out.push(`${pre}else${tail}`);
		else
			ifHead(
				`${pre}${i === 0 ? "" : "else "}if (`,
				svText(a.cond),
				out,
				`)${tail}`,
			);
		if (a.body.k === "none") return;
		printTint(a.body, stmt, `${ind}  `, out);
		if (i === arms.length - 1) out.push(`${ind}end`);
	});
}

/** `unique case (1'b1)` over normalized action rows (mutually exclusive per cycle);
 *  a single conditional row uses a direct `if (<drives>) begin ... end`. A row that
 *  would pass 100 columns puts its statement under its label. */
function planCase(
	rows: TargetRow[],
	stmt: (v: string) => Asg[],
	ind: string,
): string[] {
	if (rows.length === 1) {
		const r = rows[0] as TargetRow;
		const cond = ors(r.drives.map(driveText));
		const out: string[] = [];
		ifHead(`${ind}if (`, cond, out);
		printTint(r.tint, stmt, `${ind}  `, out);
		out.push(`${ind}end`);
		return out;
	}
	const items = rows.map((r) => ({
		label: `${ind}  ${r.drives.map(driveText).join(", ")}:`,
		labels: r.drives.map(driveText),
		tint: r.tint,
		sts: r.tint.k === "write" ? stmt(svText(r.tint.value)) : [],
	}));
	const oneLine = (r: (typeof items)[number]) =>
		`${r.label} ${asgText(r.sts[0] as Asg)}`;
	const tall = items.some(
		(r) => r.tint.k !== "write" || r.sts.length > 1 || oneLine(r).length >= 100,
	);
	const out = [`${ind}unique case (1'b1)`];
	if (!tall) {
		const lw = Math.max(
			`${ind}  default:`.length,
			...items.map((r) => r.label.length),
		);
		for (const r of items)
			out.push(`${r.label.padEnd(lw)} ${asgText(r.sts[0] as Asg)}`);
		out.push(`${`${ind}  default:`.padEnd(lw)} ;`, `${ind}endcase`);
		return out;
	}
	for (const r of items) {
		const label =
			r.labels.length === 1 || r.label.length < 100
				? [r.label]
				: r.labels.map(
						(x, i) => `${ind}  ${x}${i + 1 < r.labels.length ? "," : ":"}`,
					);
		if (r.tint.k !== "write") {
			out.push(...label);
			printTint(r.tint, stmt, `${ind}    `, out);
		} else if (r.sts.length > 1) {
			out.push(...label.slice(0, -1), `${label.at(-1)} begin`);
			for (const a of r.sts) out.push(...asgLines(`${ind}    `, a));
			out.push(`${ind}  end`);
		} else if (label.length === 1 && oneLine(r).length < 100) {
			out.push(oneLine(r));
		} else {
			out.push(...label, ...asgLines(`${ind}    `, r.sts[0] as Asg));
		}
	}
	out.push(`${ind}  default: ;`, `${ind}endcase`);
	return out;
}

type Drv =
	| { k: "asg"; lhs: string; rhs: string; c?: string }
	| { k: "raw"; lines: string[] };

/** `!c` written without a double negation. */
function notSv(c: string): string {
	if (/^!\w+$/.test(c)) return c.slice(1);
	return /^\w+$/.test(c) ? `!${c}` : `!(${c})`;
}

/** The escape gate of a waiting state: its escape conditions or-ed, none when the
 *  state is under no Escape (§3.7). */
function escOf(s: State): string | undefined {
	const esc = s.escapes.map((e) => svText(e.cond));
	if (esc.length === 0) return undefined;
	return esc.length === 1 ? (esc[0] as string) : esc.map(paren).join(" | ");
}

/** One wire per distinct escape gate of the waiting handshakes that or-s several
 *  conditions, named after the innermost Escape: `esc_<name>` (§3.7). */
function escWires(f: Fsm): Map<string, string> {
	const m = new Map<string, string>();
	const taken = new Set<string>();
	const ends = f.chans.flatMap((c) => [c.tx, c.rx]);
	for (const p of [...f.ports, ...ends]) {
		if ((p.k !== "push" && p.k !== "pop") || p.byInst) continue;
		for (const s of p.sites) {
			const e = escOf(s.state);
			if (e === undefined || /^!?\w+$/.test(e) || m.has(e)) continue;
			const base = `esc_${s.state.escapes.at(-1)?.name ?? ""}`;
			let name = base;
			for (let i = 1; taken.has(name); i++) name = `${base}_${i}`;
			taken.add(name);
			m.set(e, name);
		}
	}
	return m;
}

/** A push / pop end this module drives from its waiting states (§6.2). An escape
 *  that leaves the state withdraws vld / rdy in that very cycle (§3.7). */
function hsDrivers(p: HsPort, esc: Map<string, string>): Drv[] {
	if (p.sites.length === 0 || p.byInst) return [];
	const stay = p.sites.map((s) => {
		const e = escOf(s.state);
		return e === undefined ? undefined : notSv(esc.get(e) ?? e);
	});
	const dec = p.sites.map((s, i) => {
		const d = `state_val == ${s.state.member}`;
		const k = stay[i];
		return k === undefined ? d : `(${d}) & ${paren(k)}`;
	});
	const held =
		dec.length === 1 ? (dec[0] as string) : dec.map(paren).join(" | ");
	const c = [...new Set(p.sites.map((s) => s.text))].join(" / ");
	if (p.k === "pop") return [{ k: "asg", lhs: `${p.name}_rdy`, rhs: held, c }];
	const fields = p.msg.fields.map((m, j) => ({
		m,
		lhs: `${p.name}_${m.name}`,
		vals: p.sites.map((s) => svText((s.values[j] as { sv: Sv }).sv)),
	}));
	if (fields.every((x) => new Set(x.vals).size === 1))
		return [
			{ k: "asg", lhs: `${p.name}_vld`, rhs: held, c },
			...fields.map(
				(x): Drv => ({ k: "asg", lhs: x.lhs, rhs: x.vals[0] as string }),
			),
		];
	const plain = fields.filter((x) => !x.m.dtype);
	const typed = fields.filter((x) => x.m.dtype);
	const lhs = [`${p.name}_vld`, ...plain.map((x) => x.lhs)];
	const cat = (xs: string[]) =>
		xs.length === 1 ? xs[0] : `{${xs.join(", ")}}`;
	const kw = Math.max(
		"default:".length,
		...p.sites.map((s) => s.state.member.length + 1),
	);
	const rhs = (i: number) => [
		stay[i] ?? "1'b1",
		...plain.map((x) => x.vals[i] as string),
	];
	// One concatenation per state; past 100 columns, one assignment per field.
	const wide = p.sites.some(
		(_, i) => `        ${cat(lhs)} = ${cat(rhs(i))};`.length >= 100,
	);
	const lw = Math.max(...lhs.map((l) => l.length));
	const row = (i: number): string[] => {
		const s: Asg[] = [
			...(wide
				? lhs.map(
						(l, j): Asg => ({
							lhs: l.padEnd(lw),
							op: "=",
							rhs: rhs(i)[j] as string,
						}),
					)
				: [{ lhs: `${cat(lhs)}`, op: "=", rhs: `${cat(rhs(i))}` } as Asg]),
			...typed.map((x): Asg => ({ lhs: x.lhs, op: "=", rhs: `${x.vals[i]}` })),
		];
		const label = `${(p.sites[i] as HsPort["sites"][number]).state.member}:`;
		const one = `      ${label.padEnd(kw)} ${s.length === 1 ? asgText(s[0] as Asg) : `begin ${s.map(asgText).join(" ")} end`}`;
		if (one.length < 100) return [one];
		return [
			`      ${label} begin`,
			...s.flatMap((a) => asgLines("        ", a)),
			"      end",
		];
	};
	return [
		{
			k: "raw",
			lines: [
				...above(c),
				`  always_comb begin : comb_${p.name}`,
				...(wide
					? lhs.map((l) => `    ${l.padEnd(lw)} = '0;`)
					: [`    ${cat(lhs)} = '0;`]),
				...typed.map((x) => `    ${x.lhs} = ${constOf(x.m, 0n)};`),
				"    case (state_val)",
				...p.sites.flatMap((_, i) => row(i)),
				`      ${"default:".padEnd(kw)} ;`,
				"    endcase",
				"  end",
			],
		},
	];
}

function drivers(f: Fsm, esc: Map<string, string>): string[] {
	const items: Drv[] = [];
	const texts = (sites: Action[]) =>
		[...new Set(sites.map((a) => a.text))].join(" / ");
	const ends = f.chans.flatMap((c) => [c.tx, c.rx]);
	for (const p of [...f.ports, ...ends, ...f.privateDffs]) {
		if (p.k === "output" && !p.byInst) {
			const rows = f.plans.get(p) ?? [];
			const c = texts(p.sites);
			if (rows.length === 0) {
				items.push({ k: "asg", lhs: p.name, rhs: constOf(p, 0n), c });
			} else if (rows.length === 1 && rows[0]?.tint.k === "write") {
				const en = ors(rows[0].drives.map(driveText));
				const v = rows[0].tint.value;
				const val =
					v.k === "tern" || v.k === "sel" ? `(${svText(v)})` : svText(v);
				const rhs =
					p.width === 1 && !p.dtype && val === "1'b1"
						? en
						: p.width === 1 && !p.dtype
							? `${paren(en)} & ${paren(val)}`
							: `${paren(en)} ? ${val} : ${constOf(p, 0n)}`;
				items.push({ k: "asg", lhs: p.name, rhs, c });
			} else {
				items.push({
					k: "raw",
					lines: [
						...above(c),
						`  always_comb begin : comb_${p.name}`,
						`    ${p.name} = ${constOf(p, 0n)};`,
						...planCase(
							rows,
							(v) => [{ lhs: p.name, op: "=", rhs: v }],
							"    ",
						),
						"  end",
					],
				});
			}
			continue;
		}
		if (p.k === "push" || p.k === "pop") {
			items.push(...hsDrivers(p, esc));
			continue;
		}
		if (p.k !== "dff") continue;
		const rows = f.plans.get(p) ?? [];
		const c = texts(p.sites);
		if (p.place === "external") {
			const s = `${p.name}_set`;
			const n = `${p.name}_next`;
			if (rows.length === 1 && rows[0]?.tint.k === "write") {
				items.push({
					k: "asg",
					lhs: s,
					rhs: ors(rows[0].drives.map(driveText)),
					c,
				});
				items.push({ k: "asg", lhs: n, rhs: svText(rows[0].tint.value) });
			} else {
				const w = Math.max(s.length, n.length);
				items.push({
					k: "raw",
					lines: [
						...above(c),
						`  always_comb begin : comb_${p.name}`,
						`    ${s.padEnd(w)} = 1'b0;`,
						`    ${n.padEnd(w)} = ${constOf(p, 0n)};`,
						...planCase(
							rows,
							(v) => [
								{ lhs: s.padEnd(w), op: "=", rhs: "1'b1" },
								{ lhs: n.padEnd(w), op: "=", rhs: v },
							],
							"    ",
						),
						"  end",
					],
				});
			}
			continue;
		}
		const q = valName(p);
		if (rows.length === 1 && rows[0]?.tint.k === "write") {
			items.push({
				k: "raw",
				lines: ffBlock(
					p.name,
					q,
					constOf(p, p.reset),
					ors(rows[0].drives.map(driveText)),
					svText(rows[0].tint.value),
					c,
				),
			});
		} else {
			items.push({
				k: "raw",
				lines: [
					...above(c),
					`  always_ff @(posedge clk or negedge rst_n) begin : ff_${p.name}`,
					"    if (!rst_n) begin",
					`      ${q} <= ${constOf(p, p.reset)};`,
					"    end else begin",
					...planCase(rows, (v) => [{ lhs: q, op: "<=", rhs: v }], "      "),
					"    end",
					"  end",
				],
			});
		}
	}
	const out: string[] = [];
	let run: { lhs: string; rhs: string; c?: string }[] = [];
	const flush = () => {
		if (run.length === 0) return;
		const w = Math.max(...run.map((a) => a.lhs.length));
		for (const a of run) {
			const head = `  assign ${a.lhs.padEnd(w)} = `;
			out.push(...above(a.c), ...wrapRhs(head, a.rhs));
		}
		run = [];
	};
	for (const it of items) {
		if (it.k === "asg") run.push(it);
		else {
			flush();
			out.push(...it.lines);
		}
	}
	flush();
	return out;
}

/** `<head><rhs><tail>` on one line under 100 columns. A longer one breaks at its
 *  top-level `?:`, else at its top-level `|`, else `&`: only line breaks are added,
 *  each continuation line leads with its operator, under the `=` when that fits. */
function wrapRhs(head: string, rhs: string, tail = ";"): string[] {
	const one = `${head}${rhs}${tail}`;
	if (one.length < 100) return [one];
	const ind = /^ */.exec(head)?.[0] ?? "";
	// `en & (a | b | c)`: the factor stays on the first line.
	const factor = /^\w+ & \(/.exec(rhs)?.[0];
	if (
		tail === ";" &&
		factor !== undefined &&
		closesAtEnd(rhs, factor.length - 1)
	) {
		const terms = topSplit(rhs.slice(factor.length, -1), " | ");
		if (terms.length >= 2)
			return [
				`${head}${factor}`,
				`${ind}  ${terms[0]}`,
				...terms.slice(1).map((t) => `${ind}  | ${t}`),
				`${ind});`,
			];
	}
	const parts = topParts(rhs);
	if (parts.length < 2) return [one];
	const rest = parts
		.slice(1)
		.map((p, i) => (i === parts.length - 2 ? `${p}${tail}` : p));
	const under = " ".repeat(head.length - 2);
	const pad = rest.every((r) => `${under}${r}`.length < 100)
		? under
		: `${ind}    `;
	return [`${head}${parts[0]}`, ...rest.map((r) => `${pad}${r}`)];
}

/** The pieces `wrapRhs` breaks an expression into: every piece but the first leads
 *  with its operator. Mixed operators are parenthesized (`svText`), so the top level
 *  holds one kind. */
function topParts(s: string): string[] {
	const q = topIndex(s, " ? ", 0);
	if (q >= 0) {
		// The `:` of this `?`: a `?:` pair inside the true arm is skipped.
		let open = 0;
		let from = q + 3;
		for (;;) {
			const nq = topIndex(s, " ? ", from);
			const nc = topIndex(s, " : ", from);
			if (nc < 0) return [s];
			if (nq >= 0 && nq < nc) {
				open++;
				from = nq + 3;
			} else if (open > 0) {
				open--;
				from = nc + 3;
			} else {
				return [
					s.slice(0, q),
					`? ${s.slice(q + 3, nc)}`,
					`: ${s.slice(nc + 3)}`,
				];
			}
		}
	}
	for (const op of ["|", "&"]) {
		const terms = topSplit(s, ` ${op} `);
		if (terms.length >= 2)
			return [terms[0] as string, ...terms.slice(1).map((t) => `${op} ${t}`)];
	}
	return [s];
}

/** Wrap long comma-separated signal declarations to stay within ~100 columns. */
function declLines(prefix: string, names: string[]): string[] {
	const one = `${prefix}${names.join(", ")};`;
	if (names.length < 2 || one.length < 100) return [one];
	const pad = " ".repeat(prefix.length);
	const out: string[] = [];
	let line = `${prefix}${names[0]}`;
	for (let i = 1; i < names.length; i++) {
		const next = names[i] as string;
		const suffix = i + 1 < names.length ? "," : ";";
		if (`${line}, ${next}${suffix}`.length >= 100) {
			out.push(`${line},`);
			line = `${pad}${next}`;
		} else {
			line = `${line}, ${next}`;
		}
	}
	out.push(`${line};`);
	return out;
}

/** Index of the first `sep` at or after `from` outside parentheses, braces and brackets. */
function topIndex(s: string, sep: string, from: number): number {
	let depth = 0;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (ch === "(" || ch === "{" || ch === "[") depth++;
		else if (ch === ")" || ch === "}" || ch === "]") depth--;
		else if (depth === 0 && i >= from && s.startsWith(sep, i)) return i;
	}
	return -1;
}

/** Split `a | (b | c) | d` at every `sep` outside parentheses, braces and brackets. */
function topSplit(s: string, sep: string): string[] {
	const out: string[] = [];
	let start = 0;
	for (;;) {
		const i = topIndex(s, sep, start);
		if (i < 0) break;
		out.push(s.slice(start, i));
		start = i + sep.length;
	}
	out.push(s.slice(start));
	return out;
}

/** True when the parenthesis opened at `open` closes on the last character. */
function closesAtEnd(s: string, open: number): boolean {
	let depth = 0;
	for (let i = open; i < s.length; i++) {
		if (s[i] === "(") depth++;
		else if (s[i] === ")" && --depth === 0) return i === s.length - 1;
	}
	return false;
}

/** `a | b | c` packed into lines under 100 columns; continuation lines lead with `| `. */
function packOrs(terms: string[], ind: string): string[] {
	const out: string[] = [];
	let line = "";
	for (const t of terms) {
		if (line === "") line = `${ind}${t}`;
		else if (`${line} | ${t}`.length < 100) line = `${line} | ${t}`;
		else {
			out.push(line);
			line = `${ind}| ${t}`;
		}
	}
	out.push(line);
	return out;
}

/** `a.border.<name> = ...;` over cur / nxt: one target state factored out when every
 *  source reaches it, else one term per (from, to) pair; wrapped at 100 columns. */
function borderAssign(b: BorderDef): string[] {
	const head = `      a.border.${b.name} = `;
	const isProduct = b.pairs.length === b.sources.length * b.targets.length;
	if (isProduct && b.targets.length === 1) {
		const tgt = `(nxt == ${b.targets[0]?.member})`;
		const srcs = b.sources.map((s) => `(cur == ${s.member})`);
		const one = `${head}${tgt} & (${srcs.join(" | ")});`;
		if (one.length < 100) return [one];
		return [`${head}${tgt} & (`, ...packOrs(srcs, "        "), "      );"];
	}
	const terms = b.pairs.map(
		(p) => `((cur == ${p.from.member}) & (nxt == ${p.to.member}))`,
	);
	const one = `${head}${terms.join(" | ")};`;
	if (one.length < 100) return [one];
	const lines = packOrs(terms, "        ");
	lines[lines.length - 1] += ";";
	return [head.trimEnd(), ...lines];
}

/** The state enum type: `@Fsm({ stateType })`, default `<module>_state_e`. */
export const stateType = (f: Fsm) => f.options.stateType ?? `${f.name}_state_e`;

/** Declarations that follow a state enum into its local or shared package. */
export interface PkgPart {
	pkg: string;
	/** Module that declares them. */
	from: string;
	/** typedef and function lines, indented for a package body. */
	types: string[];
	/** All package-scope names declared by this machine. */
	names: string[];
}

/** One state machine: its package types, its module and the optional logic-port wrapper. */
function emitFsm(f: Fsm): { part: PkgPart; mod: string[]; wrap: string[] } {
	const n = f.name;
	const st = stateType(f);
	const enterType = `${n}_enter_t`;
	const leaveType = `${n}_leave_t`;
	const moveType = `${n}_move_t`;
	const borderType = `${n}_border_t`;
	const actionType = `${n}_action_t`;
	const buildFn = `${n}_build_action`;
	const enc = f.options.stateEncoding;
	const count = f.states.length;
	const bits =
		enc === "onehot" ? count : Math.max(1, Math.ceil(Math.log2(count)));
	const values = f.options.stateValues?.values;
	const members = f.states.map((s, i) =>
		values
			? `${s.member} = ${bits}'d${values.get(s.member)}`
			: enc === "binary"
				? `${s.member} = ${bits}'d${i}`
				: enc === "onehot"
					? `${s.member} = ${bits}'b${(1n << BigInt(i)).toString(2).padStart(bits, "0")}`
					: s.member,
	);

	// enter / leave carry the states some consumer names; exportAction keeps them all.
	const entered = new Set<State>();
	const left = new Set<State>();
	for (const rows of f.plans.values())
		for (const r of rows)
			for (const d of r.drives) {
				if (d.k === "enter") entered.add(d.state);
				else if (d.k === "leave") left.add(d.state);
			}
	if (f.options.exportAction)
		for (const s of f.states) {
			entered.add(s);
			left.add(s);
		}
	const enters = f.states.filter((s) => entered.has(s));
	const leaves = f.states.filter((s) => left.has(s));
	const aFields: [string, string][] = [
		...(enters.length > 0 ? [[enterType, "enter"] as [string, string]] : []),
		...(leaves.length > 0 ? [[leaveType, "leave"] as [string, string]] : []),
		...(f.moves.length > 0 ? [[moveType, "move"] as [string, string]] : []),
		...(f.borders.length > 0
			? [[borderType, "border"] as [string, string]]
			: []),
	];
	const hasAction = aFields.length > 0;
	const needMove = hasAction || !!f.options.exportState;
	const actionBits =
		enters.length + leaves.length + f.moves.length + f.borders.length;
	const pairs = f.moves.length > 0 || f.borders.length > 0;
	const useCur = leaves.length > 0 || pairs;
	const useNxt = enters.length > 0 || pairs;

	const comb = nextState(f, needMove);
	const types: string[] = [
		`  typedef enum logic [${bits - 1}:0] {`,
		...members.map((m, i) => `    ${m}${i + 1 < members.length ? "," : ""}`),
		`  } ${st};`,
	];
	const names: string[] = [...f.states.map((s) => s.member), st];
	if (hasAction) {
		const struct = (type: string, fields: string[]) => {
			types.push(
				"",
				"  typedef struct packed {",
				...fields.map((x) => `    logic ${x};`),
				`  } ${type};`,
			);
			names.push(type);
		};
		if (enters.length > 0)
			struct(
				enterType,
				enters.map((s) => s.member),
			);
		if (leaves.length > 0)
			struct(
				leaveType,
				leaves.map((s) => s.member),
			);
		if (f.moves.length > 0)
			struct(
				moveType,
				f.moves.map((mv) => mv.name),
			);
		if (f.borders.length > 0)
			struct(
				borderType,
				f.borders.map((b) => b.name),
			);
		const fw = Math.max(...aFields.map(([t]) => t.length));
		const args = [
			...(useCur ? [`input ${st} cur`] : []),
			...(useNxt ? [`input ${st} nxt`] : []),
			"input logic move",
		];
		const head = `  function automatic ${actionType} ${buildFn}(`;
		// Each group of flags is aligned on its own; a flag that would pass 100
		// columns breaks after its `=` and stays out of the alignment.
		const group = (rows: [string, string][]) => {
			const fit = new Set(
				rows
					.filter(([l, r]) => `      ${l} = ${r};`.length < 100)
					.map(([l]) => l),
			);
			const w = Math.max(0, ...[...fit].map((l) => l.length));
			return rows.flatMap(([l, r]) => {
				const one = `      ${l.padEnd(w)} = ${r};`;
				return fit.has(l) && one.length < 100
					? [one]
					: [`      ${l} =`, `        ${r};`];
			});
		};
		types.push(
			"",
			"  typedef struct packed {",
			...aFields.map(([t, k]) => `    ${t.padEnd(fw)} ${k};`),
			`  } ${actionType};`,
			"",
			...(`${head}${args.join(", ")});`.length < 100
				? [`${head}${args.join(", ")});`]
				: [
						head,
						...args.map((a, i) => `    ${a}${i + 1 < args.length ? "," : ""}`),
						"  );",
					]),
			`    ${actionType} a;`,
			"    a = '0;",
			"    if (move) begin",
			...group(
				enters.map((s) => [`a.enter.${s.member}`, `(nxt == ${s.member})`]),
			),
			...group(
				leaves.map((s) => [`a.leave.${s.member}`, `(cur == ${s.member})`]),
			),
			...group(
				f.moves.map((mv) => [
					`a.move.${mv.name}`,
					`(cur == ${mv.from.member}) & (nxt == ${mv.to.member})`,
				]),
			),
			...f.borders.flatMap((b) => borderAssign(b)),
			"    end",
			"    return a;",
			"  endfunction",
		);
		names.push(actionType, buildFn);
	}

	const pkg = f.options.pkg?.name ?? `${n}_pkg`;
	const part: PkgPart = { pkg, from: n, types, names };
	const out = [
		...f.comment.map((l) => (l === "" ? "//" : `// ${l}`)),
		`module ${n}`,
		`  import ${pkg}::*;`,
		"(",
	];
	const ports = portList(f);
	printPorts(out, ports, (t) =>
		t === "state" ? st : t === "action" ? actionType : typeText(t),
	);
	const one: Ty = { width: 1 };
	const data: [Ty, string][] = [
		...f.chans.flatMap((c): [Ty, string][] => [
			[one, `${c.name}_vld`],
			[one, `${c.name}_rdy`],
			...c.msg.fields.map((m): [Ty, string] => [m, `${c.name}_${m.name}`]),
		]),
		...f.wires.map((w): [Ty, string] => [w, w.name]),
		...f.privateDffs.map((d): [Ty, string] => [d, valName(d)]),
	];
	const esc = escWires(f);
	const narrow = [
		...data.filter(([t]) => t.width === 1 && !t.dtype).map(([, name]) => name),
		...esc.values(),
		...(needMove ? ["state_move"] : []),
	];
	const decls: [string, string[]][] = [[st, ["state_val", "state_next"]]];
	if (narrow.length > 0) decls.push(["logic", narrow]);
	for (const [t, name] of data)
		if (t.dtype || t.width > 1) decls.push([typeText(t), [name]]);
	const tw = Math.max(...decls.map(([t]) => t.length));
	for (const [t, list] of decls)
		out.push(...declLines(`  ${t.padEnd(tw)} `, list));
	if (hasAction) out.push(`  ${actionType} action;`);
	out.push("");
	// A const whose value is a ?: chain of two or more conditions (the else arm is
	// another ?:) is one if / else if per condition.
	const chainOf = (e: Sv): { c: Sv; v: Sv }[] => {
		const arms: { c: Sv; v: Sv }[] = [];
		let t = e;
		while (t.k === "tern") {
			arms.push({ c: t.c, v: t.a });
			t = t.b;
		}
		return arms.length >= 2 ? [...arms, { c: t, v: t }] : [];
	};
	const plainWires = f.wires.filter(
		(x) => x.sv.k !== "sel" && x.sv.k !== "prio" && chainOf(x.sv).length === 0,
	);
	if (plainWires.length > 0) {
		const w = Math.max(...plainWires.map((x) => x.name.length));
		for (const x of plainWires)
			out.push(...wrapRhs(`  assign ${x.name.padEnd(w)} = `, svText(x.sv)));
		out.push("");
	}
	// Wire(Select(...)) is one case on its selector (§2.1).
	for (const x of f.wires) {
		const e = x.sv;
		if (e.k !== "sel") continue;
		const rows = [
			...e.arms.map((a) => [`${svText(a.key)}:`, svText(a.v)]),
			["default:", svText(e.dflt)],
		];
		const kw = Math.max(...rows.map(([k]) => (k as string).length));
		out.push(
			`  always_comb begin : comb_${x.name}`,
			`    case (${svText(e.sel)})`,
			...rows.map(
				([k, v]) => `      ${(k as string).padEnd(kw)} ${x.name} = ${v};`,
			),
			"    endcase",
			"  end",
			"",
		);
	}
	for (const x of f.wires) {
		const arms =
			x.sv.k === "prio"
				? [...x.sv.arms, { c: x.sv.dflt, v: x.sv.dflt }]
				: chainOf(x.sv);
		if (arms.length === 0) continue;
		const rows = arms.map((a, i) =>
			i === arms.length - 1
				? ["else", svText(a.v)]
				: [`${i === 0 ? "if" : "else if"} (${svText(a.c)})`, svText(a.v)],
		);
		const kw = Math.max(...rows.map(([k]) => (k as string).length));
		out.push(
			`  always_comb begin : comb_${x.name}`,
			...rows.map(
				([k, v]) => `    ${(k as string).padEnd(kw)} ${x.name} = ${v};`,
			),
			"  end",
			"",
		);
	}
	if (esc.size > 0) {
		const w = Math.max(...[...esc.values()].map((x) => x.length));
		out.push(
			"  // escape gates: a waiting vld / rdy is withdrawn while its gate holds",
		);
		for (const [e, x] of esc)
			out.push(...wrapRhs(`  assign ${x.padEnd(w)} = `, e));
		out.push("");
	}
	out.push(...comb, "");
	if (hasAction) {
		const args = [
			...(useCur ? ["state_val"] : []),
			...(useNxt ? ["state_next"] : []),
			"state_move",
		];
		const call = `${pkg}::${buildFn}(${args.join(", ")});`;
		out.push(
			...(`  assign action = ${call}`.length < 100
				? [`  assign action = ${call}`]
				: ["  assign action =", `    ${call}`]),
			"",
		);
	}
	out.push(
		...ffBlock("state", "state_val", f.entry.member, null, "state_next"),
		"",
	);
	for (const inst of f.insts) {
		const w = Math.max(...inst.conn.map(([p]) => p.length));
		out.push(`  ${inst.module} ${inst.name} (`, "    .clk, .rst_n,");
		for (const [i, [p, e]] of inst.conn.entries())
			out.push(
				`    .${p.padEnd(w)} (${typeof e === "string" ? e : svText(e)})${i + 1 < inst.conn.length ? "," : ""}`,
			);
		out.push("  );", "");
	}
	const dr = drivers(f, esc);
	out.push(...dr);
	if (f.options.exportState) {
		if (dr.length > 0) out.push("");
		out.push(
			"  // exportState",
			"  assign state_set_o  = state_move;",
			"  assign state_next_o = state_next;",
			"  assign state_val_o  = state_val;",
		);
	}
	if (f.options.exportAction) {
		if (dr.length > 0 || f.options.exportState) out.push("");
		out.push("  // exportAction", "  assign action_o = action;");
	}
	out.push("endmodule");
	const wrap = f.options.wrap
		? emitWrap(f, f.options.wrap, ports, bits, actionBits)
		: [];
	return { part, mod: out, wrap };
}

/** A port row type: a signal type, or "state" / "action" for the module's state enum /
 *  action struct. */
type PortTy = Ty | "state" | "action";
/** [dir, type, name, group header lines printed above the port] */
type PortRow = [string, PortTy, string, string[]?];

function portList(f: Fsm): PortRow[] {
	const one: Ty = { width: 1 };
	const ports: PortRow[] = [
		["input", one, "clk", ["clock and reset"]],
		["input", one, "rst_n"],
	];
	for (const p of f.ports) {
		switch (p.k) {
			case "input":
			case "output":
				ports.push([p.k, p, p.name, p.group]);
				break;
			case "push":
			case "pop": {
				const [o, i] =
					p.k === "push" ? ["output", "input"] : ["input", "output"];
				ports.push(
					[o, one, `${p.name}_vld`, p.group],
					[i, one, `${p.name}_rdy`],
					...p.msg.fields.map((m): PortRow => [o, m, `${p.name}_${m.name}`]),
				);
				break;
			}
			case "dff":
				if (p.place === "port") ports.push(["output", p, p.name, p.group]);
				// A write-only external register (e.g. an RWW field) has no _val input.
				else
					ports.push(
						["output", one, `${p.name}_set`, p.group],
						["output", p, `${p.name}_next`],
						...(p.read ? [["input", p, `${p.name}_val`] as PortRow] : []),
					);
		}
	}
	if (f.options.exportState)
		ports.push(
			["output", one, "state_set_o", ["exportState"]],
			["output", "state", "state_next_o"],
			["output", "state", "state_val_o"],
		);
	if (f.options.exportAction)
		ports.push(["output", "action", "action_o", ["exportAction"]]);
	// The author's ports never sit under a generated group without their own header.
	const firstUser = ports[2];
	if (firstUser && !firstUser[3]) firstUser[3] = ["ports"];
	return ports;
}

/** Port declarations and `);`. */
function printPorts(
	out: string[],
	ports: PortRow[],
	typeOf: (t: PortTy) => string,
) {
	const pw = Math.max(...ports.map(([, t]) => typeOf(t).length));
	for (const [i, [dir, t, name, group]] of ports.entries()) {
		for (const g of group ?? []) out.push(g === "" ? "  //" : `  // ${g}`);
		out.push(
			`  ${dir.padEnd(6)} ${typeOf(t).padEnd(pw)} ${name}${i + 1 < ports.length ? "," : ""}`,
		);
	}
	out.push(");");
}

/** `@Fsm({ wrap })`: expose every port as plain logic. Cast inputs back to
 *  their declared enum or packed struct type on the way in. */
function emitWrap(
	f: Fsm,
	name: string,
	ports: PortRow[],
	bits: number,
	actionBits: number,
): string[] {
	const hasStruct = ports.some(
		([, t]) => typeof t !== "string" && t.dtype?.kind === "struct",
	);
	const out = [
		`// ${name}: ${f.name} with its ${hasStruct ? "typed" : "enum"} ports as logic vectors.`,
		`module ${name}`,
		"(",
	];
	printPorts(out, ports, (t) =>
		logic(t === "state" ? bits : t === "action" ? actionBits : t.width),
	);
	const conn = ports.slice(2);
	const w = Math.max(...conn.map(([, , n]) => n.length));
	out.push(`  ${f.name} u_${f.name} (`, "    .clk, .rst_n,");
	for (const [i, [dir, t, n]] of conn.entries()) {
		const e =
			dir === "input" && t !== "state" && t !== "action" ? castTo(t, n) : n;
		out.push(`    .${n.padEnd(w)} (${e})${i + 1 < conn.length ? "," : ""}`);
	}
	out.push("  );", "endmodule");
	return out;
}

function packageNames(pkg: string) {
	const seen = new Map<string, string>();
	return (name: string, owner: string) => {
		const prev = seen.get(name);
		if (prev !== undefined)
			throw new FsmError(
				`fsm: package ${pkg} declares ${name} twice (${prev} and ${owner}); use distinct type and module names and statePrefix values`,
			);
		seen.set(name, owner);
	};
}

/** Keep declaration order within each package. A later struct can make an
 *  earlier package depend on a later one, even though all fields refer back. */
function orderedPackages(types: NamedType[]) {
	const groups = new Map<string, NamedType[]>();
	for (const t of types) {
		const group = groups.get(t.pkg);
		if (group) group.push(t);
		else groups.set(t.pkg, [t]);
	}
	const ordered = new Map<string, NamedType[]>();
	const path = new Set<string>();
	const visit = (pkg: string) => {
		const group = groups.get(pkg);
		if (!group || ordered.has(pkg)) return; // Imported or already emitted.
		path.add(pkg);
		for (const t of group) {
			if (t.kind !== "struct") continue;
			for (const { dtype } of t.fields.values()) {
				if (!dtype || dtype.pkg === pkg) continue;
				if (path.has(dtype.pkg))
					t.src.fail(
						t.node,
						`package dependency cycle: ${[...path, dtype.pkg].join(" → ")}`,
					);
				visit(dtype.pkg);
			}
		}
		path.delete(pkg);
		ordered.set(pkg, group);
	};
	for (const pkg of groups.keys()) visit(pkg);
	return ordered;
}

/** A group's SV files and the package parts it hands to packages of other files.
 *  One file `stem` by default; with `split` one file per module (its package, module and
 *  wrapper), and `stem` keeps the group's own type packages, if any. */
export function emitGroup(
	g: { name: string; comment: string[]; fsms: Fsm[]; types: NamedType[] },
	file: string,
	stem: string,
	inbound: PkgPart[] = [],
	split = false,
): { files: { stem: string; sv: string }[]; outbound: PkgPart[] } {
	const head = [
		`// Generated by autowire fsm (${g.name}). Do not edit: SoT is ${file}.`,
		"",
	];
	if (g.comment.length > 0)
		head.push(...g.comment.map((l) => (l === "" ? "//" : `// ${l}`)), "");
	const out: string[] = [];
	const own = orderedPackages(g.types);
	const shared: PkgPart[] = [];
	const outbound: PkgPart[] = [];
	const fsms = g.fsms.map((f) => {
		const { part, mod, wrap } = emitFsm(f);
		let local: PkgPart | undefined;
		if (own.has(part.pkg)) shared.push(part);
		else if (f.options.pkg) outbound.push(part);
		else local = part;
		return { name: f.name, local, mod, wrap };
	});
	shared.push(...inbound);
	for (const [p, types] of own) {
		const parts = shared.filter((x) => x.pkg === p);
		const claim = packageNames(p);
		out.push(`package ${p};`);
		types.forEach((t, j) => {
			if (j > 0) out.push("");
			out.push(...t.comment.map((l) => (l === "" ? "  //" : `  // ${l}`)));
			if (t.kind === "struct") {
				claim(t.name, `@SvStruct ${t.name}`);
				const fields = Array.from(t.fields, ([name, field]) => ({
					name,
					type: typeText(field, p),
				}));
				const w = Math.max(...fields.map((x) => x.type.length));
				out.push("  typedef struct packed {");
				for (const x of fields) out.push(`    ${x.type.padEnd(w)} ${x.name};`);
				out.push(`  } ${t.name};`);
				return;
			}
			const owner = `@SvEnum ${t.onehot ? t.cls : t.name}`;
			if (!t.onehot) claim(t.name, owner);
			for (const m of t.members.values()) claim(m.sv, owner);
			if (t.onehot) {
				for (const m of t.members.values())
					out.push(`  localparam int unsigned ${m.sv} = ${m.value};`);
				return;
			}
			const ms = [...t.members.values()];
			out.push(`  typedef enum logic [${t.width - 1}:0] {`);
			for (const [i, m] of ms.entries())
				out.push(
					`    ${m.sv} = ${t.width}'d${m.value}${i + 1 < ms.length ? "," : ""}`,
				);
			out.push(`  } ${t.name};`);
		});
		for (const x of parts) {
			for (const n of x.names) claim(n, x.from);
			out.push("", `  // ${x.from}: state enum and action struct`, ...x.types);
		}
		out.push("endpackage", "");
	}
	// Packages first (every module's types are declared before any module),
	// then the state machines, then their logic-port wrappers.
	const pkgBlock = (p: PkgPart) => {
		const claim = packageNames(p.pkg);
		for (const name of p.names) claim(name, p.from);
		return [`package ${p.pkg};`, ...p.types, "endpackage"];
	};
	const text = (blocks: string[][], lead: string[]) => {
		const lines = [...head, ...lead];
		blocks.forEach((b, i) => {
			if (i > 0) lines.push("");
			lines.push(...b);
		});
		while (lines.at(-1) === "") lines.pop();
		return `${lines.join("\n")}\n`;
	};
	const files = split
		? [
				...(own.size > 0 ? [{ stem, sv: text([], out) }] : []),
				...fsms.map((p) => ({
					stem: p.name,
					sv: text(
						[
							...(p.local ? [pkgBlock(p.local)] : []),
							p.mod,
							...(p.wrap.length > 0 ? [p.wrap] : []),
						],
						[],
					),
				})),
			]
		: [
				{
					stem,
					sv: text(
						[
							...fsms.flatMap((p) => (p.local ? [pkgBlock(p.local)] : [])),
							...fsms.map((p) => p.mod),
							...fsms.flatMap((p) => (p.wrap.length > 0 ? [p.wrap] : [])),
						],
						out,
					),
				},
			];
	return { files, outbound };
}
