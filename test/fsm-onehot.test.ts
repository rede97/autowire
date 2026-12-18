import { expect, test } from "bun:test";
import { compileText } from "./fixtures/fsm/compile.ts";

const kinds = `@SvEnum({ pkg: "msg_pkg", prefix: "K", width: 8, onehot: true })
export class RplKind { static ACTIVE = 0; static RETRAIN = 6; }
`;

test("one-hot kinds share SV bit indices and drive plain vectors with sized masks", async () => {
	const sv = await compileText(`${kinds}
@FsmGroup
class G {
  @Fsm
  async send_reply({
    go = Input(1),
    flags = Input(RplKind),
    rpl = Output(8),
    clear = Output(RplKind),
  }) {
    while (true) {
      IDLE: await Wait(go);
      rpl.pulse(RplKind.ACTIVE);
      clear.pulse((flags | RplKind.RETRAIN) & ~RplKind.ACTIVE);
    }
  }
}`);
	expect(sv).toContain(`package msg_pkg;
  localparam int unsigned K_ACTIVE = 0;
  localparam int unsigned K_RETRAIN = 6;
endpackage`);
	expect(sv).toMatch(/input\s+logic \[7:0\]\s+flags/);
	expect(sv).toMatch(/output\s+logic \[7:0\]\s+clear/);
	// Bit index zero is a nonzero write, not an idle pulse to optimize away.
	expect(sv).toMatch(/assign rpl\s*=[^;]*\(8'h1 << msg_pkg::K_ACTIVE\)/);
	expect(sv).toContain("(flags | (8'h1 << msg_pkg::K_RETRAIN))");
	expect(sv).toContain("& ~(8'h1 << msg_pkg::K_ACTIVE)");
});

test("an imported one-hot class infers max index + 1 beyond 32 bits", async () => {
	const sv = await compileText(
		`import { WideFlags as F } from "./types.mjs";
@FsmGroup
class G {
  @Fsm
  async send_flags({
    go = Input(1),
    tx = PushPort(F),
  }) {
    while (true) {
      IDLE: await Wait(go);
      Send: await tx.push(F.HIGH);
    }
  }
}`,
		{
			"types.mjs": `@SvEnum({ pkg: "bits_pkg", onehot: true })
export class WideFlags { static HIGH = 40; static LOW = 1; }
@FsmGroup
export class Types {}`,
		},
	);
	expect(sv).toMatch(/output\s+logic \[40:0\]\s+tx_data/);
	expect(sv).toContain("(41'h1 << bits_pkg::WIDE_FLAGS_HIGH)");
	expect(sv).not.toContain("package bits_pkg;");
});

const group = "@FsmGroup\nexport class Types {}";

test("one-hot declarations do not reserve a typedef in a shared enum package", async () => {
	const sv = await compileText(`${kinds}
@SvEnum({ pkg: "msg_pkg", onehot: false, name: "rpl_kind_e" })
class Op { static NOP = 0; static SEND = 2; }
${group}`);
	expect(sv).toContain("localparam int unsigned K_RETRAIN = 6;");
	expect(sv).toContain("typedef enum logic [1:0] {");
	expect(sv).toContain("OP_SEND = 2'd2\n  } rpl_kind_e;");
});

const invalid: [string, string, string, string][] = [
	["duplicate index", "static B = 0;", "", "Flags.A and Flags.B are both 0"],
	["duplicate name", "static A = 1;", "", "Flags.A is declared twice"],
	["index at width", "static B = 8;", "width: 8", "index 8 is out of range"],
	["index at limit", "static B = 4096;", "", "index 4096 is out of range"],
	["negative index", "static B = -1;", "", "must be an integer literal"],
	["typedef name", "", 'name: "flags_e"', "emits no typedef"],
	["duplicate option", "", "onehot: false", "lists onehot twice"],
];
for (const [what, extra, opts, message] of invalid)
	test(`one-hot kinds reject ${what}`, async () => {
		const text = `@SvEnum({ pkg: "bits_pkg", onehot: true, ${opts} })
class Flags { static A = 0; ${extra} }
${group}`;
		await expect(compileText(text)).rejects.toThrow(message);
	});

test("a one-hot index cannot shadow a member or typedef in its package", async () => {
	await expect(
		compileText(`${kinds}@SvEnum({ pkg: "msg_pkg", prefix: "K" })
class Op { static ACTIVE = 1; }
${group}`),
	).rejects.toThrow("msg_pkg::K_ACTIVE is a member of RplKind too");
	await expect(
		compileText(`${kinds}@SvEnum({ pkg: "msg_pkg", name: "K_ACTIVE" })
class Op { static GO = 1; }
${group}`),
	).rejects.toThrow("package msg_pkg declares K_ACTIVE twice");
});

test("one-hot masks do not resize to fit a destination", async () => {
	await expect(
		compileText(`${kinds}@FsmGroup
class G {
  @Fsm
  async send_reply({
    go = Input(1),
    rpl = Output(7),
  }) {
    while (true) {
      IDLE: await Wait(go);
      rpl.pulse(RplKind.ACTIVE);
    }
  }
}`),
	).rejects.toThrow("width mismatch: expected 7, got 8");
});
