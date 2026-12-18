import { describe, expect, test } from "bun:test";
import { compileBody, compileText } from "./fixtures/fsm/compile.ts";

test("one imported Bundle passes through two sub-FSMs and emits only flat ports", async () => {
	const sv = await compileText(
		`import { Sideband as Sb } from "./ports.mjs";
@FsmGroup
class G {
  async link({
    sbmsg = Sb,
  }) {
    let m;
    Take: m = await sbmsg.rx.pop();
    sbmsg.hold.set(m.code);
    Send: await sbmsg.tx.push(sbmsg.hold.val);
  }
  async session({
    sbmsg = Sb,
  }) {
    Link: await this.link({ sbmsg });
    sbmsg.rpl.pulse(1);
  }
  @Fsm
  async top({
    // sideband
    sbmsg = Sb,
  }) {
    while (true) {
      Idle: await Wait(sbmsg.go);
      Run: await this.session({ sbmsg });
    }
  }
}`,
		{
			"ports.mjs": `@SvEnum({ pkg: "lm_pkg", name: "code_e" })
class LmCode { static IDLE = 0; static RUN = 1; }
export const Sideband = Bundle({
  go: Input(1), rx: PopPort({ code: LmCode }), hold: Dff(LmCode),
  tx: PushPort(LmCode), rpl: Output(8),
});`,
		},
	);
	const header = sv.match(/module top\n[\s\S]*?\n\);/)?.[0];
	expect(header?.replace(/\s+/g, " ")).toBe(
		"module top import top_pkg::*; ( // clock and reset input logic clk, input logic rst_n, " +
			"// sideband input logic sbmsg_go, input logic sbmsg_rx_vld, output logic sbmsg_rx_rdy, " +
			"input lm_pkg::code_e sbmsg_rx_code, output lm_pkg::code_e sbmsg_hold, " +
			"output logic sbmsg_tx_vld, input logic sbmsg_tx_rdy, output lm_pkg::code_e sbmsg_tx_data, " +
			"output logic [7:0] sbmsg_rpl );",
	);
	expect(sv).toMatch(/assign sbmsg_rx_rdy\s+= state_val == RUN_LINK_TAKE;/);
	expect(sv).toMatch(/assign sbmsg_tx_data\s+= sbmsg_hold;/);
});

test("inline Bundle parameters bind by field name and keep repeated handles independent", async () => {
	const sv =
		await compileText(`const Pair = Bundle({ src: Input(4), tx: PushPort(4) });
@FsmGroup
class G {
  async send({
    pair = Bundle({ tx: PushPort(4), src: Input(4) }),
  }) {
    Send: await pair.tx.push(pair.src);
  }
  @Fsm
  async relay({
    left = Pair,
    right = Pair,
  }) {
    while (true) {
      A: await this.send({ pair: left });
      B: await this.send({ pair: right });
    }
  }
}`);
	expect(sv).toMatch(/assign left_tx_data\s+= left_src;/);
	expect(sv).toMatch(/assign right_tx_data\s+= right_src;/);
	expect(sv).toMatch(/assign left_tx_vld\s+= state_val == A_SEND;/);
	expect(sv).toMatch(/assign right_tx_vld\s+= state_val == B_SEND;/);
});

test("an Instance connects a bundled child register to the parent's flat Output", async () => {
	const sv = await compileBody(`@Fsm
async child({
  p = Bundle({ go: Input(1), latched: Dff(1) }),
}) {
  while (true) { Idle: await Wait(p.go); p.latched.set(1); }
}
@Fsm
async parent({
  io = Bundle({ go: Input(1), latched: Output(1) }),
}) {
  Instance(this.child, { p: io });
  while (true) { Halt: await Wait(ALWAYS_0); }
}`);
	expect(sv).toMatch(/\.p_go\s+\(io_go\)/);
	expect(sv).toMatch(/\.p_latched\s+\(io_latched\)/);
});

test("Caller forwards a reusable Bundle into the generated server", async () => {
	const sv =
		await compileText(`const Control = Bundle({ go: Input(1), done: Output(1) });
@FsmGroup
class G {
  async work({
    io = Control,
  }) {
    Start: await Wait(io.go);
    io.done.pulse();
  }
  @Fsm
  async top({
    ctrl = Control,
  }) {
    const worker = Caller(this.work, { io: ctrl });
    while (true) { Do: await worker.call({}); }
  }
}`);
	expect(sv).toMatch(/\.io_go\s+\(ctrl_go\)/);
	expect(sv).toMatch(/\.io_done\s+\(ctrl_done\)/);
	expect(sv).toMatch(/module top_worker\b[\s\S]*assign io_done\s+=/);
});

describe("Bundle diagnostics", () => {
	for (const [decl, error] of [
		["Bundle({})", "Bundle needs at least one field"],
		["Bundle({ x: Input(1), x: Output(1) })", "field x is declared twice"],
		["Bundle({ [x]: Input(1) })", "each Bundle field is name:"],
		["Bundle({ tx: Chan(8) })", "Bundle fields must be"],
		["Bundle({ x: Bundle({ a: Input(1) }) })", "Bundle fields must be"],
		[
			"Bundle({ tx: PushPort(1), tx_vld: Input(1) })",
			"name io_tx_vld is already used",
		],
		["Bundle({ go: Input(1) })", "Bundle io has no field ready"],
	] as const)
		test(decl, async () => {
			await expect(
				compileBody(`@Fsm
async top({
  io = ${decl},
}) {
  while (true) { Idle: await Wait(io.ready); }
}`),
			).rejects.toThrow(error);
		});

	for (const [expected, actual] of [
		["Output(1)", "Input(1)"],
		["Output(8)", "Output(7)"],
		["Dff(2, { fields: { busy: 0 } })", "Dff(2, { fields: { busy: 1 } })"],
		["Dff(1, { external: true })", "Dff(1)"],
		["PushPort({ data: 8 })", "PushPort(8)"],
		["PushPort({ code: Op })", "PushPort({ code: 1 })"],
	] as const)
		test(`cannot bind ${actual} to ${expected}`, async () => {
			await expect(
				compileText(`@SvEnum({ pkg: "op_pkg" })
class Op { static A = 0; static B = 1; }
@FsmGroup
class G {
  async sub({
    io = Bundle({ x: ${expected} }),
  }) { Stop: await Wait(ALWAYS_0); }
  @Fsm
  async top({
    io = Bundle({ x: ${actual} }),
  }) {
    while (true) { Run: await this.sub({ io }); }
  }
}`),
			).rejects.toThrow(/x\.mjs:\d+:\d+: incompatible Bundle field io\.x/);
		});
});
