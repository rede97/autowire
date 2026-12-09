// Differential check of generated RTL: a reference file set and a new one are
// instantiated side by side, driven by the same biased random inputs, and every
// output and the state register are compared on each cycle.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verilatorSim } from "../verilator.ts";

interface PortDecl {
	dir: "input" | "output";
	/** Type text as written: `logic`, `logic [7:0]`, `pkg::type_e`, `x_state_e`. */
	type: string;
	name: string;
}

interface ModDecl {
	name: string;
	/** Package of `import <pkg>::*;` in the module header, if any. */
	pkg?: string;
	ports: PortDecl[];
	hasState: boolean;
	/** Members of the state enum (0 when the module has no state register). */
	states: number;
}

/** `typedef enum logic [n:0] { ... } <st>;` anywhere in the text. */
function stateEnum(sv: string, st: string): { bits: number; states: number } {
	const e = new RegExp(
		`typedef enum logic \\[(\\d+):0\\] \\{([^}]*)\\} ${st};`,
	).exec(sv);
	return e
		? { bits: Number(e[1]) + 1, states: (e[2] ?? "").split(",").length }
		: { bits: 0, states: 0 };
}

/** Every module with a state register takes the testbench's injected state in
 *  front of `state_next`: `tb.<module>__inj` / `tb.<module>__injv`. */
function injectable(sv: string, prefix: string): string {
	return sv.replace(
		/^module (\w+)\n[\s\S]*?^endmodule/gm,
		(text: string, name: string) => {
			const st = /^ {2}(\w+)\s+state_val, state_next;/m.exec(text)?.[1];
			const bits = st ? stateEnum(sv, st).bits : 0;
			if (!st || bits === 0) return text;
			const id = name.slice(prefix.length);
			return text.replace(
				"state_val <= state_next;",
				`state_val <= tb.${id}__inj ? ${st}'(tb.${id}__injv[${bits - 1}:0]) : state_next;`,
			);
		},
	);
}

const PREFIX = "ref_";

/** Module headers of a generated file: `module m [import p::*;] ( ports );`. */
function modules(sv: string): ModDecl[] {
	const out: ModDecl[] = [];
	const re =
		/^module (\w+)\n(?: {2}import (\w+)::\*;\n)?\(\n([\s\S]*?)^\);\n([\s\S]*?)^endmodule/gm;
	for (const m of sv.matchAll(re)) {
		const ports: PortDecl[] = [];
		for (const line of (m[3] ?? "").split("\n")) {
			const p = /^\s*(input|output)\s+(.*?)\s*(\w+),?$/.exec(line);
			if (p)
				ports.push({
					dir: p[1] as "input" | "output",
					type: p[2] ?? "",
					name: p[3] ?? "",
				});
		}
		const body = m[4] ?? "";
		const st = /^ {2}(\w+)\s+state_val, state_next;/m.exec(body)?.[1];
		const states = st ? stateEnum(sv, st).states : 0;
		out.push({
			name: m[1] ?? "",
			pkg: m[2],
			ports,
			hasState: st !== undefined,
			states,
		});
	}
	return out;
}

/** The reference with its packages and modules renamed `ref_<name>`. */
function renamed(ref: string): string {
	const names = [...ref.matchAll(/^(?:package|module) (\w+)/gm)].map(
		(m) => m[1] ?? "",
	);
	if (names.length === 0) return ref;
	return ref.replace(
		new RegExp(`\\b(${[...new Set(names)].join("|")})\\b`, "g"),
		`${PREFIX}$1`,
	);
}

const plain = (t: string) => /^logic(\s*\[\d+:0\])?$/.test(t);
const widthOf = (t: string) => {
	const m = /\[(\d+):0\]/.exec(t);
	return m ? Number(m[1]) + 1 : 1;
};
/** A type name of the module's own package is written without the package. */
const qualify = (t: string, pkg?: string) =>
	plain(t) || t.includes("::") || !pkg ? t : `${pkg}::${t}`;

export interface EquivOptions {
	/** Reference RTL (every file concatenated). */
	ref: string;
	/** New RTL (every file concatenated). */
	sv: string;
	/** User packages both sides need, compiled first. */
	extra?: string[];
	/** The same as text: written into the work dir. */
	extraText?: string[];
	/** Clock cycles per seed. */
	cycles?: number;
	seeds?: number[];
	/** Seeds of extra runs that now and then overwrite the state register of both
	 *  sides with the same random state: every state is compared, also the ones a
	 *  random stimulus alone does not reach. */
	injectSeeds?: number[];
	/** Outputs whose layout may differ between the two (e.g. `action_o`). */
	skip?: (module: string, port: string) => boolean;
	/** Default: Verilator (2-state, every construct). iverilog compares 4-state values
	 *  but rejects some enum expressions. */
	tool?: "verilator" | "iverilog";
	/** Keep the work dir and return its path (debugging). */
	keep?: boolean;
}

export interface EquivResult {
	ok: boolean;
	log: string;
	/** Module → [states visited, states], by the stimulus alone. */
	coverage: Map<string, [number, number]>;
	/** The same over the runs of `injectSeeds`. */
	injected: Map<string, [number, number]>;
	/** Modules compared. */
	compared: string[];
	dir?: string;
}

/** The testbench text: one pair of instances per module both sides declare. */
export function equivTb(o: EquivOptions): {
	tb: string;
	ref: string;
	sv: string;
	mods: ModDecl[];
} {
	const inject = (o.injectSeeds ?? []).length > 0;
	const ref = inject ? injectable(renamed(o.ref), PREFIX) : renamed(o.ref);
	const sv = inject ? injectable(o.sv, "") : o.sv;
	const news = modules(o.sv);
	const refs = new Map(modules(ref).map((m) => [m.name, m]));
	const L: string[] = [
		"`timescale 1ns/1ps",
		"module tb;",
		"  typedef logic [63:0] u64_t;",
		"  logic clk = 1'b0;",
		"  logic rst_n = 1'b0;",
		"  int unsigned cycle = 0;",
		"  int unsigned errors = 0;",
		"  int unsigned seed = 1;",
		`  int unsigned cycles = ${o.cycles ?? 20000};`,
		"  logic tick;",
		"  assign tick = (cycle % 256) == 0;",
		"  always #5 clk = ~clk;",
		"",
	];
	if (inject) {
		// One pair of injection signals per state machine of either side.
		const machines = new Map<string, number>();
		for (const m of news) if (m.hasState) machines.set(m.name, m.states);
		for (const m of refs.values())
			if (m.hasState && !machines.has(m.name.slice(PREFIX.length)))
				machines.set(m.name.slice(PREFIX.length), m.states);
		L.push(
			"  bit inject = 1'b0;",
			...[...machines.keys()].flatMap((n) => [
				`  logic ${n}__inj = 1'b0;`,
				`  logic [31:0] ${n}__injv = '0;`,
			]),
			"  always @(posedge clk) begin",
			...[...machines].flatMap(([n, states]) => [
				`    ${n}__inj <= inject && (($urandom % 61) == 0);`,
				`    ${n}__injv <= $urandom % ${Math.max(states, 1)};`,
			]),
			"  end",
			"",
		);
	}
	const compared: ModDecl[] = [];
	for (const m of news) {
		const r = refs.get(`${PREFIX}${m.name}`);
		if (!r) continue;
		compared.push(m);
		const id = (s: string) => `${m.name}__${s}`;
		const rports = new Map(r.ports.map((p) => [p.name, p]));
		const connN: string[] = [];
		const connR: string[] = [];
		const drive: string[] = [];
		const check: string[] = [];
		L.push(`  // ${m.name}`);
		for (const p of m.ports) {
			if (p.name === "clk" || p.name === "rst_n") continue;
			const rp = rports.get(p.name);
			if (!rp || rp.dir !== p.dir)
				throw new Error(
					`${m.name}.${p.name}: the reference has no such ${p.dir}`,
				);
			const tn = qualify(p.type, m.pkg);
			const tr = qualify(rp.type, r.pkg);
			if (p.dir === "input") {
				const w = plain(tn) ? `${widthOf(tn)}` : `$bits(${tn})`;
				const words = plain(tn) ? Math.ceil(widthOf(tn) / 32) : 1;
				const rnd =
					words === 1
						? "$urandom"
						: `{${Array.from({ length: words }, () => "$urandom").join(", ")}}`;
				L.push(
					`  logic [${w}-1:0] ${id(p.name)};`,
					`  logic [1:0] ${id(`${p.name}_mode`)};`,
				);
				drive.push(
					`    if (tick) ${id(`${p.name}_mode`)} <= 2'($urandom);`,
					`    case (${id(`${p.name}_mode`)})`,
					`      2'd0:    ${id(p.name)} <= (($urandom % 16) == 0) ? ${w}'(${rnd}) : '0;`,
					`      2'd1:    ${id(p.name)} <= (($urandom % 16) == 0) ? ${w}'(${rnd}) : '1;`,
					`      default: ${id(p.name)} <= ${w}'(${rnd});`,
					"    endcase",
				);
				connN.push(
					`.${p.name}(${plain(tn) ? id(p.name) : `${tn}'(${id(p.name)})`})`,
				);
				connR.push(
					`.${p.name}(${plain(tr) ? id(p.name) : `${tr}'(${id(p.name)})`})`,
				);
				continue;
			}
			if (o.skip?.(m.name, p.name)) {
				connN.push(`.${p.name}()`);
				connR.push(`.${p.name}()`);
				continue;
			}
			const dn = plain(tn) ? tn : `logic [$bits(${tn})-1:0]`;
			const dr = plain(tr) ? tr : `logic [$bits(${tr})-1:0]`;
			L.push(
				`  ${dn} ${id(`new_${p.name}`)};`,
				`  ${dr} ${id(`ref_${p.name}`)};`,
			);
			connN.push(`.${p.name}(${id(`new_${p.name}`)})`);
			connR.push(`.${p.name}(${id(`ref_${p.name}`)})`);
			check.push(
				`      if (${id(`new_${p.name}`)} !== ${id(`ref_${p.name}`)}) begin`,
				`        errors++;`,
				`        if (errors <= 20) $display("MISMATCH ${m.name}.${p.name} seed=%0d cycle=%0d new=%h ref=%h", seed, cycle, ${id(`new_${p.name}`)}, ${id(`ref_${p.name}`)});`,
				"      end",
			);
		}
		const inst = (mod: string, name: string, conn: string[]) =>
			L.push(
				`  ${mod} ${name} (`,
				`    ${[".clk(clk)", ".rst_n(rst_n)", ...conn].join(",\n    ")}`,
				"  );",
			);
		inst(m.name, `u_new_${m.name}`, connN);
		inst(r.name, `u_ref_${m.name}`, connR);
		if (m.hasState && r.hasState) {
			L.push(`  bit [1023:0] ${id("seen")};`);
			check.push(
				`      if (u64_t'(u_new_${m.name}.state_val) !== u64_t'(u_ref_${m.name}.state_val)) begin`,
				`        errors++;`,
				`        if (errors <= 20) $display("MISMATCH ${m.name}.state_val seed=%0d cycle=%0d new=%0d ref=%0d", seed, cycle, u_new_${m.name}.state_val, u_ref_${m.name}.state_val);`,
				"      end",
				`      if (u64_t'(u_new_${m.name}.state_val) < 64'd1024) ${id("seen")}[10'(u_new_${m.name}.state_val)] = 1'b1;`,
			);
		}
		if (drive.length > 0)
			L.push("  always @(posedge clk) begin", ...drive, "  end");
		L.push(
			"  always @(negedge clk) begin",
			"    if (rst_n) begin",
			...check,
			"    end",
			"  end",
			"",
		);
	}
	L.push(
		"  // A reset pulse every 2048 cycles also leaves trap states.",
		"  always @(posedge clk) begin",
		"    cycle <= cycle + 1;",
		"    rst_n <= (cycle % 2048) >= 2;",
		"  end",
		"  initial begin",
		'    if (!$value$plusargs("seed=%d", seed)) seed = 1;',
		...(inject ? ['    if ($test$plusargs("inject")) inject = 1\'b1;'] : []),
		`    if (!$value$plusargs("cycles=%d", cycles)) cycles = ${o.cycles ?? 20000};`,
		"    void'($urandom(seed));",
		"    repeat (cycles) @(posedge clk);",
		...compared
			.filter((m) => m.hasState)
			.map((m) =>
				inject
					? `    if (inject) $display("COVI ${m.name} %0d", $countones(${m.name}__seen)); else $display("COV ${m.name} %0d", $countones(${m.name}__seen));`
					: `    $display("COV ${m.name} %0d", $countones(${m.name}__seen));`,
			),
		'    if (errors == 0) $display("PASS");',
		'    else $display("FAIL %0d mismatches", errors);',
		"    $finish;",
		"  end",
		"endmodule",
		"",
	);
	return { tb: L.join("\n"), ref, sv, mods: compared };
}

const iverilog = Bun.which("iverilog");
const vvp = Bun.which("vvp");
const verilator =
	(Bun.which("verilator_bin") ?? Bun.which("verilator")) &&
	(Bun.which("make") ?? Bun.which("mingw32-make"));
export const equivTools = {
	verilator: Boolean(verilator),
	iverilog: Boolean(iverilog && vvp),
};

/** Build once, run every seed. */
export function runEquiv(o: EquivOptions): EquivResult {
	const { tb, ref, sv, mods } = equivTb(o);
	const dir = mkdtempSync(join(tmpdir(), "aw-fsm-equiv-"));
	const coverage = new Map<string, [number, number]>();
	const injected = new Map<string, [number, number]>();
	const compared = mods.map((m) => m.name);
	let log = "";
	let ok = mods.length > 0;
	if (!ok) log += "no module to compare\n";
	try {
		const files = {
			ref: join(dir, "ref.sv"),
			sv: join(dir, "new.sv"),
			tb: join(dir, "tb.sv"),
		};
		writeFileSync(files.ref, ref);
		writeFileSync(files.sv, sv);
		writeFileSync(files.tb, tb);
		const texts = (o.extraText ?? []).map((t, i) => {
			const p = join(dir, `extra_${i}.sv`);
			writeFileSync(p, t);
			return p;
		});
		const sources = [
			...(o.extra ?? []),
			...texts,
			files.ref,
			files.sv,
			files.tb,
		];
		const cycles = o.cycles ?? 20000;
		const runs = [
			...(o.seeds ?? [1]).map((s) => [`+seed=${s}`, `+cycles=${cycles}`]),
			...(o.injectSeeds ?? []).map((s) => [
				`+seed=${s}`,
				`+cycles=${cycles}`,
				"+inject",
			]),
		];
		const outputs: string[] = [];
		if (o.tool === "iverilog") {
			const bin = join(dir, "sim.vvp");
			const b = Bun.spawnSync({
				cmd: [iverilog as string, "-g2012", "-s", "tb", "-o", bin, ...sources],
				stdout: "pipe",
				stderr: "pipe",
			});
			if (b.exitCode !== 0)
				return {
					ok: false,
					log: `build failed\n${b.stdout}${b.stderr}`,
					coverage,
					injected,
					compared,
				};
			for (const args of runs) {
				const r = Bun.spawnSync({
					cmd: [vvp as string, bin, ...args],
					stdout: "pipe",
					stderr: "pipe",
				});
				outputs.push(r.stdout.toString() + r.stderr.toString());
				if (r.exitCode !== 0) ok = false;
			}
		} else {
			const r = verilatorSim({
				dir: join(dir, "obj"),
				top: "tb",
				sources,
				runs: runs.map((args) => [
					...args,
					`+verilator+seed+${(args[0] ?? "").slice("+seed=".length)}`,
				]),
			});
			if (!r.buildOk)
				return { ok: false, log: r.buildLog, coverage, injected, compared };
			outputs.push(r.stdout + r.stderr);
			if (r.exitCode !== 0) ok = false;
			if ((r.stdout.match(/^PASS$/gm) ?? []).length !== runs.length) ok = false;
		}
		for (const text of outputs) {
			log += text;
			if (!/^PASS$/m.test(text)) ok = false;
			for (const m of text.matchAll(/^(COVI?) (\w+) (\d+)$/gm)) {
				const name = m[2] ?? "";
				const total = mods.find((x) => x.name === name)?.states ?? 0;
				const map = m[1] === "COV" ? coverage : injected;
				const prev = map.get(name)?.[0] ?? 0;
				map.set(name, [Math.max(prev, Number(m[3])), total]);
			}
		}
		return {
			ok,
			log,
			coverage,
			injected,
			compared,
			dir: o.keep ? dir : undefined,
		};
	} finally {
		if (!o.keep) rmSync(dir, { recursive: true, force: true });
	}
}
