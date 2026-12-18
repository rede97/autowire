import {
  Access, Cell, CellDefault, Field, Regfile, RegfileDefault,
} from "./.autowire/dsl/wishbone-regfile/dsl.ts";

// Change just this width to 12, regenerate and compare all five views.
const timeoutBits = 8;

export const watchdog = Regfile(
  "watchdog",
  "Watchdog configuration",
  RegfileDefault.align(4).addrWidth(4),
  [
    Cell("CTRL", "Watchdog control", CellDefault.offset(0x00), [
      Field("enable", Access.RW, 1, "Enable the watchdog").reset(0),
      Field("timeout", Access.RW, timeoutBits, "Timeout in cycles").offset(8).reset(32),
    ]),
  ],
);
