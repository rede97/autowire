import { expect, test } from "bun:test";
import { compileBody, compileText } from "./fixtures/fsm/compile.ts";

test("named combinational logic follows the inputs without another state or register", async () => {
	const sv = await compileBody(`@Fsm
async controller({
  go = Input(1),
  ready = Input(1),
  error = Input(1),
  mode = Input(4),
  done = Output(1),
}) {
  const finish = Wire(ready | error);
  const target = Const(4, 3);
  while (true) {
    Idle: await Wait(go && !error);
    Run: await Wait(finish);
    if (!error) done.pulse();
    Mode: await Wait(mode === target);
    Release: await Wait(!go);
  }
}`);
	expect(sv).toMatch(/assign finish\s*= ready \| error;/);
	expect(sv).toContain("if (go && !error)");
	expect(sv).toContain("if (finish)");
	expect(sv).toContain("if (mode == 4'h3)");
	expect(sv).toContain("if (!go)");
	expect(sv.match(/always_ff @/g)).toHaveLength(1);
	expect(sv).toMatch(
		/\{\s+IDLE,\s+RUN,\s+MODE,\s+RELEASE\s+\} controller_state_e/,
	);
});

test("imported aliases preserve enum type and bit width through a guarded wait", async () => {
	const sv =
		await compileText(`import { Wait as Until, Wire as Net } from "./dsl.mjs";
@SvEnum({ pkg: "msg_pkg" })
class Op { static IDLE = 0; static READ = 1; }
@FsmGroup
class G {
  @Fsm
  async receive({
    a = Input(Op),
    b = Input(Op),
    choose = Input(1),
    abort = Input(1),
    data = Input(16),
    result = Output(8),
  }) {
    const selected = Net(choose ? a : b);
    const upper = Net(data.bits(15, 8));
    while (true) {
      Read: await Escape(abort, Until(selected === Op.READ));
      if (!abort) result.pulse(upper);
      Idle: await Until(selected === Op.IDLE);
    }
  }
}`);
	expect(sv).toMatch(/msg_pkg::op_e\s+selected;/);
	expect(sv).toMatch(/logic\s+\[7:0\]\s+upper;/);
	expect(sv).toMatch(/assign upper\s*= data\[15:8\];/);
	expect(sv).toContain("selected == msg_pkg::OP_READ");
	expect(sv).toContain("selected == msg_pkg::OP_IDLE");
});

for (const [statement, message] of [
	["await go.wait(0);", "Wait(!x)"],
	["await Wait();", "Wait(condition) takes one expression"],
	["await Wait(go, 1);", "Wait(condition) takes one expression"],
	["await Wait(mode);", "a condition is 1 bit, got 4"],
	["Wait(go);", "write await Wait(condition)"],
	["const c = go | stop;", "const c = Wire(go | stop);"],
	["const c = mode.bits(0);", "const c = Wire(mode.bits(0));"],
	["const c = Wire();", "Wire(expr) takes one expression"],
	["const c = Wire(go, stop);", "Wire(expr) takes one expression"],
	["const c = Wire(() => go | stop);", "ArrowFunctionExpression"],
	["await Wait(Wire(go | stop));", "Wire is a declaration"],
	["const c = Wire(go | stop);", "const c is never used"],
] as const) {
	test(`diagnose ${statement}`, async () => {
		await expect(
			compileBody(`@Fsm
async control({
  go = Input(1),
  stop = Input(1),
  mode = Input(4),
}) {
  while (true) {
    Idle: await Wait(go | stop);
    ${statement}
    Active: await Wait(mode === 3);
  }
}`),
		).rejects.toThrow(message);
	});
}
