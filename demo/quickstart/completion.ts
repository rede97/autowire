import { Fsm, FsmGroup, type Input, type Output, Wait } from "./.autowire/dsl/fsm/dsl.ts";

interface Ports {
  start: Input<1>;
  ack: Input<1>;
  fault: Input<1>;
  launch: Output<1>;
  ok: Output<1>;
  failed: Output<1>;
}

@FsmGroup
export class Completion {
  @Fsm
  async completion(p: Ports) {
    while (true) {
      Idle: await Wait(p.start);
      p.launch.pulse();

      Response: await Wait(p.ack | p.fault);
      // An error wins even if the device acknowledges in the same cycle.
      if (p.fault) p.failed.pulse();
      else p.ok.pulse();

      Release: await Wait(!p.start);
    }
  }
}
