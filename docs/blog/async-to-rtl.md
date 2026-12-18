# 用 async/await 写可综合的 SystemVerilog：反压时，谁记住了那个字节？

> 下面的实验用 Autowire v2.12.0。只看生成的 RTL 需要 Bun 和一个脚本；想把错误跑出来，再准备 Verilator 5 和 C++ 编译环境。所有示例都可以在本地运行。

假设上游给了你一个字节 `0xA5`，同时拉高 `go`。下一拍，上游就可以把 `data` 改成 `0x00`。下游是一个带 `valid/ready` 的 FIFO，恰好满了，过两拍才愿意接收。

你觉得 FIFO 最后会收到哪个字节？

```ts
Load: await Wait(p.go);
Send: await p.tx.push(p.data);
```

如果把这两行当成软件读，很容易选 `0xA5`：调用 `push` 时，参数的值应该已经传进去了。

**在这段硬件描述里，答案是 `0x00`。** `p.data` 是一根线。`push` 在等待期间驱动的是这根线，不会因为作者写了一个 `await` 就替他分配存储。

这个例子也是我设计 Autowire 的 FSM 语法时最在意的边界：我希望代码能像协议文档那样顺着读，但仍能一眼看出，哪一拍采样、哪里花了寄存器、什么条件下才算完成。

## 先把协议说清楚

这里有两个不同的接口。上游用电平 `go` 表示一次请求，控制器空闲且 `go` 为高的那个上升沿采样 `data`。`go` 可以一直保持到完成，但必须先拉低，控制器才能接下一笔。这个小接口没有排队能力，忙时不会额外接单。

下游按 `tx_vld && tx_rdy` 在时钟沿交接。发送端一旦拉高 `tx_vld`，在握手之前就得保持数据。`done` 也要和这次握手对齐，不能在刚看到 `go` 时就报完成。

如果上游本来就保证 `data` 一直稳定到握手，那开头的两行也可以是正确的。差别在于，**保存数据的责任属于哪一端**。

## 修复只需要一处存储

这是[完整示例的端口声明](https://github.com/rede97/autowire/blob/v2.12.0/demo/state/fsm/tx_ports.ts)。`held` 放在端口上是为了方便在波形里观察；如果不需要对外可见，也可以在方法里声明私有 `const held = Dff(8)`。

```ts
import type { Dff, Input, PushPort } from "../.autowire/dsl/fsm/dsl.ts";

export interface TxPorts {
  go: Input<1>;
  data: Input<8>;
  tx: PushPort<8>;
  held: Dff<8>;
}
```

把发送步骤改成下面这样：

```ts
async send(p: TxPorts) {
  const { data, held, tx } = p;
  Load: await Wait(p.go);
  held.set(data);
  Send: await tx.push(held.val);
}
```

在 `Load` 等到 `go`，离开 `Load` 的那个上升沿把 `data` 写进 `held`。进入 `Send` 后，FIFO 看到的就是寄存器输出。无论它等两拍还是二十拍，输入端的变化都不会传过去。

这里容易写出另一种看起来很接近的代码：`const payload = Wire(data)`。它只是给组合信号起名字。`const` 固定的是绑定，`Wire` 表示电路持续跟随输入；两者都没有保存历史数据的能力。

把这一点放到波形里看最清楚。表中信号取**各上升沿之前**的值，状态列也是该沿之前的当前状态。假定复位后 `held` 为零：

| 上升沿 | 当前步骤 | go | data | held | tx_vld | tx_rdy | done | 这个沿发生什么 |
|---|---|---:|---:|---:|---:|---:|---:|---|
| T0 | Load | 1 | A5 | 00 | 0 | 0 | 0 | 采样 A5，进入 Send |
| T1 | Send | 1 | 00 | A5 | 1 | 0 | 0 | FIFO 反压，保持 |
| T2 | Send | 1 | 00 | A5 | 1 | 1 | 1 | FIFO 接收 A5，进入 Release |
| T3 | Release | 1 | 00 | A5 | 0 | 1 | 0 | 请求还没撤，不重发 |
| T4 | Release | 0 | 00 | A5 | 0 | 1 | 0 | 回到 Load |

注意 T0 还没有握手。即使那时 FIFO 已经就绪，这份设计也要等进入 `Send` 才能传输。它适合控制路径；如果需求是每拍吞吐一个字节，要换成流水或带缓冲的接口，不能靠换语法得到吞吐率。

## 三层 async，几个状态寄存器？

[另一个文件](https://github.com/rede97/autowire/blob/v2.12.0/demo/state/fsm/typed_tx.ts) 里，`MainPorts` 继承 `TxPorts`，只增加一个完成脉冲 `done: Output<1>`。下面两个方法和 `send` 在同一个 `@FsmGroup` 类里：

```ts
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
```

`typed_tx → session → send` 看起来像三个异步任务。编译后，普通方法调用被展开到调用点。`Run` 和 `Write` 成为状态名前缀，不额外耗拍。`p` 也是编译期的端口集合，传进去不会多出一组 `p_` 信号。

在生成的 `TypedTx.sv` 里，可以直接搜到这三个名字：

```systemverilog
typedef enum logic [1:0] {
  RUN_WRITE_LOAD,
  RUN_WRITE_SEND,
  RELEASE
} typed_tx_state_e;
```

这里有**一个控制状态寄存器** `state_val`，还有一个保存数据的 8 位寄存器 `held`。下面摘录的是生成器实际写出的数据路径：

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

assign done = action.enter.RELEASE;
```

`enter.RELEASE` 不是“现在处在 `RELEASE`”。它是进入该状态的那次转移。这个例子里唯一能进入 `RELEASE` 的路径，就是在 `RUN_WRITE_SEND` 等到 `tx_rdy`。因此 `done` 与传输同拍，只脉冲一次。代价也很具体：这里有一条从 `tx_rdy` 到 `done` 的组合路径，接入真实 IP 时要检查时序。

这就是为什么我会在完成之后再写 `await Wait(!p.go)`。只要 `go` 没有撤销，就不应该把同一个高电平当成下一笔事务。要不要这一个状态，取决于上游契约。

## 如果另一个流程不能停呢？

假设 FIFO 在反压时，监控逻辑还要独立地接收错误报文、回应对端。那么把监控流程写成 `await this.monitor(p)` 就错了：调用方会等它结束。应该用独立的 `@Fsm` 实例和端口或通道通信。[请求端与服务端示例](https://github.com/rede97/autowire/blob/v2.12.0/demo/state/fsm/dump_svc.mjs) 展示了这种结构。

另一类需求是“等应答或超时，二者同拍时超时优先”。这只是一条控制流：

```ts
Response: await Wait(ack | timeout);
if (timeout) failed.pulse();
else ok.pulse();
```

`|` 决定何时离开，`if` 决定离开时做什么。换成 `ack & timeout` 并不会记住先来的那个脉冲。如果两个事件可以在不同拍到达，就需要有地方记录它们。这里没有 JavaScript 事件循环，也没有隐式的 `Promise.all`。

## 在自己的机器上把错误跑出来

在空目录里运行，下载固定版本，避免以后语法变化影响复现。`docs unpack` 会覆盖目标目录里的同名文件。

```sh
curl -fL https://github.com/rede97/autowire/releases/download/v2.12.0/autowire.js -o autowire.js
bun autowire.js docs unpack aw-demo
bun autowire.js plugin fsm run --workspace aw-demo/demo/state --only typed_tx
```

打开 `aw-demo/demo/state/gen/plugins/fsm/TypedTx.sv` 即可审查。生成这份 RTL 不需要 `hdxml`、浏览器、仿真器或者工程里的 `node_modules`。

如果装了 Verilator 5 和支持 C++ 协程的编译器，继续下载[自检 testbench](https://github.com/rede97/autowire/blob/v2.12.0/test/fixtures/fsm/typed_tx_tb.sv)：

```sh
curl -fL https://raw.githubusercontent.com/rede97/autowire/v2.12.0/test/fixtures/fsm/typed_tx_tb.sv -o typed_tx_tb.sv
verilator --binary --timing --top-module tb aw-demo/demo/state/gen/plugins/fsm/TypedTx.sv typed_tx_tb.sv
./obj_dir/Vtb
```

正常结果是 `PASS`。然后只改解包目录中的 `fsm/typed_tx.ts`，保留 `held.set(data)`，把发送的数据源换掉：

```diff
- Send: await tx.push(held.val);
+ Send: await tx.push(data);
```

重新执行 `plugin fsm run`、`verilator` 和 `./obj_dir/Vtb` 三条命令，**不要重新解包**。此时应该看到 `sender lost data during backpressure`。同样是 8 位，方向也对，编译器没有理由拒绝它；只有在输入确实变化、下游确实停顿时，这条协议错误才会暴露。

## 为什么选 Bun 和 TypeScript？

这里有两个独立的工程选择。TypeScript 的接口让我能把端口定义放在一处，让多个子流程按名字取用。Bun 则解决了另一件很实际的事：怎么把工具带进一台不能随便装软件的 EDA 服务器。

在有外网的机器上准备好对应平台的 Bun 可执行文件和 `autowire.js`，拷进自己的工具目录。把上面的 `bun` 换成 `./bun` 就可以在离线环境解包并生成 FSM。需要分析已有 RTL 时才加上 `hdxml`。不用申请 root 权限，也不用在目标机上从包管理器下载一棵依赖树。

这对仍在用 CentOS 7 的团队尤其有用。[Bun 官方安装说明](https://bun.com/docs/installation) 列出的兼容下限是 Linux 3.10、glibc 2.17，x64 还需要 SSE4.2；Autowire 随包提供的 Linux x64 `hdxml` 也以 glibc 2.17 为目标。上线前应在目标机检查 `uname -r`、`getconf GNU_LIBC_VERSION`、`./bun --version`，再实际生成一个小模块。生成器能跑，不代表这台机器的 C++ 工具链也能编译最新版 Verilator；两件事可以放在不同机器上做。

## 我会先拿什么试？

我会选一个已有自检 testbench 的控制器，保留原来的 SV，先换一个实现跑相同的激励。刻意让 `ready` 晚到，让 `go` 多停几拍，让成功和错误在同一个周期出现。再对照波形，检查多了哪些寄存器、哪些输出有组合路径，最后用项目自己的综合约束看结果。

在一次实际的 IP 控制逻辑迁移中，维护的源码从约 1850 行手写 RTL 变成约 850 行 DSL，生成了 5 个 SV 文件。[迁移记录](https://github.com/rede97/autowire/blob/v2.12.0/docs/skills/fsm-ip-integration.md) 里的这个数字只说明作者要维护多少文本，不说明面积更小或时序更好。仓库还有[新旧 RTL 逐拍差分仿真](https://github.com/rede97/autowire/blob/v2.12.0/test/fsm-equiv.test.ts)，它能发现回归，也不等价于形式证明。

如果只记住一个问题，我希望是：**等待的这几拍里，哪些值必须还在？** 把它们指出来，通常也就知道哪些地方需要 `Dff`，哪些地方一根 `Wire` 就够了。

[Autowire 项目](https://github.com/rede97/autowire) · [v2.12.0 下载](https://github.com/rede97/autowire/releases/tag/v2.12.0) · [FSM 语言规范](https://github.com/rede97/autowire/blob/v2.12.0/docs/state/async-fsm.md)
