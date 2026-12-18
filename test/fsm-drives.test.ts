import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileText } from "./fixtures/fsm/compile.ts";
import { DRIVE_FUNCTIONS, DRIVES } from "./fixtures/fsm/drives_src.ts";
import { verilatorSim, verilatorTest } from "./fixtures/verilator.ts";

test("Select(1, { cond: value, ... }, dflt) compiles to priority if / else if / else", async () => {
	const sv =
		await compileText(`@SvEnum({ pkg: "err_pkg", name: "err_e", prefix: "ERR" })
class Err { static SB = 0; static TRAIN = 1; static LOCAL = 2; }
@FsmGroup
class C {
  @Fsm
  async prio_ctl({
    go = Input(1),
    sb = Input(1),
    tr = Input(1),
    named = Output(Err),
    inline_v = Output(2),
  }) {
    const cause = Wire(Select(1, { sb: Err.SB, tr: Err.TRAIN }, Err.LOCAL));
    while (true) {
      IDLE: await Wait(go);
      named.pulse(cause);
      inline_v.pulse(Select(ALWAYS_1, { sb: Const(2, 1), tr: 2 }, 0));
    }
  }
}`);
	expect(sv).toContain(
		[
			"  always_comb begin : comb_cause",
			"    if (sb)      cause = err_pkg::ERR_SB;",
			"    else if (tr) cause = err_pkg::ERR_TRAIN;",
			"    else         cause = err_pkg::ERR_LOCAL;",
			"  end",
		].join("\n"),
	);
	expect(sv).toContain("always_comb begin : comb_state_sel_0");
	expect(sv).not.toContain("unique case (1'b1)\n      sb:");
});

verilatorTest(
	"conditional writes preserve independent predicates, moves and escapes",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "aw-fsm-drives-"));
		try {
			const pkg = join(dir, "drive_functions.sv");
			const dut = join(dir, "dut.sv");
			writeFileSync(pkg, DRIVE_FUNCTIONS);
			writeFileSync(dut, await compileText(DRIVES));
			const result = verilatorSim({
				dir,
				top: "tb",
				sources: [pkg, dut, join(import.meta.dir, "fixtures/fsm/drives_tb.sv")],
			});
			expect(result.buildOk, result.buildLog).toBe(true);
			expect(result.exitCode, result.stdout + result.stderr).toBe(0);
			expect(result.stdout).toContain("PASS");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
	120_000,
);

const iverilog = Bun.which("iverilog");
const vvp = Bun.which("vvp");
(iverilog && vvp ? test : test.skip)(
	"four-state conditional writes, moves, default recovery and Select(1, ...)",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "aw-fsm-four-state-"));
		try {
			const pkg = join(dir, "drive_functions.sv");
			const dut = join(dir, "dut.sv");
			const binary = join(dir, "sim.vvp");
			writeFileSync(pkg, DRIVE_FUNCTIONS);
			writeFileSync(dut, await compileText(DRIVES));
			const build = Bun.spawnSync({
				cmd: [
					iverilog as string,
					"-g2012",
					"-s",
					"tb",
					"-o",
					binary,
					pkg,
					dut,
					join(import.meta.dir, "fixtures/fsm/drives_tb.sv"),
				],
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(build.exitCode, build.stderr.toString()).toBe(0);
			const run = Bun.spawnSync({
				cmd: [vvp as string, binary],
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(run.exitCode, run.stdout.toString() + run.stderr.toString()).toBe(
				0,
			);
			expect(run.stdout.toString()).toContain("PASS");

			const prio = await compileText(`@FsmGroup
class C {
  @Fsm({ exportState: true })
  async prio_four({
    go = Input(1),
    a = Input(1),
    b = Input(1),
    named = Output(2),
    inline_value = Output(2),
  }) {
    const choice = Wire(Select(1, { a: Const(2, 1), b: 2 }, 0));
    while (true) {
      IDLE: await Wait(go);
      named.pulse(choice);
      inline_value.pulse(Select(1, { a: 1, b: 2 }, 0));
      HOLD: await Wait(!go);
    }
  }
}`);
			const prioFile = join(dir, "prio.sv");
			const prioTb = join(dir, "prio_tb.sv");
			writeFileSync(prioFile, prio);
			writeFileSync(
				prioTb,
				`module tb;
  logic clk = 0, rst_n = 0, go = 0, a = 0, b = 0;
  logic [1:0] named, inline_value;
  logic state_set_o;
  logic state_next_o, state_val_o;
  prio_four dut (.*);
  always #5 clk = ~clk;
  task automatic check(input logic av, bv, input logic [1:0] expected);
    a = av; b = bv; go = 1; #1;
    if (named !== expected || inline_value !== expected || state_set_o !== 1)
      $fatal(1, "Select(1) four-state priority a=%b b=%b: %b/%b", a, b, named, inline_value);
    @(posedge clk); #1; go = 0;
    @(posedge clk); #1;
    if (named !== 0 || inline_value !== 0 || state_set_o !== 0)
      $fatal(1, "Select(1) consumer active outside move");
  endtask
  initial begin
    @(posedge clk); #1; rst_n = 1;
    @(posedge clk); #1;
    check(0, 0, 0); check(0, 1, 2); check(1, 0, 1); check(1, 1, 1);
    check(1'bx, 1, 2); check(1'bz, 1, 2);
    check(1'bx, 0, 0); check(1'bz, 0, 0);
    check(1, 1'bx, 1); check(1, 1'bz, 1);
    $display("PASS"); $finish;
  end
endmodule
`,
			);
			const prioBuild = Bun.spawnSync({
				cmd: [
					iverilog as string,
					"-g2012",
					"-s",
					"tb",
					"-o",
					binary,
					prioFile,
					prioTb,
				],
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(prioBuild.exitCode, prioBuild.stderr.toString()).toBe(0);
			const prioRun = Bun.spawnSync({
				cmd: [vvp as string, binary],
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(
				prioRun.exitCode,
				prioRun.stdout.toString() + prioRun.stderr.toString(),
			).toBe(0);
			expect(prioRun.stdout.toString()).toContain("PASS");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
	30_000,
);
