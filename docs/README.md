# Autowire 文档

统一放在本目录。Agent 接手以 `bun index.ts help agent` 为准；命令总览 `bun index.ts help`。**格式与实现约束**以本目录文档为准（改约定时同步改 help 摘要）。

## 第一次使用

- [用 async/await 写可综合的 SystemVerilog：反压时，谁记住了那个字节？](blog/async-to-rtl.md) 从一笔 `0xA5` 传输读懂采样、等待和握手，附可以故意改错的仿真实验。
- [两个独立小实验](../demo/quickstart/README.md)：`ack` 与 `fault` 同拍时只报告一个结果；把看门狗超时字段从 8 位扩到 12 位，同时更新 RTL、C、UVM、SV 常量和 Excel。

## 总览

| 文档 | 内容 | 状态 |
|---|---|---|
| [architecture.md](./architecture.md) | 组件、流水线、MCP 双途径、入口阶段 | 已实现；生产包与类型 B 暂时不做 |
| [cli.md](./cli.md) | 命令形状：connect 是标准；每个插件自己的 `run` | 已落地 |

## 连接方言 · [`connect/`](./connect/)

| 文档 | 内容 | 状态 |
|---|---|---|
| [connect/html.md](./connect/html.md) | 骨架 / dump / 多模与多 HTML / identity | 已实现 |
| [connect/rules.md](./connect/rules.md) | template、rewrite、`inst_name`、param 折叠 | 已实现 |
| [connect/to-rules.md](./connect/to-rules.md) | `to`：net / const / open；identity | 已实现 |
| [connect/check.md](./connect/check.md) | check vs elaborate vs dump 职责清单 | 已实现 |
| [connect/lifecycle.md](./connect/lifecycle.md) | 生命周期钩子（高级） | 已实现 |
| [connect/tb-mod.md](./connect/tb-mod.md) | TB 顶层 `aw-tb-mod` / raw / include | **已落地** |
| [examples/connect/](./examples/connect/) | 作者面 + render 示意 | 草稿 |

## 工作区 · [`workspace/`](./workspace/)

| 文档 | 内容 | 状态 |
|---|---|---|
| [workspace/toml.md](./workspace/toml.md) | `autowire.toml`、三分产物目录、`[connect.*]` / `[sim.*]` | 已实现 |
| [workspace/web-ui.md](./workspace/web-ui.md) | `connect web` 布局与 GET 动作；页面不写盘 | 已实现 |

## 分析 sidecar · [`hdxml/`](./hdxml/)

| 文档 | 内容 | 状态 |
|---|---|---|
| [hdxml/rtlindex-xml.md](./hdxml/rtlindex-xml.md) | RtlIndex XML 契约 | 分析器已按此产出 |
| [hdxml/module-info.md](./hdxml/module-info.md) | DesignDb / 模块信息模型 | 已实现参考 |
| [hdxml/cli.md](./hdxml/cli.md) | hdxml `analysis` CLI | 已实现 |
| [hdxml/testing.md](./hdxml/testing.md) | fetch/scan/smoke 与错误基线 | 已实现 |

## 并列插件 · [`plugins/`](./plugins/)

| 文档 | 内容 | 状态 |
|---|---|---|
| [plugins/](./plugins/) | 类型 A 已落地；类型 B 展开 `aw-*` 暂时不做 | 类型 A 已落地 |
| [plugins/wishbone-regfile.md](./plugins/wishbone-regfile.md) | Wishbone regfile；SoT=TS `RegfileDef`；connect 用 `aw-inst` | 已落地 |
| [plugins/wishbone-bus.md](./plugins/wishbone-bus.md) | 块内 cfg 树；开放项暂时不动 | 已落地 |
| [plugins/wishbone-master.md](./plugins/wishbone-master.md) | Master 口：CDC / APB / JTAG；开放项暂时不动 | 已落地 |
| [examples/regfile/](./examples/regfile/) | Wishbone regfile 作者面 TS + 生成 SV 展示 | 示例 |

## 仿真 · [`dtsim/`](./dtsim/)

| 文档 | 内容 | 状态 |
|---|---|---|
| [dtsim/README.md](./dtsim/README.md) | `autowire dtsim` / `dtsim` 多调用名；`<project>/dt/` 放 testbench，`dt/config/` 放 TS 配置；filelist 展开、后端插件、环境隔离、判分；demo/dtsim、demo/soc、demo/hbm | 已落地 |

## 状态机 DSL · [`state/`](./state/)

| 文档 | 内容 | 状态 |
|---|---|---|
| [state/async-fsm.md](./state/async-fsm.md) | 用 `.mjs` 或 `.ts` 的 async/await 描述同步 RTL：端口默认值或 TypeScript 接口（§2.2.1），每个 `@Fsm` 进程一个控制状态，子流程平铺，独立进程显式例化。多条件等待和并行握手的区别见 §6.3 | P0、P1、P2 已落地（`plugin fsm run`，`demo/state/`）；不支持通用 `Promise.all`；P3 未实现 |

## 开发环境 · [`dev/`](./dev/)

| 文档 | 内容 | 状态 |
|---|---|---|
| [dev/windows-msys2.md](./dev/windows-msys2.md) | Windows：MSYS2 UCRT64 工具链、PATH、LF 行尾、原生 vs UCRT64 分工 | 已实现 |
| [dev/release.md](./dev/release.md) | 生产包：0.9.1 起发布 `hdxml` + `autowire.js`；obscura 等仍不做 | 部分落地 |
| [dev/core-perf.md](./dev/core-perf.md) | src/core 性能审查与优化记录（2026-09-29） | 已落地（#3 待单独处理） |
| [dev/typescript-roadmap.md](./dev/typescript-roadmap.md) | Wishbone 插件 TypeScript 评估、生成 RTL `-Wall` 现状、发射器 / 测试 / DSL 优化方向（2026-10-12） | 方向文；按 §4 顺序落地 |

## 实战与报告

| 文档 | 内容 | 状态 |
|---|---|---|
| [skills/autowire-soc-integration.md](./skills/autowire-soc-integration.md) | demo/soc 集成 / 验证 / MCP 调试 | 实战手册 |
| [skills/cdp-debug.md](./skills/cdp-debug.md) | CDP 无头浏览器驱动 connect 页面（步骤和坑） | 实战手册 |
| [skills/fsm-ip-integration.md](./skills/fsm-ip-integration.md) | 用 fsm DSL 写 IP 控制状态机：源码组织、共用 package、`_wrap` 与 regfile 对接、拆进程、命名、验证与坑（UCIe RDI 迁移） | 实战手册 |

## 不做

- 把连接关系写进 `autowire.toml`（toml 只做工程/RTL 宇宙配置）。
- 把 README 写成第二套约定却不改 `help/<topic>.txt` / 本目录约束文。
