import { Bundle, Dff, Fsm, FsmGroup, Input, Output, SvEnum, Wait } from "../.autowire/dsl/fsm/dsl.mjs";

@SvEnum({ pkg: "reply_pkg", prefix: "K", width: 8, onehot: true })
export class RplKind {
  static ACTIVE = 0;
  static RETRAIN = 6;
}

const Sideband = Bundle({
  go: Input(1),
  rpl: Output(8),
  inner: Dff(16, { fields: { armed: 0, ans_active: 8 } }),
});

@FsmGroup
export class ReplyCtl {
  async respond({
    sbmsg = Sideband,
  }) {
    Accept: await Wait(sbmsg.go);
    if (sbmsg.inner.val.bits("armed")) {
      sbmsg.rpl.pulse(RplKind.ACTIVE);
      sbmsg.inner.set(sbmsg.inner.val.with({ armed: 0, ans_active: 1 }));
    } else {
      sbmsg.rpl.pulse(RplKind.RETRAIN);
      sbmsg.inner.set(sbmsg.inner.val.without({ ans_active: 1 }).with({ armed: 1 }));
    }
    Release: await Wait(!sbmsg.go);
  }

  @Fsm
  async reply_ctl({
    sbmsg = Sideband,
  }) {
    while (true) {
      Reply: await this.respond({ sbmsg });
    }
  }
}
