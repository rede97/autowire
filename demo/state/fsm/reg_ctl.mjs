import { Dff, Fsm, FsmGroup, Input, Wait } from "../.autowire/dsl/fsm/dsl.mjs";

@FsmGroup
export class RegCtl {
  @Fsm
  async reg_demo({
    // control
    go = Input(1),
    // regfile field
    mode = Dff(8, { external: true }),
  }) {
    while (true) {
      IDLE:  await Wait(go);
      mode.set(0x5a);
      Check: await Wait(mode.val === 0x5a);
    }
  }
}
