import type { Dff, Input, PushPort } from "../.autowire/dsl/fsm/dsl.ts";

/** Shared by the sender and its enclosing control flow. */
export interface TxPorts {
  // request
  go: Input<1>;
  data: Input<8>;
  // transmit
  tx: PushPort<8>;
  held: Dff<8>;
}
