// DSL source shared by fsm-drives.test.ts and fsm-equiv.test.ts: tinted writes,
// moves and nested escapes in one group.
export const DRIVES = `
export const gates = SvPackage("drive_functions", {
  gate: SvFunction({ args: { a: 1, b: 1, c: 1 }, ret: 1 }),
});
@FsmGroup
class G {
  /** The working flow: every kind of tinted write. */
  async flow({
    wait_cond = Input(1),
    write_cond = Input(1),
    ready = Input(1),
    choose = Input(1),
    loop = Input(1),
    entered = Output(1),
    selected = Output(1),
    pulse = Output(1),
    saved = Dff(4),
    out = Dff(4),
    q = PushPort(4),
    p = PopPort(4),
  }) {
    let r;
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
  }
  /** The flow under its abort escape; the abort hold is outside of it. */
  async flow_or_abort({
    wait_cond = Input(1),
    write_cond = Input(1),
    ready = Input(1),
    choose = Input(1),
    loop = Input(1),
    abort = Input(1),
    entered = Output(1),
    selected = Output(1),
    pulse = Output(1),
    saved = Dff(4),
    out = Dff(4),
    q = PushPort(4),
    p = PopPort(4),
  }) {
    await Escape(abort, this.flow({
      wait_cond, write_cond, ready, choose, loop,
      entered, selected, pulse, saved, out, q, p,
    }));
    if (abort) {
      out.set(0);
      ABORT_HOLD: await abort.wait(0);
    }
  }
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
    while (true) {
      await Escape(fatal, this.flow_or_abort({
        wait_cond, write_cond, ready, choose, loop, abort,
        entered, selected, pulse, saved, out, q, p,
      }));
      if (fatal) {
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

export const DRIVE_FUNCTIONS = `package drive_functions;
  function automatic logic gate(input logic a, b, c);
    return (a & b) | c;
  endfunction
endpackage
`;
