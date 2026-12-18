import { ALWAYS_0, Dff, Escape, Fsm, FsmGroup, Input, Output, Wait, Wire } from "../.autowire/dsl/fsm/dsl.mjs";

@FsmGroup
export class EscapeCtl {
  /** Two work steps, repeated while more holds. */
  async work({
    more = Input(1),
    a_done = Input(1),
    b_done = Input(1),
  }) {
    do {
      Work0: await Wait(a_done);
      Work1: await Wait(b_done);
    } while (more);
  }

  /** The work with its recoverable error handled. */
  async work_or_recover({
    more = Input(1),
    a_done = Input(1),
    b_done = Input(1),
    err = Input(1),
    rec_done = Input(1),
    clr = Output(1),
  }) {
    await Escape(err, this.work({ more, a_done, b_done }));   // inner: recoverable error
    if (err) {                                // err still holds in the escape cycle
      clr.pulse();
      Recovery: await Wait(rec_done);         // recovered → back to the caller
    }
  }

  @Fsm
  async work_ctl({
    // control
    go = Input(1),
    more = Input(1),
    // work steps
    a_done = Input(1),
    b_done = Input(1),
    // error handling
    err = Input(1),
    fatal = Input(1),
    rec_done = Input(1),
    clr = Output(1),
    halt = Dff(1),
  }) {
    while (true) {
      IDLE: await Wait(go);                   // the first await is the reset state
      if (more) {
        // outer: fatal error, covers the work and the recovery
        await Escape(fatal, this.work_or_recover({ more, a_done, b_done, err, rec_done, clr }));
        if (fatal) {
          halt.set(1);
          FATAL: await Wait(ALWAYS_0);        // trap state: never leaves
        }
      }
    }
  }

  /** One run: started by go, ended by stop. */
  async run({
    go = Input(1),
    stop = Input(1),
    active = Dff(1),
  }) {
    IDLE: await Wait(go);
    active.set(1);
    Run:  await Wait(stop);
    active.set(0);
  }

  @Fsm
  async soft_rst_ctl({
    // control
    go = Input(1),
    stop = Input(1),
    active = Dff(1),
    // soft reset
    force_reset = Input(1),
    clean_start = Output(1),
    clean_done = Input(1),
  }) {
    while (true) {
      // covers every working state, entry IDLE included
      await Escape(force_reset, this.run({ go, stop, active }));
      if (force_reset) {
        active.set(0);                    // cleanup: the author decides what to clear
        clean_start.pulse();
        RESET: await Wait(clean_done);    // cleanup done → loop body end → IDLE
      }
    }
  }

  @Fsm
  async err_ctl({
    // control
    go = Input(1),
    more = Input(1),
    // work steps
    a_done = Input(1),
    b_done = Input(1),
    // error levels
    e0 = Input(1),
    e1 = Input(1),
    e2 = Input(1),
    // cleanup steps
    c0_done = Input(1),
    c1_done = Input(1),
    c2_done = Input(1),
    c0_start = Output(1),
    c1_start = Output(1),
    c2_start = Output(1),
  }) {
    const failed = Wire(e0 | e1 | e2);         // a compound condition gets a name first
    while (true) {
      IDLE: await Wait(go);
      if (more) {
        await Escape(failed, this.work({ more, a_done, b_done }));   // any level leaves the work
        if (failed) {
          if (e1 | e2) {                       // sampled in the escape cycle
            if (e2) {
              c2_start.pulse();
              Clean2: await Wait(c2_done);
            }
            c1_start.pulse();                  // level 2 done: fall through to level 1
            Clean1: await Wait(c1_done);
          }
          c0_start.pulse();                    // every path ends at level 0
          Clean0: await Wait(c0_done);         // loop body end → IDLE
        }
      }
    }
  }
}
