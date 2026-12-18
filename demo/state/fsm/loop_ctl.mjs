import { Fsm, FsmGroup, Input, Output, Wait } from "../.autowire/dsl/fsm/dsl.mjs";

@FsmGroup
export class LoopCtl {
  @Fsm
  async burst_ctl({
    // control
    go = Input(1),
    more = Input(1),
    // request
    req_rdy = Input(1),
    req = Output(1),
    // burst beats
    burst = Input(1),
    beat_vld = Input(1),
    beat_ack = Output(1),
    ack = Input(1),
  }) {
    while (true) {
      IDLE: await Wait(go);
      while (more) {
        req.pulse();
        Fetch: await Wait(req_rdy);
        while (burst) {
          Beat: await Wait(beat_vld);
          beat_ack.pulse();
        }
        Ack: await Wait(ack);
      }
    }
  }

  @Fsm
  async scan_ctl({
    // control
    go = Input(1),
    ack = Input(1),
    // rows
    row_more = Input(1),
    row_rdy = Input(1),
    // columns
    col_more = Input(1),
    col_rdy = Input(1),
    hit = Input(1),
    // result
    found = Output(1),
  }) {
    while (true) {
      IDLE: await Wait(go);
      Outer: while (row_more) {
        Row: await Wait(row_rdy);
        while (col_more) {
          Col: await Wait(col_rdy);
          if (hit) break Outer;   // found: stop the whole scan
        }
      }
      found.pulse();
      Report: await Wait(ack);
    }
  }
}
