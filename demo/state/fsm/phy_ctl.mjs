import { Dff, Fsm, FsmGroup, Input, Output, Wait } from "../.autowire/dsl/fsm/dsl.mjs";

@FsmGroup
export class PhyCtl {
  @Fsm({ statePrefix: "LPDDRPHY", stateEncoding: "onehot" })
  async phy_init({
    // control
    start = Input(1),
    ready = Dff(1),
    // calibration
    cal_done = Input(1),
    cal_req = Output(1),
  }) {
    while (true) {
      Idle:  await Wait(start);
      cal_req.pulse();
      Calib: await Wait(cal_done);
      ready.set(1);
      Ready: await Wait(!start);
      ready.set(0);
    }
  }

  @Fsm({ exportState: true, stateValues: { IDLE: 0, CALIB: 2, READY: 3 } })
  async phy_mon({
    // control
    start = Input(1),
    // calibration
    cal_done = Input(1),
    cal_req = Output(1),
  }) {
    while (true) {
      Idle:  await Wait(start);
      cal_req.pulse();
      Calib: await Wait(cal_done);
      Ready: await Wait(!start);
    }
  }
}
