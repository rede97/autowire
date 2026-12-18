import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkspace } from "../src/workspace.ts";
import { compileDemo, compileText, demo } from "./fixtures/fsm/compile.ts";

const typed = (text: string, imports?: Record<string, string>) =>
	compileText(text, imports, "main.ts");

test("typed and default declarations generate identical ports, actions and states", async () => {
	const body = `{
    while (true) {
      Idle: await Wait(go);
      held.set(data);
      Send: await tx.push(held.val);
      done.pulse();
    }
  }`;
	const original = await compileText(`@FsmGroup class G {
  @Fsm async main({
    go = Input(1),
    data = Input(8),
    held = Dff(8, { reset: 5 }),
    tx = PushPort(8),
    done = Output(1),
  }) ${body}
}`);
	const types = `interface Ports {
  go: Input<1>;
  data: Input<8>;
  held: Dff<8, { reset: 5 }>;
  tx: PushPort<8>;
  done: Output<1>;
}`;
	const keys = "go, data, held, tx, done";
	const destructured = await typed(
		`${types}\n@FsmGroup class G { @Fsm async main({ ${keys} }: Ports) ${body} }`,
	);
	const object = await typed(
		`${types}\n@FsmGroup class G { @Fsm async main(p: Ports) ${body.replace("{", `{ const { ${keys} } = p;`)} }`,
	);
	expect(destructured).toBe(original);
	expect(object).toBe(original);
});

test("two levels of forwarding only expose the callee's named ports, with no handle prefix", async () => {
	const { sv } = await compileDemo("fsm/typed_tx.ts");
	expect(sv).toContain("RUN_WRITE_LOAD");
	expect(sv).toContain("RUN_WRITE_SEND");
	expect(sv).toMatch(/input\s+logic\s+\[7:0\]\s+data,/);
	expect(sv).toMatch(/output\s+logic\s+\[7:0\]\s+tx_data,/);
	expect(sv).toMatch(/held <= data;/);
	expect(sv).not.toContain("p_go");
	expect(sv.match(/always_ff .*ff_state/g)).toHaveLength(1);
});

test("an imported interface resolves its own enum, struct, channel and aliases", async () => {
	const sv = await typed(
		`import type { Ports as Bus } from "./ports.ts";
@FsmGroup class G {
  @Fsm({wrap: true}) async relay(p: Bus) {
    const { out: result } = p;
    let item;
    while (true) {
      Idle: await Wait(p.incoming.valid);
      p.saved.set(p.incoming);
      Read: item = await p.rx.pop();
      result.pulse(item.value.with({ valid: item.last }));
      Write: await p.tx.push(p.saved.val);
    }
  }
}`,
		{
			"ports.ts": `import type { Packet } from "./data.mjs";
import type { Input as In } from "./dsl.ts";
export interface Ports {
  incoming: In<Packet>;
  rx: PopPort<{value: Packet; last: 1}>;
  tx: PushPort<Packet>;
  saved: Dff<Packet>;
  out: Output<Packet>;
}`,
			"data.mjs": `@SvEnum({pkg: "io_pkg"}) class Op { static READ = 0; static SEND = 1; }
@SvStruct({pkg: "io_pkg"}) export class Packet { valid = 1; op = Op; data = 6; }`,
		},
	);
	expect(sv).toMatch(/input\s+io_pkg::packet_t\s+rx_value/);
	expect(sv).toContain("rx_value.op");
	expect(sv).toContain("rx_value.data");
	expect(sv).toMatch(/output\s+logic\s+\[7:0\]\s+out/);
});

test("typed Instance and Caller own independent bindings of the same interface", async () => {
	const sv = await typed(`interface Handshake { go: Input<1>; done: Output<1> }
interface Parent extends Handshake { start: Input<1>; ack: Output<1> }
@FsmGroup class G {
  @Fsm async child(p: Handshake) {
    while (true) { Idle: await Wait(p.go); p.done.pulse(); }
  }
  async work(p: Handshake) {
    WaitGo: await Wait(p.go);
    p.done.pulse();
    return p.go;
  }
  @Fsm async parent(p: Parent) {
    Instance(this.child, p);
    const worker = Caller(this.work, {done: p.ack});
    while (true) { Run: await worker.call({go: p.start}); }
  }
}`);
	expect(sv).toMatch(
		/child u_child [\s\S]*?\.go\s+\(go\)[\s\S]*?\.done\s+\(done\)/,
	);
	expect(sv).toMatch(/parent_worker u_worker [\s\S]*?\.done\s+\(ack\)/);
	expect(sv).toContain("module parent_worker");
	expect(sv).toContain("arg_go_val");
});

test("typed forwarding does not mark an unused top-level input as read", async () => {
	await expect(
		typed(`interface P { go: Input<1>; spare: Input<1> }
@FsmGroup class G {
  async run(p: P) { S: await Wait(p.go); }
  @Fsm async top(p: P) { while (true) { Run: await this.run(p); } }
}`),
	).rejects.toThrow("input spare is never read");
});

for (const [type, reason] of [
	["x: Input<2>", "incompatible port x"],
	["x: Output<1>", "incompatible port x"],
	["y: Input<1>", "missing x"],
] as const) {
	test(`reject incompatible forwarding: ${type}`, async () => {
		await expect(
			typed(`interface Sub { x: Input<1> }
interface Top { ${type} }
@FsmGroup class G {
  async sub(p: Sub) { S: await Wait(p.x); }
  @Fsm async top(p: Top) { while (true) { S: await this.sub(p); } }
}`),
		).rejects.toThrow(reason);
	});
}

test("diagnostics keep the original source line, including interface declarations", async () => {
	await expect(
		typed(`interface P { go: Input<1> }
@FsmGroup class G {
  @Fsm async top(p: P) {
    while (true) { S: await Wait(p.missing); }
  }
}`),
	).rejects.toThrow(/main\.ts:5:\d+: port object has no field missing/);
});

for (const [decl, reason] of [
	["interface P { go?: Input<1> }", "required field"],
	["interface P { go: Input<0> }", "width must be"],
	["interface P { go: Input<1 | 2> }", "unsupported port type argument"],
	["interface P { go: Incorrect<1> }", "unknown port type"],
	["interface P { go: Input<1>; go: Output<1> }", "declared twice"],
	["interface P extends Q {} interface Q extends P {}", "inheritance cycle"],
	["interface P { saved: Dff<4, { reset: 16 }> }", "reset value does not fit"],
] as const) {
	test(`diagnose malformed interface: ${decl}`, async () => {
		await expect(
			typed(`${decl}
@FsmGroup class G {
  @Fsm async main(p: P) { while (true) { S: await Wait(ALWAYS_1); } }
}`),
		).rejects.toThrow(reason);
	});
}

test("explicit connections keep named bit access and a typed external Dff", async () => {
	const sv =
		await typed(`interface Reg { value: Dff<8, {external: true; fields: { enable: 2 }}> }
interface IO extends Reg { request: Input<1> }
@FsmGroup class G {
  clear(p: Reg) { p.value.set(p.value.val.without({enable: 1})); }
  @Fsm async top(p: IO) {
    while (true) {
      S: await Wait(p.request);
      this.clear({ value: p.value });
    }
  }
}`);
	expect(sv).toMatch(/input\s+logic\s+\[7:0\]\s+value_val/);
	expect(sv).toContain("value_val & 8'hfb");
});

test("the FSM workspace accepts mixed source languages and rejects conflicting source keys", async () => {
	const config = await loadWorkspace(join(demo, "autowire.toml"));
	expect(config.fsmSources.find((s) => s.id === "typed_tx")?.source).toBe(
		join(demo, "fsm", "typed_tx.ts"),
	);
	const dir = mkdtempSync(join(tmpdir(), "aw-typed-"));
	try {
		const file = join(dir, "autowire.toml");
		for (const [keys, reason] of [
			['ts="a.ts"\nmjs="a.mjs"', "exactly one"],
			["", "exactly one"],
			['ts="foo.mjs"', "a .ts file"],
			['mjs="foo.ts"', "a .mjs file"],
		] as const) {
			writeFileSync(file, `[workspace]\nname="typed"\n[fsm.main]\n${keys}\n`);
			await expect(loadWorkspace(file)).rejects.toThrow(reason);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
