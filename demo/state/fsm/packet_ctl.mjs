import { Dff, Fsm, FsmGroup, Input, Output, PushPort, SvEnum, SvStruct, Wait, Wire } from "../.autowire/dsl/fsm/dsl.mjs";

@SvEnum({ pkg: "packet_pkg", width: 2 })
export class Op {
  static IDLE = 0;
  static WRITE = 1;
  static ACK = 2;
}

@SvStruct({ pkg: "packet_pkg" })
export class Header {
  op = Op;
  tag = 5;
}

/** Packed from MSB to LSB: valid, header.op, header.tag, data. */
@SvStruct({ pkg: "packet_pkg", name: "packet_t" })
export class Packet {
  valid = 1;
  header = Header;
  data = 8;
}

@FsmGroup
export class PacketCtl {
  @Fsm({ wrap: true })
  async packet_ctl({
    req = Input(Packet),
    tx = PushPort(Packet),
    rsp = Output(Packet),
    held = Dff(Packet),
  }) {
    const accept = Wire(req.valid & (req.header.op === Op.WRITE));
    while (true) {
      Idle: await Wait(accept);
      held.set(req);
      Send: await tx.push(held.val);
      rsp.pulse({
        valid: 1,
        header: held.val.header.with({ op: Op.ACK }),
        data: held.val.data,
      });
      held.set(held.val.with({ valid: 0 }));
      Release: await Wait(!req.valid);
    }
  }
}
