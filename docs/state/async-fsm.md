# async/await 状态机 DSL 设计（草案）

> **核心约束：每个 `@Fsm` 进程只有一个当前控制状态。** `async` / `await` 描述同步硬件的控制流，不启动后台任务。独立推进的流程要显式例化（§1.1）。当前不支持 Future 和 `Promise.all`；并行握手的设计边界见 §6.3。
> 已支持的语法见 `help fsm`，可运行示例见 `demo/state/`，真实 IP 的组织方式与坑见 [`../skills/fsm-ip-integration.md`](../skills/fsm-ip-integration.md)。
> 来源：初稿 `demo/state/demo.md` 与值模型试验 `demo/state/demo.ts`，已并入本文后删除；原文见 git 提交 `21cb9ca`。本文是这套设计的唯一来源。
> 初稿没说清的地方标为「决定」（本文给出的取舍）或「开放」（§10，需作者拍板）。
> 作者源码可以是 `.mjs` 或 `.ts`，都只解析、不执行。`@FsmGroup` 组织模块，`@Fsm` 标记入口，原生标签命名状态（§3.5）。端口可用参数默认值（§2.2）或 TypeScript `interface`（§2.2.1）声明。两者使用同一个硬件类型检查器和 SV 后端。
> **术语**：「信号」指每拍都有值的线（`Input`、`Output`、`Dff`、组合表达式）；「channel」只指带 vld / rdy 握手的消息通道（`PushPort`、`PopPort`、`Chan`，§6.2）。
> **文档规范**：每段 DSL 示例紧跟它生成的 SystemVerilog，两者一一对照；SV 示例要能过 Verilator `--lint-only -Wall -Wno-DECLFILENAME`。除 §7.1 外，SV 示例省略文件头（§7.1）。示例、生成规则任何一方改动，都要同步更新另一方。已落地部分的示例（§2.3、§2.6、§2.8、§3.6、§3.6.1、§3.7、§3.7.1、§3.7.2、§4、§5.2、§5.3、§5.4、§6.1、§6.1.1、§6.5、§7.1）就是生成器的实际输出，`test/fsm.test.ts` 逐字比对，`demo/state/` 是它们的可运行副本。

## 背景

- async/await 把时间上不确定的 IO 事件按顺序写出来，底层由编译器转成链式状态机。RTL 状态机做的事情相同：流程、分支、在某个状态等一个条件或 done 脉冲。
- 手写 RTL 状态机虽有范式，工程里仍是大量信号拉来拉去，条件和输出信号难以组织；子状态机嵌套与信号耦合尤其难理清。
- 很多子状态机在逻辑上互斥：A 工作时 B 必然不工作。软件里这类状态只是栈上的临时变量，离开就回收；RTL 里它们一直存在，语义上表达不出互斥，也就无法复用资源。
- 控制型状态机不是计算密集的顺序逻辑；计算交给流水线和 SV，本 DSL 只管控制流。

## 0. 目标与不做

目标：

- 用 ECMAScript `async` 方法描述控制型状态机：流程、分支、循环、等待条件、握手。时钟节拍在作者面隐藏。
- 生成可综合 SV：状态寄存器、次态逻辑、动作脉冲。
- 从源码就能判断哪些步骤互斥、哪些流程可以并行。普通调用顺序展开；独立进程通过端口和 channel 通信（§5）。编译器不从 `async` 调用隐式创建进程、调度器或任务队列。

不做：

- 四则运算、有符号比较、数据通路、流水线、脉动阵列。这些写在 SV 里：DSL 只消费其结果信号，或调用用户 package 里的 SV 函数（§2.3）。
- 多时钟域、CDC。一个状态机属于一个时钟和一个复位（**决定**，初稿未提）。

## 1. 术语

| 术语 | 含义 |
|---|---|
| 拍 | 一个时钟周期。作者面不可见，是所有语义的背景 |
| 信号 | 每拍产出一个值的线：`Input`、`Output`、`Dff`、`Const` 和它们的组合表达式。作者不关心具体值，只关心事件何时到来 |
| channel | vld / rdy / data 三根线组成的消息通道，一端 `push`、另一端 `pop`，双方握手交接一个消息（§6.2） |
| 状态 S | 一个 `await` 等待点。状态机停在 S，直到该 `await` 的条件成立 |
| `state_is_S` | 当前状态是 S。只用于判断条件和 channel 握手，不驱动动作 |
| `action.enter.S` | 进入 S 的那一拍的脉冲（组合逻辑），规范化 `action` 结构体的成员；同一结构体里还有 `action.leave.S`、`action.move.<A>_to_<B>` 和 `action.border.<名字>`（§3.6）。所有动作挂在这些信号上 |
| 段 | 两个相邻 `await` 之间的代码。段内代码全部在一拍内执行 |
| 状态标签 | `await` 语句前的 ES 标签 `Name:`，给该状态命名 |
| 状态机组 | 带 `@FsmGroup` 的 class，生成一个 `.sv` 文件（§2.2） |
| 顶层状态机 | 组里带 `@Fsm` 的 async 方法，生成一个 `module` |
| 子状态机 | 组里不带装饰器的 async 方法。`await this.xxx({...})` 调用时平铺展开进调用方，不生成模块（§5） |
| 实例 | `Instance(...)` 例化的顶层状态机：一个独立运行的进程，与父级只通过端口连接的信号和 channel 通信（§5.3） |
| 接口 | 带 `@FsmPort` 的 class：一组端口加操作它们的方法（§2.6） |
| Caller | `Caller(this.sub, {...})` 把子状态机包成一个共享的服务实例，`L: r = await reg.call({...})` 从多处调用它（§5.4） |

### 1.1 底层模型

**一个进程，一条控制流（决定）**。`@FsmGroup` 是声明的容器，不是调度单位。一个 class 可以定义多个 `@Fsm` 模块；定义模块不等于启动实例。每个实例有自己的 `state_val`，每拍只处在一个控制状态，至多发生一次状态转移。可以有多个数据寄存器，同一条转移也可以同时写多个寄存器、驱动多个不同的输出。这不意味着有多个流程在推进。

判断是否要拆进程：如果 A 停在 `Wait` 时 B 仍须独立经历自己的多个状态，就把 B 做成独立实例。若只是等待多个输入中的一个，再选择下一步，只需要一个等待状态和组合分支（§3.2）。普通 `await this.sub(...)` 即使嵌套多层，也只在调用点展开；等待时调用方没有另一条控制流在后台继续执行。

DSL 只有三层概念，其余写法都能展开成它们（**决定**）：

| 层 | 概念 | 硬件 |
|---|---|---|
| 原子 | 信号（组合）、寄存器（`Dff`）、状态寄存器 | `assign`、`always_ff`（`ff_<名字>`）、`always_ff`（`ff_state`） |
| 进程 | `@Fsm`：一个状态寄存器和它驱动的逻辑 | 一个 `module` |
| 通信 | channel：vld / rdy 加一组数据字段，双方握手交接一个消息 | 一组线 |

组合方式也只有三种：

- **平铺展开**（顺序组合）：两段流程并进同一个进程，共用一个状态寄存器。子状态机调用、接口方法调用都是这一种（§5、§2.6）。
- **`Instance`**（并行组合）：生成一个新进程，它与父级只通过端口和 channel 通信（§5.3）。
- **端口绑定**：把信号或 channel 端接到端口上。

其余写法都是这三者的固定组合，展开后的硬件完全确定：

| 写法 | 展开成 |
|---|---|
| `@FsmPort` 接口 | 一组端口加若干平铺展开的方法（§2.6） |
| `Caller(this.sub, {...})` | 一个生成的服务进程（在里面平铺展开 `sub`）、一个 `Instance`、两个 channel，调用点是两个 push / pop 状态（§5.4） |

### 1.2 一个进程的逻辑架构

每个 `@Fsm` 模块（一个进程）生成后都是同一个形状（**决定**）：一个 Mealy 机，状态由主状态寄存器和各 `Dff` 组成。

```text
(state_next, action) = f(state_val, input, dff)                  always_comb : comb_state
state_val'           = state_next                                always_ff   : ff_state
dff'                 = set(action) ? next(action, input, dff) : dff
                                                                  always_ff   : ff_<reg>
output               = g(state_val, action, input, dff)          assign / always_comb : comb_<x>
```

- **一个状态寄存器**：拍平展开的子状态机、接口方法的状态都并进调用方的同一个 enum（§5.1），只有一个 `state_val`，位宽 ⌈log2(总状态数)⌉（§6.5）。子状态机不另占一组位，不是手写状态机常见的「主状态位 + 子状态位」。代价是每个调用点复制一份被调用方的状态，状态数线性增长、位宽只按对数增长；被调用方的私有 `Dff` 每个调用点各一份，互斥调用点之间的寄存器复用是 P3（§10）。
- **`action` 是边**：`comb_state` 只写出 `{state_move, state_next}`；`action`（packed struct `<模块名>_action_t`）由 package 里的 `<模块名>_build_action(state_val, state_next, state_move)` 从这三个量构造，每个成员在对应的 move 那一拍为 1（`action.enter.<T>` / `action.leave.<S>` / `action.move.<A>_to_<B>` / `action.move.keep_<S>` / `action.border.<名字>`，§3.6）。段里的动作都挂在边上：`Dff` 写入用 `set = action 成员的或`，脉冲输出与 `action` 成员相与。
- **`state_val` 只做常量比较**：只出现在 `case` 和 `state_val == 常量` 里，不做位选、不做算术，综合器可以重编码（§6.5）。
- **输出按依赖分类**：

  | 输出 | 依赖 | 性质 |
  |---|---|---|
  | `x.pulse()` / `x.pulse(v)` | `action`，`v` 可读 input / dff | Mealy：input 到输出可有组合路径 |
  | push `vld`、pop `rdy` | 只看 `state_val` | Moore：不组合依赖对端，两个进程直连不成环（§6.2） |
  | push 的数据字段 | 按状态取不同值时，与 `vld` 一起在 `comb_<端口>` 的 `case (state_val)` 里选值，值可读 input / dff | 按状态选择 |
  | `Dff(N)` 端口 | 寄存器本身 | 寄存器输出 |
  | `exportState` | `state_set_o = state_move`，`state_next_o` / `state_val_o` 直接接 | 观测（§6.5） |

- **进程之间**只经端口和 channel 通信（§5.3），每个进程内部仍是上面的形状。

## 2. 信号模型

信号不是 `int` / `string` / 数组这样的值类型，而是带方向、每拍都有值的线。作者不拿值做 JS 计算，只用它组合出新信号、等待它到达某个值，或拿它做分支条件。

| 声明 | 方向 | 含义 |
|---|---|---|
| `Input(N)` | 入 | 每拍可读出一个 N 位值 |
| `Output(N)` | 出 | 由状态机的动作驱动 |
| `Const(N, v)` | 入 | 每拍都读出 v。生成常量或一条 `assign` |
| `const x = Wire(expr)` | 内部 | 持续由 `expr` 驱动的组合信号，类型和位宽由表达式决定，不存储历史值 |
| `ALWAYS_0` / `ALWAYS_1` | 入 | 内建 1 位常量，等同 `Const(1, 0)` / `Const(1, 1)`。陷阱状态写 `await Wait(ALWAYS_0)`（§3.7） |

规则：

- 作者代码拿不到「当前值」去做 JS 计算。对信号只能做三件事：组合运算得到新信号（§2.1）、等待（`Wait`，产生状态）、直接写进分支或循环条件（§2.5、§4）。
- 每拍从每个信号读到一个值。`Const` / `ALWAYS_0` / `ALWAYS_1` 每拍读到同一个常数。
- 多位常量写 `Const(N, v)`；参与 §2.1 的运算时也可以直接写数字字面量，位宽取另一侧。
- 消息的交接用 channel，不用信号：`await x.push(v)` / `r = await x.pop()` 各是一个状态，握手成功那一拍离开（§6.2）。

### 2.1 组合运算

逻辑、比较、位选和选择运算产生新的信号。表达式可以直接用在条件和动作里；要给它起名，写 `const x = Wire(expr)`（§2.4）。

| 运算符 | 含义 | 输入位宽 | 输出位宽 |
|---|---|---|---|
| `&` `\|` `^` | 按位与 / 或 / 异或 | 两侧同为 N | N |
| `~` | 按位取反 | N | N |
| `!` `&&` `\|\|` | 逻辑非 / 与 / 或 | 1 | 1 |
| `===` `!==` | 等于 / 不等 | 两侧同为 N | 1 |
| `<` `>` `<=` `>=` | 无符号比较 | 两侧同为 N | 1 |
| `x.bits(i)` | 取第 i 位 | N | 1 |
| `x.bits(hi, lo)` | 取 hi 到 lo 的位段 | N | hi − lo + 1 |
| `x.bits("armed")` | 按字段名取一位（§2.9） | N | 1 |
| `x.with({ armed: 1 })` / `x.without({ armed: 1 })` | 按名字写位 / 清位，保留其他位（§2.9） | N | N |
| `c ? a : b` | 二选一；`c` 1 位，`a` / `b` 同宽 | 1 / N / N | N |
| `Select(sel, { K: v, ... }, d)` | 按 `sel` 多选一，没有命中的键取 `d` | M / N … / N | N |
| `Select(1, { c: v, ... }, d)` | 按书写顺序取第一个成立的 1 位条件 `c` 的值，都不成立取 `d` | 1 … / N … / N | N |

- 数字字面量取另一侧信号的位宽，不必写 `Const(8, 0xff)`。值超出位宽、或两侧都是字面量时，编译期报错。
- 其余运算符编译期报错：`==` / `!=`（统一写 `===` / `!==`）、`+ - * / %`、`<< >> >>>`、`**`。这些计算写成用户 SV 函数（§2.3）。
- 位选的下标必须是整数字面量，满足 `N > hi ≥ lo ≥ 0`，否则编译期报错。不支持变量下标：那是一个多路选择器，写成用户函数。
- 位选写成方法调用 `bits`，不用 `[]`：SV 的 `x[hi:lo]` 在 ES 里是语法错误，而 `x[hi, lo]` 是逗号表达式，ES 会把它读成 `x[lo]`，容易误读。`bits` 是检查器认识的信号方法。
- 被选的对象必须是有名字的信号（端口、`Dff` 的 `val`、`Wire` 声明的组合线）或用户函数调用结果。生成器在需要时先把它落成一根线再选，因为 SV 不允许对表达式或函数调用结果直接位选。
- **不支持拼接和移位（决定）**。ES 没有拼接运算符，数组字面量 `[a, b]` 不被解释为拼接，编译期报错；`<<` / `>>` / `>>>` 同样报错。这两类变换写成用户函数（§2.3）。
- 比较只按无符号（**决定**）。DSL 不提供有符号类型，也不提供有符号比较；需要有符号判断时调用用户函数，这是 §2.3 的典型用法。
- 位宽不一致编译期报错（**决定**）。
- `?:` 原样生成 SV 的 `?:`；两臂都是数字字面量时取上下文的位宽（例如 `x.pulse(c ? 1 : 2)`），否则取另一臂的位宽。`const x = Wire(c0 ? v0 : c1 ? v1 : d)` 这样 else 臂接着是 `?:`、至少两个条件的链，生成 `always_comb begin : comb_x`，每个条件一行 `if (c0) x = v0;` / `else if (c1) x = v1;`，最后 `else x = d;`，按书写顺序就是优先级；只有一个条件的 `?:` 和写在表达式里的 `?:` 仍是一行。
- `Select(sel, { K0: v0, K1: v1, ... }, d)` 是按同一个选择信号的多路选择，代替一长串 `((sel === K0) & v0) | ((sel === K1) & v1) | ...` 或嵌套 `?:`。`sel` 是 `@SvEnum` 类型时，键写该枚举的成员名（`{ RETRAIN: a, L1: b }`）；`sel` 是普通信号时，键写整数字面量（`{ 1: a, 3: b }`），值必须放得进 `sel` 的位宽。键不能重复，至少一个。各值与 `d` 同宽，同为一种枚举或都不是；数字字面量取其他值的位宽，全是字面量时取上下文位宽。`const x = Wire(Select(...))` 生成 `always_comb begin : comb_x` 里的一个 `case (sel)`，每个键一行，`default:` 取 `d`；写在表达式里时生成等价的 `(sel == K0) ? v0 : ((sel == K1) ? v1 : d)`。`Select(1, { cond_a: v0, cond_b: v1 }, d)`（或 `Select(ALWAYS_1, ...)`）是按书写顺序的优先级选择：键是 1 位信号的名字（端口或 `Wire` 线；复合条件先用 `Wire` 起名），取第一个成立的条件对应的值，都不成立取 `d`，用来代替多层嵌套的 `?:`。`const x = Wire(Select(1, ...))` 生成 `always_comb begin : comb_x` 里的 `if / else if / else`，条件为 X / Z 时落到后面的分支；条件不保证互斥，所以不生成 `unique case (1'b1)`。写在表达式里时，生成器另起一根组合线 `state_sel_<序号>`（块名 `comb_state_sel_<序号>`）。
- 优先级沿用 ES 解析结果。ES 的 `===` 比 `&` 结合得紧，与 SV 中 `==` 和 `&` 的相对次序一致；生成 SV 时统一加满括号，不依赖两边优先级逐条相同。

这些运算符在 ES 运行时对对象没有意义：Bun 实测 `{} & !{}` 得 `0`，`==` 比较引用；TC39 的运算符重载提案已于 2023-11 撤回。DSL 源码从不执行（§8.2），运算符的含义由编译器从 AST 赋予。初稿里 `msg_valid & !skip & (msg_val == const_val)` 的写法因此成立，只需把 `==` 改成 `===`：

```js
const next_cond = Wire(msg_valid & !skip & (msg_val === 0xff));
const is_wr = Wire(cmd.bits(31) & (cmd.bits(27, 24) === 0x3));
WaitMsg: await Wait(next_cond);
```

生成的 SV：

```systemverilog
assign next_cond = msg_valid & !skip & (msg_val == 8'hff);
assign is_wr     = cmd[31] & (cmd[27:24] == 4'h3);
// in the next-state block (§6.5):
//   WaitMsg: if (next_cond) begin {state_move, state_next} = {1'b1, X}; end
```

- DSL 的 `===` / `!==` 生成 SV 的 `==` / `!=`。SV 的 `===` 是四态逐位比较，语义不同，不生成。
- 字面量按另一侧位宽写成带宽度的常量：`msg_val` 是 8 位，生成 `8'hff`；`cmd.bits(27, 24)` 是 4 位，生成 `4'h3`。
- `x.bits(hi, lo)` 生成 `x[hi:lo]`，`x.bits(i)` 生成 `x[i]`。

### 2.2 状态机组、状态机与端口

**参数默认值写法（`.mjs` 和 `.ts`）**：端口写成方法的解构参数，默认值就是端口声明。下面先说明这种写法。多个方法共用一组端口时，`.ts` 还可以把声明提取为接口（§2.2.1）。

```js
import { FsmGroup, Fsm, Input, PushPort, Wait } from "../.autowire/dsl/fsm/dsl.ts";

@FsmGroup
export class MsgCtl {
  @Fsm
  async fsm_drive_signal({
    // conditions
    cond_a = Input(1),
    cond_b = Input(1),
    // FIFO send ports
    fifo_a = PushPort(8),
    fifo_b = PushPort(8),
  }) {
    // … 见 §3.2
  }
}
```

- `@FsmGroup` 标记一组状态机，一个 class 生成一个 `.sv` 文件，文件名缺省是 class 名（`CounterCtl.sv`）。要沿用 RTL 树已有的命名，在装饰器里写文件名：`@FsmGroup({ file: "dphy_rdi_sm" })` 生成 `dphy_rdi_sm.sv`。文件名和 module 名（方法名）、package 名（`@SvEnum`）一样写在源码里，`autowire.toml` 的 `[fsm.<id>]` 只登记源文件，与 Wishbone 的 `Regfile("name", ...)` 决定输出名一致。`file` 只能由字母、数字和 `_` 组成；同一工作区里两个组的 `file` 相同（不区分大小写，Windows / macOS 文件系统不分大小写）时报错。class 上的 `/** … */` 是文件级业务注释（§7.1）。
- `@Fsm` 标记对外的顶层状态机，方法名就是生成的 `module` 名。选项写在装饰器参数里：`@Fsm({ exportState: true })`（§6.5）。
- 不带装饰器的 async 方法是组内子状态机，调用时平铺展开（§5）；不带装饰器、也不带 `async` 的方法是只有动作的同步方法，作为语句调用（§5）；`@Fsm` 方法只能用 `Instance(...)` 例化（§5.3）。
- 用参数默认值声明端口时，参数必须是一个对象解构模式，每个属性都写默认值。属性名就是 SV 端口名。默认值不是运行时语义：源码从不执行（§8.2），编译器只从 AST 读出方向和位宽。
- **端口每行一个，用注释分组（决定）**：每个端口独占一行，两个端口写在同一行（或第一个端口和 `({` 同行）时编译期报错。端口之间独占一行的 `//` 注释是分组标题，生成器把它原样搬到 SV 端口表的同一位置；端口行尾的 `//` 注释不搬运。生成器自己加一组标题 `// clock and reset`（`clk` / `rst_n`）；作者的第一个端口没有标题时，生成器补一行 `// ports`，避免它落在生成的分组里。调用子状态机、例化实例时的端口连接也按每行一个书写（只是风格，不检查）。
- 方法体里直接用参数名，不需要 `ports.` 前缀。import 路径是 `.autowire/dsl/fsm/dsl.ts`（相对源文件写，§11）；检查器只认解析到这个文件的 import。本文片段通常省略 DSL 的 import；`Wait`、`Wire` 和 `Input` 等一样按需具名导入。
- 位宽、方向错误由我们自己写的检查器在编译期报出（§8.3），不依赖 tsc 或任何类型检查。
- 装饰器只能用在 class 和 class 方法上。ES 不允许装饰普通函数，`@Fsm async function f() {}` 是语法错误（Bun 实测：`Expected "class" but found "async"`），所以状态机必须写成 class 方法。
- `PushPort(N)` 是 `<name>_vld` 出 / `<name>_rdy` 入 / `<name>_data[N]` 出 三根线的 channel 发送端，用 `await x.push(v)` 发送（§6.2）。`PopPort(N)` 是对称的接收端：`<name>_vld` 入 / `<name>_rdy` 出 / `<name>_data[N]` 入，用 `r = await x.pop()` 接收。
- 参数默认值也可以是 `new C(...)`，`C` 是 `@FsmPort` 接口：它的每个字段展开成端口 `<name>_<字段>`（§2.6）。
- 只需要成组传参、不需要接口方法时，用 `Bundle({ ... })` 或顶层声明的 Bundle 名作默认值（§2.9）。同样展开成扁平端口。
- `Dff(N)` 声明一个寄存器，接口是 `{ set: Output(1), next: Output(N), val: Input(N) }`（方向以状态机为准），DSL 里用 `.set(v)` 写、`.val` 读（§6.5）。寄存器放在哪由声明位置和选项决定：

  | 声明 | 寄存器 | 生成的端口 | 典型用途 |
  |---|---|---|---|
  | 参数里 `x = Dff(N)` | 模块内 `always_ff`（`ff_x`） | 一个输出口 `x`，即 `val` | 给外部的电平标志：active、busy、enable（§6.1） |
  | 参数里 `x = Dff(N, { external: true })` | 模块外，属于别人 | `x_set` / `x_next` 输出，`x_val` 输入（从不读 `x.val` 时不生成） | regfile 字段、别的模块也读写的寄存器（§6.5） |
  | 方法体里 `const x = Dff(N)` | 模块内 `always_ff`（`ff_x`） | 无 | 状态机私有的寄存器，例如把某一拍的组合值留到后面的段用（§2.5） |

  `Output(N)` 只表示由动作驱动的组合输出（脉冲），不带寄存器；N 可以大于 1，用 `x.pulse(v)` 在 move 那一拍输出 `v`，其余拍为 0（§6.1.1）。

`@FsmGroup` class 的其他写法都由检查器拒绝（§8.3）：`constructor`、字段、`static`、getter / setter、`extends`、`this` 的其他用法。`dsl.ts` 只提供编译期声明，不是运行时库。不要直接执行 FSM 源文件，用 `plugin fsm run` 生成 RTL。

生成的 SV 端口（`clk` / `rst_n` 由生成器加上，作者面不出现，与「节拍是背景」一致）：

```systemverilog
module fsm_drive_signal (
  // clock and reset
  input  logic       clk,
  input  logic       rst_n,
  // conditions
  input  logic       cond_a,
  input  logic       cond_b,
  // FIFO send ports
  output logic       fifo_a_vld,
  input  logic       fifo_a_rdy,
  output logic [7:0] fifo_a_data,
  output logic       fifo_b_vld,
  input  logic       fifo_b_rdy,
  output logic [7:0] fifo_b_data
);
```

#### 2.2.1 TypeScript 端口接口

在 `autowire.toml` 里用 `[fsm.typed_tx]` 下的 `ts = "fsm/typed_tx.ts"` 代替 `mjs=`。两种源可以在同一个工作区共存。示例：[声明共享端口](../../demo/state/fsm/tx_ports.ts) 和 [两层透传](../../demo/state/fsm/typed_tx.ts)。

```ts
import { Fsm, FsmGroup, Wait, type Input, type Output } from "../.autowire/dsl/fsm/dsl.ts";

interface Ports {
  go: Input<1>;
  done: Output<1>;
}

@FsmGroup
class Controller {
  @Fsm
  async main(p: Ports) {
    while (true) {
      Idle: await Wait(p.go);
      p.done.pulse();
    }
  }
}
```

SV 仍是普通端口：

```systemverilog
input  logic go,
output logic done
```

`p` 只用于源码里的名字查找，不生成 `p_` 前缀、额外端口、寄存器或状态。它不是 `Bundle`（带前缀的多根线），也不是 `@SvStruct`（一根有类型的线）。

- **声明**：`Input<1>`、`Output<8>`、`Dff<8, { reset: 3 }>`、`Dff<16, { external: true }>`、`PushPort<{ addr: 8; we: 1 }>`、`PopPort<Packet>`。位宽用整数字面量，枚举和结构体用类名，例如 `Input<Packet>`。方法体里的私有寄存器和组合线仍用 `const saved = Dff(8)`、`const ready = Wire(...)`。
- **访问**：用 `p.go`、`p.saved.val`、`p.tx.push(...)`。需要局部短名时，写 `const { go, done: ack } = p`，这是同一端口的别名，不是复制或采样。也可以在形参处完整解构 `async main({ go, done }: Ports)`，未解构时不能省掉 `p.`。
- **复用**：`export interface Ports` 可由另一个 `.ts` 文件 `import type { Ports } from "./ports.ts"`。`interface MainPorts extends Ports { extra: Input<1> }` 先继承原来的端口及顺序，再追加字段。不能重名、使用可选字段或把接口当作任意可执行的 TypeScript。
- **透传**：`Run: await this.sub(p)` 按被调方法的声明选取同名字段，不按位置绑定。调用者可以有多余端口；缺少端口、方向或类型不匹配会报错。透传本身不算读取或驱动，顶层未用端口仍报错。显式改名写 `Run: await this.sub({ go: p.start, done: p.done })`。`Instance(this.child, p)` 仍是独立进程；`Caller` 可用命名绑定保留每次调用才传入的输入。
- **工具边界**：编译器使用 Babel 直接解析接口和方法参数，保留 `.ts` 行列号，不执行用户代码、不运行 `tsc`。编辑器通过 `.autowire/dsl/fsm/dsl.ts` 补全；使用 `tsc` 辅助检查时开启 `noEmit` 和 `allowImportingTsExtensions`。位宽、握手和时序约束由 `plugin fsm run` 检查，不依赖 TypeScript 对运算符的推断。

### 2.3 调用用户 SV 函数

较复杂的组合逻辑和信号转换（有符号比较、取绝对值、拼接、移位、变量下标选择、字段解码）写在用户自己的 SV package 里，DSL 声明函数签名后直接调用。DSL：

```js
const num_pkg = SvPackage("num_pkg", {
  lt_s8: SvFunction({ args: { a: 8, b: 8 }, ret: 1 }),
  abs8:  SvFunction({ args: { x: 8 }, ret: 8 }),
});

@FsmGroup
export class CmpCtl {
  @Fsm
  async cmp_fsm({
    // samples
    vld = Input(1),
    err = Input(8),
    limit = Input(8),
    // results
    mag = Dff(8),
    alarm = Output(1),
  }) {
    const below = Wire(num_pkg.lt_s8(err, limit));   // signed compare, done in SV
    while (true) {
      IDLE: await Wait(vld & below);
      mag.set(num_pkg.abs8(err));
      alarm.pulse();
      Hold: await Wait(vld & !below);
    }
  }
}
```

用户自己的 package（不是生成物）：

```systemverilog
package num_pkg;
  // user code: signed compare and magnitude on 8-bit two's complement
  function automatic logic lt_s8(input logic signed [7:0] a, input logic signed [7:0] b);
    return a < b;
  endfunction
  function automatic logic [7:0] abs8(input logic signed [7:0] x);
    return x[7] ? -x : x;
  endfunction
endpackage
```

生成的 SV：

```systemverilog
package cmp_fsm_pkg;
  typedef enum logic [0:0] {
    IDLE,
    HOLD
  } cmp_fsm_state_e;

  typedef struct packed {
    logic HOLD;
  } cmp_fsm_enter_t;

  typedef struct packed {
    cmp_fsm_enter_t enter;
  } cmp_fsm_action_t;

  function automatic cmp_fsm_action_t cmp_fsm_build_action(
    input cmp_fsm_state_e nxt,
    input logic move
  );
    cmp_fsm_action_t a;
    a = '0;
    if (move) begin
      a.enter.HOLD = (nxt == HOLD);
    end
    return a;
  endfunction
endpackage

module cmp_fsm
  import cmp_fsm_pkg::*;
(
  // clock and reset
  input  logic       clk,
  input  logic       rst_n,
  // samples
  input  logic       vld,
  input  logic [7:0] err,
  input  logic [7:0] limit,
  // results
  output logic [7:0] mag,
  output logic       alarm
);
  cmp_fsm_state_e state_val, state_next;
  logic           fn_lt_s8_0, state_move;
  logic [7:0]     fn_abs8_0;
  cmp_fsm_action_t action;

  assign fn_lt_s8_0 = num_pkg::lt_s8(err, limit);
  assign fn_abs8_0  = num_pkg::abs8(err);

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (vld & fn_lt_s8_0) begin
          {state_move, state_next} = {1'b1, HOLD};
        end
      HOLD:
        if (vld & !fn_lt_s8_0) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = cmp_fsm_pkg::cmp_fsm_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // mag.set(num_pkg.abs8(err))
  always_ff @(posedge clk or negedge rst_n) begin : ff_mag
    if (!rst_n) begin
      mag <= 8'h00;
    end else if (action.enter.HOLD) begin
      mag <= fn_abs8_0;
    end
  end
  // alarm.pulse()
  assign alarm = action.enter.HOLD;
endmodule
```

| DSL | SV |
|---|---|
| `SvPackage("num_pkg", {...})` | 不生成任何东西；只声明用户 package 的名字和函数签名 |
| `const below = Wire(num_pkg.lt_s8(err, limit))` | `fn_lt_s8_0 = num_pkg::lt_s8(err, limit)`，`below` 是这根 1 位线的别名 |
| `mag.set(num_pkg.abs8(err))` | `u_mag.next = fn_abs8_0` |

规则：

- `SvPackage(...)` 必须是模块顶层的 `const`（在 class 之外），参数是字面量。`args` 按声明顺序对应 SV 形参；形参和 `ret` 都可以是位宽或已经声明、导入的 `@SvEnum` / `@SvStruct` 类型，例如 `SvFunction({ args: { req: Packet }, ret: Header })`。
- 调用结果是 `ret` 类型的组合信号；结构体结果用 `.字段` 读取（§2.10）。普通数字字面量取对应形参的位宽，不能替代命名类型。
- 实参个数和位宽在编译期检查（§8.3）。签名与 package 源码是否一致，DSL 不检查：RtlIndex 只按名字记录 package（[hdxml/module-info.md](../hdxml/module-info.md) B-5），不含函数签名；不一致由 SV 编译器（Verilator 等）报错。见 §10。
- 生成的 SV 一律用作用域调用 `pkg::fn(...)`，不写 `import pkg::*`，避免与状态 enum 成员重名。
- 相同函数加相同实参只生成一根线（`fn_<函数名>_<序号>`），被条件和动作共用。即使写成 `const below = Wire(num_pkg.lt_s8(err, limit))`，`below` 也只在 DSL 里作别名，SV 直接用 `fn_lt_s8_0`，不再另接一根 `below`。
- 组合线声明不是动作，可以写在第一个 `await` 之前（§2.4）。
- 用户函数必须是 `function automatic`、纯组合、无副作用，作者负责。它的输入只能是信号，主状态不是信号，传不进去，所以 §6.5 的状态机识别条件不受影响。
- **跨文件共用（决定）**：`export const dump_pkg = SvPackage(...)` 之后，别的 fsm 源文件用 `import { dump_pkg } from "./dump_check.mjs"` 直接使用，不必重复声明（§2.7）。
- 分析与仿真 filelist 的顺序是：定义所用类型的 package → 用户函数 package → 调用函数的模块。类型和调用者同源时用 `split = true`（§11）拆开。

### 2.4 绑定：`const` 与 `let`

**`const` 固定的是名字与硬件对象的绑定，不是信号的值。** 右边的声明说明这是什么硬件：`Const` 是常量，`Wire` 是持续驱动的组合线，`Dff` 是跨拍保存数据的寄存器。`let` 只接收一次握手或调用的结果，不生成存储。

| 写法 | 含义 | 规则 |
|---|---|---|
| `const K = Const(8, 0xa5)`、`const K = ALWAYS_1`、`const op = Cmd.READ` | 硬件常量 | `Const`、`ALWAYS_0` / `ALWAYS_1` 和枚举成员直接绑定 |
| `const c = Wire(a & b)` | `logic c; assign c = …;` | 随输入变化，不等待时钟沿 |
| `const saved = Dff(8)` | 私有寄存器 | 在发生 `saved.set(v)` 的时钟沿更新（§6.5） |
| `let r;` 后写 `Scan: r = await this.sub({...});` 或 `Recv: r = await fifo.pop();` | 调用的返回值或接收的数据 | 先声明不初始化，只有一处带标签的赋值 |
| `let x = …` 或再次给 `r` 赋值 | 编译期报错 | 需要跨拍保存时用 `Dff` |

- **具名组合逻辑必须写 `const x = Wire(expr)`**。`Wire` 只接收一个信号表达式，不接收箭头函数；它是声明，不是可以嵌进表达式的运算符。即使只是给信号起别名（`const data = Wire(bus)`）、读寄存器（`const cur = Wire(saved.val)`）、取位、调用 SV 函数、写 `?:` 或 `Select`，也要这样声明。位宽和枚举类型从表达式推导。`Dff`、`Chan`、`Caller`、`Bundle`、`SvPackage` 等声明仍直接写，不加 `Wire`。
- `Wire` 在所有状态下都持续受驱动。跨段读到的是读时的组合值，不是声明时或上一次读到的值。
- `let r` 只在来源结束的那一段里有效：例如离开 `pop` 状态、子状态机或接口方法 `return`、`Caller` 收到响应时。可以在这一段用 `if`、`pulse` 或 `set` 消费它；不能用它驱动 `Wire`、`Wait` 条件、`push` 数据或 `Caller` 的请求参数。要在后面的段里用，先 `saved.set(r)`，之后读 `saved.val`。

### 2.5 组合逻辑的两种写法

`await` 标出等待点或一段包含等待点的流程（§3.1），不表示将控制权交给 JS 运行时。分支条件、循环条件和动作的值都是当前这一拍的组合值，直接写信号表达式，不写 `await`（**决定**）。组合逻辑可以命名，也可以直接内联：

| 写法 | 生成 | 适用 |
|---|---|---|
| `const c = Wire(a & !b);`，写在方法体顶部、`while (true)` 之前 | `logic c; assign c = …;` | 要多处用、在波形里看或说明业务含义 |
| 表达式直接写进 `if (…)`、`while (…)`、`Wait(…)`、`pulse(v)`、`set(v)` 或调用实参 | 通常内联进次态或驱动逻辑；用户函数、优先级选择可生成中间线（§2.3、§2.1） | 不需要命名的表达式，不加 `Wire` |

- 分支在离开上一个状态的那一拍取样，只决定次态和这条边上的动作，不占拍。嵌套几层都是 `always_comb` 里嵌套的 `if`（§4）。
- 多个事件竞争再分支：先等它们的或，再用 `if` 分辨，`if` 的顺序就是优先级。例如 `Wait: await Wait(a_done | err);` 之后写 `if (err) { … } else { … }`；若要复用等待条件，先声明 `const finish = Wire(a_done | err)`，再写 `Wait: await Wait(finish);`。
- 不提供 `Promise.race`。`|` 加 `if` 选择本拍的分支，不会启动多个任务再取消落选者。需要分拍记住多个事件时，不能只把 `|` 换成 `&`（§6.3）。
- 组合线不保存历史：要在后面的段用这一拍的值，先 `Dff.set(v)`（§2.2）。
- 其他位置写 `await`（例如 `if (await c)`、单独一句 `await c;`），编译期报错。

### 2.6 接口：`@FsmPort`

一组端口加操作它们的方法，写成带 `@FsmPort` 的 class，类似 SV 的 `interface` 加 `modport` 和 `task`（**决定**）。`Dff`、`PushPort`、`PopPort` 本身就是这个形状的内建接口；`@FsmPort` 让作者组合自己的。

DSL（寄存器读口：一个请求脉冲带地址，之后 `ack` 带数据回来）：

```js
/** Register read port: a request pulse with the address, then data with ack. */
@FsmPort
export class RdPort {
  constructor(aw, dw) {
    this.req = Output(1);
    this.addr = Output(aw);
    this.ack = Input(1);
    this.data = Input(dw);
  }

  /** Start one read: actions on the move, no state. */
  issue(a) {
    this.req.pulse();
    this.addr.pulse(a);
  }

  /** Read one word: one state waiting for ack; the data is the result. */
  async read(a) {
    this.issue(a);
    Wait: await Wait(this.ack);
    return this.data;
  }
}

@FsmGroup
export class CfgLoad {
  /** Loads two config registers after go. */
  @Fsm
  async cfg_load({
    // control
    go = Input(1),
    done = Output(1),
    // config register read port
    rd = new RdPort(8, 16),
    // loaded values
    lo = Dff(16),
    hi = Dff(16),
  }) {
    let a;
    let b;
    while (true) {
      IDLE: await Wait(go);
      Lo: a = await rd.read(0x10);
      lo.set(a);
      Hi: b = await rd.read(0x14);
      hi.set(b);
      done.pulse();
    }
  }
}
```

生成的 SV：

```systemverilog
package cfg_load_pkg;
  typedef enum logic [1:0] {
    IDLE,
    LO_WAIT,
    HI_WAIT
  } cfg_load_state_e;

  typedef struct packed {
    logic IDLE;
    logic LO_WAIT;
    logic HI_WAIT;
  } cfg_load_enter_t;

  typedef struct packed {
    cfg_load_enter_t enter;
  } cfg_load_action_t;

  function automatic cfg_load_action_t cfg_load_build_action(
    input cfg_load_state_e nxt,
    input logic move
  );
    cfg_load_action_t a;
    a = '0;
    if (move) begin
      a.enter.IDLE    = (nxt == IDLE);
      a.enter.LO_WAIT = (nxt == LO_WAIT);
      a.enter.HI_WAIT = (nxt == HI_WAIT);
    end
    return a;
  endfunction
endpackage

// Loads two config registers after go.
module cfg_load
  import cfg_load_pkg::*;
(
  // clock and reset
  input  logic        clk,
  input  logic        rst_n,
  // control
  input  logic        go,
  output logic        done,
  // config register read port
  output logic        rd_req,
  output logic [7:0]  rd_addr,
  input  logic        rd_ack,
  input  logic [15:0] rd_data,
  // loaded values
  output logic [15:0] lo,
  output logic [15:0] hi
);
  cfg_load_state_e state_val, state_next;
  logic            state_move;
  cfg_load_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          {state_move, state_next} = {1'b1, LO_WAIT};
        end
      LO_WAIT:
        if (rd_ack) begin
          {state_move, state_next} = {1'b1, HI_WAIT};
        end
      HI_WAIT:
        if (rd_ack) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = cfg_load_pkg::cfg_load_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // done.pulse()
  assign done   = action.enter.IDLE;
  // this.req.pulse()
  assign rd_req = action.enter.LO_WAIT | action.enter.HI_WAIT;
  // this.addr.pulse(a)
  always_comb begin : comb_rd_addr
    rd_addr = 8'h00;
    unique case (1'b1)
      action.enter.LO_WAIT: rd_addr = 8'h10;
      action.enter.HI_WAIT: rd_addr = 8'h14;
      default:              ;
    endcase
  end
  // lo.set(a)
  always_ff @(posedge clk or negedge rst_n) begin : ff_lo
    if (!rst_n) begin
      lo <= 16'h0000;
    end else if (action.enter.HI_WAIT) begin
      lo <= rd_data;
    end
  end
  // hi.set(b)
  always_ff @(posedge clk or negedge rst_n) begin : ff_hi
    if (!rst_n) begin
      hi <= 16'h0000;
    end else if (action.enter.IDLE) begin
      hi <= rd_data;
    end
  end
endmodule
```

| DSL | SV |
|---|---|
| `rd = new RdPort(8, 16)` | 端口 `rd_req` / `rd_addr[7:0]` / `rd_ack` / `rd_data[15:0]`：字段名加参数名前缀，位宽取构造参数 |
| `Lo: a = await rd.read(0x10)` | `read` 平铺展开：它的 `Wait:` 状态成为 `LO_WAIT`；第二次调用是 `HI_WAIT` |
| `this.issue(a)` | 同步方法，只有动作：`rd_req` / `rd_addr` 挂在进入 `LO_WAIT` / `HI_WAIT` 的 move 上，两处调用的 `rd_addr` 取不同值，生成按 move 选值的 `case`（§6.1.1） |
| `return this.data` / `lo.set(a)` | `a` 就是 `rd_data`，在离开 `LO_WAIT` 那一段有效：`u_lo.next = rd_data` |

规则：

- 构造函数只声明字段：每句都是 `this.f = Input(N) / Output(N) / Dff(N) / PushPort(N) / PopPort(N)`。位宽可以是字面量或构造参数；`new C(...)` 的实参是整数字面量。
- 接口只能当端口用：写在方法参数的默认值里，字段展开成 `<参数名>_<字段>`。在方法体里可以直接用字段（`rd.ack`、`rd.addr.pulse(v)`），也可以调方法。
- 方法的参数是值（信号或数字字面量），按位置传。方法里 `this.f` 是字段，`this.m(...)` 是同一接口的另一个方法。
- `async` 方法与子状态机一样平铺展开（§5）：调用必须带标签，状态名是 `<调用标签>_<方法里的标签>`；`return v` 的值给调用方的 `let`。
- 不带 `async` 的方法是同步方法：只能写动作和分支，没有状态，也不声明 `const` / `Dff`；作为语句调用时，动作在调用所在的那一段执行。方法体只有一句 `return <表达式>` 时，它也可以写在表达式里，等于把那个表达式展开在调用处。
- 例化的实例上，接口端口只能接父级同类、同构造参数的接口（§5.3）。

### 2.7 跨文件 import

fsm 源文件除了 import DSL 内建名字，还可以 import 别的 fsm 源文件 `export` 出来的以下声明（**决定**）：

| export | import 之后 |
|---|---|
| `export const pkg = SvPackage(...)` | 当作本文件声明的用户 package 用（§2.3） |
| `export const Sideband = Bundle({...})` | 在参数列表里写 `sbmsg = Sideband`（§2.9） |
| `export class C` 带 `@FsmPort` | 当作本文件的接口用（§2.6） |
| `export class E` 带 `@SvEnum` | 当作本文件的枚举类型用（§2.8）；SV package 仍在声明它的文件里生成 |
| `export class T` 带 `@SvStruct` | 使用声明文件的 `typedef struct packed`，包括嵌套字段（§2.10）；改名导入不改变类型 |
| `export class G` 带 `@FsmGroup` | `await G.sub({...})` 平铺展开它的子状态机（§5），`Instance(G.fsm, {...})` 例化它的顶层状态机（§5.3） |

- import 路径相对源文件，带 `.mjs` 或 `.ts` 扩展名；循环 import 编译期报错。`.ts` 可以通过 `import type` 引入端口接口（§2.2.1），只声明端口接口的文件无需单独登记。
- 被 `Instance` 例化的组、提供 `@SvEnum` / `@SvStruct` 类型的源文件，都必须登记为 `[fsm.<id>]`，它的 `.sv` 才会生成；只被 import 来平铺展开或取用户 package 的文件不需要登记。只放类型的文件也要有一个空的 `@FsmGroup`。
- 导出的 `@FsmGroup` 可以没有 `@Fsm` 方法（只放子状态机的库），它里面没被调用的子状态机也不报错。

### 2.8 枚举类型：`@SvEnum`

状态机向外发命令（action、opcode、报文类型）时，命令的取值写成枚举，SV 侧拿到的是 package 里的 `typedef enum`，不是裸数值（**决定**）。枚举是一个带 `@SvEnum` 装饰器的 class，成员是 `static` 字段：

| 选项 | 缺省 | 作用 |
|---|---|---|
| `pkg` | 必填 | 生成的 SV package 名；同一文件里多个枚举可以放进同一个 package |
| `name` | class 名转小写下划线再加 `_e`（`LtsmOp` → `ltsm_op_e`） | `typedef enum` 的类型名 |
| `prefix` | class 名转大写下划线（`LtsmOp` → `LTSM_OP`） | SV 成员名 `<prefix>_<成员>`；写 `""` 不加前缀 |
| `width` | 放得下最大值的最少位数 | 显式位宽，不能小于最少位数 |
| `onehot` | `false` | `true` 时成员值是位号，生成位号常量而非枚举类型；位宽缺省为最大位号加一（§2.9） |

用法：

- 类型：`Input(E)`、`Output(E)`、`Dff(E)`、`PushPort(E)` / `PopPort(E)` / `Chan(E)`，以及消息字段 `{ op: E, addr: 8 }`，凡是写位宽的地方都可以写枚举 class。
- 取值：`E.MEMBER`，生成 `pkg::<prefix>_MEMBER`，总是带 package 前缀，不同枚举、状态名之间不会撞名。
- 运算：枚举值只能与同一枚举的值做 `===` / `!==` 比较，或用 `?:`、`Select` 做选择（§2.1）；位运算、`!`、`bits()` 都是编译期错误。不能直接等待枚举信号，写 `await Wait(x === E.M)`。
- 赋值：写进枚举类型的端口、寄存器、消息字段时，值必须是同一个枚举；裸数字、别的枚举、普通信号都报错。枚举值可以写进同宽的普通信号（SV 里枚举到 `logic` 是合法转换）。
- 生成：package 写在声明枚举的那个文件的 `.sv` 最前面，每个成员一行。端口与内部线的类型是 `pkg::name`；只有一个写入值时与 move 相与，结果是普通位向量，生成器用 `pkg::name'(...)` 转回枚举；有两个以上不同值时生成 `case`（§6.1.1），各分支直接写枚举值。`Dff(E)` 的寄存器类型是 `pkg::name`，复位值写 `{ reset: E.M }`，缺省为数值 0（生成时写成值为 0 的成员，没有时写 `pkg::name'(0)`）。

DSL：

```js
/** Commands of the cmd channel. */
@SvEnum({ pkg: "cmd_pkg", name: "cmd_e", prefix: "CMD" })
export class Cmd {
  static NOP = 0;
  static READ = 1;
  static WRITE = 2;
  static FLUSH = 5;
}

@FsmGroup
export class CmdCtl {
  @Fsm
  async cmd_post({
    // control
    go = Input(1),
    we = Input(1),
    // command channel
    cmd = PushPort({ op: Cmd, addr: 8 }),
    // status
    last = Dff(Cmd),
    sent = Output(Cmd),
  }) {
    while (true) {
      IDLE: await Wait(go);
      last.set(we ? Cmd.WRITE : Cmd.READ);
      Send: await cmd.push({ op: last.val, addr: 0x10 });
      sent.pulse(last.val);
      if (last.val === Cmd.WRITE) {
        Flush: await cmd.push({ op: Cmd.FLUSH, addr: 0x10 });
        sent.pulse(Cmd.FLUSH);
      }
    }
  }
}
```

生成的 SV（省略文件头）：

```systemverilog
package cmd_pkg;
  // Commands of the cmd channel.
  typedef enum logic [2:0] {
    CMD_NOP = 3'd0,
    CMD_READ = 3'd1,
    CMD_WRITE = 3'd2,
    CMD_FLUSH = 3'd5
  } cmd_e;
endpackage

package cmd_post_pkg;
  typedef enum logic [1:0] {
    IDLE,
    SEND,
    FLUSH
  } cmd_post_state_e;

  typedef struct packed {
    logic SEND;
  } cmd_post_enter_t;

  typedef struct packed {
    logic SEND;
    logic FLUSH;
  } cmd_post_leave_t;

  typedef struct packed {
    cmd_post_enter_t enter;
    cmd_post_leave_t leave;
  } cmd_post_action_t;

  function automatic cmd_post_action_t cmd_post_build_action(
    input cmd_post_state_e cur,
    input cmd_post_state_e nxt,
    input logic move
  );
    cmd_post_action_t a;
    a = '0;
    if (move) begin
      a.enter.SEND = (nxt == SEND);
      a.leave.SEND  = (cur == SEND);
      a.leave.FLUSH = (cur == FLUSH);
    end
    return a;
  endfunction
endpackage

module cmd_post
  import cmd_post_pkg::*;
(
  // clock and reset
  input  logic          clk,
  input  logic          rst_n,
  // control
  input  logic          go,
  input  logic          we,
  // command channel
  output logic          cmd_vld,
  input  logic          cmd_rdy,
  output cmd_pkg::cmd_e cmd_op,
  output logic [7:0]    cmd_addr,
  // status
  output cmd_pkg::cmd_e last,
  output cmd_pkg::cmd_e sent
);
  cmd_post_state_e state_val, state_next;
  logic            state_move;
  cmd_post_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          {state_move, state_next} = {1'b1, SEND};
        end
      SEND:
        if (cmd_rdy) begin
          if (last == cmd_pkg::CMD_WRITE) begin
            {state_move, state_next} = {1'b1, FLUSH};
          end else begin
            {state_move, state_next} = {1'b1, IDLE};
          end
        end
      FLUSH:
        if (cmd_rdy) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = cmd_post_pkg::cmd_post_build_action(state_val, state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // cmd.push({ op: last.val, addr: 0x10 }) / cmd.push({ op: Cmd.FLUSH, addr: 0x10 })
  always_comb begin : comb_cmd
    {cmd_vld, cmd_addr} = '0;
    cmd_op = cmd_pkg::CMD_NOP;
    case (state_val)
      SEND:    begin {cmd_vld, cmd_addr} = {1'b1, 8'h10}; cmd_op = last; end
      FLUSH:   begin {cmd_vld, cmd_addr} = {1'b1, 8'h10}; cmd_op = cmd_pkg::CMD_FLUSH; end
      default: ;
    endcase
  end
  // last.set(we ? Cmd.WRITE : Cmd.READ)
  always_ff @(posedge clk or negedge rst_n) begin : ff_last
    if (!rst_n) begin
      last <= cmd_pkg::CMD_NOP;
    end else if (action.enter.SEND) begin
      last <= we ? cmd_pkg::CMD_WRITE : cmd_pkg::CMD_READ;
    end
  end
  // sent.pulse(last.val) / sent.pulse(Cmd.FLUSH)
  always_comb begin : comb_sent
    sent = cmd_pkg::CMD_NOP;
    unique case (1'b1)
      action.leave.SEND:  sent = last;
      action.leave.FLUSH: sent = cmd_pkg::CMD_FLUSH;
      default:            ;
    endcase
  end
endmodule
```

| DSL | SV |
|---|---|
| `@SvEnum({ pkg: "cmd_pkg", name: "cmd_e", prefix: "CMD" })` | `package cmd_pkg` 里的 `typedef enum logic [2:0] {...} cmd_e`，位宽由最大值 5 定为 3 |
| `PushPort({ op: Cmd, addr: 8 })`、`Dff(Cmd)`、`Output(Cmd)` | 端口类型 `cmd_pkg::cmd_e`；寄存器 `last` 的类型也是它 |
| `Cmd.WRITE` | `cmd_pkg::CMD_WRITE` |
| 两个 push 写同一个 `op` 字段、`sent.pulse` 的两个写入点 | `cmd_op` 按状态 `case (state_val)`，`sent` 按 move `unique case (1'b1)`；都不写时为数值 0，即 `CMD_NOP` |

- 其他文件的 RTL 直接 `import cmd_pkg::*;` 使用这些类型和成员；filelist 里生成的 `.sv` 要排在用它的手写 RTL 前面。
- 同一个 package 里两个枚举的 SV 成员名不能相同（用 `prefix` 区分）；同一个 package 名在两个 `[fsm.<id>]` 文件里声明是错误。
- 只放枚举的文件也要有一个（可以为空的）`@FsmGroup` class，并登记为 `[fsm.<id>]`。

### 2.9 命名位、one-hot 掩码与端口分组

完整例子：[reply_ctl.mjs](../../demo/state/fsm/reply_ctl.mjs)。这些写法都不增加硬件端口、状态或握手。

**命名位**。`Dff`（含私有寄存器和 `external: true`）和 `Input` 的普通向量可用 `fields` 给单个位命名。位号从 0 起，不能越界，同一个名字或位号不能重复。没命名的位照常保留。

```js
const inner = Dff(16, { fields: { armed: 0, rx_ok: 2, ack: 3, ans_active: 8 } });
const ready = Wire(inner.val.bits("armed"));
const next = Wire(inner.val.without({ rx_ok: 1, ack: 1 }).with({ ans_active: 1 }));
```

`bits("armed")` 和 `bits(0)` 一样从有名字的信号取位。`with` 的每项是 `位名: 0` 或 `位名: 1`；`without` 的每项是 `位名: 1`，表示清除该位。两者都返回同宽的新值，可串接。上例 `next` 是 `(inner_val & 16'hfff3) | 16'h0100`。需要写回时调用一次 `inner.set(next)`；同一段中若要按新值分支，要读 `next.bits("ans_active")`，不是 `inner.val`，后者仍是寄存器当前值。

**one-hot 常量**。普通 `@SvEnum` 的数值就是编码；`onehot: true` 的数值是位号：

```js
@SvEnum({ pkg: "msg_pkg", prefix: "Q", width: 7, onehot: true })
export class Request { static ACTIVE = 0; static L1 = 1; }
```

SV 侧直接使用生成的 `msg_pkg::Q_ACTIVE`（`localparam int unsigned`，值为 0）作下标。DSL 侧 `Request.ACTIVE` 是 7 位掩码 `7'h01`，`req_clr.pulse(~Request.ACTIVE)` 只清除第 0 位以外的请求（`7'h7e`）。可用 `|` 合并掩码。`Output(Request)` 与 `Output(7)` 一样是普通向量；不生成 `typedef`，不能指定 `name`。显式 `width` 应取总线宽度，即使最高几位未命名。

**Bundle**。同一组端口在顶层声明一次，也可直接写在参数默认值里：

```js
const Sideband = Bundle({
  tx: PushPort(8),
  rpl: Output(8),
  req_clr: Output(7),
});
```

在主状态机、子状态机的参数列表各写一行 `sbmsg = Sideband,`，调用时写 `await this.respond({ sbmsg })`。在方法内用 `sbmsg.rpl.pulse(...)` 等访问字段。`Input`、`Output`、`Dff`、`PushPort`、`PopPort` 按声明顺序展开，不能嵌套 Bundle。以上端口为 `sbmsg_tx_vld`、`sbmsg_tx_rdy`、`sbmsg_tx_data`、`sbmsg_rpl`、`sbmsg_req_clr`。迁移时用原端口名的公共前缀作为参数名；生成的 SV 不使用 `interface` 或 `struct` 端口。需要附带方法时仍用 `@FsmPort`。

### 2.10 结构体信号：`@SvStruct`

`Bundle` 把多个端口一起传参，各自可以有不同方向；`@SvStruct` 声明的是**一个有类型的值**。例如 [packet_ctl.mjs](../../demo/state/fsm/packet_ctl.mjs) 中，`Op` 是 2 位枚举：

```js
@SvStruct({ pkg: "packet_pkg" })
export class Header {
  op = Op;
  tag = 5;
}

@SvStruct({ pkg: "packet_pkg", name: "packet_t" })
export class Packet {
  valid = 1;
  header = Header;
  data = 8;
}
```

同一个 `packet_pkg` 内生成：

```systemverilog
typedef struct packed {
  op_e        op;
  logic [4:0] tag;
} header_t;

typedef struct packed {
  logic       valid;
  header_t    header;
  logic [7:0] data;
} packet_t;
```

- `pkg` 必填，`name` 缺省为 class 名转小写下划线加 `_t`。非 `static` 字段按书写顺序从高位到低位排列，等号右边是位宽或此前已声明、导入的类型，不是初值。总宽度为 1…4096 位；不允许重复字段、空结构、递归或前向引用。one-hot 类型作为普通向量。
- `req = Input(Packet)` 对应 `input packet_pkg::packet_t req`。读 `req.valid`、`req.header.op`、`req.data.bits(7, 4)`；`held = Dff(Packet)` 从 `held.val.header.tag` 读。`Wire` 保留字段类型。比较、`?:` 和 `Select` 的结构体值必须是同一声明的类型；位运算或等待请先取普通字段。不能把同宽向量或另一份相同布局的声明当成 `Packet`。
- 整体写 `held.set(req)`，或 `rsp.pulse({ valid: 1, header: { op: Op.ACK, tag: 0 }, data: 0 })`。对象字面量从目标取得类型，字段要给齐、不能重复，生成时按声明顺序打包。更新部分字段用 `held.set(held.val.with({ valid: 0 }))`，其余字段取旧值。`.with` 只构造新值，不写寄存器，不额外占拍。不能给 `.val` 或输出的字段直接赋值。
- `Dff(Packet)` 复位为全零，只能显式指定 `reset: 0`；外置寄存器由外部复位。`Output(Packet)` 没有 `pulse` 时也为全零。设计协议时须考虑全零是否为合法编码。
- `PushPort(Packet)` / `PopPort(Packet)` 和 `Chan(Packet)` 的有效载荷是一根 `packet_pkg::packet_t` 类型的 `<name>_data`。`PushPort({ pkt: Packet, last: 1 })` 仍是两根消息线 `<name>_pkt`、`<name>_last`。`pop()` 的结果可直接读字段，仍只在紧随握手的段内有效。
- `wrap: true` 的封装端口 `req` 是 `logic [15:0]`：`valid` 在 `[15]`，`header.op` 在 `[14:13]`，`header.tag` 在 `[12:8]`，`data` 在 `[7:0]`。连线器例化 `_wrap`；原模块和使用同一个 package 的手写 SV 保留结构体类型。

## 3. 状态与节拍

### 3.1 原语

| 原语 | 占用拍数 | 是否生成状态 | 生成 |
|---|---|---|---|
| `L: await Wait(cond)` | ≥ 1 | 是 | 处在 `L` 时每拍判断 `cond`，为 1 就离开 |
| `L: await x.push(v)` | ≥ 1 | 是 | 停在 S 期间 `x_vld = 1`、`x_data = v`，`x_rdy` 那一拍离开（§6.2） |
| `L: r = await x.pop()` | ≥ 1 | 是 | 停在 S 期间 `x_rdy = 1`，`x_vld` 那一拍离开；`r` 是 `x_data`（§6.2） |
| `L: [r =] await this.sub({...})` | 子状态机的拍数 | 子状态机的状态 | 平铺展开：子状态机的状态并入调用方，名字加前缀 `L_`（§5） |
| `Instance(this.fsm, {...})` | — | 否 | 独立运行的实例，只通过端口连接的信号和 channel 通信（§5.3） |
| `const reg = Caller(this.sub, {...})` … `L: [r =] await reg.call({...})` | ≥ 2 | 是（`L_REQ`、`L_RSP`） | 共享的服务实例：推送参数、弹出结果（§5.4） |
| `Name: await …` | 0 | 否 | 给该 `await` 的状态命名（§3.5） |
| `while` / `do…while` / `break` / `continue` | 0 | 否 | 控制流图上的回边与出口（§3.6） |
| `[L:] [r =] await Escape(c, task)` | 任务的拍数 | 任务的状态 | 出错出口：任务里每个状态多一条「`c` 成立就离开任务」的出口，接着执行调用之后的语句（§3.7） |

`Wait` 只接受**一个 1 位条件表达式**。高电平写 `Wait(go)`，低电平写 `Wait(!go)`；多位信号和枚举先做比较，如 `Wait(mode === 3)`、`Wait(op === Op.READ)`。不能把期望值作为第二个参数。`Wait` 必须由 `await` 等待，或作为 `Escape` 的任务写成 `L: await Escape(abort, Wait(ready));`（§3.7）。它不启动独立进程，也不返回数据。

**旧源码迁移**：`.mjs` 和 `.ts` 统一导入 `import { Wait, Wire } from "../.autowire/dsl/fsm/dsl.ts";`（路径相对源文件）。把 `x.wait(1)`、`x.wait(0)`、`mode.wait(v)` 分别换成 `Wait(x)`、`Wait(!x)`、`Wait(mode === v)`；`(a | b).wait(1)` 改为 `Wait(a | b)`。把 `const c = a | b` 改为 `const c = Wire(a | b)`。

### 3.2 段与状态的对应（核心规则）

先展开子流程，再看相邻的等待点。离开当前状态的那一拍，组合逻辑按当拍输入和寄存器值选择一条路径，执行路径上的动作，进入下一个等待状态。分支本身不占拍。没有分支、没有其他入口时，进入下一状态的条件就是「处在当前状态且等待条件成立」；有分支时还要考虑路径条件（§4）。

把下面的循环填入 §2.2 的 `fsm_drive_signal`。需求是**有请求就选一路发送**，不是同时向两个 FIFO 发送：

```js
while (true) {
  IDLE: await Wait(cond_a | cond_b);
  if (cond_a) {
    SendA: await fifo_a.push(0x00);
  } else {
    SendB: await fifo_b.push(0x10);
  }
}
```

对应 `comb_state` 中 `IDLE` 的次态选择（这里没有动作或状态导出需要 `state_move`，只生成 `state_next`）：

```systemverilog
IDLE:
  if (cond_a | cond_b) begin
    if (cond_a) begin
      state_next = SEND_A;
    end else begin
      state_next = SEND_B;
    end
  end
```

- 两者同拍为 1 时，`if (cond_a)` 让 A 优先。B 不会排队；若 B 是不能丢的脉冲，需要显式记录或由对端保持请求。
- 进入 `SEND_A` 后只等 `fifo_a` 握手，不再检查 `cond_b`。发送完成就回 `IDLE`；`SEND_B` 对称。要让两路各自持续服务请求，必须拆进程（§5.3）。
- 同一条边可以有多个动作。可运行的 [msg_ctl.mjs](../../demo/state/fsm/msg_ctl.mjs) 在 `(rx_vld & !full)` 成立时同时驱动 `wr_en` 和 `wr_data`，根据 `rx_err` 选择数据，不增加控制状态（完整 SV 见 §6.1.1）。


### 3.3 等待从进入后的第一拍开始

**决定**：进入 S 的那一拍属于上一个状态；S 从下一拍开始判断自己的条件。所以每个 `Wait` 至少占 1 拍，哪怕条件在进入时已经成立。两个连续的 `Wait(ALWAYS_1)` 占 2 拍。按展开后的等待原语计数，不按源码里 `await` 的个数计数：子流程调用本身不增加等待，`Caller` 的一次调用则有请求和响应两个等待状态。

### 3.4 有结束与无结束：`while (true)` 与 `return`

状态机分两类，写法必须显式区分（**决定**）：

| | 顶层 `@Fsm` | 子状态机（未装饰的方法，§5） |
|---|---|---|
| 语义 | 无结束：一直运行 | 有结束：每次调用都要返回 |
| 写法 | 方法体是 `while (true) { … }`；只跑一次的流程最后停在陷阱状态（`await Wait(ALWAYS_0)`） | 走到方法末尾或执行 `return` |
| `return` | 编译期报错 | 回到调用点之后继续；`return x` 的值给调用方的 `let` |
| 能走到方法末尾 | 编译期报错 | 回到调用点之后继续；有 `return x` 的子状态机，每条路都要 `return` 一个值 |

- **顶层的 `while (true)`**：循环体末尾的段在最后一次 move 那一拍执行，然后回到循环开头，也就是第一个 `await` 的状态（复位后的初始状态）。`continue` 同样回到开头，用来跳过循环体剩下的代码（例如恢复流程之后不走正常流程，§3.7）。生成的 SV 里这条回边就是「回到入口」的那条边。
- 顶层方法体的控制流只能是一条 `while (true)`；循环前可以写 `const` / `let` 声明和 `Instance(...)`。例如 `const below = Wire(num_pkg.lt_s8(err, limit))` 声明的是持续驱动的组合线，不是复位时执行一次的动作。
- `while (true)` 循环体里第一个 `await` 之前不能有动作：复位进入时没有 move 那一拍，这些动作在复位后的第一轮执行不到，只在回边上执行，前后不一致。复位后要做的事写在第一个等待之后。`await Escape(c, task)` 本身是等待，可以是循环体的第一条语句（§3.7.1）。
- 顶层里 `break` 跳出 `while (true)` 会走到方法末尾，编译期报错；`break` 之后紧接陷阱状态的写法除外，因为陷阱状态之后的代码不可达。
- 无限循环只接受 `while (true)`，`for (;;)` 仍然禁止（§3.6）。
- 子状态机平铺展开（§5）：`return` 或方法末尾就是接着执行调用点之后的代码，同属一段，不另占拍。`return` 可以写在方法的任何位置，含义都是「本次调用结束」。
- 回到入口而不是停在终态，是硬件状态机的惯例；需要终态时写陷阱状态。

### 3.5 状态命名

状态名是 `await` 语句上的 ES 标签：`Name: await …;`。标签从 ES1 起就是标准语法，运行时没有作用。

ES 标签还能挂在循环和块上。编译器按**标签挂在什么语句上**区分它的含义，不需要额外语法：

| 标签挂在 | 含义 | 生成 FSM 状态 | `break` / `continue` 能否指向它 |
|---|---|---|---|
| 以产生状态的 `await` 开头的语句 | 状态名 | 是，状态类型（`<模块名>_state_e`）的成员 | 不能，ES 语法禁止（见下） |
| `while` / `do…while` | 循环名 | 否 | `break` 跳到循环之后，`continue` 回到循环条件（§3.6.1） |
| `{ … }` 块 | 块名 | 否 | `break` 跳到块之后（§3.6.1） |
| 其他语句 | 编译期报错 | — | — |

ES 规定 `break L` / `continue L` 只能指向**包住**当前语句的那条语句的标签。状态标签挂在 `await` 表达式语句上，它不包住任何语句，所以 `break 状态名` / `continue 状态名` 一定是语法错误（`@babel/parser` 报 `Unsyntactic break.`，Bun 报 `There is no containing label named "…"`，均实测）。状态标签和跳转标签因此不会混淆。

- 状态标签所在的语句必须从一个产生状态的 `await` 开始求值：`await Wait(…)`、`await x.push(…)`、`await x.pop()`，或子状态机、接口 async 方法的调用（标签成为被调用方状态名的前缀，§5）。可以是表达式语句或赋值（`Scan: r = await this.sub({...});`）。
- 一条语句只能有一个标签。`A: B: await Wait(x);` 在 ES 里合法（实测），但会让一个状态有两个名字，编译期报错。
- 声明语句不能带标签：`S: const x = await …` 是 ES 语法错误（`Cannot use a declaration in a single-statement context`，实测）。需要返回值时先 `let r;`，再写带标签的赋值。
- ES 只禁止嵌套的同名标签。同一方法内的所有状态名必须唯一，由编译器检查。
- 标签必须是合法的 SV 标识符。ES 标识符允许 Unicode 和以 `$` 开头，SV 不允许，由编译器检查。
- **enum 成员名一律大写（决定）**：标签按「小写或数字后接大写处断开、连续大写在最后一个大写前断开」转成大写下划线：`SendMsg` → `SEND_MSG`，`WaitAck` → `WAIT_ACK`，`HTTPReq` → `HTTP_REQ`，`Work0` → `WORK0`，`IDLE` 不变。`action.enter` / `action.leave` 的成员用转换后的名字。两个标签转换后相同（`SendMsg` 与 `SEND_MSG`）时报错。`@Fsm({ statePrefix })` 再给 enum 成员加前缀（§6.5）。
- 没有标签的 `await` 生成匿名状态 `S<序号>`，序号是它在 enum 里的位置（源码顺序，从 0 起）；与作者的标签重名时报错。平铺展开进来的匿名状态是 `<调用标签>_S<序号>`。
- 平铺展开的子状态机或接口方法，状态名是 `<调用标签>_<被调用方的标签>`，嵌套调用逐层加前缀（`SCAN_READ_WAIT`）；被调用方的标签只在它自己的方法里唯一即可（§5）。
- 末段没有 `await`，所以没有状态可命名。
- 循环名和块名不生成状态，也不在 enum 里出现（§3.6.1）。
- 工具链：`bun run lint` 不检查 DSL 源码。`tsconfig.json` 的 `include` 只含 `.ts`，`biome.json` 排除了 `demo/`。放到 `test/` 下的 `.mjs` 夹具会被 biome 扫到，`lint/suspicious/noConfusingLabels` 会对非循环标签报警告（实测），需要对该路径关掉这条规则。

### 3.6 循环

循环在编译器里只是控制流图上的回边。编译器的做法不变：从一个 `await` 沿源码往下走，走到下一个 `await` 为止，途中的代码就是这次离开要做的事；循环只是让这条路可能拐回循环开头。状态数仍等于 `await` 的个数，与嵌套层数无关。

支持的写法：`while (cond) { … }`、`do { … } while (cond)`、`break`、`continue`，可以带循环标签；带标签的块配合 `break` 使用（§3.6.1）。循环条件和分支条件一样，直接写组合信号（§2.5），不占拍，并进前一个状态的离开条件。

规则：

- **每个环至少经过一个 `await`（决定）**。没有 `await` 的环在硬件里是组合环，编译期报错。有了这条，「从一个 `await` 走到下一个 `await`」一定会停。
- **不支持 `for`（决定）**，包括计数循环和 `for…of`。编译期展开计数循环会让状态数乘以次数，嵌套时相乘；而且 JS 的循环变量不是信号，DSL 也没有 `+`。计数交给外部计数器（脉冲清零、加一，「到数」作为条件读回），或写成用户函数（§2.3）。
- 段被分支或循环条件分成几截时，条件之前的动作挂在 **`action.leave.S`**（S 的离开脉冲，不管去哪个状态），条件之后的动作挂在具体的 `action.enter.T`。`enter` / `leave` 只含被动作用到的状态，由 `<模块名>_build_action` 从 `state_val` / `state_next` / `state_move` 译出，不在次态块里赋值（§6.5）。
- `action.enter.T` 只在进入 T 的所有边都执行同一个动作时使用。到达同一个 T 的几条边若动作不同（例如末段回到入口和恢复流程走完回到入口），动作挂在各自的 `action.leave.S`、`action.border.<名字>` 或单边的 `action.move.<S>_to_<T>` 上，不挂在共用的 `action.enter.T` 上（§3.7.1）。
- **控制信号命名（决定）**：都是规范化 `action` 结构体（`<module>_action_t`，`{ [enter][, leave][, move][, border] }`，只有被用到的部分）的成员，每个成员只在对应的 move 那一拍为 1。
  - `action.enter.T`：进入 T 的所有边（含 T 的自环）。成员名是 enum 成员名；只有被动作用到的状态才有这个成员（`exportAction` 时每个状态都有，§6.5）。
  - `action.leave.S`：离开 S 的所有边（含出错出口）。成员名是 enum 成员名；同样只含被动作用到的状态。
  - `action.move.A_to_B`：只有 A→B 这一对状态之间的边，即 `(cur == A) & (nxt == B)`。每对 `(A, B)` 只有一个信号，不带序号；`move` 只含被动作用到的边。
  - `action.move.keep_S`：S 的自环，即条件成立后走回 S 的那条边；不是 `S_to_S`。条件不成立、停在 S 等待时没有 move，`keep_S` 为 0。只有自环上的动作与其他进入 S 的边不同时才单独生成，否则合并在 `action.enter.S` 里。
  - `action.border.<名字>`：同一个 `Escape` 的两个以上出错出口的汇总；几个 `Escape` 落到同一个状态 T 时是 `action.border.esc_to_<T>`（§3.7）。
- **只影响动作的分支（决定）**：次态块只保留决定去向的分支。同一对 `(A, B)` 上只决定某个动作是否执行、或写哪个值的 `if` / `else`，不拆成几条带序号的边，而是写进这个动作自己的驱动块：在 `action.move.A_to_B`（或覆盖这些边的 `enter` / `leave` / `border`）那一行下面展开 `if (c) ... else ...`。条件不成立的一臂没有写入时，`Dff` 保持、输出为 0、`external` 的 `Dff` 的 `_set` 为 0。条件仍是 SV 的 `if`，X / Z 落到 `else`，与次态块里的分支语义相同。等待条件和去向不同的分支不在这里重复：它们已经由 `action` 成员表达。
- 循环开头、第一个 `await` 之前的动作有多个前驱（第一次进入、回边）：次态块里每个前驱各写一次去向，动作只在驱动处写一次，挂在覆盖这些边的 `action` 成员上（通常是 `action.enter.<S>`）。
- 循环名、块名与状态名在同一命名空间里，不能重名。
- 顶层状态机的 `while (true)` 之外不能有别的循环包住第一个 `await`（§3.4）；`while (true)` 循环体内第一个 `await` 之前也不能有循环：那时没有可以采样条件的离开拍。

DSL（两层嵌套）：

```js
@Fsm
async burst_ctl({
  // control
  go = Input(1),
  more = Input(1),
  // request
  req_rdy = Input(1),
  req = Output(1),
  // burst beats
  burst = Input(1),
  beat_vld = Input(1),
  beat_ack = Output(1),
  ack = Input(1),
}) {
  while (true) {
    IDLE: await Wait(go);
    while (more) {
      req.pulse();
      Fetch: await Wait(req_rdy);
      while (burst) {
        Beat: await Wait(beat_vld);
        beat_ack.pulse();
      }
      Ack: await Wait(ack);
    }
  }
}
```

```mermaid
stateDiagram-v2
  [*] --> IDLE
  IDLE --> FETCH: go & more / req
  IDLE --> IDLE: go & !more（循环体末尾）
  FETCH --> BEAT: req_rdy & burst
  FETCH --> ACK: req_rdy & !burst
  BEAT --> BEAT: beat_vld & burst / beat_ack
  BEAT --> ACK: beat_vld & !burst / beat_ack
  ACK --> FETCH: ack & more / req
  ACK --> IDLE: ack & !more（循环体末尾）
```

生成的 SV：

```systemverilog
package burst_ctl_pkg;
  typedef enum logic [1:0] {
    IDLE,
    FETCH,
    BEAT,
    ACK
  } burst_ctl_state_e;

  typedef struct packed {
    logic FETCH;
  } burst_ctl_enter_t;

  typedef struct packed {
    logic BEAT;
  } burst_ctl_leave_t;

  typedef struct packed {
    burst_ctl_enter_t enter;
    burst_ctl_leave_t leave;
  } burst_ctl_action_t;

  function automatic burst_ctl_action_t burst_ctl_build_action(
    input burst_ctl_state_e cur,
    input burst_ctl_state_e nxt,
    input logic move
  );
    burst_ctl_action_t a;
    a = '0;
    if (move) begin
      a.enter.FETCH = (nxt == FETCH);
      a.leave.BEAT = (cur == BEAT);
    end
    return a;
  endfunction
endpackage

module burst_ctl
  import burst_ctl_pkg::*;
(
  // clock and reset
  input  logic clk,
  input  logic rst_n,
  // control
  input  logic go,
  input  logic more,
  // request
  input  logic req_rdy,
  output logic req,
  // burst beats
  input  logic burst,
  input  logic beat_vld,
  output logic beat_ack,
  input  logic ack
);
  burst_ctl_state_e state_val, state_next;
  logic             state_move;
  burst_ctl_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          if (more) begin
            {state_move, state_next} = {1'b1, FETCH};
          end else begin
            {state_move, state_next} = {1'b1, IDLE};
          end
        end
      FETCH:
        if (req_rdy) begin
          if (burst) begin
            {state_move, state_next} = {1'b1, BEAT};
          end else begin
            {state_move, state_next} = {1'b1, ACK};
          end
        end
      BEAT:
        if (beat_vld) begin
          if (burst) begin
            {state_move, state_next} = {1'b1, BEAT};
          end else begin
            {state_move, state_next} = {1'b1, ACK};
          end
        end
      ACK:
        if (ack) begin
          if (more) begin
            {state_move, state_next} = {1'b1, FETCH};
          end else begin
            {state_move, state_next} = {1'b1, IDLE};
          end
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = burst_ctl_pkg::burst_ctl_build_action(state_val, state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // req.pulse()
  assign req      = action.enter.FETCH;
  // beat_ack.pulse()
  assign beat_ack = action.leave.BEAT;
endmodule
```

| DSL | SV |
|---|---|
| `while (more)` | `IDLE` 和 `ACK` 分支里的 `if (more)`：进入与回边各写一次 |
| 循环体开头的 `req.pulse()` | `action.enter.FETCH`：进入与回边两个前驱共用，只写一次 |
| `Beat:` 之后、内层条件之前的 `beat_ack.pulse()` | `action.leave.BEAT`：不管去 `BEAT` 还是 `ACK` 都发 |
| 外层循环退出、循环体末尾 | `state_next = IDLE`：回到 `while (true)` 开头（§3.4） |

#### 3.6.1 `break` / `continue` 与跳转标签

`break` / `continue` 不等待，所以不生成状态。`break L` 的意思是：这次离开当前状态时，不走循环或块里的下一步，改为从 `L` 之后的代码继续往下走，直到下一个 `await`；`continue L` 是回到循环 `L` 的条件重新判断。这和「从一个 `await` 走到下一个 `await`」是同一条规则（§3.6），`break` / `continue` 只改变走的路径。在 SV 里，它是当前状态分支里多出来的一条 `if`，目标是常量状态。

- 不带标签的 `break` / `continue` 作用于最内层循环；带标签的可以跳出多层循环。
- 块标签只能 `break`，等于一条向前的边，不形成环。
- `break` 之后的动作（例如循环后面的 `found.pulse()`）由所有到达那里的边共用，挂在 `action.enter.<目标状态>` 上。
- 要跳到任意指定状态（例如 `FATAL`）时，ES 没有 `goto`，用 §3.7 的 `Escape` 加分支。

DSL（二维扫描，找到即结束）：

```js
@Fsm
async scan_ctl({
  // control
  go = Input(1),
  ack = Input(1),
  // rows
  row_more = Input(1),
  row_rdy = Input(1),
  // columns
  col_more = Input(1),
  col_rdy = Input(1),
  hit = Input(1),
  // result
  found = Output(1),
}) {
  while (true) {
    IDLE: await Wait(go);
    Outer: while (row_more) {
      Row: await Wait(row_rdy);
      while (col_more) {
        Col: await Wait(col_rdy);
        if (hit) break Outer;   // found: stop the whole scan
      }
    }
    found.pulse();
    Report: await Wait(ack);
  }
}
```

生成的 SV（`Outer` 不是状态）：

```systemverilog
package scan_ctl_pkg;
  typedef enum logic [1:0] {
    IDLE,
    ROW,
    COL,
    REPORT
  } scan_ctl_state_e;

  typedef struct packed {
    logic REPORT;
  } scan_ctl_enter_t;

  typedef struct packed {
    scan_ctl_enter_t enter;
  } scan_ctl_action_t;

  function automatic scan_ctl_action_t scan_ctl_build_action(
    input scan_ctl_state_e nxt,
    input logic move
  );
    scan_ctl_action_t a;
    a = '0;
    if (move) begin
      a.enter.REPORT = (nxt == REPORT);
    end
    return a;
  endfunction
endpackage

module scan_ctl
  import scan_ctl_pkg::*;
(
  // clock and reset
  input  logic clk,
  input  logic rst_n,
  // control
  input  logic go,
  input  logic ack,
  // rows
  input  logic row_more,
  input  logic row_rdy,
  // columns
  input  logic col_more,
  input  logic col_rdy,
  input  logic hit,
  // result
  output logic found
);
  scan_ctl_state_e state_val, state_next;
  logic            state_move;
  scan_ctl_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          if (row_more) begin
            {state_move, state_next} = {1'b1, ROW};
          end else begin
            {state_move, state_next} = {1'b1, REPORT};
          end
        end
      ROW:
        if (row_rdy) begin
          if (col_more) begin
            {state_move, state_next} = {1'b1, COL};
          end else if (row_more) begin
            {state_move, state_next} = {1'b1, ROW};
          end else begin
            {state_move, state_next} = {1'b1, REPORT};
          end
        end
      COL:
        if (col_rdy) begin
          if (hit) begin
            {state_move, state_next} = {1'b1, REPORT};
          end else if (col_more) begin
            {state_move, state_next} = {1'b1, COL};
          end else if (row_more) begin
            {state_move, state_next} = {1'b1, ROW};
          end else begin
            {state_move, state_next} = {1'b1, REPORT};
          end
        end
      REPORT:
        if (ack) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = scan_ctl_pkg::scan_ctl_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // found.pulse()
  assign found = action.enter.REPORT;
endmodule
```

| DSL | SV |
|---|---|
| `Outer:` 循环标签 | 不生成 enum 成员 |
| `break Outer` | `COL` 分支里 `if (hit)` → `REPORT` |
| 外层循环自然结束 | 同样到 `REPORT`，与 `break Outer` 共用 `action.enter.REPORT` |
| 循环后的 `found.pulse()` | `found = action.enter.REPORT`：三条到达 `REPORT` 的边都发 |

### 3.7 出错出口：`Escape`

「任意工作状态出错就进恢复流程」这类需求，用 `await Escape(c, task)` 表达。`task` 是被保护的任务：一个等待、一次 push / pop、一次子状态机调用，或者另一个 `Escape`；`c` 是出错条件。任务里任何状态满足 `c`，都在那一拍离开任务，接着执行调用之后的语句；任务自己走完，同样接着执行调用之后的语句。出错那一拍 `c` 仍然成立，所以紧跟在调用后面的 `if (c) { ... }` 就是恢复流程；任务正常结束时 `c` 一定不成立（否则已经从出错出口离开），这个分支不会执行。

```js
await Escape(fatal, this.work({ a_done, b_done }));   // 任务：子状态机 work 的全部状态
if (fatal) {                                          // 出错那一拍 fatal 仍成立
  // 恢复流程
}
```

恢复流程走完就接着往下执行；后面没有代码时到达 `while (true)` 循环体末尾，回到入口状态（§3.4）。所以「恢复后回到 IDLE，再重新进入工作」不需要额外写。

2.10.0 之前这里写 `try { Escape(c); ... } catch { ... }` 和 `throw Raise()`，现在两者都是编译期错误，改写方法见本节末尾的「从 `try` / `catch` 改写」。

DSL（两级错误：可恢复的 `err`，致命的 `fatal`）：

```js
/** Two work steps, repeated while more holds. */
async work({
  more = Input(1),
  a_done = Input(1),
  b_done = Input(1),
}) {
  do {
    Work0: await Wait(a_done);
    Work1: await Wait(b_done);
  } while (more);
}

/** The work with its recoverable error handled. */
async work_or_recover({
  more = Input(1),
  a_done = Input(1),
  b_done = Input(1),
  err = Input(1),
  rec_done = Input(1),
  clr = Output(1),
}) {
  await Escape(err, this.work({ more, a_done, b_done }));   // 内层：可恢复错误
  if (err) {                                // 出错那一拍 err 仍成立
    clr.pulse();
    Recovery: await Wait(rec_done);         // 恢复完 → 回到调用方
  }
}

@Fsm
async work_ctl({
  // control
  go = Input(1),
  more = Input(1),
  // work steps
  a_done = Input(1),
  b_done = Input(1),
  // error handling
  err = Input(1),
  fatal = Input(1),
  rec_done = Input(1),
  clr = Output(1),
  halt = Dff(1),
}) {
  while (true) {
    IDLE: await Wait(go);                   // 第一个 await = 复位后的初始状态
    if (more) {
      // 外层：致命错误，覆盖工作状态和恢复状态
      await Escape(fatal, this.work_or_recover({ more, a_done, b_done, err, rec_done, clr }));
      if (fatal) {
        halt.set(1);
        FATAL: await Wait(ALWAYS_0);        // 陷阱状态：条件永不成立
      }
    }
  }
}
```

```mermaid
stateDiagram-v2
  [*] --> IDLE
  IDLE --> WORK0: go & more
  WORK0 --> WORK1: a_done
  WORK1 --> WORK0: b_done & more
  WORK1 --> IDLE: b_done & !more
  WORK0 --> RECOVERY: err / clr
  WORK1 --> RECOVERY: err / clr
  RECOVERY --> IDLE: rec_done
  WORK0 --> FATAL: fatal / halt
  WORK1 --> FATAL: fatal / halt
  RECOVERY --> FATAL: fatal / halt
```

生成的 SV：

```systemverilog
package work_ctl_pkg;
  typedef enum logic [2:0] {
    IDLE,
    WORK0,
    WORK1,
    RECOVERY,
    FATAL
  } work_ctl_state_e;

  typedef struct packed {
    logic RECOVERY;
    logic FATAL;
  } work_ctl_enter_t;

  typedef struct packed {
    work_ctl_enter_t enter;
  } work_ctl_action_t;

  function automatic work_ctl_action_t work_ctl_build_action(
    input work_ctl_state_e nxt,
    input logic move
  );
    work_ctl_action_t a;
    a = '0;
    if (move) begin
      a.enter.RECOVERY = (nxt == RECOVERY);
      a.enter.FATAL    = (nxt == FATAL);
    end
    return a;
  endfunction
endpackage

module work_ctl
  import work_ctl_pkg::*;
(
  // clock and reset
  input  logic clk,
  input  logic rst_n,
  // control
  input  logic go,
  input  logic more,
  // work steps
  input  logic a_done,
  input  logic b_done,
  // error handling
  input  logic err,
  input  logic fatal,
  input  logic rec_done,
  output logic clr,
  output logic halt
);
  work_ctl_state_e state_val, state_next;
  logic            state_move;
  work_ctl_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          if (more) begin
            {state_move, state_next} = {1'b1, WORK0};
          end else begin
            {state_move, state_next} = {1'b1, IDLE};
          end
        end
      WORK0, WORK1, RECOVERY:
        if (fatal) begin
          {state_move, state_next} = {1'b1, FATAL};
        end else begin
          unique case (state_val)
            WORK0, WORK1:
              if (err) begin
                {state_move, state_next} = {1'b1, RECOVERY};
              end else begin
                unique case (state_val)
                  WORK0:
                    if (a_done) begin
                      {state_move, state_next} = {1'b1, WORK1};
                    end
                  WORK1:
                    if (b_done) begin
                      if (more) begin
                        {state_move, state_next} = {1'b1, WORK0};
                      end else begin
                        {state_move, state_next} = {1'b1, IDLE};
                      end
                    end
                  default: ;
                endcase
              end
            RECOVERY:
              if (rec_done) begin
                {state_move, state_next} = {1'b1, IDLE};
              end
            default: ;
          endcase
        end
      FATAL:
        state_next = FATAL;
      default:
        state_next = IDLE;
    endcase
  end

  assign action = work_ctl_pkg::work_ctl_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // clr.pulse()
  assign clr = action.enter.RECOVERY;
  // halt.set(1)
  always_ff @(posedge clk or negedge rst_n) begin : ff_halt
    if (!rst_n) begin
      halt <= 1'b0;
    end else if (action.enter.FATAL) begin
      halt <= 1'b1;
    end
  end
endmodule
```

| DSL | SV |
|---|---|
| `await Escape(err, this.work(...))` | 标签组 `WORK0, WORK1:` 下的 `if (err)`，只写一次；`else` 里再按状态分 `unique case (state_val)` |
| 外层 `await Escape(fatal, this.work_or_recover(...))` | 标签组 `WORK0, WORK1, RECOVERY:`（任务里的全部状态，含 `err` 的恢复状态 `RECOVERY`）下最前面的 `if (fatal)`，只写一次 |
| `if (err) { clr.pulse(); ... }` | `clr = action.enter.RECOVERY`：所有出错出口共用。`if (err)` 本身不出现在 SV 里：出错出口上它一定成立，正常结束时一定不成立 |
| 恢复流程走完、循环体末尾 | `RECOVERY` 的 `rec_done` → `IDLE`（§3.4） |
| `FATAL: await Wait(ALWAYS_0)` | `FATAL: state_next = FATAL`，复位之外不再离开 |

规则：

- **任务**：`Escape` 的第二个参数是下面几种之一，直接写调用，不写 `await`（`await` 写在 `Escape` 前面）：`Wait(cond)`、`s.push(v)`、`q.pop()`、子状态机调用 `this.sub({ ... })`（含接口的 async 方法，§2.6）、另一个 `Escape(...)`。要保护由几个状态组成的一段流程，就把这段流程写成子状态机（§5）。任务的值原样传出：`r = await Escape(c, q.pop())`、`r = await Escape(c, this.sub({ ... }))`。
- **作用范围**：`c` 作用于任务里的每个状态，包括子状态机里的循环、分支和里面再写的 `Escape`；不作用于调用之后的语句。所以上例 `Recovery` 不会被 `err` 打断；它在 `work_or_recover` 里面，仍受外层 `fatal` 约束。
- **优先级（决定）**：出错条件排在状态自身条件之前。多层同时成立时外层优先：外层包住内层，语义上更严重。
- **恢复流程写在调用之后**：出错出口和正常结束都到达调用之后的语句，区别只在 `c` 的值。同一段在同一拍里执行，一个条件在这一拍只有一个值，生成器按这一点化简分支：从 `c` 的出错出口离开时，`c` 为真，排在它外层的出错条件为假；任务正常结束时，覆盖这个状态的所有出错条件为假，状态自己的离开条件为真；段里前面判断过的条件，后面再判断时取同一个值。所以 `if (c) { 恢复流程 }` 只在出错出口上执行，SV 里不会再判断一次 `c`。一条语句里嵌套两个 `Escape` 时依次判断：`await Escape(a, Escape(b, Wait(x))); if (a) { ... } else if (b) { ... }`。不需要恢复流程时可以不写 `if`。
- **条件要有名字（决定）**：`c` 只能是一个 1 位的具名信号（端口、`Wire` 组合线、`Dff` 的值）或它的取反：`Escape(fatal, ...)`、`Escape(!en, ...)`。复合条件先用 `Wire` 起名（§2.5），再交给 `Escape`：

  ```js
  const abort = Wire(want_disable | want_link_reset);   // assign abort = want_disable | want_link_reset;
  ...
  await Escape(abort, this.train({ ... }));
  if (abort) { ... }
  ```

  这个名字就是出口在 RTL 里的名字：`action.border.abort`、门控线 `esc_abort`；取反的条件名字是 `not_<信号名>`（`Escape(!en, ...)` → `not_en`）。`Escape` 没有名字参数；条件不能是常量，不能读 `let`。条件经子状态机的 `Input` 端口传进来时，按调用处传入的表达式判断，所以传入的也要是具名信号。
- **任务一定经过状态**：任务里的每条路径都至少经过一个状态，否则编译期报错。任务可以一拍不等就结束时（例如 `while (more) { ... }` 遇到 `more` 为 0），调用之后的 `if (c)` 分不清「出错」和「没进任务、`c` 恰好成立」。这种判断写到调用外面：上例是 `if (more) { await Escape(...) }` 加任务里的 `do … while (more)`。
- **状态名**：被保护的子状态机调用可以不写标签，被调用方的状态保持原名（上例的 `WORK0`、`RECOVERY`）；写了标签仍是 `<标签>_<状态>`（§5.1）。同一个子状态机不带标签展开两次会状态重名，编译期报错，给其中一次调用加标签。保护单个等待时，标签就是这个状态的名字：`TAKE: r = await Escape(stop, q.pop());`。
- **任务的值**：从出错出口离开时握手没有完成，任务的值无效。`r = await Escape(c, q.pop())` 之后要在 `c` 判断为假的分支里读 `r`（`if (c) { ... } else { v.set(r); }`），在出错出口也会经过的地方读 `r` 是编译期错误。
- **不进任务、直接进恢复流程**：用普通分支绕开调用（以前的 `throw Raise()`）：

  ```js
  Session: while (true) {
    if (!resume.val) {
      await Escape(fatal, this.session({ ... }));
      if (!fatal) continue Session;        // 任务正常结束：下一轮
    }
    // 恢复流程：任务出错，或 resume 成立时不进任务直接到这里
  }
  ```

- **陷阱状态**：写成 `await Wait(ALWAYS_0)`，复位之外永不离开。
- **恢复流程的入口**：`if (c)` 里第一个 `await` 之前的动作，在那个状态只从出错出口进入时挂在 `action.enter.<恢复流程的第一个状态>` 上，与循环开头多前驱的处理一致（§3.6）；它还有别的入边时挂在 `action.border.<名字>` 上（见下）。
- **在途工作的清理（决定）**：平铺展开进来的子状态机状态就是任务里的状态，受 `Escape` 约束，不需要额外的 `abort` 口。例化的实例是独立进程，不受父级 `Escape` 影响；要它中止，父级通过 channel 发消息。`Caller` 的调用（§5.4）不能放在 `Escape` 下面（直接作任务，或在被保护的子状态机里）：出错出口会把服务实例留在调用中途，下一次调用就会卡住。作者声明的 `Dff` 保持原值，需要复位就在恢复流程里显式 `set`。在 push / pop 状态经出错出口离开，`vld` / `rdy` 在出错条件成立的那一拍就撤掉（生成 `(state_val == S) & !c`），对端不会完成一个状态机没有接收的握手；撤掉 `vld` 是否被对端协议允许由作者负责（§10）。状态只在一个 `Escape` 下面时直接写它的条件；在几层 `Escape` 下面时，生成器为这组条件的或声明一根门控线，以最内层的 `Escape` 命名（`assign esc_abort = !en | fatal | abort;`），各握手写成 `(state_val == S) & !esc_abort`，不在每一行重复整条表达式。同名的门控线内容不同时（同一个条件出现在不同的外层下面）加 `_1`、`_2`。
- **`IDLE` 由作者写**：顶层状态机的初始状态就是第一个 `await` 的标签，`IDLE`、`FATAL`、`Recovery` 都是作者起的名字，不是保留字。
- **出错出口与 `action.leave.S`**：经 `Escape` 离开 S 时执行的是调用之后的那一段，不执行 S 后面的段。`action.leave.S` 表示「这一拍离开 S」，出错出口也算；所以 S 段里的动作只在 S 自己的条件成立时执行，带出错出口的状态，其段动作由 `action.move.S_to_T` 一类信号驱动，不会是 `action.leave.S`（§3.7.1 的 `action.move.RUN_to_IDLE`）。出错出口与正常出口到达同一个 T、动作又不同时，仍只有一个 `action.move.S_to_T`，区别写成驱动块里对出错条件的 `if`（§3.6）。
- **任务只判断一次（决定）**：同一个 `Escape` 覆盖的状态在 `comb_state` 的 `unique case (state_val)` 里合成一组标签（`WORK0, WORK1, RECOVERY:`），出错条件写一次；`else` 里再嵌套 `unique case (state_val)` 写各状态自己的去向，内层的 `Escape` 同样处理。状态寄存器和 enum 不变，只是次态块的写法。
- **`action.border.<名字>`**：出错出口来自两个以上状态、其动作又不能用 `action.enter` / `action.leave` 整体表达时，这些边汇总成一个信号，在 `<模块名>_build_action` 里构造：`a.border.abort = (nxt == T) & ((cur == S0) | (cur == S1) | ...);`。名字是 `Escape` 的名字（条件的信号名）；这个 `Escape` 能到达多个目标状态、只汇总其中一个时，名字后面加 `_to_<目标状态>`。两个以上的 `Escape` 落到同一个状态 T、动作相同时（源码里是同一个落点），合成一个 `action.border.esc_to_<T>`，不按每个 `Escape` 各出一个信号。

**从 `try` / `catch` 改写**：

| 2.9 的写法 | 2.10 的写法 |
|---|---|
| `try { Escape(c); 流程 } catch { 恢复 }` | 流程写成子状态机 `sub`；`await Escape(c, this.sub({ ... })); if (c) { 恢复 }` |
| `try` 块里只有一个等待 | `L: await Escape(c, Wait(x)); if (c) { 恢复 }` |
| `Escape(a \| b, "abort")` | `const abort = Wire(a \| b);`，再 `Escape(abort, ...)` |
| `try` 块里的 `while (m) { ... }` 等可以不经过状态的流程 | 判断移到调用外面，任务里写 `do … while (m)` |
| `try` 块开头的 `if (x) throw Raise();` | `if (!x) { await Escape(c, ...); if (!c) continue; }`，后面写恢复流程 |
| `catch` 末尾的 `continue` | `if (c) { 恢复; continue; }` |
| `try` 块里跳到区域外的 `continue L` / `break L` | 子状态机里 `return`，调用之后再写 `continue L` / `break L` |

#### 3.7.1 示例：软复位

「任意状态收到 `force_reset` 就进入 RESET 状态，做完清理再回到初始状态」是软复位：它是一个有动作、会等待完成的普通状态，不是数字电路意义上的强制复位。写法就是 §3.7 的 `Escape`，**把第一个 `await` 也放进被保护的子状态机**，入口状态才会被覆盖。

DSL：

```js
/** One run: started by go, ended by stop. */
async run({
  go = Input(1),
  stop = Input(1),
  active = Dff(1),
}) {
  IDLE: await Wait(go);
  active.set(1);
  Run:  await Wait(stop);
  active.set(0);
}

@Fsm
async soft_rst_ctl({
  // control
  go = Input(1),
  stop = Input(1),
  active = Dff(1),
  // soft reset
  force_reset = Input(1),
  clean_start = Output(1),
  clean_done = Input(1),
}) {
  while (true) {
    // covers every working state, entry IDLE included
    await Escape(force_reset, this.run({ go, stop, active }));
    if (force_reset) {
      active.set(0);                    // cleanup: the author decides what to clear
      clean_start.pulse();
      RESET: await Wait(clean_done);    // cleanup done → loop body end → IDLE
    }
  }
}
```

生成的 SV：

```systemverilog
package soft_rst_ctl_pkg;
  typedef enum logic [1:0] {
    IDLE,
    RUN,
    RESET
  } soft_rst_ctl_state_e;

  typedef struct packed {
    logic RUN;
    logic RESET;
  } soft_rst_ctl_enter_t;

  typedef struct packed {
    logic RUN_to_IDLE;
  } soft_rst_ctl_move_t;

  typedef struct packed {
    soft_rst_ctl_enter_t enter;
    soft_rst_ctl_move_t  move;
  } soft_rst_ctl_action_t;

  function automatic soft_rst_ctl_action_t soft_rst_ctl_build_action(
    input soft_rst_ctl_state_e cur,
    input soft_rst_ctl_state_e nxt,
    input logic move
  );
    soft_rst_ctl_action_t a;
    a = '0;
    if (move) begin
      a.enter.RUN   = (nxt == RUN);
      a.enter.RESET = (nxt == RESET);
      a.move.RUN_to_IDLE = (cur == RUN) & (nxt == IDLE);
    end
    return a;
  endfunction
endpackage

module soft_rst_ctl
  import soft_rst_ctl_pkg::*;
(
  // clock and reset
  input  logic clk,
  input  logic rst_n,
  // control
  input  logic go,
  input  logic stop,
  output logic active,
  // soft reset
  input  logic force_reset,
  output logic clean_start,
  input  logic clean_done
);
  soft_rst_ctl_state_e state_val, state_next;
  logic                state_move;
  soft_rst_ctl_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE, RUN:
        if (force_reset) begin
          {state_move, state_next} = {1'b1, RESET};
        end else begin
          unique case (state_val)
            IDLE:
              if (go) begin
                {state_move, state_next} = {1'b1, RUN};
              end
            RUN:
              if (stop) begin
                {state_move, state_next} = {1'b1, IDLE};
              end
            default: ;
          endcase
        end
      RESET:
        if (clean_done) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = soft_rst_ctl_pkg::soft_rst_ctl_build_action(state_val, state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // active.set(1) / active.set(0)
  always_ff @(posedge clk or negedge rst_n) begin : ff_active
    if (!rst_n) begin
      active <= 1'b0;
    end else begin
      unique case (1'b1)
        action.enter.RESET, action.move.RUN_to_IDLE: active <= 1'b0;
        action.enter.RUN:                            active <= 1'b1;
        default:                                     ;
      endcase
    end
  end
  // clean_start.pulse()
  assign clean_start = action.enter.RESET;
endmodule
```

| DSL | SV |
|---|---|
| 被保护的 `run` 含第一个 `await` | `IDLE` 也在标签组 `IDLE, RUN:` 里，受同一个 `if (force_reset)` 约束 |
| `if (force_reset)` 里的 `active.set(0)`、`clean_start.pulse()` | `action.enter.RESET`：所有出错出口共用 |
| `run` 末尾的 `active.set(0)` | `action.move.RUN_to_IDLE`：只在 `stop` 成立时发出；`RUN → RESET` 和 `RESET → IDLE` 都不执行它，所以既不是 `action.leave.RUN` 也不是 `action.enter.IDLE`（§3.6） |
| `RESET: await Wait(clean_done)` 之后到循环体末尾 | `RESET` 的 `clean_done` → `IDLE` |

- 与强制复位的区别：RESET 是普通状态，进入时执行恢复流程里的清理动作，等待清理完成；作者声明的 `Dff` 不会自动回到复位值，要清什么在恢复流程里显式 `set`。经 `Escape` 退出时只撤掉当前流程的在途握手，不复位独立实例（§3.7）。
- `force_reset` 是保持为高的电平时，上面的写法会在清理完成后回到 `IDLE` 一拍，再被拉回 `RESET`，每轮重新清理一次。要在 `force_reset` 撤掉之前一直停在 `RESET`，写成：

  ```js
  RESET: await Wait(clean_done & !force_reset);
  ```

- 和其他出错条件一起用时，把软复位的 `Escape` 放在最外层：外层优先（§3.7），复位压过所有内层的出错条件。
- 需要「所有寄存器同步强制回到复位值」的硬复位时，这种写法不够，见 §10。

#### 3.7.2 示例：多级错误逐级退出

三个错误等级 `e0` < `e1` < `e2`。WORK 期间任何一级都可能直接出现；进入哪一级，就从那一级的清理开始，逐级做到等级 0，再回到 `IDLE` 重新开始。写法是**一个 `Escape` 加恢复流程里的嵌套 `if` 贯穿**，与 C 语言 `switch` 不写 `break` 往下贯穿同理，不需要多层 `Escape`，也不需要额外的优先级规则。三个等级的或是复合条件，先用 `Wire` 把它命名为 `failed`。

DSL：

```js
/** Two work steps, repeated while more holds. */
async work({
  more = Input(1),
  a_done = Input(1),
  b_done = Input(1),
}) {
  do {
    Work0: await Wait(a_done);
    Work1: await Wait(b_done);
  } while (more);
}

@Fsm
async err_ctl({
  // control
  go = Input(1),
  more = Input(1),
  // work steps
  a_done = Input(1),
  b_done = Input(1),
  // error levels
  e0 = Input(1),
  e1 = Input(1),
  e2 = Input(1),
  // cleanup steps
  c0_done = Input(1),
  c1_done = Input(1),
  c2_done = Input(1),
  c0_start = Output(1),
  c1_start = Output(1),
  c2_start = Output(1),
}) {
  const failed = Wire(e0 | e1 | e2);         // a compound condition gets a name first
  while (true) {
    IDLE: await Wait(go);
    if (more) {
      await Escape(failed, this.work({ more, a_done, b_done }));   // any level leaves the work
      if (failed) {
        if (e1 | e2) {                       // sampled in the escape cycle
          if (e2) {
            c2_start.pulse();
            Clean2: await Wait(c2_done);
          }
          c1_start.pulse();                  // level 2 done: fall through to level 1
          Clean1: await Wait(c1_done);
        }
        c0_start.pulse();                    // every path ends at level 0
        Clean0: await Wait(c0_done);         // loop body end → IDLE
      }
    }
  }
}
```

```mermaid
stateDiagram-v2
  [*] --> IDLE
  IDLE --> WORK0: go & more
  WORK0 --> WORK1: a_done
  WORK1 --> WORK0: b_done & more
  WORK1 --> IDLE: b_done & !more
  WORK0 --> CLEAN2: e2
  WORK1 --> CLEAN2: e2
  WORK0 --> CLEAN1: e1 & !e2
  WORK1 --> CLEAN1: e1 & !e2
  WORK0 --> CLEAN0: e0 & !e1 & !e2
  WORK1 --> CLEAN0: e0 & !e1 & !e2
  CLEAN2 --> CLEAN1: c2_done
  CLEAN1 --> CLEAN0: c1_done
  CLEAN0 --> IDLE: c0_done
```

生成的 SV：

```systemverilog
package err_ctl_pkg;
  typedef enum logic [2:0] {
    IDLE,
    WORK0,
    WORK1,
    CLEAN2,
    CLEAN1,
    CLEAN0
  } err_ctl_state_e;

  typedef struct packed {
    logic CLEAN2;
    logic CLEAN1;
    logic CLEAN0;
  } err_ctl_enter_t;

  typedef struct packed {
    err_ctl_enter_t enter;
  } err_ctl_action_t;

  function automatic err_ctl_action_t err_ctl_build_action(
    input err_ctl_state_e nxt,
    input logic move
  );
    err_ctl_action_t a;
    a = '0;
    if (move) begin
      a.enter.CLEAN2 = (nxt == CLEAN2);
      a.enter.CLEAN1 = (nxt == CLEAN1);
      a.enter.CLEAN0 = (nxt == CLEAN0);
    end
    return a;
  endfunction
endpackage

module err_ctl
  import err_ctl_pkg::*;
(
  // clock and reset
  input  logic clk,
  input  logic rst_n,
  // control
  input  logic go,
  input  logic more,
  // work steps
  input  logic a_done,
  input  logic b_done,
  // error levels
  input  logic e0,
  input  logic e1,
  input  logic e2,
  // cleanup steps
  input  logic c0_done,
  input  logic c1_done,
  input  logic c2_done,
  output logic c0_start,
  output logic c1_start,
  output logic c2_start
);
  err_ctl_state_e state_val, state_next;
  logic           failed, state_move;
  err_ctl_action_t action;

  assign failed = e0 | e1 | e2;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          if (more) begin
            {state_move, state_next} = {1'b1, WORK0};
          end else begin
            {state_move, state_next} = {1'b1, IDLE};
          end
        end
      WORK0, WORK1:
        if (failed) begin
          if (e1 | e2) begin
            if (e2) begin
              {state_move, state_next} = {1'b1, CLEAN2};
            end else begin
              {state_move, state_next} = {1'b1, CLEAN1};
            end
          end else begin
            {state_move, state_next} = {1'b1, CLEAN0};
          end
        end else begin
          unique case (state_val)
            WORK0:
              if (a_done) begin
                {state_move, state_next} = {1'b1, WORK1};
              end
            WORK1:
              if (b_done) begin
                if (more) begin
                  {state_move, state_next} = {1'b1, WORK0};
                end else begin
                  {state_move, state_next} = {1'b1, IDLE};
                end
              end
            default: ;
          endcase
        end
      CLEAN2:
        if (c2_done) begin
          {state_move, state_next} = {1'b1, CLEAN1};
        end
      CLEAN1:
        if (c1_done) begin
          {state_move, state_next} = {1'b1, CLEAN0};
        end
      CLEAN0:
        if (c0_done) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = err_ctl_pkg::err_ctl_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // c0_start.pulse()
  assign c0_start = action.enter.CLEAN0;
  // c1_start.pulse()
  assign c1_start = action.enter.CLEAN1;
  // c2_start.pulse()
  assign c2_start = action.enter.CLEAN2;
endmodule
```

| DSL | SV |
|---|---|
| `const failed = Wire(e0 \| e1 \| e2);` | `assign failed = e0 \| e1 \| e2;` |
| `await Escape(failed, this.work(...))` | 标签组 `WORK0, WORK1:` 下最前面的 `if (failed)`，只写一次 |
| `if (failed)` 里的分支条件 | 在出错那一拍采样，并进同一个分支，选出第一个清理状态；`if (failed)` 本身不再判断 |
| 嵌套 `if` 之后的代码 | 清理状态之间固定的向下跳转：`CLEAN2 → CLEAN1 → CLEAN0` |
| 恢复流程走完、循环体末尾 | `CLEAN0` 的 `c0_done` → `IDLE` |

- **进入点**：WORK 期间出现哪一级就直接进哪一级的清理，不经过更高等级的清理状态。同一拍出现多级时，嵌套 `if` 的顺序决定先处理高等级；因为每条路线都会经过所有更低等级，低等级的清理不会漏。
- **清理期间的新错误**：恢复流程不在 `Escape` 的任务里，清理不会被打断。`Clean2` 期间来的 `e1` 不需要处理，后面本来就会经过 `Clean1`；`Clean0` 期间来的 `e2` 不处理，回到 `IDLE`、重新进入 WORK 时若仍为高，会再触发一次。需要清理中途升级时，把升级条件写进对应清理状态的 `await` 条件，或在清理段里加分支。
- **为什么不用 `do…while` + `break` 退出 WORK**：`break` 只在它所在的段执行时生效，也就是前一个 `await` 条件成立、离开状态的那一拍。停在 `Work0` 等不来 `a_done` 时，`break` 没有机会执行。要用 `break`，每个 `await` 都得改成 `await Wait(a_done | e0 | e1 | e2)` 再加判断分支；`Escape` 就是替作者在任务里每个状态、每一拍检查出错条件。
- 错误等级通常是保持为高的电平。若是单拍脉冲，它在出错那一拍有效，恢复流程的分支条件也在同一拍采样，不会丢。

## 4. 分支

初稿的分支例子：在步骤 A 里看用户配置 `rg_user_config_do_step_b`，决定做 B 还是直接做 C。B 写成子状态机 `do_step_b`（§5），调用时平铺展开：

```js
@FsmGroup
export class StepCtl {
  @Fsm
  async step_ctl({
    // steps
    cond_a = Input(1),
    cond_c = Input(1),
    rg_user_config_do_step_b = Input(1),
    // step B
    b_go = Input(1),
    b_cnt_clr = Output(1),
    b_send_vld = Output(1),
  }) {
    while (true) {
      StepA: await Wait(cond_a);
      if (rg_user_config_do_step_b) {
        StepB: await this.do_step_b({
          go: b_go,
          cnt_clr: b_cnt_clr,
          send_vld: b_send_vld,
        });
      }
      StepC: await Wait(cond_c);
    }
  }

  async do_step_b({
    // step B
    go = Input(1),
    cnt_clr = Output(1),
    send_vld = Output(1),
  }) {
    cnt_clr.pulse();
    Busy: await Wait(go);
    send_vld.pulse();
  }
}
```

- 分支条件不占拍、不生成状态（§2.5）：在 `(state_val == STEP_A) & cond_a` 那一拍采样。生成的是次态选择，不是新状态。

生成的 SV：

```systemverilog
package step_ctl_pkg;
  typedef enum logic [1:0] {
    STEP_A,
    STEP_B_BUSY,
    STEP_C
  } step_ctl_state_e;

  typedef struct packed {
    logic STEP_B_BUSY;
  } step_ctl_enter_t;

  typedef struct packed {
    logic STEP_B_BUSY;
  } step_ctl_leave_t;

  typedef struct packed {
    step_ctl_enter_t enter;
    step_ctl_leave_t leave;
  } step_ctl_action_t;

  function automatic step_ctl_action_t step_ctl_build_action(
    input step_ctl_state_e cur,
    input step_ctl_state_e nxt,
    input logic move
  );
    step_ctl_action_t a;
    a = '0;
    if (move) begin
      a.enter.STEP_B_BUSY = (nxt == STEP_B_BUSY);
      a.leave.STEP_B_BUSY = (cur == STEP_B_BUSY);
    end
    return a;
  endfunction
endpackage

module step_ctl
  import step_ctl_pkg::*;
(
  // clock and reset
  input  logic clk,
  input  logic rst_n,
  // steps
  input  logic cond_a,
  input  logic cond_c,
  input  logic rg_user_config_do_step_b,
  // step B
  input  logic b_go,
  output logic b_cnt_clr,
  output logic b_send_vld
);
  step_ctl_state_e state_val, state_next;
  logic            state_move;
  step_ctl_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      STEP_A:
        if (cond_a) begin
          if (rg_user_config_do_step_b) begin
            {state_move, state_next} = {1'b1, STEP_B_BUSY};
          end else begin
            {state_move, state_next} = {1'b1, STEP_C};
          end
        end
      STEP_B_BUSY:
        if (b_go) begin
          {state_move, state_next} = {1'b1, STEP_C};
        end
      STEP_C:
        if (cond_c) begin
          {state_move, state_next} = {1'b1, STEP_A};
        end
      default:
        state_next = STEP_A;
    endcase
  end

  assign action = step_ctl_pkg::step_ctl_build_action(state_val, state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= STEP_A;
    end else begin
      state_val <= state_next;
    end
  end

  // cnt_clr.pulse()
  assign b_cnt_clr  = action.enter.STEP_B_BUSY;
  // send_vld.pulse()
  assign b_send_vld = action.leave.STEP_B_BUSY;
endmodule
```

| DSL | SV |
|---|---|
| `if (rg_user_config_do_step_b)` | `STEP_A` 分支里的两路次态选择 |
| `StepB: await this.do_step_b({...})` | 不生成调用状态，也不生成模块：`do_step_b` 的 `Busy:` 成为 `STEP_B_BUSY` |
| `do_step_b` 第一个 `await` 之前的 `cnt_clr.pulse()` | 进入 `STEP_B_BUSY` 的 move，端口按名字换成调用方的 `b_cnt_clr` |
| `do_step_b` 末段的 `send_vld.pulse()` | `action.leave.STEP_B_BUSY`，与调用点之后的代码同属一段 |

- 分支只改变次态选择：`STEP_A` 分支里是一个两路选择，叶子都是常量，符合 §6.5 的识别条件。
- `action` 的 `enter` / `leave` / `move` 都只含被动作用到的成员：这里没有动作用到 `action.enter.STEP_C`，所以不生成它。
- 同一段里的多个分支条件采样同一拍。
- **决定**：某一拍的条件值不能留到后面的段再用，因为那需要一个寄存器；要用请显式写 `Dff`（§2.5）。
- 初稿里 `do_step_b()` 没有 `await`。子状态机的调用是状态，必须写 `await`，否则编译期报错。

## 5. 子状态机与调用

组里不带装饰器的 async 方法是子状态机。它的端口同样写成解构参数（§2.2），调用方用 `L: [r =] await this.方法名({ 端口: 调用方的信号或 channel, … })` 按名字连接；§4 的 `do_step_b` 就是一例。

**调用即平铺展开（决定）**：子状态机不生成模块，也没有 `start` / `done`。编译器把被调用方的方法体接在调用点上：它的状态并入调用方的状态寄存器，名字是 `<调用标签>_<被调用方的标签>`；它的端口换成调用方传进来的信号；第一个 `await` 之前的动作在进入它第一个状态的 move 上执行；`return` 或方法末尾直接接上调用点之后的代码，同属一段。效果与手写一个大状态机相同，EDA 工具看到的是一个状态机。

- 调用必须带标签：它是被调用方状态名的前缀。同一个子状态机调用两次，状态复制两份（`READ_A_WAIT`、`READ_B_WAIT`）。
- 被调用方方法体里的 `Wire` 组合线和 `Dff` 每个调用点一份，名字加小写前缀 `<调用标签>_`（例如 `scan_addr`）。用户函数调用照常按「函数加实参」共用一根线（§2.3）。
- 实参是对象字面量，键是被调用方的端口名，每个端口都要连：
  - `Input` 接调用方的任意同宽信号表达式，也可以接调用方的 `let`（它的有效范围照常检查）。
  - `Output` 接调用方的同宽 `Output`；被调用方的 `pulse()` 就是调用方这个输出的一个写入点，多处写入照常合并（§6.1.1）。
  - `Dff` 接调用方的同宽 `Dff`；`set` / `.val` 作用在调用方的寄存器上。
  - `PushPort` / `PopPort` 接调用方的同方向、同宽 channel 端（端口或 `Chan` 的一端）；接口端口接同类、同构造参数的接口。
- 被调用方的端口必须在方法体里用到（读 `Input`、`pulse` `Output`、在 channel 上收发），否则编译期报错；`Dff` 端口可以只读。
- `return v` 的值给调用方的 `let r`，在 `return` 所在的那一段有效。几个 `return` 给出不同的值时编译期报错：平铺展开后只有一个结果表达式，不同的结果先锁进 `Dff`。有返回值的子状态机，每条路都必须 `return` 一个值。
- 只有一串动作、不需要状态时，写成**不带 `async` 的同步方法**（**决定**）：`clr_claims({ a = Dff(1), b = Dff(1) }) { a.set(0); b.set(0); }`，调用写成语句 `this.clr_claims({ a, b });`，不写 `await`、不带标签。规则与接口的同步方法相同（§2.6）：只能写动作和分支，不声明 `const` / `Dff`；动作在调用所在的那一段执行，不增加状态。同步方法不能 `await` 调用、不能作为值、不能给 `Caller` 或 `Instance`，编译期报错。带 `async` 但没有 `await` 的子状态机也能编译，但调用必须写成带标签的 `await`，读起来像一个状态，所以这种情况写成同步方法。
- 子状态机不能递归调用（直接或间接），编译期报错。
- `@Fsm` 方法不能这样调用，编译期报错：顶层状态机只能例化（§5.3）。不带装饰器、也没有被任何方法调用的方法，编译期报错，避免写了却没生成；导出的组除外，它可以是给别的文件调用的库（§2.7）。
- 方法名就是生成的模块名，同一个组里唯一；跨组的模块名冲突由生成器报错。

### 5.1 平铺展开与例化

这是本方案的核心动机（见「背景」）：顺序调用的子状态机天然互斥，像线程栈上的临时变量，只在该状态存在。DSL 给两种组合方式，由写法决定，生成的 case 里也看得出来（**决定**）：

| | 平铺展开 | 例化 |
|---|---|---|
| 写法 | `L: r = await this.sub({...})` / `await Group.sub({...})` | 方法体顶部 `Instance(this.fsm, {...})` |
| 被调用方 | 不带装饰器的子状态机 | `@Fsm` 顶层状态机，`while (true)` 一直运行 |
| 通信 | 端口按名字换成调用方的信号；`return` 的值 | 只通过端口连接：输入信号、输出信号、channel（§5.3） |
| 硬件 | 状态并入调用方的状态寄存器，不生成模块 | 一个模块实例，有自己的状态寄存器 |
| 调用方 case 里的样子 | 多出带调用前缀的普通状态（`SCAN_ISSUE`） | 只有调用方自己的 push / pop 状态（`REQ`、`RSP`），看不到实例内部 |
| 互斥 | 一个状态寄存器，同一拍只在一个状态，天然互斥 | 实例与调用方并行运行 |
| 复用 | 每个调用点复制一份状态和私有 `Dff` | 一个实例；父级多个状态向同一个 channel 发请求，就是分时复用 |

- 父级不能调用实例的方法，也不能读实例的状态或 `Dff`；两边的约束只能写在 channel 的消息里，类似 Go 的 goroutine 与 channel。
- 子状态机也可以只要一份硬件、被多处调用：`Caller` 把它包进一个服务进程再例化（§5.4），代价是每次调用两次握手。
- 互斥的平铺调用之间复用私有寄存器（例如两个互斥子状态机各自的计数器共用一个），像栈帧复用，是后续优化，见 §10。

### 5.2 示例：扫描 dump 寄存器堆并统计匹配次数

场景：一个 regfile 存着硬件 dump 的结果，最多 64 个 32 位字，每个字有自己的总线地址。软件配置起始地址 `cfg_base`、地址步长 `cfg_step`、字数 `cfg_num`（1..64）和 32 位比较值 `cfg_pattern`；扫描完后上报有多少个字等于 `cfg_pattern`。

扫描本身写成子状态机 `dump_scan`：它不等 `go`，调用方 `Scan: hits = await this.dump_scan({...})` 时平铺展开，状态成为调用方的 `SCAN_ISSUE` / `SCAN_WAIT_ACK`；走完后 `return` 匹配次数。顶层 `dump_check` 是调用方的例子：等软件触发 `check`，调用扫描，把结果锁进 `hit_cnt`（接 regfile 的只读字段），发 `check_done`。同一个扫描放进独立进程、通过 channel 调用的写法见 §5.3。

DSL 没有 `+`（§2.1），地址加步长和计数加一写成用户函数（§2.3）。`hits_next` 用 `?:` 选出「本字匹配就加一」的值；`return hits_next` 让最后一个字也算进去，因为 `hits.set(...)` 要到下一拍才生效。循环条件 `idx_next !== cfg_num` 在读完一个字的那一拍判断，读完第 `cfg_num` 个字就退出。

```js
export const dump_pkg = SvPackage("dump_pkg", {
  add32: SvFunction({ args: { a: 32, b: 32 }, ret: 32 }),
  inc7:  SvFunction({ args: { x: 7 }, ret: 7 }),
});

@FsmGroup
export class DumpCheck {
  @Fsm
  async dump_check({
    // software control
    check = Input(1),                       // trigger
    hit_cnt = Dff(7),                       // matches of the last scan (RO field)
    check_done = Output(1),
    // software config
    cfg_base = Input(32),
    cfg_step = Input(32),
    cfg_num = Input(7),                     // words to scan, 1..64
    cfg_pattern = Input(32),
    // dump regfile read port
    rd_req = Output(1),
    rd_addr = Output(32),
    rd_ack = Input(1),
    rd_data = Input(32),
  }) {
    let hits;
    while (true) {
      IDLE: await Wait(check);
      Scan: hits = await this.dump_scan({
        cfg_base,
        cfg_step,
        cfg_num,
        cfg_pattern,
        rd_req,
        rd_addr,
        rd_ack,
        rd_data,
      });
      hit_cnt.set(hits);
      check_done.pulse();
    }
  }

  async dump_scan({
    // software config
    cfg_base = Input(32),
    cfg_step = Input(32),
    cfg_num = Input(7),
    cfg_pattern = Input(32),
    // dump regfile read port
    rd_req = Output(1),
    rd_addr = Output(32),
    rd_ack = Input(1),
    rd_data = Input(32),
  }) {
    const addr = Dff(32);
    const idx = Dff(7);
    const hits = Dff(7);
    const idx_next = Wire(dump_pkg.inc7(idx.val));
    const hits_next = Wire((rd_data === cfg_pattern) ? dump_pkg.inc7(hits.val) : hits.val);
    addr.set(cfg_base);                     // on the move into Issue
    idx.set(0);
    hits.set(0);
    do {
      Issue:   await Wait(ALWAYS_1);        // addr.val holds this word's address
      rd_req.pulse();
      rd_addr.pulse(addr.val);
      WaitAck: await Wait(rd_ack);
      addr.set(dump_pkg.add32(addr.val, cfg_step));
      idx.set(idx_next);
      hits.set(hits_next);
    } while (idx_next !== cfg_num);
    return hits_next;                       // includes the last word
  }
}
```

用户自己的 package（`demo/state/rtl/dump_pkg.sv`，不是生成物）：

```systemverilog
package dump_pkg;
  function automatic logic [31:0] add32(input logic [31:0] a, input logic [31:0] b);
    return a + b;
  endfunction
  function automatic logic [6:0] inc7(input logic [6:0] x);
    return x + 7'd1;
  endfunction
endpackage
```

```mermaid
stateDiagram-v2
  [*] --> IDLE
  IDLE --> SCAN_ISSUE: check / addr = base, idx = 0, hits = 0
  SCAN_ISSUE --> SCAN_WAIT_ACK: 下一拍 / rd_req, rd_addr = addr
  SCAN_WAIT_ACK --> SCAN_ISSUE: rd_ack & idx+1 != num / addr += step
  SCAN_WAIT_ACK --> IDLE: rd_ack & idx+1 == num / hit_cnt = hits_next, check_done
```

生成的 SV：

```systemverilog
package dump_check_pkg;
  typedef enum logic [1:0] {
    IDLE,
    SCAN_ISSUE,
    SCAN_WAIT_ACK
  } dump_check_state_e;

  typedef struct packed {
    logic IDLE;
    logic SCAN_WAIT_ACK;
  } dump_check_enter_t;

  typedef struct packed {
    logic IDLE;
    logic SCAN_WAIT_ACK;
  } dump_check_leave_t;

  typedef struct packed {
    dump_check_enter_t enter;
    dump_check_leave_t leave;
  } dump_check_action_t;

  function automatic dump_check_action_t dump_check_build_action(
    input dump_check_state_e cur,
    input dump_check_state_e nxt,
    input logic move
  );
    dump_check_action_t a;
    a = '0;
    if (move) begin
      a.enter.IDLE          = (nxt == IDLE);
      a.enter.SCAN_WAIT_ACK = (nxt == SCAN_WAIT_ACK);
      a.leave.IDLE          = (cur == IDLE);
      a.leave.SCAN_WAIT_ACK = (cur == SCAN_WAIT_ACK);
    end
    return a;
  endfunction
endpackage

module dump_check
  import dump_check_pkg::*;
(
  // clock and reset
  input  logic        clk,
  input  logic        rst_n,
  // software control
  input  logic        check,
  output logic [6:0]  hit_cnt,
  output logic        check_done,
  // software config
  input  logic [31:0] cfg_base,
  input  logic [31:0] cfg_step,
  input  logic [6:0]  cfg_num,
  input  logic [31:0] cfg_pattern,
  // dump regfile read port
  output logic        rd_req,
  output logic [31:0] rd_addr,
  input  logic        rd_ack,
  input  logic [31:0] rd_data
);
  dump_check_state_e state_val, state_next;
  logic              state_move;
  logic [6:0]        fn_inc7_0;
  logic [6:0]        scan_hits_next;
  logic [6:0]        fn_inc7_1;
  logic [31:0]       fn_add32_0;
  logic [31:0]       scan_addr_val;
  logic [6:0]        scan_idx_val;
  logic [6:0]        scan_hits_val;
  dump_check_action_t action;

  assign fn_inc7_0      = dump_pkg::inc7(scan_idx_val);
  assign scan_hits_next = (rd_data == cfg_pattern) ? fn_inc7_1 : scan_hits_val;
  assign fn_inc7_1      = dump_pkg::inc7(scan_hits_val);
  assign fn_add32_0     = dump_pkg::add32(scan_addr_val, cfg_step);

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (check) begin
          {state_move, state_next} = {1'b1, SCAN_ISSUE};
        end
      SCAN_ISSUE:
        {state_move, state_next} = {1'b1, SCAN_WAIT_ACK};
      SCAN_WAIT_ACK:
        if (rd_ack) begin
          if (fn_inc7_0 != cfg_num) begin
            {state_move, state_next} = {1'b1, SCAN_ISSUE};
          end else begin
            {state_move, state_next} = {1'b1, IDLE};
          end
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = dump_check_pkg::dump_check_build_action(state_val, state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // hit_cnt.set(hits)
  always_ff @(posedge clk or negedge rst_n) begin : ff_hit_cnt
    if (!rst_n) begin
      hit_cnt <= 7'h00;
    end else if (action.enter.IDLE) begin
      hit_cnt <= scan_hits_next;
    end
  end
  // check_done.pulse()
  assign check_done = action.enter.IDLE;
  // rd_req.pulse()
  assign rd_req     = action.enter.SCAN_WAIT_ACK;
  // rd_addr.pulse(addr.val)
  assign rd_addr    = action.enter.SCAN_WAIT_ACK ? scan_addr_val : 32'h00000000;
  // addr.set(cfg_base) / addr.set(dump_pkg.add32(addr.val, cfg_step))
  always_ff @(posedge clk or negedge rst_n) begin : ff_scan_addr
    if (!rst_n) begin
      scan_addr_val <= 32'h00000000;
    end else begin
      unique case (1'b1)
        action.leave.IDLE:          scan_addr_val <= cfg_base;
        action.leave.SCAN_WAIT_ACK: scan_addr_val <= fn_add32_0;
        default:                    ;
      endcase
    end
  end
  // idx.set(0) / idx.set(idx_next)
  always_ff @(posedge clk or negedge rst_n) begin : ff_scan_idx
    if (!rst_n) begin
      scan_idx_val <= 7'h00;
    end else begin
      unique case (1'b1)
        action.leave.IDLE:          scan_idx_val <= 7'h00;
        action.leave.SCAN_WAIT_ACK: scan_idx_val <= fn_inc7_0;
        default:                    ;
      endcase
    end
  end
  // hits.set(0) / hits.set(hits_next)
  always_ff @(posedge clk or negedge rst_n) begin : ff_scan_hits
    if (!rst_n) begin
      scan_hits_val <= 7'h00;
    end else begin
      unique case (1'b1)
        action.leave.IDLE:          scan_hits_val <= 7'h00;
        action.leave.SCAN_WAIT_ACK: scan_hits_val <= scan_hits_next;
        default:                    ;
      endcase
    end
  end
endmodule
```

| DSL | SV |
|---|---|
| `Scan: hits = await this.dump_scan({...})` | 不生成模块：`dump_scan` 的 `Issue` / `WaitAck` 成为 `SCAN_ISSUE` / `SCAN_WAIT_ACK`；端口按名字换成调用方的 `rd_req`、`cfg_base` 等 |
| `dump_scan` 里的 `const addr = Dff(32)` 等 | 每个调用点一份：`ff_scan_addr` / `scan_addr_val`，名字加调用标签前缀 |
| 第一个 `await` 之前的三个 `set` | `action.leave.IDLE`：在离开 `IDLE`、进入扫描的那一拍执行 |
| `return hits_next` 与 `hit_cnt.set(hits)` | `hits` 就是 `scan_hits_next`，与 `return` 同属离开 `SCAN_WAIT_ACK` 的那一段：`u_hit_cnt.next = scan_hits_next` |
| `Issue: await Wait(ALWAYS_1)` | 条件恒成立：`SCAN_ISSUE` 分支不写 `if`，下一拍就离开，让 `addr` 先装好 |
| `const idx_next = Wire(dump_pkg.inc7(idx.val))` | `idx_next` 直接引用 `fn_inc7_0`，比较和写入共用这根线 |
| `const hits_next = Wire((rd_data === cfg_pattern) ? ... : hits.val)` | 组合线 `scan_hits_next`，SV 的 `?:` |

- 每次读多占一拍 `ISSUE`：64 个字约 `2 × 64` 拍加握手等待。要背靠背读，把地址加法前移到请求那一拍（`rd_addr.pulse(...)` 直接用加法结果），代价是加法器进入请求的组合路径。
- `cfg_num` 为 0 时会读满 128 个字（7 位计数回绕），软件只写 1..64；需要硬件保护时在调用前加一个 `if (cfg_num === 0)` 分支。
- 读口是单拍脉冲接口（`rd_req` 一拍，`rd_ack` 带数据回来）。接 valid / ready 握手时改用 `PushPort` / `PopPort`（§6.2）。

### 5.3 例化：`Instance` 与 `Chan`

`@Fsm` 方法是独立运行的进程。别的 `@Fsm` 方法在方法体顶部（`while (true)` 之前）写 `Instance(this.fsm, { 端口: ... })` 把它例化进自己的模块，生成一个模块实例 `u_<模块名>`（同一模块第二个起 `u_<模块名>_1`…）。父级与实例之间只通过端口连接通信（**决定**）：

| 实例的端口 | 父级接 |
|---|---|
| `Input(N)` | 任意同宽信号表达式（配置寄存器、父级的输入） |
| `Output(N)`、端口 `Dff(N)` | 父级的同宽 `Output`，由实例直接驱动；父级不能再 `pulse()` 它 |
| `PushPort(N)` / `PopPort(N)` | 父级 `Chan(N)` 的一端（实例发送接 `.tx`，接收接 `.rx`），或父级自己的同方向 channel 端口（转发到模块外） |
| 接口 `new C(...)` | 父级的同类、同构造参数的接口 |

`const c = Chan(N)` 只能写在 `@Fsm` 方法体顶部，生成 `c_vld` / `c_rdy` / `c_data` 三根线。它有两端：`c.tx` 是发送端，`c.rx` 是接收端；父级直接写 `await c.push(v)` / `r = await c.pop()` 用的是对应的一端。每一端恰好属于一方：父级的 push / pop 状态，或一个实例；两端都要有主人，父级不能自己同时收发同一个 `Chan`。这一版的 `Chan` 不带缓存，vld / rdy 直连，双方在同一拍握手交接。

DSL（§5.2 的扫描放进服务进程 `dump_server`，`dump_client` 例化它、经两个 channel 发请求、取结果；`dump_scan` 从 `dump_check.mjs` import，§2.7）：

```js
import { DumpCheck } from "./dump_check.mjs";

/** The dump scan of dump_check.mjs as a server process: the client and the
 * server talk only over two channels. */
@FsmGroup
export class DumpSvc {
  /** One scan per request: pops the pattern, pushes the hit count. */
  @Fsm
  async dump_server({
    // software config
    cfg_base = Input(32),
    cfg_step = Input(32),
    cfg_num = Input(7),
    // requests
    req = PopPort(32),                      // pattern to match
    rsp = PushPort(7),                      // matches found
    // dump regfile read port
    rd_req = Output(1),
    rd_addr = Output(32),
    rd_ack = Input(1),
    rd_data = Input(32),
  }) {
    const pattern = Dff(32);
    const count = Dff(7);
    let p;
    let hits;
    while (true) {
      Cmd: p = await req.pop();
      pattern.set(p);
      Scan: hits = await DumpCheck.dump_scan({
        cfg_base,
        cfg_step,
        cfg_num,
        cfg_pattern: pattern.val,
        rd_req,
        rd_addr,
        rd_ack,
        rd_data,
      });
      count.set(hits);
      Rsp: await rsp.push(count.val);
    }
  }

  /** Software front end: each check sends one request to the server. */
  @Fsm
  async dump_client({
    // software control
    check = Input(1),
    hit_cnt = Dff(7),
    check_done = Output(1),
    // software config
    cfg_base = Input(32),
    cfg_step = Input(32),
    cfg_num = Input(7),
    cfg_pattern = Input(32),
    // dump regfile read port
    rd_req = Output(1),
    rd_addr = Output(32),
    rd_ack = Input(1),
    rd_data = Input(32),
  }) {
    const req = Chan(32);
    const rsp = Chan(7);
    Instance(this.dump_server, {
      cfg_base,
      cfg_step,
      cfg_num,
      req: req.rx,
      rsp: rsp.tx,
      rd_req,
      rd_addr,
      rd_ack,
      rd_data,
    });
    let hits;
    while (true) {
      IDLE: await Wait(check);
      Req: await req.push(cfg_pattern);
      Rsp: hits = await rsp.pop();
      hit_cnt.set(hits);
      check_done.pulse();
    }
  }
}
```

生成的 SV（服务进程）：

```systemverilog
package dump_server_pkg;
  typedef enum logic [1:0] {
    CMD,
    SCAN_ISSUE,
    SCAN_WAIT_ACK,
    RSP
  } dump_server_state_e;

  typedef struct packed {
    logic SCAN_WAIT_ACK;
    logic RSP;
  } dump_server_enter_t;

  typedef struct packed {
    logic CMD;
    logic SCAN_WAIT_ACK;
  } dump_server_leave_t;

  typedef struct packed {
    dump_server_enter_t enter;
    dump_server_leave_t leave;
  } dump_server_action_t;

  function automatic dump_server_action_t dump_server_build_action(
    input dump_server_state_e cur,
    input dump_server_state_e nxt,
    input logic move
  );
    dump_server_action_t a;
    a = '0;
    if (move) begin
      a.enter.SCAN_WAIT_ACK = (nxt == SCAN_WAIT_ACK);
      a.enter.RSP           = (nxt == RSP);
      a.leave.CMD           = (cur == CMD);
      a.leave.SCAN_WAIT_ACK = (cur == SCAN_WAIT_ACK);
    end
    return a;
  endfunction
endpackage

// One scan per request: pops the pattern, pushes the hit count.
module dump_server
  import dump_server_pkg::*;
(
  // clock and reset
  input  logic        clk,
  input  logic        rst_n,
  // software config
  input  logic [31:0] cfg_base,
  input  logic [31:0] cfg_step,
  input  logic [6:0]  cfg_num,
  // requests
  input  logic        req_vld,
  output logic        req_rdy,
  input  logic [31:0] req_data,
  output logic        rsp_vld,
  input  logic        rsp_rdy,
  output logic [6:0]  rsp_data,
  // dump regfile read port
  output logic        rd_req,
  output logic [31:0] rd_addr,
  input  logic        rd_ack,
  input  logic [31:0] rd_data
);
  dump_server_state_e state_val, state_next;
  logic               state_move;
  logic [6:0]         fn_inc7_0;
  logic [6:0]         scan_hits_next;
  logic [6:0]         fn_inc7_1;
  logic [31:0]        fn_add32_0;
  logic [31:0]        pattern_val;
  logic [6:0]         count_val;
  logic [31:0]        scan_addr_val;
  logic [6:0]         scan_idx_val;
  logic [6:0]         scan_hits_val;
  dump_server_action_t action;

  assign fn_inc7_0      = dump_pkg::inc7(scan_idx_val);
  assign scan_hits_next = (rd_data == pattern_val) ? fn_inc7_1 : scan_hits_val;
  assign fn_inc7_1      = dump_pkg::inc7(scan_hits_val);
  assign fn_add32_0     = dump_pkg::add32(scan_addr_val, cfg_step);

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      CMD:
        if (req_vld) begin
          {state_move, state_next} = {1'b1, SCAN_ISSUE};
        end
      SCAN_ISSUE:
        {state_move, state_next} = {1'b1, SCAN_WAIT_ACK};
      SCAN_WAIT_ACK:
        if (rd_ack) begin
          if (fn_inc7_0 != cfg_num) begin
            {state_move, state_next} = {1'b1, SCAN_ISSUE};
          end else begin
            {state_move, state_next} = {1'b1, RSP};
          end
        end
      RSP:
        if (rsp_rdy) begin
          {state_move, state_next} = {1'b1, CMD};
        end
      default:
        state_next = CMD;
    endcase
  end

  assign action = dump_server_pkg::dump_server_build_action(state_val, state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= CMD;
    end else begin
      state_val <= state_next;
    end
  end

  // req.pop()
  assign req_rdy  = state_val == CMD;
  // rsp.push(count.val)
  assign rsp_vld  = state_val == RSP;
  assign rsp_data = count_val;
  // rd_req.pulse()
  assign rd_req   = action.enter.SCAN_WAIT_ACK;
  // rd_addr.pulse(addr.val)
  assign rd_addr  = action.enter.SCAN_WAIT_ACK ? scan_addr_val : 32'h00000000;
  // pattern.set(p)
  always_ff @(posedge clk or negedge rst_n) begin : ff_pattern
    if (!rst_n) begin
      pattern_val <= 32'h00000000;
    end else if (action.leave.CMD) begin
      pattern_val <= req_data;
    end
  end
  // count.set(hits)
  always_ff @(posedge clk or negedge rst_n) begin : ff_count
    if (!rst_n) begin
      count_val <= 7'h00;
    end else if (action.enter.RSP) begin
      count_val <= scan_hits_next;
    end
  end
  // addr.set(cfg_base) / addr.set(dump_pkg.add32(addr.val, cfg_step))
  always_ff @(posedge clk or negedge rst_n) begin : ff_scan_addr
    if (!rst_n) begin
      scan_addr_val <= 32'h00000000;
    end else begin
      unique case (1'b1)
        action.leave.CMD:           scan_addr_val <= cfg_base;
        action.leave.SCAN_WAIT_ACK: scan_addr_val <= fn_add32_0;
        default:                    ;
      endcase
    end
  end
  // idx.set(0) / idx.set(idx_next)
  always_ff @(posedge clk or negedge rst_n) begin : ff_scan_idx
    if (!rst_n) begin
      scan_idx_val <= 7'h00;
    end else begin
      unique case (1'b1)
        action.leave.CMD:           scan_idx_val <= 7'h00;
        action.leave.SCAN_WAIT_ACK: scan_idx_val <= fn_inc7_0;
        default:                    ;
      endcase
    end
  end
  // hits.set(0) / hits.set(hits_next)
  always_ff @(posedge clk or negedge rst_n) begin : ff_scan_hits
    if (!rst_n) begin
      scan_hits_val <= 7'h00;
    end else begin
      unique case (1'b1)
        action.leave.CMD:           scan_hits_val <= 7'h00;
        action.leave.SCAN_WAIT_ACK: scan_hits_val <= scan_hits_next;
        default:                    ;
      endcase
    end
  end
endmodule
```

生成的 SV（客户端，含实例）：

```systemverilog
package dump_client_pkg;
  typedef enum logic [1:0] {
    IDLE,
    REQ,
    RSP
  } dump_client_state_e;

  typedef struct packed {
    logic IDLE;
  } dump_client_enter_t;

  typedef struct packed {
    dump_client_enter_t enter;
  } dump_client_action_t;

  function automatic dump_client_action_t dump_client_build_action(
    input dump_client_state_e nxt,
    input logic move
  );
    dump_client_action_t a;
    a = '0;
    if (move) begin
      a.enter.IDLE = (nxt == IDLE);
    end
    return a;
  endfunction
endpackage

// Software front end: each check sends one request to the server.
module dump_client
  import dump_client_pkg::*;
(
  // clock and reset
  input  logic        clk,
  input  logic        rst_n,
  // software control
  input  logic        check,
  output logic [6:0]  hit_cnt,
  output logic        check_done,
  // software config
  input  logic [31:0] cfg_base,
  input  logic [31:0] cfg_step,
  input  logic [6:0]  cfg_num,
  input  logic [31:0] cfg_pattern,
  // dump regfile read port
  output logic        rd_req,
  output logic [31:0] rd_addr,
  input  logic        rd_ack,
  input  logic [31:0] rd_data
);
  dump_client_state_e state_val, state_next;
  logic               req_vld, req_rdy, rsp_vld, rsp_rdy, state_move;
  logic [31:0]        req_data;
  logic [6:0]         rsp_data;
  dump_client_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (check) begin
          {state_move, state_next} = {1'b1, REQ};
        end
      REQ:
        if (req_rdy) begin
          {state_move, state_next} = {1'b1, RSP};
        end
      RSP:
        if (rsp_vld) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = dump_client_pkg::dump_client_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  dump_server u_dump_server (
    .clk, .rst_n,
    .cfg_base (cfg_base),
    .cfg_step (cfg_step),
    .cfg_num  (cfg_num),
    .req_vld  (req_vld),
    .req_rdy  (req_rdy),
    .req_data (req_data),
    .rsp_vld  (rsp_vld),
    .rsp_rdy  (rsp_rdy),
    .rsp_data (rsp_data),
    .rd_req   (rd_req),
    .rd_addr  (rd_addr),
    .rd_ack   (rd_ack),
    .rd_data  (rd_data)
  );

  // hit_cnt.set(hits)
  always_ff @(posedge clk or negedge rst_n) begin : ff_hit_cnt
    if (!rst_n) begin
      hit_cnt <= 7'h00;
    end else if (action.enter.IDLE) begin
      hit_cnt <= rsp_data;
    end
  end
  // check_done.pulse()
  assign check_done = action.enter.IDLE;
  // req.push(cfg_pattern)
  assign req_vld    = state_val == REQ;
  assign req_data   = cfg_pattern;
  // rsp.pop()
  assign rsp_rdy    = state_val == RSP;
endmodule
```

```mermaid
sequenceDiagram
  participant C as dump_client
  participant S as u_dump_server
  Note over C: IDLE 等 check
  C->>S: REQ：req_vld，req_data = cfg_pattern
  Note over S: CMD 等 req_vld，锁存 pattern
  Note over S: SCAN_ISSUE / SCAN_WAIT_ACK 读 cfg_num 个字
  S->>C: RSP：rsp_vld，rsp_data = count
  Note over C: RSP 等 rsp_vld，hit_cnt = rsp_data
```

| DSL | SV |
|---|---|
| `Instance(this.dump_server, {...})` | `dump_server u_dump_server (...)`；`req: req.rx` 把 `req_*` 三根线接到实例的接收口，`rd_req` / `rd_addr` 由实例直接驱动父级输出 |
| `const req = Chan(32)` | `logic req_vld, req_rdy;`、`logic [31:0] req_data;` |
| `Req: await req.push(cfg_pattern)` | 状态 `REQ`：`req_vld = state_val == REQ`，`req_data = cfg_pattern`，`req_rdy` 时离开 |
| `Rsp: hits = await rsp.pop()` / `hit_cnt.set(hits)` | 状态 `RSP`：`rsp_rdy = state_val == RSP`，`rsp_vld` 时离开；`hits` 就是 `rsp_data`，在离开 `RSP` 那一段有效 |
| 服务端 `Cmd: p = await req.pop()` / `pattern.set(p)` | `req_rdy = state_val == CMD`；`u_pattern.next = req_data`，扫描期间读 `pattern_val` |
| `Rsp: await rsp.push(count.val)` | 服务端先 `count.set(hits)` 锁存结果：`push` 的数据在整个等待期间都要有效，不能直接用只在一段内有效的 `hits` |

- 父级的 case 里只有 `IDLE` / `REQ` / `RSP`：扫描是实例内部的事，父级看不到它的状态。同一个实例可以被父级多个状态分时使用：每个状态往 `req` 里 push 一次请求。
- vld 和 rdy 都由状态译码直接给出，两边之间没有组合环。双方都在等待状态里握手，`REQ` 和服务端 `CMD` 同一拍离开。
- 与 §5.2 相比多了 `pattern` / `count` 两个寄存器和两拍握手：这是独立进程的代价；平铺展开没有这些开销，但每个调用点复制一份扫描状态。

### 5.4 Caller：把子状态机变成可多次调用的实例

场景：寄存器访问写成子状态机 `reg_access`。平铺展开时，每个调用点都会复制一份它的状态；希望它只有一份硬件，寄存器总线端口只连一次，顶层在不同位置多次调用它。`Caller` 就是这种用法（**决定**）：

```js
const reg = Caller(this.reg_access, { bus_req, bus_we, ... });   // ports bound once
Rd: v = await reg.call({ addr: 0x10, wdata: 0, we: 0 });         // call site 1
Wr: await reg.call({ addr: 0x14, wdata: status.val, we: 1 });     // call site 2
```

`Caller` 不是新的硬件概念，它按 §1.1 展开成三样已有的东西：

1. **服务进程**：生成一个 `@Fsm` 方法 `<所在方法>_<名字>`，它等请求、锁存参数、平铺展开 `reg_access`、发回结果。
2. **两个 channel**：`<名字>_req` 装参数（被调用方没有绑定的 `Input`，一个字段一个），`<名字>_rsp` 装返回值（没有返回值或没人读结果时是不带数据的 token）。
3. **一个实例** `u_<名字>`：绑定的端口按 `Instance` 的规则连接（§5.3），`req` / `rsp` 接两个 channel 的对应端。

调用点 `L: r = await reg.call({...})` 展开成两个状态：`L_REQ` 推送参数，`L_RSP` 弹出结果，`r` 就是结果，只在离开 `L_RSP` 那一段有效（§2.4）。

DSL：

```js
@FsmGroup
export class RegMgr {
  /** Reads the status register, then writes it back to the control register. */
  @Fsm
  async reg_mgr({
    // control
    go = Input(1),
    done = Output(1),
    status = Dff(32),
    // register bus
    bus_req = Output(1),
    bus_we = Output(1),
    bus_addr = Output(8),
    bus_wdata = Output(32),
    bus_ack = Input(1),
    bus_rdata = Input(32),
  }) {
    const reg = Caller(this.reg_access, {
      bus_req,
      bus_we,
      bus_addr,
      bus_wdata,
      bus_ack,
      bus_rdata,
    });
    let v;
    while (true) {
      IDLE: await Wait(go);
      Rd: v = await reg.call({ addr: 0x10, wdata: 0, we: 0 });
      status.set(v);
      Wr: await reg.call({ addr: 0x14, wdata: status.val, we: 1 });
      done.pulse();
    }
  }

  /** One register access: a request pulse, then ack with the read data. */
  async reg_access({
    // access
    addr = Input(8),
    wdata = Input(32),
    we = Input(1),
    // register bus
    bus_req = Output(1),
    bus_we = Output(1),
    bus_addr = Output(8),
    bus_wdata = Output(32),
    bus_ack = Input(1),
    bus_rdata = Input(32),
  }) {
    bus_req.pulse();
    bus_we.pulse(we);
    bus_addr.pulse(addr);
    bus_wdata.pulse(wdata);
    Wait: await Wait(bus_ack);
    return bus_rdata;
  }
}
```

生成器为 `reg` 写出的服务进程，等价于作者手写下面这个 `@Fsm` 方法（它照常经过检查器和生成器）：

```text
@Fsm
async reg_mgr_reg({
  // bound ports
  bus_req = Output(1), ..., bus_rdata = Input(32),
  // call
  req = PopPort({ addr: 8, wdata: 32, we: 1 }),
  rsp = PushPort(32),
}) {
  const arg_addr = Dff(8);  const arg_wdata = Dff(32);  const arg_we = Dff(1);
  const result = Dff(32);
  let m;
  let r;
  while (true) {
    Idle: m = await req.pop();
    arg_addr.set(m.addr);  arg_wdata.set(m.wdata);  arg_we.set(m.we);
    Load: await Wait(ALWAYS_1);
    Run: r = await RegMgr.reg_access({ bus_req, ..., addr: arg_addr.val, wdata: arg_wdata.val, we: arg_we.val });
    result.set(r);
    Done: await rsp.push(result.val);
  }
}
```

生成的 SV（调用方）：

```systemverilog
package reg_mgr_pkg;
  typedef enum logic [2:0] {
    IDLE,
    RD_REQ,
    RD_RSP,
    WR_REQ,
    WR_RSP
  } reg_mgr_state_e;

  typedef struct packed {
    logic IDLE;
    logic WR_REQ;
  } reg_mgr_enter_t;

  typedef struct packed {
    reg_mgr_enter_t enter;
  } reg_mgr_action_t;

  function automatic reg_mgr_action_t reg_mgr_build_action(
    input reg_mgr_state_e nxt,
    input logic move
  );
    reg_mgr_action_t a;
    a = '0;
    if (move) begin
      a.enter.IDLE   = (nxt == IDLE);
      a.enter.WR_REQ = (nxt == WR_REQ);
    end
    return a;
  endfunction
endpackage

// Reads the status register, then writes it back to the control register.
module reg_mgr
  import reg_mgr_pkg::*;
(
  // clock and reset
  input  logic        clk,
  input  logic        rst_n,
  // control
  input  logic        go,
  output logic        done,
  output logic [31:0] status,
  // register bus
  output logic        bus_req,
  output logic        bus_we,
  output logic [7:0]  bus_addr,
  output logic [31:0] bus_wdata,
  input  logic        bus_ack,
  input  logic [31:0] bus_rdata
);
  reg_mgr_state_e state_val, state_next;
  logic           reg_req_vld, reg_req_rdy, reg_req_we, reg_rsp_vld, reg_rsp_rdy, state_move;
  logic [7:0]     reg_req_addr;
  logic [31:0]    reg_req_wdata;
  logic [31:0]    reg_rsp_data;
  reg_mgr_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          {state_move, state_next} = {1'b1, RD_REQ};
        end
      RD_REQ:
        if (reg_req_rdy) begin
          {state_move, state_next} = {1'b1, RD_RSP};
        end
      RD_RSP:
        if (reg_rsp_vld) begin
          {state_move, state_next} = {1'b1, WR_REQ};
        end
      WR_REQ:
        if (reg_req_rdy) begin
          {state_move, state_next} = {1'b1, WR_RSP};
        end
      WR_RSP:
        if (reg_rsp_vld) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = reg_mgr_pkg::reg_mgr_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  reg_mgr_reg u_reg (
    .clk, .rst_n,
    .bus_req   (bus_req),
    .bus_we    (bus_we),
    .bus_addr  (bus_addr),
    .bus_wdata (bus_wdata),
    .bus_ack   (bus_ack),
    .bus_rdata (bus_rdata),
    .req_vld   (reg_req_vld),
    .req_rdy   (reg_req_rdy),
    .req_addr  (reg_req_addr),
    .req_wdata (reg_req_wdata),
    .req_we    (reg_req_we),
    .rsp_vld   (reg_rsp_vld),
    .rsp_rdy   (reg_rsp_rdy),
    .rsp_data  (reg_rsp_data)
  );

  // done.pulse()
  assign done = action.enter.IDLE;
  // status.set(v)
  always_ff @(posedge clk or negedge rst_n) begin : ff_status
    if (!rst_n) begin
      status <= 32'h00000000;
    end else if (action.enter.WR_REQ) begin
      status <= reg_rsp_data;
    end
  end
  // reg.call({ addr: 0x10, wdata: 0, we: 0 }) /
  // reg.call({ addr: 0x14, wdata: status.val, we: 1 })
  always_comb begin : comb_reg_req
    {reg_req_vld, reg_req_addr, reg_req_wdata, reg_req_we} = '0;
    case (state_val)
      RD_REQ: begin
        {reg_req_vld, reg_req_addr, reg_req_wdata, reg_req_we} = {1'b1, 8'h10, 32'h00000000, 1'b0};
      end
      WR_REQ: begin
        {reg_req_vld, reg_req_addr, reg_req_wdata, reg_req_we} = {1'b1, 8'h14, status, 1'b1};
      end
      default: ;
    endcase
  end
  // reg.call({ addr: 0x10, wdata: 0, we: 0 }) /
  // reg.call({ addr: 0x14, wdata: status.val, we: 1 })
  assign reg_rsp_rdy = (state_val == RD_RSP) | (state_val == WR_RSP);
endmodule
```

生成的 SV（服务进程，与调用方在同一个文件里）：

```systemverilog
package reg_mgr_reg_pkg;
  typedef enum logic [1:0] {
    IDLE,
    LOAD,
    RUN_WAIT,
    DONE
  } reg_mgr_reg_state_e;

  typedef struct packed {
    logic LOAD;
    logic RUN_WAIT;
    logic DONE;
  } reg_mgr_reg_enter_t;

  typedef struct packed {
    reg_mgr_reg_enter_t enter;
  } reg_mgr_reg_action_t;

  function automatic reg_mgr_reg_action_t reg_mgr_reg_build_action(
    input reg_mgr_reg_state_e nxt,
    input logic move
  );
    reg_mgr_reg_action_t a;
    a = '0;
    if (move) begin
      a.enter.LOAD     = (nxt == LOAD);
      a.enter.RUN_WAIT = (nxt == RUN_WAIT);
      a.enter.DONE     = (nxt == DONE);
    end
    return a;
  endfunction
endpackage

// Caller server of reg_access: one call per request (generated, §5.4).
module reg_mgr_reg
  import reg_mgr_reg_pkg::*;
(
  // clock and reset
  input  logic        clk,
  input  logic        rst_n,
  // bound ports
  output logic        bus_req,
  output logic        bus_we,
  output logic [7:0]  bus_addr,
  output logic [31:0] bus_wdata,
  input  logic        bus_ack,
  input  logic [31:0] bus_rdata,
  // call
  input  logic        req_vld,
  output logic        req_rdy,
  input  logic [7:0]  req_addr,
  input  logic [31:0] req_wdata,
  input  logic        req_we,
  output logic        rsp_vld,
  input  logic        rsp_rdy,
  output logic [31:0] rsp_data
);
  reg_mgr_reg_state_e state_val, state_next;
  logic               arg_we_val, state_move;
  logic [7:0]         arg_addr_val;
  logic [31:0]        arg_wdata_val;
  logic [31:0]        result_val;
  reg_mgr_reg_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (req_vld) begin
          {state_move, state_next} = {1'b1, LOAD};
        end
      LOAD:
        {state_move, state_next} = {1'b1, RUN_WAIT};
      RUN_WAIT:
        if (bus_ack) begin
          {state_move, state_next} = {1'b1, DONE};
        end
      DONE:
        if (rsp_rdy) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = reg_mgr_reg_pkg::reg_mgr_reg_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // bus_req.pulse()
  assign bus_req   = action.enter.RUN_WAIT;
  // bus_we.pulse(we)
  assign bus_we    = action.enter.RUN_WAIT & arg_we_val;
  // bus_addr.pulse(addr)
  assign bus_addr  = action.enter.RUN_WAIT ? arg_addr_val : 8'h00;
  // bus_wdata.pulse(wdata)
  assign bus_wdata = action.enter.RUN_WAIT ? arg_wdata_val : 32'h00000000;
  // req.pop()
  assign req_rdy   = state_val == IDLE;
  // rsp.push(result.val)
  assign rsp_vld   = state_val == DONE;
  assign rsp_data  = result_val;
  // arg_addr.set(m.addr)
  always_ff @(posedge clk or negedge rst_n) begin : ff_arg_addr
    if (!rst_n) begin
      arg_addr_val <= 8'h00;
    end else if (action.enter.LOAD) begin
      arg_addr_val <= req_addr;
    end
  end
  // arg_wdata.set(m.wdata)
  always_ff @(posedge clk or negedge rst_n) begin : ff_arg_wdata
    if (!rst_n) begin
      arg_wdata_val <= 32'h00000000;
    end else if (action.enter.LOAD) begin
      arg_wdata_val <= req_wdata;
    end
  end
  // arg_we.set(m.we)
  always_ff @(posedge clk or negedge rst_n) begin : ff_arg_we
    if (!rst_n) begin
      arg_we_val <= 1'b0;
    end else if (action.enter.LOAD) begin
      arg_we_val <= req_we;
    end
  end
  // result.set(r)
  always_ff @(posedge clk or negedge rst_n) begin : ff_result
    if (!rst_n) begin
      result_val <= 32'h00000000;
    end else if (action.enter.DONE) begin
      result_val <= bus_rdata;
    end
  end
endmodule
```

| DSL | SV |
|---|---|
| `const reg = Caller(this.reg_access, {...})` | 模块 `reg_mgr_reg` 与实例 `u_reg`；`reg_req_*`（字段 `addr` / `wdata` / `we`）与 `reg_rsp_*` 两组 channel 线 |
| 绑定的 `bus_*` | 实例端口直接接父级的 `bus_*`，由服务进程驱动 |
| 没绑定的 `addr` / `wdata` / `we` | 请求消息的字段，服务进程在 `IDLE` 离开时锁进 `arg_*`，`LOAD` 一拍之后才开始访问 |
| `Rd: v = await reg.call({...})` | 状态 `RD_REQ`（`reg_req_vld`，字段按状态选择）和 `RD_RSP`（`reg_rsp_rdy`）；`v` 就是 `reg_rsp_data` |
| `return bus_rdata` | 服务进程锁进 `result`，在 `DONE` 里推回 |

规则：

- `Caller(...)` 只写在 `@Fsm` 方法体顶部；目标是子状态机（不带装饰器的方法），`@Fsm` 方法请用 `Instance`。
- 第二个参数绑定被调用方的端口，规则与 `Instance` 相同。没绑定的端口就是每次调用的参数，必须是 `Input`；`Output`、`Dff`、channel 和接口端口必须绑定。
- `call({...})` 的键是全部参数，值是信号表达式，在 `L_REQ` 停留期间保持（§6.2），不能读只在一段内有效的 `let`。
- 调用必须带标签；被调用方没有返回值时不能写 `r =`。所有调用点都不读结果时，`rsp` 退化成 token，服务进程也不生成 `result`。
- 同一个 `Caller` 的调用点都在一个进程里，状态互斥，天然不会同时调用。两个进程共用一个 `Caller` 需要仲裁，这一版不支持（§10）。
- 被调用方的端口名不能是 `req`、`rsp`、`result`，也不能以 `arg_` 开头：它们是服务进程的名字。
- `reg` 只能在声明它的方法里调用；把它当参数传给子状态机，或转发成模块端口给外部调用，还没有实现（§10）。

三种用法的取舍：

| | 平铺展开 | `Instance` + channel | `Caller` |
|---|---|---|---|
| 写法 | `L: await this.sub({...})` | `Instance(this.fsm, {...})`，手写 `push` / `pop` | `Caller(this.sub, {...})` + `L: await reg.call({...})` |
| 被调用方 | 子状态机 | `@Fsm`，协议自定 | 子状态机，协议固定为请求后接应答 |
| 多次调用 | 每个调用点复制一份状态和私有寄存器 | 共用一个实例 | 共用一个实例，分时复用 |
| 每次调用的额外开销 | 0 拍 | 由协议决定 | 两次握手和 1 拍装载，外加参数与结果寄存器 |

## 6. 动作

基本原则（来自初稿）：

1. `state_move` 是动作信号（组合逻辑），所有动作都挂在它上面。
2. `state_is` 只用来判断次态条件；停留在某状态期间，生成的 RTL 不执行动作。
3. 不提供 `keep()`。需要「在某段时间内保持有效」的电平输出，用 DFF 在 move 那一拍 `set`，在离开那一拍再 `set` 回去。DFF 输出与 `state_is` 组合同步，但没有状态译码的组合路径，时序更好。
4. 对外不暴露 `state_is`。外部模块要在 Active 期间收发数据，看的是一个 active DFF，而不是 `state == Active`。

### 6.1 动作原语

| 动作 | 写法 | 生成 |
|---|---|---|
| 脉冲输出 | `cnt_clr.pulse()` | `cnt_clr = action.enter.S`（条件之前的动作挂 `action.leave.S`，§3.6） |
| 多位输出 | `msg.pulse(v)`，`v` 是常量或信号 | `msg = action.enter.S ? v : 0`；不在 move 那一拍时为 0（§6.1.1） |
| DFF 写入 | `dff.set(v)` | `dff.set = action.enter.S`，`dff.next = v`（§6.5） |
| 电平标志 | `active.set(1)` … `active.set(0)` | DFF，两个 move 分别置位和清零 |
| channel 收发 | `S: await fifo.push(v)` / `S: r = await fifo.pop()` | 等待状态 S：停在 S 期间 `vld` / `rdy` 为 1，握手那一拍离开（§6.2） |

`Dff(N)` 的标准接口见 §6.5：`{ set, next, val }`。`val` 是 N 位的输入信号，可以参与条件；`set` / `next` 只由动作驱动。

DSL：

```js
@Fsm
async act_demo({
  // host control
  go = Input(1),
  stop = Input(1),
  // counter
  cnt_clr = Output(1),
  active = Dff(1),
}) {
  while (true) {
    IDLE: await Wait(go);
    cnt_clr.pulse();
    active.set(1);
    Run:  await Wait(stop);
    active.set(0);
  }
}
```

生成的 SV：

```systemverilog
package act_demo_pkg;
  typedef enum logic [0:0] {
    IDLE,
    RUN
  } act_demo_state_e;

  typedef struct packed {
    logic IDLE;
    logic RUN;
  } act_demo_enter_t;

  typedef struct packed {
    act_demo_enter_t enter;
  } act_demo_action_t;

  function automatic act_demo_action_t act_demo_build_action(
    input act_demo_state_e nxt,
    input logic move
  );
    act_demo_action_t a;
    a = '0;
    if (move) begin
      a.enter.IDLE = (nxt == IDLE);
      a.enter.RUN  = (nxt == RUN);
    end
    return a;
  endfunction
endpackage

module act_demo
  import act_demo_pkg::*;
(
  // clock and reset
  input  logic clk,
  input  logic rst_n,
  // host control
  input  logic go,
  input  logic stop,
  // counter
  output logic cnt_clr,
  output logic active
);
  act_demo_state_e state_val, state_next;
  logic            state_move;
  act_demo_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          {state_move, state_next} = {1'b1, RUN};
        end
      RUN:
        if (stop) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = act_demo_pkg::act_demo_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // cnt_clr.pulse()
  assign cnt_clr = action.enter.RUN;
  // active.set(1) / active.set(0)
  always_ff @(posedge clk or negedge rst_n) begin : ff_active
    if (!rst_n) begin
      active <= 1'b0;
    end else begin
      unique case (1'b1)
        action.enter.RUN:  active <= 1'b1;
        action.enter.IDLE: active <= 1'b0;
        default:           ;
      endcase
    end
  end
endmodule
```

`active` 在进入 `RUN` 的那一拍写 1、离开 `RUN` 的那一拍写 0，所以它与 `state_val == RUN` 同步为高，但输出直接来自寄存器，没有状态译码的组合路径（原则 3）。

同一目标被多个段驱动：一个状态机同一拍至多一个 move，各段天然互斥，生成 OR（1 位脉冲、DFF 的 `set`），或按 move 选值（多位输出和多位 DFF 数据，见下）。同一段内写同一目标两次，编译期报错。

#### 6.1.1 多位输出：发送固定消息与转发消息

`Output(N)` 可以是任意位宽。`x.pulse(v)` 在 move 那一拍输出 `v`，其余拍输出 0；`v` 可以是常量（固定消息）、输入信号（转发）或 `?:` 选出的值。1 位输出的 `pulse()` 等于 `pulse(1)`。要在多拍内保持一个值，用 `Dff(N)`。

DSL（向写口 FIFO 先发一个固定头，再转发收到的消息；`rx_err` 时改发错误码）：

```js
@Fsm
async msg_fwd({
  // control
  go = Input(1),
  // receive side
  rx_vld = Input(1),
  rx_err = Input(1),
  rx_msg = Input(8),
  // FIFO write port
  full = Input(1),
  wr_en = Output(1),
  wr_data = Output(8),
}) {
  while (true) {
    IDLE: await Wait(go & !full);
    wr_en.pulse();
    wr_data.pulse(0xa5);                     // fixed header message
    Fwd:  await Wait(rx_vld & !full);
    wr_en.pulse();
    wr_data.pulse(rx_err ? 0xee : rx_msg);   // forward, or an error code
  }
}
```

生成的 SV：

```systemverilog
package msg_fwd_pkg;
  typedef enum logic [0:0] {
    IDLE,
    FWD
  } msg_fwd_state_e;

  typedef struct packed {
    logic IDLE;
    logic FWD;
  } msg_fwd_enter_t;

  typedef struct packed {
    msg_fwd_enter_t enter;
  } msg_fwd_action_t;

  function automatic msg_fwd_action_t msg_fwd_build_action(
    input msg_fwd_state_e nxt,
    input logic move
  );
    msg_fwd_action_t a;
    a = '0;
    if (move) begin
      a.enter.IDLE = (nxt == IDLE);
      a.enter.FWD  = (nxt == FWD);
    end
    return a;
  endfunction
endpackage

module msg_fwd
  import msg_fwd_pkg::*;
(
  // clock and reset
  input  logic       clk,
  input  logic       rst_n,
  // control
  input  logic       go,
  // receive side
  input  logic       rx_vld,
  input  logic       rx_err,
  input  logic [7:0] rx_msg,
  // FIFO write port
  input  logic       full,
  output logic       wr_en,
  output logic [7:0] wr_data
);
  msg_fwd_state_e state_val, state_next;
  logic           state_move;
  msg_fwd_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go & !full) begin
          {state_move, state_next} = {1'b1, FWD};
        end
      FWD:
        if (rx_vld & !full) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = msg_fwd_pkg::msg_fwd_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // wr_en.pulse()
  assign wr_en = action.enter.IDLE | action.enter.FWD;
  // wr_data.pulse(0xa5) / wr_data.pulse(rx_err ? 0xee : rx_msg)
  always_comb begin : comb_wr_data
    wr_data = 8'h00;
    unique case (1'b1)
      action.enter.FWD:  wr_data = 8'ha5;
      action.enter.IDLE: wr_data = rx_err ? 8'hee : rx_msg;
      default:           ;
    endcase
  end
endmodule
```

| DSL | SV |
|---|---|
| `wr_data.pulse(0xa5)` | 字面量按 `wr_data` 的位宽写成 `8'ha5`，是 `action.enter.FWD` 那一行的值 |
| `wr_data.pulse(rx_err ? 0xee : rx_msg)` | `?:` 原样生成 SV 的 `?:`，是 `action.enter.IDLE` 那一行的值 |
| 两处写入 | 多位且值不同：`always_comb : comb_wr_data` 里 `unique case (1'b1)`，每个写入值一行，写同一个值的 move 合并成这一行的多个 case 项（move 互斥），`default` 为 0；1 位输出或只有一个值时仍是一条 `assign`（OR，或与 move 相与） |

### 6.2 push / pop：握手是一个等待状态

FIFO 满时一拍发不出去，`vld` 要保持到 `rdy`。**决定**：`await x.push(v)` 本身就是一个状态 S，握手在 S 里进行：

```text
x_vld  = state_is_S                 // 停在 S 的每一拍
x_data = v                          // 停在 S 期间的组合值
leave S on x_rdy                    // 握手那一拍离开，执行 S 后面的段
```

`r = await x.pop()` 对称：`x_rdy = state_is_S`，`x_vld` 那一拍离开；`r` 就是 `x_data`，只在离开 S 的那一段有效（§2.4），后面要用就 `Dff.set(r)`。

- 这是唯一由状态译码直接驱动的输出，不违反「停留期间不执行动作」：`vld` / `rdy` 是等待本身，不是段里的动作。几个状态在同一个 channel 端上收发时，`vld` / `rdy` 是这些状态译码的或，字段都只有一个值时，`vld` 是状态译码的或，字段直接接常量或表达式。有字段按状态取不同值时，整个端口合成一个 `always_comb`（块名 `comb_<端口>`）：先把 `vld` 和字段清零，再 `case (state_val)` 每个状态一行；普通字段与 `vld` 写成一个拼接 `{x_vld, x_a, ...} = {1'b1, a, ...};`，enum 字段单独赋值（拼接是无类型的位，IEEE 1800 §6.19.3 不允许把它直接赋给 enum），这时一行写成 `begin {…} = {…}; x_op = 值; end`；一行超过 100 列时改成 `S: begin`、每条赋值一行、`end`；拼接本身超过 100 列时不再拼接，`vld` 和每个字段各一条赋值（开头的清零也是每个信号一行）；其余状态走 `default: ;`，保持清零值。
- `vld` / `rdy` 只来自状态寄存器，不组合依赖对端，所以两个这样的状态机直连不会有组合环（§5.3）。
- 至少一拍：进入 S 的那一拍属于前一个状态（§3.3），握手最早在进入后的下一拍完成。
- `v` 不是锁存的：它在停留期间每拍都要有值，不能读只在一段内有效的 `let`（检查器报错），需要在进入时定下的值，先 `Dff.set` 再 `push(d.val)`。不做隐式数据寄存器，存储都是作者看得见的。
- 生成例子见 §5.3、§5.4。

**消息（决定）**：channel 一次交接一个消息。消息可以是一个 N 位值，也可以是一组具名字段，共用一对 vld / rdy：

| 声明 | 线 | 发送 | 接收 |
|---|---|---|---|
| `PushPort(8)`、`Chan(8)` | `x_vld` / `x_rdy` / `x_data[7:0]` | `await x.push(v)` | `r = await x.pop()`，`r` 即 `x_data` |
| `PushPort({ addr: 8, we: 1 })` | `x_vld` / `x_rdy` / `x_addr[7:0]` / `x_we` | `await x.push({ addr: a, we: 1 })`，每个字段都要给 | `r = await x.pop()`，读 `r.addr`、`r.we`；直接读 `r` 报错 |
| `PushPort({})` | 只有 `x_vld` / `x_rdy` | `await x.push()` | `await x.pop()`，不能写 `r =` |

- 字段名不能是 `vld` / `rdy`。接到 `Instance` 或子状态机上时，两边的消息必须同形：同样的字段名、顺序和位宽。
- 接收方读不到的字段在 SV 里是悬空输入，`-Wall` 会报未使用，所以 `pop` 出来的每个字段都要被读到，否则编译期报错。

### 6.3 多条件等待与并行握手的边界

**决定：不引入通用 `Promise.all`。** `push` / `pop` 是握手等待，不返回可保存、传递或后台运行的 Future。`Escape` 中的任务由外层 `await Escape(...)` 等待，也不是后台任务。不要把子流程、接口方法或 `Caller` 调用当作并行分支。

| 需要什么 | 当前写法 | 哪些信息会保留 |
|---|---|---|
| 任一条件成立就选一路 | `await Wait(a \| b)` 后接 `if (a)` | 只看离开这一拍；同拍按分支顺序选择 |
| 两个电平同时为真 | `await Wait(a & b)` | 不记历史；适合保持到被消费的电平 |
| 两个事件都发生过，顺序不限 | 在事件源或独立监视进程锁存完成标志，消费后明确清除 | 需要记住先到的一路；仅在 `Wait` 后写 `Dff` 来不及捕获早到的脉冲 |
| 两次握手，协议允许固定顺序 | `await a.push(x); await b.push(y);` | 两个等待状态；A 完成后才启动 B |
| 两路控制流必须各自推进 | 显式 `Instance`，用端口或 `Chan` 通信（§5.3） | 每个实例各有自己的控制状态 |

例如 A 只在第 1 拍完成，B 只在第 2 拍完成：`a | b` 在第 1 拍就放行，`a & b` 两拍都不放行。对 ready/valid 协议，完成事件是 `vld & rdy`，不能把两路 `rdy` 相与当作两次握手均已完成。

**保留评估，未实现**：若真需要同一状态同时发起多路内建端口握手，只考虑固定端口集合、每路一次握手、全部完成后统一离开的专用操作。它可以用每路完成位防止重复传输，但不能给每路增加独立控制流。还须规定反压期间的数据稳定性、接收结果的保存、复位与 `Escape` 遇到部分完成时的行为。已经完成的传输不能回滚。在这些语义明确之前，`Promise.all` 和创建 Future 的写法都报编译错误。

### 6.4 输出时序

move 脉冲是 Mealy 输出：同拍的输入条件经组合逻辑到达输出。需要更宽松的时序时，在端口上加一级寄存器，代价是晚一拍；状态机写法不变。端口上的寄存器选项 API 未定（§10）。

### 6.5 标准 DFF 与主状态寄存器

除主状态以外，作者用 `Dff(N)` 显式保存跨拍数据。DFF 的接口固定为一组三个信号，方向以状态机为准：

```js
{ set: Output(1), next: Output(N), val: Input(N) }
```

- `set`：这一拍写入 `next`，不是 SR 触发器的置 1。`set = 0` 时保持。
- `next`：要写入的值。
- `val`：寄存器当前值，可以参与条件。

主状态在语义上也是这样一个 DFF。状态和每个 `Dff` 都直接展开成本模块内的 `always_ff`，不例化共用模块（**决定**）。状态机本体因此是：一个产出全部驱动信号的 `always_comb`（块名 `comb_state`），一个只做状态寄存的 `always_ff`（`ff_state`，见下），每个 `Dff` 一个 `always_ff`。

DFF 按下面的模板展开，`x` 是寄存器名，`RST` 是复位值，`set` / `next` 是上面接口的两个值：

```text
  always_ff @(posedge clk or negedge rst_n) begin : ff_x
    if (!rst_n) begin
      x <= RST;
    end else if (set) begin
      x <= next;
    end
  end
```

- **块名（决定）**：每个 `always` 块都有块名：`comb_state`、`ff_state`、`ff_<寄存器名>`，以及按状态取值的 push 端口 `comb_<端口>`（§6.2）。块名与信号同在模块作用域里，所以作者的名字不能以 `comb_` / `ff_` 开头，与 `state_`、`fn_`、`esc_`（出错门控线，§3.7）一样是保留前缀（检查器报错）。
- 多个 move 写同一个 DFF：move 互斥。只有一个写入值时按上面的模板写，`set` 是这些 move 的或，写成一行超过 100 列时每个 `|` 项一行。有两个以上不同写入值时（1 位寄存器也一样）不写 `set`：`else` 分支里是 `unique case (1'b1)`，每个写入值一行 `x <= v`，写同一个值的 move 合并成这一行的多个 case 项，`default: ;` 保持；一行超过 100 列时赋值写在 case 项的下一行。`external` 寄存器同理：只有一个写入值时是 `<名字>_set` / `<名字>_next` 两条 `assign`；两个以上时合成一个 `always_comb : comb_<名字>`，先写 `<名字>_set = 1'b0`、`<名字>_next = 0`，再 `unique case (1'b1)`，每个写入值一个 `begin` / `end` 同时写 `_set = 1'b1` 和 `_next = v`，同值的 move 同样合并。
- 复位与仓库现有 RTL 一致：`negedge rst_n` 异步低有效。复位值写在 `Dff(N, { reset: v })`，缺省 0；enum 寄存器的复位值写成成员名（没有这个值的成员时写 `pkg::name'(v)`）。`external: true` 时复位值由寄存器的拥有者决定，不能写 `reset`。
- 寄存器写成端口时（`Dff(N)`），`x` 就是输出口；方法体私有的 `Dff` 写到 `<名字>_val`。

寄存器放在模块外（例如 regfile 字段）时，端口声明成 `Dff(N, { external: true })`，同一组接口展开成三个端口；状态机从不读 `x.val` 时（只写的 RWW 字段）不生成 `x_val` 输入，免得留下未用端口。DSL：

```js
@Fsm
async reg_demo({
  // control
  go = Input(1),
  // regfile field
  mode = Dff(8, { external: true }),
}) {
  while (true) {
    IDLE:  await Wait(go);
    mode.set(0x5a);
    Check: await Wait(mode.val === 0x5a);
  }
}
```

生成的 SV：

```systemverilog
package reg_demo_pkg;
  typedef enum logic [0:0] {
    IDLE,
    CHECK
  } reg_demo_state_e;

  typedef struct packed {
    logic CHECK;
  } reg_demo_enter_t;

  typedef struct packed {
    reg_demo_enter_t enter;
  } reg_demo_action_t;

  function automatic reg_demo_action_t reg_demo_build_action(
    input reg_demo_state_e nxt,
    input logic move
  );
    reg_demo_action_t a;
    a = '0;
    if (move) begin
      a.enter.CHECK = (nxt == CHECK);
    end
    return a;
  endfunction
endpackage

module reg_demo
  import reg_demo_pkg::*;
(
  // clock and reset
  input  logic       clk,
  input  logic       rst_n,
  // control
  input  logic       go,
  // regfile field
  output logic       mode_set,
  output logic [7:0] mode_next,
  input  logic [7:0] mode_val
);
  reg_demo_state_e state_val, state_next;
  logic            state_move;
  reg_demo_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          {state_move, state_next} = {1'b1, CHECK};
        end
      CHECK:
        if (mode_val == 8'h5a) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = reg_demo_pkg::reg_demo_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // mode.set(0x5a)
  assign mode_set  = action.enter.CHECK;
  assign mode_next = 8'h5a;
endmodule
```

`mode_next` 只有一个写入点，直接是常量；多位且有两个以上不同值时，生成 `always_comb : comb_mode_next` 里按 move 选值的 `unique case (1'b1)`。

**主状态的语义**仍按 DFF 理解：

```text
state.set = state_move                // 任意一次 move
state.next = 目标状态
```

等待期间 `state.set = 0`，状态保持；状态更新与其他动作一样，只在 move 那一拍发生。回边指向自身的 move（循环）同样 `set = 1`。

**主状态的生成形式（缺省）**面向 Synopsys / Cadence 综合工具的状态机识别来写：状态寄存器由单个带异步复位的 `always_ff` 驱动，D 输入是一棵叶子只有 enum 常量或旧状态值的 mux 树，次态逻辑里状态值只与常量比较。不考虑 Yosys。生成规则：

1. `always_ff`（块名 `ff_state`）只写 `state_val <= state_next`，带异步复位到入口状态；不写使能。`set = 0` 由 `state_next` 缺省等于 `state_val` 表达。
2. 次态块只写去向（**决定**）：`always_comb : comb_state` 先写缺省值 `{state_move, state_next} = {1'b0, state_val};`，再 `unique case (state_val)`；每个分支 `if (条件) begin {state_move, state_next} = {1'b1, 常量}; end`。离开条件只写一次；只影响动作、不改变去向的分支不进次态块（§3.6）。控制信号是 packed struct `action`（类型 `<模块名>_action_t`，与状态类型、各部分的 struct `<模块名>_enter_t` / `_leave_t` / `_move_t` / `_border_t` 一起放在 `<模块名>_pkg` 里），由一条 `assign action = <模块名>_pkg::<模块名>_build_action(state_val, state_next, state_move);` 构造。`action` 只含有消费者的成员（**决定**）：有 move 的那一拍，`a.enter.T = (nxt == T)`，`a.leave.S = (cur == S)`，`a.move.A_to_B = (cur == A) & (nxt == B)`，`a.border.<名字> = (nxt == T) & ((cur == S0) | (cur == S1) | ...)`；没有动作用到的状态不出现在 `enter` / `leave` 里，没有成员的部分连同它的 struct 一起省略，所以没有悬空的位，不需要 `lint_off`。`<模块名>_build_action` 的参数也只留用到的：没有成员读 `cur` 时不传 `state_val`，没有成员读 `nxt` 时不传 `state_next`；函数头超过 100 列时每个参数一行；某个成员的赋值超过 100 列时在 `=` 后换行，不参与这一组的对齐；`assign action = ...` 超过 100 列时同样在 `=` 后换行。`exportAction` 时 `enter` / `leave` 对每个状态都有一位。同一个 `Escape` 的任务里的状态合成一组 `case` 标签，出错条件只判断一次（§3.7）。**每个 `if` / `else if` / `else` 分支都写 `begin` / `end`**，哪怕里面只有一条赋值（决定）；`case` 分支本身不加。没有任何动作、也不导出 `action` 时不生成 `action` 的类型和信号，此时没有 `exportState` 的话 `state_move` 也不生成。
3. `state_val` 只出现在 `case`、`state_val == 常量` 和 `<模块名>_build_action` 的 `cur == 常量` 里；move 不再单独写成 `(state_val == S) & cond`。
4. `state_val` 是 enum 类型，不做位选。
5. 状态定义放在该状态机的 package `<模块名>_pkg` 里，类型名缺省是 `<模块名>_state_e`（`@Fsm({ stateType })` 可指定），成员每行一个：`typedef enum logic [W-1:0] { IDLE, SEND_A, SEND_B } fsm_drive_signal_state_e;`。成员名由状态标签转成大写下划线（`SendA` → `SEND_A`，§3.5），写了 `statePrefix` 时再加前缀（见下）。W = ⌈log2(状态数)⌉，至少 1。**缺省不写数值**，实际编码由综合器在识别出状态机后决定；`stateEncoding` 可以改成显式的二进制或 one-hot（见下）。enum 成员顺序按源码中状态出现的顺序，入口状态排第一（被调用方是隐式 `IDLE`，§5）。

不写数值时，仿真按 IEEE 1800 的规则取隐式值：第一个成员为 0，其后依次加 1。综合器重编码（例如改成 one-hot）只改变内部状态寄存器的位型，RTL 里的比较和赋值都写成 enum 成员名，不受影响。生成的 RTL 不得出现状态的数字字面量，也不得对 `state_val` 做算术或位选，否则重编码会改变行为（检查器之外由生成器保证）。

[INFERENCE] 仿真器的 FSM 覆盖率（例如 VCS）一般也要求同一模块内的状态寄存器加常量赋值和常量比较；第 1-5 条满足。未实测。

约束（检查器负责第 1 条）：

1. 核心只读输入和各 DFF 的 `val`，不读自己的输出，否则形成组合环。
2. 对端模块的 `rdy` 不能组合依赖我们的 `vld`（valid/ready 通用规则），否则与对端连成环。本 DSL 生成的 push / pop 两侧都由状态译码驱动，自然满足（§6.2）；接手写 RTL 时这一条在模块外，检查器管不到，写进端口文档。

#### 选项：`@Fsm({...})`

| 选项 | 取值 | 生成 |
|---|---|---|
| `statePrefix` | 大写 SV 标识符字符串，例如 `"LPDDRPHY"` | enum 成员写成 `<前缀>_<状态>`（`LPDDRPHY_IDLE`）。多个状态机的 package 被同一处 `import ...::*` 时用它区分；`action.enter` / `action.leave` 的成员名就是 enum 成员名，带前缀；`action.move` / `action.border` 的成员名用状态名，不加前缀 |
| `stateEncoding` | 缺省（不写） | enum 不写数值，交给综合器（上面第 5 条） |
| | `"binary"` | 按声明顺序写出 `IDLE = 2'd0, ...`，W = ⌈log2(状态数)⌉ |
| | `"onehot"` | 写出 one-hot 数值 `IDLE = 3'b001, ...`，W = 状态数 |
| `exportState` | `true` | 模块多出输出口 `state_set_o` / `state_next_o` / `state_val_o`，类型是该状态机的状态类型（DFF 接口形状，三个都是输出），端口组标题为 `// exportState` |
| `exportAction` | `true` | 模块多出输出口 `action_o`，类型是 `<模块名>_action_t`（`assign action_o = action;`），端口组标题为 `// exportAction`。导出后 `enter` / `leave` 对每个状态都有一位（不导出时只含内部动作用到的状态），外部按状态名取 `action_o.enter.<S>` / `action_o.leave.<S>` 不会因为改动 DSL 动作而消失；`move`（`<A>_to_<B>` / `keep_<S>`）和 `border` 的成员只在内部动作用到时存在，外部不要依赖。`wrap` 里它是同宽的 `logic` 向量，成员按 struct 声明顺序从高位排起。缺省不导出 |
| `stateType` | SV 类型名字符串 | 状态 enum 的类型名，缺省 `<模块名>_state_e`；它与成员一起放在状态机的 package 里（见 `pkg`） |
| `pkg` | `@SvEnum` / `@SvStruct` package 名字符串 | 状态 enum、`action` 各部分的 struct、`<模块名>_action_t` 和 `<模块名>_build_action` 放进这个 package，不生成 `<模块名>_pkg`，模块改为 `import <pkg>::*`。缺省（不写）时仍是同一个 `.sv` 里的 `<模块名>_pkg`。这个 package 必须由本文件或它 import 的文件声明；状态类型排在作者声明的类型之后，每台状态机前有一行 `// <模块名>: state enum and action struct`。package 里的名字（枚举成员、类型名）重名时报错，所以几台状态机共用一个 package 时各写一个 `statePrefix`。`plugin fsm run --only <id>` 仍编译全部源，并重写被它写入类型的那个文件 |
| `stateValues` | enum 成员名 → 数值 | 逐个写出数值，位宽同 `"binary"`。必须列全全部状态、互不相同、放得进 W 位，与 `stateEncoding` 互斥，由检查器检查 |
| `wrap` | `true` 或模块名字符串 | 多生成一个封装模块（`true` 时名为 `<模块名>_wrap`）：端口名、方向、顺序和分组与原模块相同，枚举和 packed struct 端口都改成同宽的 `logic` 向量；内部只例化原模块（`u_<模块名>`），输入用 `pkg::name'(x)` 转回原类型，输出直接连。给只认 `logic` 端口的工具（目前的连线器）用，原模块不变，EDA 照旧从原模块识别状态机。封装模块名与组里其他模块重名时报错 |

**文件内顺序（决定）**：先按依赖顺序生成 `@SvEnum` / `@SvStruct` 的 package（禁止包间循环），再是组里每个状态机的 `<模块名>_pkg`，然后是各 `module`，最后是各 `_wrap` 封装模块；每类按方法在 class 里出现的顺序。文档示例按模块成对给出 package 和 module，内容与生成文件中对应的段相同。

DSL（前缀加 one-hot）：

```js
@Fsm({ statePrefix: "LPDDRPHY", stateEncoding: "onehot" })
async phy_init({
  // control
  start = Input(1),
  ready = Dff(1),
  // calibration
  cal_done = Input(1),
  cal_req = Output(1),
}) {
  while (true) {
    Idle:  await Wait(start);
    cal_req.pulse();
    Calib: await Wait(cal_done);
    ready.set(1);
    Ready: await Wait(!start);
    ready.set(0);
  }
}
```

生成的 SV：

```systemverilog
package phy_init_pkg;
  typedef enum logic [2:0] {
    LPDDRPHY_IDLE = 3'b001,
    LPDDRPHY_CALIB = 3'b010,
    LPDDRPHY_READY = 3'b100
  } phy_init_state_e;

  typedef struct packed {
    logic LPDDRPHY_IDLE;
    logic LPDDRPHY_CALIB;
    logic LPDDRPHY_READY;
  } phy_init_enter_t;

  typedef struct packed {
    phy_init_enter_t enter;
  } phy_init_action_t;

  function automatic phy_init_action_t phy_init_build_action(
    input phy_init_state_e nxt,
    input logic move
  );
    phy_init_action_t a;
    a = '0;
    if (move) begin
      a.enter.LPDDRPHY_IDLE  = (nxt == LPDDRPHY_IDLE);
      a.enter.LPDDRPHY_CALIB = (nxt == LPDDRPHY_CALIB);
      a.enter.LPDDRPHY_READY = (nxt == LPDDRPHY_READY);
    end
    return a;
  endfunction
endpackage

module phy_init
  import phy_init_pkg::*;
(
  // clock and reset
  input  logic clk,
  input  logic rst_n,
  // control
  input  logic start,
  output logic ready,
  // calibration
  input  logic cal_done,
  output logic cal_req
);
  phy_init_state_e state_val, state_next;
  logic            state_move;
  phy_init_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      LPDDRPHY_IDLE:
        if (start) begin
          {state_move, state_next} = {1'b1, LPDDRPHY_CALIB};
        end
      LPDDRPHY_CALIB:
        if (cal_done) begin
          {state_move, state_next} = {1'b1, LPDDRPHY_READY};
        end
      LPDDRPHY_READY:
        if (!start) begin
          {state_move, state_next} = {1'b1, LPDDRPHY_IDLE};
        end
      default:
        state_next = LPDDRPHY_IDLE;
    endcase
  end

  assign action = phy_init_pkg::phy_init_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= LPDDRPHY_IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // ready.set(1) / ready.set(0)
  always_ff @(posedge clk or negedge rst_n) begin : ff_ready
    if (!rst_n) begin
      ready <= 1'b0;
    end else begin
      unique case (1'b1)
        action.enter.LPDDRPHY_READY: ready <= 1'b1;
        action.enter.LPDDRPHY_IDLE:  ready <= 1'b0;
        default:                     ;
      endcase
    end
  end
  // cal_req.pulse()
  assign cal_req = action.enter.LPDDRPHY_CALIB;
endmodule
```

`stateEncoding: "binary"` 时只有 enum 定义变化：成员写成 `LPDDRPHY_IDLE = 2'd0,`、`LPDDRPHY_CALIB = 2'd1,`、`LPDDRPHY_READY = 2'd2`，每行一个。

- one-hot 的 `default` 分支照常生成：非 one-hot 的位型（例如上电毛刺）回到入口。
- 显式数值只固定 enum 成员的值，也就是仿真值和导出口的值。综合时内部寄存器是否仍被重编码取决于工具设置（各工具属性名不同，生成器不写），不由本 DSL 控制。

导出口直接接状态寄存器与次态，不再另做选择逻辑：

```text
state_set_o  = state_move      有 move 的那一拍为 1（含回到同一状态的 move）
state_next_o = state_next
state_val_o  = state_val
```

- `state_move` 由次态块直接写出，`action` 的成员也从它译出：没有 move 的那一拍 `action` 全为 0。
- 不用的导出口悬空即可。
- 导出口上的值是 enum 成员值；综合器把内部状态改成 one-hot 时，工具按 enum 维护导出口的值（[INFERENCE] 依 Synopsys / Cadence 的 FSM 抽取行为，未实测）。
- 用途：`state_val_o` 接 wishbone-regfile 的 RO 字段（`ro_<field>` 输入）上报当前状态，RO 字段位宽等于 W；`state_set_o` 是状态变化事件，可接计数器、中断或调试 trace。
- 软件按成员值解读上报值。缺省编码随声明顺序变化：增删或重排状态会改变已有状态的值。要给软件一个稳定的编码，写 `stateValues`。
- 导出的状态只用于观测。原则 4 仍然成立：其他模块的功能逻辑不应译码 `state_val_o`，需要电平信号时用 `Dff`。这一条在模块外，检查器管不到。

DSL（导出状态，固定编码）：

```js
@Fsm({ exportState: true, stateValues: { IDLE: 0, CALIB: 2, READY: 3 } })
async phy_mon({
  // control
  start = Input(1),
  // calibration
  cal_done = Input(1),
  cal_req = Output(1),
}) {
  while (true) {
    Idle:  await Wait(start);
    cal_req.pulse();
    Calib: await Wait(cal_done);
    Ready: await Wait(!start);
  }
}
```

生成的 SV：

```systemverilog
package phy_mon_pkg;
  typedef enum logic [1:0] {
    IDLE = 2'd0,
    CALIB = 2'd2,
    READY = 2'd3
  } phy_mon_state_e;

  typedef struct packed {
    logic CALIB;
  } phy_mon_enter_t;

  typedef struct packed {
    phy_mon_enter_t enter;
  } phy_mon_action_t;

  function automatic phy_mon_action_t phy_mon_build_action(
    input phy_mon_state_e nxt,
    input logic move
  );
    phy_mon_action_t a;
    a = '0;
    if (move) begin
      a.enter.CALIB = (nxt == CALIB);
    end
    return a;
  endfunction
endpackage

module phy_mon
  import phy_mon_pkg::*;
(
  // clock and reset
  input  logic           clk,
  input  logic           rst_n,
  // control
  input  logic           start,
  // calibration
  input  logic           cal_done,
  output logic           cal_req,
  // exportState
  output logic           state_set_o,
  output phy_mon_state_e state_next_o,
  output phy_mon_state_e state_val_o
);
  phy_mon_state_e state_val, state_next;
  logic           state_move;
  phy_mon_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (start) begin
          {state_move, state_next} = {1'b1, CALIB};
        end
      CALIB:
        if (cal_done) begin
          {state_move, state_next} = {1'b1, READY};
        end
      READY:
        if (!start) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = phy_mon_pkg::phy_mon_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // cal_req.pulse()
  assign cal_req = action.enter.CALIB;

  // exportState
  assign state_set_o  = state_move;
  assign state_next_o = state_next;
  assign state_val_o  = state_val;
endmodule
```

| DSL | SV |
|---|---|
| `stateValues` | enum 成员的显式数值；`CALIB` 是 2，`READY` 是 3，增删别的状态也不变 |
| `exportState: true` | 三个导出口与末尾三条 `assign`；`state_set_o = state_move` 由次态块直接给出，覆盖所有 move，与有没有动作用到 `action.enter.<S>` 无关（没有动作用到的状态在 `action.enter` 里没有成员，`state_set_o` 仍然覆盖进入它们的 move） |
| `state_set_o` | `state_move`：任何一次 move 都为 1，包括回到同一状态的 move |

## 7. 生成 SV 的约定

完整的对照示例在各节里：§2.1（运算与位选）、§2.3（用户函数）、§2.6（接口）、§3.2（多条件等待与优先选择）、§3.6（嵌套循环与 `action.leave.S`）、§3.6.1（`break` 外层循环）、§3.7（`Escape` 出错出口与陷阱状态）、§3.7.1（软复位）、§3.7.2（多级错误逐级退出）、§4（分支与平铺展开的子状态机）、§5.2（带返回值的子状态机）、§5.3（例化与 channel）、§6.1（脉冲与 DFF 输出）、§6.5（`Dff(N)` 端口）、§7.1（文件头与业务注释）。其中完整模块都过了 Verilator 5.050 `--lint-only -Wall -Wno-DECLFILENAME`（实测）。本节只列它们共同遵守的约定。

| DSL | SV |
|---|---|
| `@FsmGroup class G` | 一个 `.sv` 文件（`G.sv`，或 `@FsmGroup({ file })` 指定的名字），内含组里每个状态机的 `package <方法名>_pkg` + `module <方法名>` |
| `@Fsm` 方法 `m` | `package m_pkg`（状态 enum）+ `module m`；子状态机不生成模块（§5） |
| 状态标签 `S:` | 状态类型 `<模块名>_state_e`（或 `stateType`）的成员，标签转大写下划线（§3.5），可加 `statePrefix`；缺省不写数值，`stateEncoding` 可选二进制或 one-hot（§6.5） |
| 进入 `S` 的 move | `action.enter.S`（`<模块名>_action_t` 的 `enter` 成员，只含被动作用到的状态，§3.6） |
| 解构参数里的端口 | 同名端口；`PushPort(N)` 展开为 `<name>_vld` 出 / `<name>_rdy` 入 / `<name>_data` 出，`PopPort(N)` 方向相反；`Dff(N)` 是输出口 `<name>`（由 `ff_<name>` 直接驱动）；`Dff(N, { external: true })` 展开为 `<name>_set` / `<name>_next` / `<name>_val`；接口 `new C(...)` 展开为 `<name>_<字段>` |
| 端口参数里独占一行的 `//` 注释 | SV 端口表里同位置的分组标题；生成器另加 `// clock and reset`（§2.2） |
| 条件之前的动作 | `action.leave.S`（`leave` 成员，只含被动作用到的状态，§3.6） |
| `L: await Wait(cond)` | `comb_state` 里状态 `L` 的离开条件（§3.1） |
| `const x = Wire(expr)` | 通常生成 `assign x = …`；多路选择可生成 `always_comb : comb_x`（§2.1） |
| 用户函数调用（包括 `const x = Wire(pkg.fn(...))`） | `fn_<函数名>_<序号> = pkg::fn(...)`，相同调用共用一根线（§2.3） |
| 时钟、复位 | 生成器加上 `clk` / `rst_n`（`negedge` 异步低有效） |
| 主状态 | 本模块内的 `state_val` / `state_next`，一个 `always_comb` + 一个 `always_ff`（§6.5） |
| 其他寄存器（`Dff`） | 一个 `always_ff`，块名 `ff_<名字>`，按 §6.5 的模板展开；私有寄存器写到 `<名字>_val` |
| 子状态机调用 `L: await this.m({...})` | 被调用方的状态 `<L>_<STATE>`、私有寄存器与线 `<l>_<名字>` 并入本模块（§5） |
| `Instance(this.m, {...})` | 实例 `u_<模块名>`（第二个起 `u_<模块名>_1`…），端口按对象字面量连接，接口和 channel 端口逐根展开（§5.3） |
| `const c = Chan(N \| {...})` / push / pop 状态 | `logic c_vld, c_rdy;` 加每个消息字段一根 `c_<字段>`；`c_vld = state_val == S`（几个状态时取或），字段按状态取不同值时与 `vld` 一起在 `comb_<端口>` 的 `case (state_val)` 里（§6.2） |
| `const reg = Caller(this.sub, {...})` | 模块 `<方法>_reg`（与调用方同文件）、实例 `u_reg`、channel `reg_req_*` / `reg_rsp_*`；调用点状态 `<L>_REQ` / `<L>_RSP`（§5.4） |
| `if` / `else` 分支 | 每个分支都写 `begin` / `end`（§6.5 第 2 条） |
| 出错出口 `await Escape(c, task)` | 任务里的状态在 `comb_state` 里合成一组 `case` 标签，`if (c)` 只写一次，外层在前；`else` 里嵌套 `unique case (state_val)`（§3.7） |

- 次态与 `state_move` 由同一个 `always_comb` 的同一个分支写出，`action` 从它们译出（§6.5 第 2 条），离开条件只出现一次。
- 生成器自己写的注释用英文（仓库约束）；作者的业务注释原样搬运（§7.1）。

### 7.1 文件头与业务注释

**文件头（决定）**：每个生成的 `.sv` 第一行标明是生成物、不得手改、源文件在哪，格式与仓库现有生成器一致（`src/core/printer.ts`、`src/plugins/wishbone-*` 的 `// Generated by autowire … Do not edit…`）：

```systemverilog
// Generated by autowire fsm (CounterCtl). Do not edit: SoT is fsm/counter_ctl.mjs.

// Counter control blocks.

package act_demo_pkg;
  typedef enum logic [0:0] {
    IDLE,
    RUN
  } act_demo_state_e;

  typedef struct packed {
    logic IDLE;
    logic RUN;
  } act_demo_enter_t;

  typedef struct packed {
    act_demo_enter_t enter;
  } act_demo_action_t;

  function automatic act_demo_action_t act_demo_build_action(
    input act_demo_state_e nxt,
    input logic move
  );
    act_demo_action_t a;
    a = '0;
    if (move) begin
      a.enter.IDLE = (nxt == IDLE);
      a.enter.RUN  = (nxt == RUN);
    end
    return a;
  endfunction
endpackage

// Counter control.
// Clears the counter on go and holds active high until stop.
module act_demo
  import act_demo_pkg::*;
(
  // clock and reset
  input  logic clk,
  input  logic rst_n,
  // host control
  input  logic go,
  input  logic stop,
  // counter
  output logic cnt_clr,
  output logic active
);
  act_demo_state_e state_val, state_next;
  logic            state_move;
  act_demo_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          {state_move, state_next} = {1'b1, RUN};
        end
      RUN:
        if (stop) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = act_demo_pkg::act_demo_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // cnt_clr.pulse()
  assign cnt_clr = action.enter.RUN;
  // active.set(1) / active.set(0)
  always_ff @(posedge clk or negedge rst_n) begin : ff_active
    if (!rst_n) begin
      active <= 1'b0;
    end else begin
      unique case (1'b1)
        action.enter.RUN:  active <= 1'b1;
        action.enter.IDLE: active <= 1'b0;
        default:           ;
      endcase
    end
  end
endmodule
```

括号里是 `@FsmGroup` 的 class 名，`SoT is` 后是 DSL 源文件相对工作区的路径。生成物要改，就改 `.mjs` 再重新生成。落地时把输出目录加进 `AGENTS.md` 的「Generated and MUST NOT be hand-edited」清单（输出目录见 §11）。

**业务注释（决定）**：只搬运三处整体说明，细节不搬运：

| `/** … */` 紧挨在前面的是 | 出现在 RTL 的位置 |
|---|---|
| `@FsmGroup` class | 文件头之后的注释块，说明这组状态机 |
| 状态机方法（顶层或子状态机，注释写在装饰器之前） | 对应 `module` 之前的注释块 |
| `@SvEnum` class（注释写在装饰器之前） | package 里对应 `typedef enum` 之前的注释块；相邻两个 enum 之间空一行 |

- 状态、分支的细节不搬运，读 RTL 的人按文件头里的 SoT 路径去看 `.mjs` 源码里的注释。端口参数里独占一行的 `//` 注释是分组标题，例外地搬进端口表（§2.2）。源码里其他位置的注释（`//`、`/* … */`、别处的 `/** … */`）不搬运，也不报错。
- 「紧挨在前面」指两者之间只有空白。
- 去掉每行开头的 `*` 和首尾空行后，每行生成一行 `// `。
- 文本原样搬运，不翻译。仓库的英文约束管的是生成器自己写的注释；作者用什么语言由作者决定，RTL 文件按 UTF-8 写出。
- 解析器需要给出注释及其位置；`@babel/parser` 把注释挂在 AST 节点的 `leadingComments` 上（§8.2）。
- **动作出处注释（决定）**：生成器给每条由动作驱动的语句（`assign`、`Dff` 的 `always_ff`）加一行 `// <DSL 动作>`，例如 `// last.set(we ? Cmd.WRITE : Cmd.READ)`，几处写入用 ` / ` 隔开，超过 100 列时在 ` /` 后面换行，每行都以 `// ` 开头。注释写在语句**上一行**，不写在行尾。
- **长语句折行（决定）**：一条赋值或一个 `if (...)` 条件超过 100 列时只加换行，不改表达式：右边最外层是 `?:` 时，条件留在第一行，`? 值` 和 `: 值` 各占一行；否则按最外层的 `|` 拆，没有 `|` 时按最外层的 `&` 拆，每个后续行以运算符开头。后续行对齐到 `=` 下面，这样仍超过 100 列时改为比语句多缩进 4 格。最外层没有这三种运算符的表达式（例如 `a == (c ? x : y)`、函数调用）不拆，想缩短就在 DSL 里用 `Wire` 给它起名。嵌套很深的 `comb_state` 里，只剩状态名本身就超过 100 列的行保持原样。

DSL：

```js
/** Counter control blocks. */
@FsmGroup
export class CounterCtl {
  /**
   * Counter control.
   * Clears the counter on go and holds active high until stop.
   */
  @Fsm
  async act_demo({
    // host control
    go = Input(1),      // start request from the host
    stop = Input(1),
    // counter
    cnt_clr = Output(1),
    active = Dff(1),
  }) {
    while (true) {
      IDLE: await Wait(go);
      cnt_clr.pulse();
      active.set(1);
      Run:  await Wait(stop);     // active stays high here
      active.set(0);
    }
  }
}
```

生成的 SV（完整文件；`go`、`Run` 后面的 `//` 注释不搬运）：

```systemverilog
// Generated by autowire fsm (CounterCtl). Do not edit: SoT is fsm/counter_ctl.mjs.

// Counter control blocks.

package act_demo_pkg;
  typedef enum logic [0:0] {
    IDLE,
    RUN
  } act_demo_state_e;

  typedef struct packed {
    logic IDLE;
    logic RUN;
  } act_demo_enter_t;

  typedef struct packed {
    act_demo_enter_t enter;
  } act_demo_action_t;

  function automatic act_demo_action_t act_demo_build_action(
    input act_demo_state_e nxt,
    input logic move
  );
    act_demo_action_t a;
    a = '0;
    if (move) begin
      a.enter.IDLE = (nxt == IDLE);
      a.enter.RUN  = (nxt == RUN);
    end
    return a;
  endfunction
endpackage

// Counter control.
// Clears the counter on go and holds active high until stop.
module act_demo
  import act_demo_pkg::*;
(
  // clock and reset
  input  logic clk,
  input  logic rst_n,
  // host control
  input  logic go,
  input  logic stop,
  // counter
  output logic cnt_clr,
  output logic active
);
  act_demo_state_e state_val, state_next;
  logic            state_move;
  act_demo_action_t action;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          {state_move, state_next} = {1'b1, RUN};
        end
      RUN:
        if (stop) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = act_demo_pkg::act_demo_build_action(state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // cnt_clr.pulse()
  assign cnt_clr = action.enter.RUN;
  // active.set(1) / active.set(0)
  always_ff @(posedge clk or negedge rst_n) begin : ff_active
    if (!rst_n) begin
      active <= 1'b0;
    end else begin
      unique case (1'b1)
        action.enter.RUN:  active <= 1'b1;
        action.enter.IDLE: active <= 1'b0;
        default:           ;
      endcase
    end
  end
endmodule
```

没有业务注释时，`module` 前不生成注释块。

## 8. 实现路线：为什么需要编译器前端

### 8.1 纯运行时 DSL 做不到原生写法

现有 Wishbone DSL 是运行时构造：执行 TS，构造器返回描述对象。对本方案这条路走不通，原因在 JS 语义本身：

| 写法 | 运行时执行时发生什么 | 硬件需要什么 |
|---|---|---|
| `if (c)` | `c` 是对象，JS 里恒为真，只走进 then 分支，另一个分支的代码根本不执行 | 两个分支都要生成状态 |
| `while (c)` | 恒为真，永不结束 | 一条回边 |
| `await` | 只能得到「之后继续执行」，拿不到续体（continuation），不能回退、不能分叉 | 每个等待点的完整后继图 |
| 段内的 JS 局部变量 | 只有一次执行的具体值 | 区分常量、持续驱动的组合线和寄存器 |

不写编译器的替代方案：

| 方案 | 做法 | 问题 |
|---|---|---|
| 组合子 | `If(cond, () => …)`、`While(cond, () => …)` 代替原生 `if` / `while` | 可行，与 Wishbone DSL 同风格；但放弃了原生 async/await 的可读性，`await` 只剩装饰作用 |
| 重放 | 把条件改成 `await c.read()` 这类可注入真假的调用，多次执行函数，按 `await` 调用点（调用栈 + 源码位置）识别状态 | 条件里多了一个不是状态的 `await`（§2.5）；路径数随分支指数增长；循环要靠「回到同一调用点」检测；段内 JS 变量跨次执行不一致，结果不可靠 |

### 8.2 ES / TypeScript 源码 + `@babel/parser`，自写后端

编译器从解构参数的默认值或 `.ts` 接口读取端口方向、位宽和硬件类型（§2.2），不求值，也不依赖 TypeScript 类型推导。两种声明都在解析阶段生成同一种端口模型，之后的检查、展开和发射共用。

| 阶段 | 来源 | 说明 |
|---|---|---|
| 解析 | `@babel/parser`，打开 `decorators`，`.ts` 另启用 `typescript` | 直接解析源文件，AST 位置即报错位置；注释挂在节点的 `leadingComments` 上（§7.1） |
| 检查器 | 自写 | 全部规则见 §8.3；不调用 tsc，不依赖任何类型检查 |
| 方法 → 控制流图 | 自写 | 每个 `await` 是状态，段是边上的动作，循环是回边（§3.6）；这与 JS 引擎和转译器把 `async` 降级成状态机是同一种变换，目标从 JS 换成 SV |
| 调用图、互斥与资源分析 | 自写 | §5、§5.1 |
| SV 发射 | 自写，可复用 `src/core/printer.ts` | |

编译器只读源码，不执行用户代码，所以 §8.1 的问题都不存在：`if` 的两个分支、循环回边都在 AST 上；运算符也不受 ES 运行时语义约束（§2.1）。

`FsmGroup`、`Fsm`、`Input`、`Wait`、`Wire`、`Dff`、`SvPackage`、`ALWAYS_0` / `ALWAYS_1` 等内建名通过 `import` 引入，检查器按 import 绑定识别它们，而不是按全局名，作者的同名局部变量不会被误认。import 路径见 §11。

**解析器选型（决定，均为实测）**：

| 解析器 | 装饰器 | 大小 | 结论 |
|---|---|---|---|
| Bun 内置（1.4.4） | 能解析，但不给 AST | 0 | 不可用：`Bun.Transpiler` 只有 `transform` / `transformSync` / `scan` / `scanImports`，`scan()` 只返回 import / export 名字；`Bun` 全局上也没有解析接口 |
| acorn 8.19.0 | 不支持，`@` 报 `Unexpected character '@'` | `dist/acorn.js` 247 KB | 不可用 |
| `@babel/parser` + `decorators` 插件 | 支持，class 与方法上的装饰器都在 AST 里 | `lib/index.js` 508 KB | **采用** |
| tsc compiler API | 支持 | `typescript.js` 9.1 MB | 太大 |

`Bun.Transpiler` 仍可作辅助：`scanImports` 先拿 import 路径，`transformSync` 作一次快速语法预检。

**懒加载（决定）**：照 `exceljs` 的做法（`src/plugins/wishbone-regfile/emit-excel.ts` 的 `await import("exceljs")`）。`src/cli/plugin.ts` 注册 `plugin fsm run` 时不 import 插件代码，action 里才 `await import(...)` 插件，插件内部再 `await import("@babel/parser")`。其他命令不加载解析器。实测（Bun 单文件 bundle）：动态 import 的模块被包进 `__esm` 初始化函数，不跑 fsm 时不执行；其他命令启动 40–46 ms，静态 import 时 45–47 ms；单文件 `autowire.js` 的体积不变（523,612 B 对 507,643 B），解析器代码仍打包在里面。

**为什么只解析类型语法**：先转译会删除 `interface`，使端口信息丢失、报错位置偏移；引入完整 TypeScript 编译器也无法重载硬件运算符。`a | b` 的 TypeScript 结果是 `number`，不携带硬件位宽。DSL 用自己的规则判定位宽、枚举或结构体身份及驱动关系。`ts=` 在 FSM 中只选择语法，不像 Wishbone 那样运行 TypeScript。


### 8.3 检查器

全部在编译期完成，不执行源码。每条错误带 `文件:行:列`，文案用英文（仓库约束），并指出违反的规则。

| 检查 | 规则出处 |
|---|---|
| 一个文件最多一个 `@FsmGroup` class，另可有任意个 `@FsmPort` class 和 `SvPackage` 常量；`@FsmGroup` 只含 async 方法，拒绝 `constructor`、字段、`static`、getter / setter、`extends`；`this` 只用于 `this.方法名` | §2.2、§2.6 |
| import 只来自 DSL 或另一个 fsm `.mjs` / `.ts` 源；导入名必须由对方导出；无循环 import；被例化的组必须是已登记的 `[fsm.<id>]` | §2.7 |
| 接口：构造函数只声明字段；`new C(...)` 实参个数与构造参数一致；同步方法不声明 `const` / `Dff`；作为值调用的方法体只有一句 `return` | §2.6 |
| 方法参数是带端口默认值的对象解构，或 `.ts` 的单个接口参数；内建名按 import 绑定识别 | §2.2、§8.2 |
| 参数默认值写法每行一个端口，第一个端口不和 `({` 同行 | §2.2 |
| 端口方向：`Input` 不能被动作驱动，`Output` 不能被读 | §2 |
| 运算符白名单（拼接、移位、变量下标报错）；位宽一致；字面量位宽和取值范围；`bits` 的下标为字面量且在范围内 | §2.1 |
| 标签：按所挂语句分为状态名 / 循环名 / 块名，挂在其他语句上报错；一条语句只能有一个标签；状态标签所在语句的形状；方法内唯一、合法 SV 标识符；三类名字不重名 | §3.5、§3.6 |
| 循环：每个环至少经过一个 `await`；拒绝 `for`；`while (true)` 循环体里第一个 `await` 之前不得有循环 | §3.4、§3.6 |
| 有结束与无结束：`@Fsm` 方法体只有一条 `while (true)`（之前只允许 `const` / `let` 声明和 `Instance(...)`），不得 `return`、不得 `break` 出 `while (true)`（后接陷阱状态除外）、不能走到方法末尾；`while (true)` 循环体第一个 `await` 之前没有动作 | §3.4 |
| 出错出口：`Escape` 必须 `await`，两个参数；条件是一个具名的 1 位信号或其取反（复合条件先用 `Wire` 起名），不能是常量、不能读 `let`；任务是等待、push / pop、子状态机调用或另一个 `Escape`，不带 `await`；任务的每条路径都经过状态；出错出口上不能读任务的值；`Caller` 调用不能在 `Escape` 下面；不带标签的子状态机展开两次时状态重名；`try` / `catch` / `throw` 报错并提示改写 | §3.7 |
| `@SvEnum`：必须给 `pkg`；成员是 `static` 整数、互不相同、放得进 `width`；同一 package 里 SV 成员名不重复；枚举值只能比较和 `?:`，写进枚举类型的位置必须是同一枚举的值 | §2.8 |
| `stateValues`：列全全部状态、互不相同、放得进 W 位、与 `stateEncoding` 互斥 | §6.5 |
| `await` 只出现在状态位置（`Wait`、`push`、`pop`、async 调用、`Escape`）；`Wait` 只收一个 1 位条件，必须被 `await` 或作为 `Escape` 的任务 | §2.5、§3.1 |
| 具名组合逻辑只能声明为 `const x = Wire(expr)`；参数是单个信号表达式，不接受回调，不读 `let` | §2.4 |
| `const` / `let`：`let` 只允许「声明不赋值、在带标签的调用或 `pop` 语句里赋值一次」；读在赋值之前、从不读、重新赋值都报错；`let` 的值只在来源结束的那一段可读 | §2.4 |
| 未读的 `Input`、未用的 `Wire`、从未 `pulse` 的 `Output`、从未 `set` 的 `Dff`、方法体里从未读 `.val` 的 `Dff`：报错（否则生成的 SV 在 `-Wall` 下报未使用） | §2.2、§6.5 |
| 同一段写同一目标两次、走不到的状态和动作、不经 `await` 的环、走到顶层方法末尾：报错 | §3.4、§3.6、§6.1 |
| push / pop：目标是方向一致的 channel 端；被实例占用的端不能再收发；`push` 的数据不读 `let`；`pop` 的数据必须被读；`Chan` 只写在 `@Fsm` 顶部，两端恰好各有一个主人 | §5.3、§6.2 |
| 拒绝将 `push` / `pop` 保存成 Future，拒绝 `Promise.all` | §6.3 |
| 状态机核心只读输入和各 DFF 的 `val`，不读自己的输出（组合环） | §6.5 |
| 子状态机调用：带标签；实参是对象字面量，端口连全、方向和位宽一致，被调用方的端口都用到；几个 `return` 给出同一个值、有值时每条路都 `return`；无递归；未被调用的子状态机（导出的组除外） | §5 |
| `Instance`：只写在 `@Fsm` 顶部，目标是 `@Fsm` 方法；端口连全；`Output` 只被实例驱动，不再 `pulse()`；同组内无例化环 | §5.3 |
| `Caller`：只写在 `@Fsm` 顶部，目标是子状态机；没绑定的端口只能是 `Input`；被调用方端口名不占 `req` / `rsp` / `result` / `arg_*`；调用带标签，参数键齐全、不读 `let`；无返回值时不写 `r =` | §5.4 |
| 消息：字段名唯一、不叫 `vld` / `rdy`；`push` 给齐全部字段；record 消息只读 `r.<字段>`；`pop` 出来的字段都要被读 | §6.2 |
| `@Fsm({...})` 的选项名和取值（`exportState`、`stateValues`、`stateType`、`wrap` 等）；`@FsmGroup({...})` 只认 `file`，取值是文件名字符串；`Dff` 的选项（`reset`、`external`，两者不能同时出现） | §2.2、§6.5 |
| `SvPackage(...)` 是模块顶层 `const`，参数是字面量；调用的实参个数、位宽与声明一致 | §2.3 |
| 子集：拒绝闭包捕获可变变量、内建方法与 `this.方法名`、`组.方法名`、接口方法以外的任意 JS 调用、动态属性 | §8.2 |

## 9. 相对初稿的改动

初稿原文见 git 提交 `21cb9ca` 的 `demo/state/demo.md` / `demo.ts`。

| 初稿写法 | 问题 | 本文写法 |
|---|---|---|
| `msg_valid & !skip & (msg_val == const_var)` | `const_var` 应为 `const_val`；`==` 不收（§2.1）；常量可直接写字面量 | `msg_valid & !skip & (msg_val === 0xff)` |
| `LogicStateHint("ReceivedMsg")` | 改用标签（§3.5）。hint 命名「从这一行起的状态」，标签命名「它所在的 `await` 的等待状态」；初稿放在 `await` 之后的 `ReceivedMsg` 指事件之后的状态，用标签时应写在下一个 `await` 上，或把这个等待状态改名为 `WaitMsg` | `WaitMsg: await Wait(next_cond);` |
| `LogicStateHint("StepB") do_step_b();` | 缺 `await`：子状态机调用是状态（§5） | `StepB: await this.do_step_b({...})` |
| `interface { a: Input<...> }` | `.mjs` 没有类型标注；编译器直接读端口声明的 AST | 解构参数 `{ a = Input(1), ... }`（§2.2） |
| `async function fsm_drive_signal(ports)` | 普通函数分不清顶层和子状态机，也不能用装饰器 | `@FsmGroup` class 里的 `@Fsm` 方法（§2.2、§5） |
| 顶层方法走完隐式回到入口 | 有结束和无结束不分，`return` 在顶层没有含义 | 顶层显式 `while (true)`，子状态机 `return` / 走到末尾（§3.4） |
| `a_rdy = ports.fifo_a.push(...)` | `push` 是一次握手等待，不是读取 `rdy` 或创建 Future | `await fifo_a.push(...)` |
| `MsSended` | 命名 | `MsgSent` |
| `ports.out_cond.keep(1)` | 初稿自己已否定 | DFF `set`（§6 原则 3） |
| `Wire<N> = FixedArray<Bit, N>`（demo.ts） | 值类型，与信号模型矛盾；且是 TS | §2 的信号模型 |

## 10. 开放问题

1. 计数循环：外部计数器的标准写法是否要做成内建（例如 `Counter(N)`，带 `clear` / `inc` 脉冲和 `done` 条件），还是留给用户（§3.6）。现在的写法是私有 `Dff` 加用户函数（§5.2 的 `inc7`），或写成 `@FsmPort` 接口。
2. 用户函数签名与 package 源码的一致性：现在只靠 SV 编译器报错（§2.3）。若 hdxml 将来在 RtlIndex 里记录 package 函数签名，检查器可以改为对照检查，`SvFunction` 的签名也可以省略。
3. 互斥的平铺调用之间复用私有寄存器（§5.1）：如何证明互斥（同一状态机内的顺序调用可证），以及复用后的复位语义。带缓存的 `Chan(N, { depth })`（生成一个 FIFO）也在这里。
4. 端口寄存器选项的 API（§6.4）。
5. 软件怎么拿到状态成员值或 `stateValues`（随 regfile 的 C / UVM 导出，或由本编译器单独导出头文件）（§6.5）。
6. 导出口的命名（`state_set_o` / `state_next_o` / `state_val_o`）与仓库 connect、regfile 端口命名惯例对齐；接 regfile 时再定。
7. 用 Synopsys DC / Cadence Genus 实测 §2.3 / §3.2 / §3.6 / §3.6.1 / §3.7 / §3.7.1 / §3.7.2 / §4 / §5 / §6.1 / §6.5 / §7.1 的 SV（含 `action` struct 与直接导出的 `state_val_o`）能被识别为状态机，以及 VCS FSM 覆盖率能否提取（本机暂无这些工具）。
8. 一个 `.mjs` 里是否允许多个 `@FsmGroup` class（§2.2 目前一个文件一个组；跨文件调用已由 §2.7 解决）。
9. 出错放弃在途 `push` / `pop` 时，是否需要可选的「等握手完成再离开」模式，以满足不允许中途撤 `vld` / `rdy` 的协议（§3.7）。
10. 同步硬复位：是否提供 `SyncReset()` 端口，语义为下一拍回到入口状态、不执行任何动作、所有模块内 `Dff` 回到复位值、实例经 `srst` 一起复位。生成形式是次态块外层的 `if (force_reset) state_next = <入口>; else unique case …`。软复位用 §3.7.1 的写法即可，目前没有硬复位需求，暂不加。
11. 子集放宽：`switch` 是否等同多路分支（§11 的 MVP 不支持）。
12. `Caller` 的扩展（§5.4）：并发调用与跨进程共用需要的仲裁器（`Arbiter`）；把 `reg` 当参数传给子状态机，或转发成 `PushPort` / `PopPort` 让模块外调用；参数在第一段就用到时省掉 `LOAD` 一拍。

## 11. 实现计划

**工具链接入（决定）**：

| 项 | 决定 |
|---|---|
| 命令 | `plugin fsm run`，与 `plugin wishbone run` 同为类型 A 插件；`--force` 全部重写，缺省增量写（[cli.md](../cli.md)） |
| 编译失败 | 写入前先编译全部 `[fsm.<id>]`，包括 `--only` 未选中的源。未读输入、未使用的组合线等都是错误，退出码为 1，明确提示未写入 RTL。原有 `.sv` 可能已过期；修复后重新生成，再运行分析或仿真。`--force` 不绕过检查。 |
| 输出 | `plugins_dir/fsm/<class 名>.sv`（一个 `@FsmGroup` 一个文件），没有共用的模板文件；按 [workspace/toml.md](../workspace/toml.md) 只写 `plugins_dir/<plugin-id>/`。这些文件是分析输入叶子，进分析 filelist |
| DSL 入口 | `[fsm.<id>]` 必选 `mjs = "path.mjs"` 或 `ts = "path.ts"` 之一，路径相对工作区。可选 `dir = "<相对工作区的目录>"`（只改这个源的输出目录，缺省 `[plugins.fsm] dir`）与 `split = true`：每个模块（连同它的 `<模块名>_pkg` 和 `_wrap`）写成 `<模块名>.sv`，文件头和组注释每个文件一份，组自己的 `@SvEnum` / `@SvStruct` package 仍写在 `<file>.sv`（没有时不生成）；缺省一个组一个文件。所有输出文件名在工作区内不区分大小写唯一；两个源定义同名 class 报错 |
| import 路径 | `.mjs` 和 `.ts` 都从 `.autowire/dsl/fsm/dsl.ts` 导入内建名和端口类型。`init` 写出这份头文件，`plugin fsm run` 每次刷新；不要手改 |
| 解析器 | `@babel/parser` 写死版本，懒加载（§8.2） |
| 生成物登记 | 输出目录加进 `AGENTS.md` 的「Generated and MUST NOT be hand-edited」清单 |
| 文档与帮助 | `help/fsm.txt`，在 `help status` 登记；`demo/state/` 是能跑的示例（`counter_ctl.mjs` = §7.1，`loop_ctl.mjs` = §3.6 / §3.6.1，`escape_ctl.mjs` = §3.7 / §3.7.1 / §3.7.2，`cmd_ctl.mjs` = §2.8，`reg_ctl.mjs` = §6.5，`phy_ctl.mjs` = §6.5 选项，`dump_check.mjs` = §5.2，`dump_svc.mjs` = §5.3，`reg_mgr.mjs` = §5.4，`cfg_load.mjs` = §2.6），`test/fsm.test.ts` 检查它与本文的 SV 一致 |

**MVP 的 ES 子集（决定）**：不支持 `switch`；变量只允许 §2.4 列出的 `const` / `let` 用法；其余语法一律编译期报错，带 `文件:行:列`。以后放宽见 §10。

**阶段**：

```mermaid
flowchart LR
  P0["P0 骨架（已落地）<br/>解析、检查器（class / 参数 / 标签 / Wire / const-let）<br/>CFG：Wait / if / while / break / continue<br/>次态块 + enum + pulse / Dff + 文件头"] --> P1["P1 交互（已落地）<br/>push / pop 状态、多字段消息、Chan、Instance、Caller<br/>子状态机平铺展开、@FsmPort 接口、跨文件 import<br/>SvPackage、bits、?:"]
  P1 --> P2["P2 异常与观测（已落地）<br/>Escape<br/>exportState / stateValues"]
  P2 --> P3["P3 优化<br/>寄存器复用、带缓存的 Chan<br/>§10 推迟项"]
```

**验收（每个阶段相同）**：

- 本文对应章节的 DSL 示例作为测试输入，生成的 SV 与本文的 SV 比对；不一致时改生成器或同步改本文（文档规范）。
- 生成的 SV 过 Verilator `--lint-only -Wall -Wno-DECLFILENAME`，没有 verilator 时跳过。
- 从 P0 起每个示例补一个 Verilator 行为仿真，检查关键路径的拍数（例如 §3.3 的连续等待）。
- `bun run lint` 干净；`test/lang-guard.test.ts` 对 CJK 的约束只管 TypeScript，生成器写出的 SV 注释用英文，作者的业务注释原样搬运（§7.1）。
