import { expect, test } from "bun:test";
import { compileBody, compileDemo } from "./fixtures/fsm/compile.ts";

test("the reply bundle updates the flat register and pulses masks, not indices", async () => {
	const { sv } = await compileDemo("fsm/reply_ctl.mjs");
	expect(sv).toMatch(/output logic\s+\[7:0\]\s+sbmsg_rpl,/);
	expect(sv).toMatch(/output logic\s+\[15:0\]\s+sbmsg_inner\b/);
	expect(sv).toContain("if (sbmsg_inner[0])");
	expect(sv).toContain("(sbmsg_inner & 16'hfffe) | 16'h0100");
	expect(sv).toContain("(sbmsg_inner & 16'hfeff) | 16'h0001");
	expect(sv).toContain("<< reply_pkg::K_RETRAIN");
});

test("named updates preserve reserved bits, including above bit 31", async () => {
	const sv = await compileBody(`@Fsm
async update({
  go = Input(1),
  x = Dff(65, { external: true, fields: { top: 64, a: 2, b: 3, pending: 0 } }),
}) {
  const next = Wire(x.val.without({ a: 1, b: 1 }).with({ top: 1 }));
  while (true) {
    S: await Wait(go);
    if (next.bits("pending")) x.set(next.with({ pending: 0 }));
    T: await Wait(!go);
  }
}`);
	expect(sv).toContain(
		"(x_val & 65'h1fffffffffffffff3) | 65'h10000000000000000",
	);
	expect(sv).toContain("next[0]");
	expect(sv).toContain("next & 65'h1fffffffffffffffe");
});

test("a sub-FSM can name bits of its plain input without changing the port", async () => {
	const sv = await compileBody(`async sub({
  x = Input(16, { fields: { ready: 8 } }),
}) { S: await Wait(x.bits("ready")); }
@Fsm
async check_status({
  raw = Input(16),
}) {
  while (true) {
    Run: await this.sub({ x: raw });
    Wait: await Wait(!raw.bits(8));
  }
}`);
	expect(sv).toContain("if (raw[8])");
});

for (const [fields, update, message] of [
	["a: 16", "with({ a: 1 })", "out of range"],
	["a: 0, b: 0", "with({ a: 1 })", "bit 0 is already named"],
	["a: 0, a: 1", "with({ a: 1 })", "declared twice"],
	["a: 0", "with({ b: 1 })", "unknown bit field b"],
	["a: 0", 'bits("missing")', "unknown bit field missing"],
	["a: 0", "with({ a: 0, a: 1 })", "updated twice"],
	["a: 0", "with({ a: 2 })", "bit value must be 0 or 1"],
	["a: 0", "without({ a: 0 })", "without selects bits to clear"],
] as const) {
	test(`reject fields { ${fields} } and ${update}: ${message}`, async () => {
		await expect(
			compileBody(`@Fsm
async update({
  go = Input(1),
  x = Dff(16, { fields: { ${fields} } }),
}) {
  while (true) { S: await Wait(go); x.set(x.val.${update}); }
}`),
		).rejects.toThrow(message);
	});
}
