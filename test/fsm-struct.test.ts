import { expect, test } from "bun:test";
import { compileDemo, compileText } from "./fixtures/fsm/compile.ts";

const types = `@SvEnum({ pkg: "io_pkg", width: 2 })
export class Op { static READ = 0; static WRITE = 1; }
@SvStruct({ pkg: "io_pkg" })
export class Item { op = Op; data = 6; }`;

test("a nested struct stays one port; only the wrapper uses logic vectors", async () => {
	const demo = await compileDemo("fsm/packet_ctl.mjs");
	const files = demo.render([], true);
	const pkg = files.find((f) => f.stem === "PacketCtl")?.sv ?? "";
	const sv = files.find((f) => f.stem === "packet_ctl")?.sv ?? "";
	expect(pkg).toMatch(
		/typedef struct packed \{\s+op_e\s+op;\s+logic \[4:0\]\s+tag;\s+\} header_t;/,
	);
	expect(pkg).toMatch(
		/typedef struct packed \{\s+logic\s+valid;\s+header_t\s+header;\s+logic \[7:0\]\s+data;\s+\} packet_t;/,
	);
	expect(sv).toMatch(/input\s+packet_pkg::packet_t\s+req,/);
	expect(sv).toMatch(/output\s+packet_pkg::packet_t\s+tx_data,/);
	expect(sv).toContain("req.header.op == packet_pkg::OP_WRITE");
	expect(sv).toMatch(
		/module packet_ctl_wrap[\s\S]*input\s+logic \[15:0\]\s+req,/,
	);
	expect(sv).toContain("packet_pkg::packet_t'(req)");
	expect(sv).not.toContain("req_header");
});

test("an imported alias packs in declaration order and preserves the types of fields", async () => {
	const sv = await compileText(
		`import { Item as Entry, Op } from "./types.mjs";
@SvStruct({ pkg: "frame_pkg" })
class Frame { valid = 1; payload = Entry; }
@FsmGroup
class G {
  @Fsm({ pkg: "frame_pkg" })
  async send({
    a = Input(Entry),
    b = Input(Entry),
    f = Output(Frame),
    go = Input(1),
  }) {
    const selected = Wire(go ? a : b);
    while (true) {
      Send: await Wait(selected.op === Op.WRITE);
      f.pulse({ payload: {data: selected.data, op: Op.READ}, valid: 1 });
    }
  }
}`,
		{ "types.mjs": types },
	);
	expect(sv).toMatch(/io_pkg::item_t\s+payload;/);
	expect(sv).toMatch(/io_pkg::item_t\s+selected;/);
	expect(sv).toContain("io_pkg::item_t'({io_pkg::OP_READ, selected.data})");
	expect(sv).not.toContain("package io_pkg;");
});

test("a Caller carries the original type through its request, private Dff and response", async () => {
	const sv = await compileText(`${types}
@FsmGroup
class G {
  async transform({
    x = Input(Item),
  }) {
    Hold: await Wait(ALWAYS_1);
    return x.with({op: Op.WRITE});
  }
  @Fsm
  async relay({
    rx = PopPort(Item),
    tx = PushPort(Item),
    tag = Output(6),
  }) {
    const service = Caller(this.transform, {});
    const saved = Dff(Item);
    let incoming;
    let outgoing;
    while (true) {
      Read: incoming = await rx.pop();
      saved.set(incoming);
      Latch: await Wait(ALWAYS_1);
      Call: outgoing = await service.call({x: saved.val});
      tag.pulse(outgoing.data);
      saved.set(outgoing);
      Send: await tx.push(saved.val);
    }
  }
}`);
	expect(sv).toMatch(/input\s+io_pkg::item_t\s+req_x/);
	expect(sv).toMatch(/output\s+io_pkg::item_t\s+rsp_data/);
	expect(sv).toContain("service_rsp_data.data");
	expect(sv).toContain("arg_x_val.data");
});

test("struct channel instances and SV function results keep named types and late wire names", async () => {
	const sv = await compileText(`${types}
const svc = SvPackage("svc_pkg", { convert: SvFunction({args: {x: Item}, ret: Item}) });
@FsmGroup
class G {
  @Fsm
  async worker({
    q = PopPort(Item),
    y = Output(6),
  }) {
    let x;
    while (true) { Take: x = await q.pop(); y.pulse(x.data); }
  }
  @Fsm
  async main({
    x = Input(Item),
    y = Output(6),
    msb = Output(1),
  }) {
    const pipe = Chan(Item);
    Instance(this.worker, {q: pipe.rx, y});
    const mapped = Wire(svc.convert(x));
    while (true) {
      Send: await pipe.push(mapped);
      msb.pulse(mapped.data.bits(5));
    }
  }
}`);
	expect(sv).toContain("fn_convert_0.data[5]");
	expect(sv).toMatch(/io_pkg::item_t\s+pipe_data;/);
	expect(sv).toContain("q_data");
	expect(sv).not.toContain("fn#");
});

for (const [field, error] of [
	["", "at least one field"],
	["a = 0;", "width must be"],
	["a = 4096; b = 1;", "exceeds 4096"],
	["a = 1; a = 2;", "Bad.a is declared twice"],
	["a = Bad;", "recursive"],
	["a = Unknown;", "unknown type Unknown"],
	["static a = 1;", "non-static"],
	["a = Input(1);", "width or type"],
] as const) {
	test(`reject invalid packed declaration: ${field}`, async () => {
		await expect(
			compileText(
				`@SvStruct({pkg:"p"}) class Bad { ${field} } @FsmGroup class G {}`,
			),
		).rejects.toThrow(error);
	});
}

for (const [expr, error] of [
	["{ op: Op.READ }", "missing field data"],
	["{ op: Op.READ, data: 0, extra: 1 }", "has no field extra"],
	["{ op: Op.READ, data: 0, data: 1 }", "duplicate field data"],
	["{ op: 1, data: 0 }", "expected a Op value"],
	["x.with({ data: 64 })", "does not fit in 6"],
	["x.without({ data: 1 })", "cannot clear struct fields"],
	["x.unknown", "Item has no field unknown"],
	["x | x", "read a field of Item"],
	["other", "expected a Item struct value"],
	["Const(8, 0)", "expected a Item struct value"],
	["sel ? other : x", "same struct type"],
] as const) {
	test(`reject invalid Item value: ${expr}`, async () => {
		await expect(
			compileText(`${types}
@SvStruct({ pkg: "io_pkg" }) class Other { op = Op; data = 6; }
@FsmGroup class G {
  @Fsm async send({
    x = Input(Item),
    other = Input(Other),
    sel = Input(1),
    y = Output(Item),
  }) { while (true) { S: await Wait(sel); y.pulse(${expr}); } }
}`),
		).rejects.toThrow(error);
	});
}
