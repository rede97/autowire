// Differential test of the fsm generator: the RTL generated now against the
// reviewed reference RTL in test/fixtures/fsm/ref (frozen generator output), both
// driven by the same random inputs. A change of the generated text must not
// change a single output or state value.
//
// Refresh the reference after an intended behavior change of a demo source:
//   AW_FSM_REF_UPDATE=1 bun test test/fsm-equiv.test.ts
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileDemo, compileText, demo } from "./fixtures/fsm/compile.ts";
import { DRIVE_FUNCTIONS, DRIVES } from "./fixtures/fsm/drives_src.ts";
import { equivTb, equivTools, runEquiv } from "./fixtures/fsm/equiv.ts";

const REF = join(import.meta.dir, "fixtures/fsm/ref");
/** Reference file stem → demo source. */
const DEMOS: [string, string][] = [
	["CounterCtl", "counter_ctl"],
	["LoopCtl", "loop_ctl"],
	["RegCtl", "reg_ctl"],
	["MsgCtl", "msg_ctl"],
	["PhyCtl", "phy_ctl"],
	["DumpCheck", "dump_check"],
	["DumpSvc", "dump_svc"],
	["CfgLoad", "cfg_load"],
	["RegMgr", "reg_mgr"],
	["EscapeCtl", "escape_ctl"],
	["CmdCtl", "cmd_ctl"],
];

/** Every generated file with its reference, in one list. */
async function pairs(): Promise<{ stem: string; sv: string; ref: string }[]> {
	const out: { stem: string; sv: string }[] = [];
	for (const [stem, file] of DEMOS)
		out.push({ stem, sv: (await compileDemo(`fsm/${file}.mjs`)).sv });
	// compileText drops the 2-line file header; the reference was written the same way.
	out.push({ stem: "Drives", sv: await compileText(DRIVES) });
	return out.map((x) => {
		const path = join(REF, `${x.stem}.sv`);
		if (process.env.AW_FSM_REF_UPDATE) writeFileSync(path, x.sv);
		return { ...x, ref: readFileSync(path, "utf8") };
	});
}

describe("generated RTL equals the reference RTL in simulation", () => {
	test("the testbench pairs every module of both sides", async () => {
		const all = await pairs();
		const { mods } = equivTb({
			ref: all.map((x) => x.ref).join("\n"),
			sv: all.map((x) => x.sv).join("\n"),
		});
		const declared = all.flatMap((x) =>
			[...x.sv.matchAll(/^module (\w+)/gm)].map((m) => m[1] ?? ""),
		);
		expect(mods.map((m) => m.name).sort()).toEqual(declared.sort());
	});

	(equivTools.verilator ? test : test.skip)(
		"random stimulus: outputs and state registers match on every cycle",
		async () => {
			const all = await pairs();
			const r = runEquiv({
				ref: all.map((x) => x.ref).join("\n"),
				sv: all.map((x) => x.sv).join("\n"),
				extra: [join(demo, "rtl/dump_pkg.sv")],
				extraText: [DRIVE_FUNCTIONS],
				cycles: 30000,
				seeds: [1, 2, 3],
				// One more run that overwrites the state registers of both sides.
				injectSeeds: [4],
				// The action struct layout is not part of the contract.
				skip: (_m, port) => port === "action_o",
			});
			expect(r.ok, r.log.slice(0, 4000)).toBe(true);
			// The stimulus reaches every state of every machine.
			const missed = [...r.coverage].filter(
				([, [seen, total]]) => seen < total,
			);
			expect(missed).toEqual([]);
		},
		300_000,
	);

	// iverilog rejects `e <= c ? ENUM_A : ENUM_B` (CmdCtl) without a cast.
	(equivTools.iverilog ? test : test.skip)(
		"four-state values match as well (iverilog)",
		async () => {
			const all = (await pairs()).filter((x) => x.stem !== "CmdCtl");
			const r = runEquiv({
				tool: "iverilog",
				ref: all.map((x) => x.ref).join("\n"),
				sv: all.map((x) => x.sv).join("\n"),
				extra: [join(demo, "rtl/dump_pkg.sv")],
				extraText: [DRIVE_FUNCTIONS],
				cycles: 20000,
				seeds: [7],
				skip: (_m, port) => port === "action_o",
			});
			expect(r.ok, r.log.slice(0, 4000)).toBe(true);
		},
		300_000,
	);

	(equivTools.verilator ? test : test.skip)(
		"a changed output is reported",
		async () => {
			const sv = (await compileDemo("fsm/counter_ctl.mjs")).sv;
			const broken = sv.replace(
				"assign cnt_clr = action.enter.RUN;",
				"assign cnt_clr = action.enter.IDLE;",
			);
			expect(broken).not.toBe(sv);
			const r = runEquiv({ ref: sv, sv: broken, cycles: 2000 });
			expect(r.ok).toBe(false);
			expect(r.log).toContain("MISMATCH act_demo.cnt_clr");
		},
		120_000,
	);
});
