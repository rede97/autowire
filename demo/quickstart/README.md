# Two RTL problems you can reproduce locally

These labs use the [v2.12.0 release](https://github.com/rede97/autowire/releases/tag/v2.12.0) with the source files in this directory. They were added **after** that release, so use the checkout for the lab files, not the copy of `demo/` embedded in v2.12.0. No submodules, dependency installation, `hdxml` or browser needed.

```sh
git clone --depth 1 https://github.com/rede97/autowire.git
cd autowire
curl -fL https://github.com/rede97/autowire/releases/download/v2.12.0/autowire.js -o autowire.js
cd demo/quickstart
```

On an offline host, copy this directory and the script instead. The commands below assume the script is two directories up. Both labs use [the same workspace](autowire.toml) and can be run independently.

## 1. ACK and fault arrive together

A device can finish with `ack`, `fault`, or both. A pair of independent `if` statements could report both success and failure. [completion.ts](completion.ts) makes one decision:

```ts
Response: await Wait(p.ack | p.fault);
if (p.fault) p.failed.pulse();
else p.ok.pulse();
```

```sh
bun ../../autowire.js plugin fsm run
```

Open `gen/rtl/fsm/Completion.sv`. The controller launches once, waits in `RESPONSE`, then waits in `RELEASE` for `start` to go low. The two outcomes share the same transition. The device must hold a response until `RESPONSE` or assert it after launch; a pulse confined to the launch cycle is not captured.

With Verilator 5 and a C++ toolchain, run [the self-checking testbench](completion_tb.sv):

```sh
verilator --binary --timing --top-module tb gen/rtl/fsm/Completion.sv completion_tb.sv
./obj_dir/Vtb
```

```text
ack=1 fault=0 -> ok=1 failed=0
ack=0 fault=1 -> ok=0 failed=1
ack=1 fault=1 -> ok=0 failed=1
PASS
```

**Break it deliberately.** Replace the two outcome lines with `if (p.ack) p.ok.pulse(); else p.failed.pulse();`. Regenerate and rerun. The first two cases still pass; the third catches the priority reversal. This is a protocol decision, not something the compiler can infer.

## 2. A register field grows from 8 to 12 bits

The hardware team widened the watchdog timeout. Which C header, UVM field and spreadsheet need updating? In this example the only edit is in [watchdog.ts](watchdog.ts).

```sh
bun ../../autowire.js plugin wishbone run
```

Change `const timeoutBits = 8;` to `const timeoutBits = 12;` and run the same command again. The field still starts at bit 8. Check these five views of `CTRL` at offset `0x00`:

| Generated file | What to look for after the change |
|---|---|
| `gen/rtl/wishbone/regfile/watchdog_regfile.sv` | 12-bit timeout field |
| `gen/fw/regfile/watchdog.h` | `TIMEOUT` occupies bits 19:8 |
| `gen/ral/regfile/ral_WATCHDOG.sv` | UVM field width 12, LSB 8 |
| `gen/sv_reg/regfile/watchdog_pkg.sv` | `CTRL_TIMEOUT_MASK` changes from `0x0000ff00` to `0x000fff00` |
| `gen/registers.xlsx` | Timeout row with the updated range |

`enable` stays at bit 0 and the timeout reset value stays at 32 cycles. The exports share one layout; firmware still needs to be rebuilt against the new header. Unlike FSM sources, the Wishbone definition is **executed** as TypeScript, so use trusted inputs.

[Back to Autowire](https://github.com/rede97/autowire) · [FSM reference](../../docs/state/async-fsm.md) · [Register layout](../../docs/plugins/wishbone-regfile.md)
