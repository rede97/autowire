import { Fsm, FsmGroup, type Output, Wait } from "../.autowire/dsl/fsm/dsl.ts";
import type { TxPorts } from "./tx_ports.ts";

interface MainPorts extends TxPorts {
  // completion
  done: Output<1>;
}

@FsmGroup
export class TypedTx {
  async send(p: TxPorts) {
    const { data, held, tx } = p;
    Load: await Wait(p.go);
    held.set(data);
    Send: await tx.push(held.val);
  }

  async session(p: MainPorts) {
    Write: await this.send(p);
    p.done.pulse();
  }

  @Fsm
  async typed_tx(p: MainPorts) {
    while (true) {
      Run: await this.session(p);
      Release: await Wait(!p.go);
    }
  }
}
