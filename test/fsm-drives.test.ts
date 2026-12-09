import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileText } from "./fixtures/fsm/compile.ts";
import { verilatorSim, verilatorTest } from "./fixtures/verilator.ts";

const SOURCE = `
export const gates = SvPackage("drive_functions", {
  gate: SvFunction({ args: { a: 1, b: 1, c: 1 }, ret: 1 }),
});
@FsmGroup
class G {
  @Fsm({ exportState: true })
  async drives({
    ready = Input(1),
    write = Input(1),
    choose = Input(1),
    loop = Input(1),
    abort = Input(1),
    fatal = Input(1),
    entered = Output(1),
    selected = Output(1),
    pulse = Output(1),
    saved = Dff(4),
    out = Dff(4, { external: true }),
    q = PushPort(4),
    p = PopPort(4),
  }) {
    const wait_cond = gates.gate(Const(1, 1), Const(1, 0), ready);
    const write_cond = gates.gate(Const(1, 1), Const(1, 0), write);
    let r;
    while (true) {
      try {
        Escape(fatal);
        try {
          Escape(abort);
          IDLE: await wait_cond.wait(1);
          if (write_cond) {
            if (choose) {
              out.set(5);
              saved.set(5);
            } else {
              out.set(6);
              saved.set(6);
            }
          }
          entered.pulse();
          if (loop) selected.pulse();
          Loop: while (true) {
            RUN: await ready.wait(0);
            if (loop) {
              pulse.pulse();
              continue Loop;
            }
            break;
          }
          SEND: await q.push(saved.val);
          TAKE: r = await p.pop();
          if (write_cond) out.set(r);
        } catch {
          out.set(0);
          ABORT_HOLD: await abort.wait(0);
        }
      } catch {
        out.set(15);
        FATAL_HOLD: await fatal.wait(0);
      }
    }
  }
  @Fsm({ exportState: true })
  async action_only({
    go = Input(1),
    retry = Input(1),
    act_en = Input(1),
    unrelated = Input(1),
    fired = Output(1),
    external = Dff(4, { external: true }),
    independent = Dff(4),
  }) {
    while (true) {
      START: await (go | retry).wait(1);
      if (act_en) external.set(3);
      independent.set(unrelated ? 9 : 4);
      fired.pulse();
    }
  }
  @Fsm({ exportState: true })
  async move_only({
    go = Input(1),
    again = Input(1),
  }) {
    while (true) {
      IDLE: await go.wait(1);
      Loop: while (true) {
        RUN: await go.wait(0);
        if (again) continue Loop;
        break;
      }
    }
  }
}
`;

const FUNCTIONS = `package drive_functions;
  function automatic logic gate(input logic a, b, c);
    return (a & b) | c;
  endfunction
endpackage
`;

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
    const cause = Select(1, { sb: Err.SB, tr: Err.TRAIN }, Err.LOCAL);
    while (true) {
      IDLE: await go.wait(1);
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
			writeFileSync(pkg, FUNCTIONS);
			writeFileSync(dut, await compileText(SOURCE));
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
			writeFileSync(pkg, FUNCTIONS);
			writeFileSync(dut, await compileText(SOURCE));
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
    const choice = Select(1, { a: Const(2, 1), b: 2 }, 0);
    while (true) {
      IDLE: await go.wait(1);
      named.pulse(choice);
      inline_value.pulse(Select(1, { a: 1, b: 2 }, 0));
      HOLD: await go.wait(0);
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
