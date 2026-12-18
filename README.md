# Autowire

[![Release](https://img.shields.io/github/v/release/rede97/autowire)](https://github.com/rede97/autowire/releases/latest)
[![Release checks](https://github.com/rede97/autowire/actions/workflows/release.yml/badge.svg)](https://github.com/rede97/autowire/actions/workflows/release.yml)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)

**Write a controller as a sequence of handshakes. Get synthesizable SystemVerilog you can review, simulate and integrate with your existing RTL.**

[Try it](#generate-your-first-controller) · [Two small labs](demo/quickstart/README.md) · [SoC integration](#wire-up-existing-rtl) · [中文技术文章：反压时，谁记住了那个字节？](docs/blog/async-to-rtl.md)

### The FIFO isn't ready. Can the input change?

Your block sees `go` and an 8-bit word. The producer can change `data` on the next cycle, but the FIFO might stall for ten. This is the entire send step from [the TypeScript example](demo/state/fsm/typed_tx.ts):

```ts
async send(p: TxPorts) {
  const { data, held, tx } = p;
  Load: await Wait(p.go);
  held.set(data);
  Send: await tx.push(held.val);
}
```

`Wait` chooses **when** to capture. `Dff` supplies the storage. `push` holds valid until ready. The [caller](demo/state/fsm/typed_tx.ts) pulses `done` on acceptance and waits for `go` to drop before rearming.

Here is the corresponding part of the generated RTL:

```systemverilog
assign tx_vld  = state_val == RUN_WRITE_SEND;
assign tx_data = held;

always_ff @(posedge clk or negedge rst_n) begin : ff_held
  if (!rst_n) begin
    held <= 8'h00;
  end else if (action.enter.RUN_WRITE_SEND) begin
    held <= data;
  end
end
```

There is **one control state register** across `typed_tx`, `session` and `send`. Ordinary calls inline. Independent processes require explicit instances. The TypeScript is parsed, never executed; there is no JS runtime in the hardware.

## Generate your first controller

Start in an empty directory with [Bun](https://bun.com/docs/installation) on your path. Download the [single-file CLI](https://github.com/rede97/autowire/releases/latest/download/autowire.js), or run:

```sh
curl -fL https://github.com/rede97/autowire/releases/download/v2.12.0/autowire.js -o autowire.js
bun autowire.js docs unpack aw-demo
bun autowire.js plugin fsm run --workspace aw-demo/demo/state --only typed_tx
```

Open **`aw-demo/demo/state/gen/plugins/fsm/TypedTx.sv`**. Find `RUN_WRITE_LOAD`, `RUN_WRITE_SEND` and `RELEASE`. Compare them with `aw-demo/demo/state/fsm/typed_tx.ts`. No checkout, `bun install`, browser, simulator or RTL analyzer is needed to generate this file. Use a fresh destination for `docs unpack`; existing files at matching paths are overwritten.

**Try a change:** in the unpacked `fsm/tx_ports.ts`, change the three payload widths from `8` to `16`. Rerun the last command. The input, holding register and FIFO payload widen together; the handshake and three states stay the same.

[Port declarations](demo/state/fsm/tx_ports.ts) · [Self-checking testbench](test/fixtures/fsm/typed_tx_tb.sv) · [FSM language reference](docs/state/async-fsm.md) · [Upgrade notes](CHANGELOG.md)

## Pick one problem

Use just the part that fits your flow. An existing RTL project doesn't have to adopt all five commands.

| Problem | Start here | Result |
|---|---|---|
| `ack` and `fault` arrived together. Which one wins? | [Priority lab](demo/quickstart/README.md#1-ack-and-fault-arrive-together) · `plugin fsm run` | A controller with explicit priority and a self-checking SV testbench |
| Firmware and UVM disagree about a register field | [Register lab](demo/quickstart/README.md#2-a-register-field-grows-from-8-to-12-bits) · `plugin wishbone run` | Wishbone slave RTL, C header, UVM RAL, SV constants and Excel from one definition |
| Eight ports need the same rename | [SHA-256 wrapper](demo/soc/sot/connect/sha256wb.html) · `connect check` / `connect run` | Checked connections and a generated `.sv` wrapper |
| Which module instantiates this IP? | [RTL analysis](docs/hdxml/cli.md) · `analysis run` / `analysis deps` | A searchable, read-only index of your RTL |
| Which test failed, on which seed, and why? | [Runnable regression](demo/dtsim) · `dtsim regr` | Per-seed logs, graded results and rerun scripts |

The [two small labs](demo/quickstart/README.md) are in this repository and work with the v2.12.0 CLI. The release already includes [the FSM examples](demo/state), a [PicoRV32 SoC](demo/soc), a [16-channel HBM-style fabric](demo/hbm) and a [simulation demo with fake tools](demo/dtsim).

## Wire up existing RTL

A SHA-256 core exposes `hash0` through `hash7`. Its register block calls them `i_hash0` through `i_hash7`. One rule in the [connection source](demo/soc/sot/connect/sha256wb.html) maps the whole family:

```html
<aw-rewrite match="^i_hash(\d)$" to="hash$1" packed="auto"></aw-rewrite>
```

The CLI runs the HTML and script with an embedded DOM implementation. `connect check` reports problems without writing. `connect run` writes SystemVerilog. `connect web` is optional, for inspection only.

For this example, unpack the [hdxml binary for your platform](https://github.com/rede97/autowire/releases/tag/v2.12.0) and put it on `PATH` or set `HDXML_BIN`. From the directory used above:

```sh
cd aw-demo/demo/soc
bun ../../../autowire.js plugin wishbone run
bun ../../../autowire.js analysis run
bun ../../../autowire.js connect check sha256wb
bun ../../../autowire.js connect run sha256wb
```

Inspect `rtl/gen/connect/sha256wb.sv`. Keep generated wrappers and testbenches in the simulation filelist, separate from analysis inputs. [SoC walkthrough](docs/skills/autowire-soc-integration.md) · [HTML reference](docs/connect/html.md) · [Configuration](docs/workspace/toml.md)

## Offline use and CentOS 7

For an isolated EDA server, copy a compatible **Bun executable** and **`autowire.js`** into a user-writable tools directory. The release script includes its dependencies, documentation and runnable examples. No root install or package registry access is required on the target. For RTL analysis, also copy **`hdxml`**. Simulation uses your existing simulator and licenses.

For CentOS 7 / RHEL 7 x86-64, [Bun documents](https://bun.com/docs/installation) support down to Linux 3.10 and glibc 2.17; its x64 build needs SSE4.2. The [Linux x64 hdxml build](docs/dev/release.md) targets glibc 2.17. Check the actual host before rolling out; release CI runs on Ubuntu, not CentOS 7.

```sh
uname -r
getconf GNU_LIBC_VERSION
./bun --version
./bun autowire.js --version
./bun autowire.js help fsm
```

## Reference and development

- **CLI:** `bun autowire.js help topics` · [Command reference](docs/cli.md) · [Documentation index](docs/README.md)
- **AI agents:** `bun autowire.js help agent` gives the workspace contract. `init` writes `AGENTS-AUTOWIRE.md`. The same CLI and sources work without an agent.
- **Verification:** [Cycle tests](test/fsm-sim.test.ts) and [differential simulation against frozen RTL](test/fsm-equiv.test.ts) exercise the FSM compiler. These are simulation checks, not formal equivalence or timing sign-off.
- **More workflows:** [Register layout](docs/plugins/wishbone-regfile.md) · [Bus fabric](docs/plugins/wishbone-bus.md) · [Simulation and regression](docs/dtsim/README.md)

To develop Autowire itself, use a recursive checkout and Bun:

```sh
bun install --frozen-lockfile
bun run fetch:hdxml
bun run build:web
bun run lint
bun test
bun run build:js
```

The development entry is `bun index.ts`. See [contributor guidance](AGENTS.md), [Windows setup](docs/dev/windows-msys2.md) and the [release process](docs/dev/release.md).

[GPL-3.0](LICENSE)
