# Pi 架构分析：可扩展 harness 路线

> 2026-12-15 整理。源码：`C:/andy/codebase/octop-familiy/pi`（earendil-works/pi，8241 文件 / 103MB，源码包无 `.git` 历史）。
>
> 分析范围：完整读了 `README.md`、`packages/coding-agent/docs/how-pi-works.md`、`session-format.md`、`extensions.md` 头部、`security.md` 头部、`agent-loop.ts` 前 310 行、`pi-ai/providers.ts` 头部、`bash.ts` / `compaction.ts` 头部；其余按目录结构与源码符号定位。**结论关于设计边界，非逐行审计。**
>
> 用途：与 `freehand-architecture-analysis.md`（极简派）和 `production-agent-blueprint.md`（重 harness 派）构成三种路线的对照。

---

## 0. 一句话结论

**Pi 走的是第三条路：内核极简，但把所有"重"能力做成可插拔的 TypeScript 扩展。**

FreeHand 说"harness 别替模型做决定，所以砍掉功能"；Octop 说"生产级要有 34 个中间件，内置进去"；Pi 说"核心只保留最小闭环，**你想要 plan mode / sub-agents / 权限门 / checkpoint？写个扩展、或装个包，别污染内核**"。

README 原文：**"Pi ships with powerful defaults but skips features like sub-agents and plan mode. Ask Pi to build what you want, or install a package that does it your way."**

它是**目前三份样本里工程化最完整的**：12 包 monorepo、供应链加固、双平台原生构建、会话树、durable runtime、evals、独立 MCP 客户端——但内核仍是"单 loop + 一个 AgentMessage 抽象"。

---

## 1. 技术栈总览

| 维度 | 选择 |
|---|---|
| 语言 | TypeScript 7.0.2（Node >=22.19），ESM monorepo（npm workspaces） |
| 构建 | esbuild 0.28.2 + tsc；`npm run build` 按依赖顺序逐个包构建 |
| 检查 | Biome 2.3.5（格式化/lint）+ `tsc --noEmit` + 自研 entry-graph / pinned-deps / runtime-deps 检查 |
| 测试 | Vitest + `vitest.base.ts`；`test.sh` 跳过无 API key 的 LLM 测试 |
| 终端 UI | `pi-tui` 自研库，**差分渲染**（diff-based rendering），有原生模块（darwin/linux/win32） |
| 工具参数 | TypeBox（JSON Schema 编译成闭包，不依赖 eval） |
| Schema | `pi-schema`：drafts 2020-12 / 7 编译成普通闭包，**明确不用 eval** |
| 扩展加载 | jiti（TS 运行时加载），支持热重载 `/reload` |
| 分发 | npm 包 + pi.dev 安装器（pin 传递依赖）+ Nix（离线构建）+ 独立二进制 |
| 许可 | MIT |

**关键取舍**：全 TypeScript 意味着前端/后端/扩展/SDK 用同一套类型系统；但 Node 22+ 的门槛和 monorepo 构建链比 FreeHand 的"标准库 + 零构建"重得多。

---

## 2. 十二包分层与依赖关系

README 只列了 7 个包，实际有 12 个。按依赖方向分层：

| 层 | 包 | 文件数 | 内部依赖 |
|---|---|---|---|
| 底座 | `pi-schema` | 63 | 无 |
| 底座 | `pi-telemetry` | 16 | 无 |
| 底座 | `pi-tui` | 108 | 无 |
| 底座 | `pi-evals` | 35 | 无 |
| 底座 | `pi-codemode` | 32 | 无 |
| 能力 | `pi-ai` | 507 | schema, telemetry |
| 能力 | `pi-mcp` | 54 | schema |
| 能力 | `chord` | 1078 | schema, telemetry |
| 能力 | `pi-durable` | 318 | chord, ai, codemode, images, schema, telemetry |
| 能力 | `pi-env` | 33 | chord, durable |
| 运行时 | `pi-agent-core` | 17 | ai, schema |
| 应用 | `pi-coding-agent` | 776 | agent, ai, codemode, mcp, schema, tui |

**依赖设计的两个要点**：

1. **`pi-agent-core` 只有 17 个文件**——真正的 agent runtime 极小；它只依赖 `pi-ai` 和 `pi-schema`，完全不依赖 CLI/TUI/durable。
2. **`chord`（1078 文件）是隐藏的大块头**——README 描述为"cross-process object runtime"：contracts / documents / store / links / hot-reload plugins / HTTP / workers / web & terminal clients。这是 pi 生态的分布式底座，但**不是核心 coding agent 所必需的**。你若只做单人 agent，可以完全忽略它。

---

## 3. Agent 内核：回调钩子 + 双层循环

### 3.1 核心抽象

`pi-agent-core` 只有 6 个文件：`agent-loop.ts`(952)、`agent.ts`(623)、`types.ts`(551)、`proxy.ts`(398)、`stream-fn.ts`(20)、`index.ts`(5)。

**关键设计**：`AgentMessage` 贯穿全程，只在调用 LLM 的边界才转换成 provider 的 `Message[]`（文件头注释原话：*"Transforms to Message[] only at the LLM call boundary"*）。这跟 FreeHand 的"原生 transcript 格式"是同一个思路的两种实现——让内部数据模型不被 provider 绑架。

### 3.2 双层循环（`agent-loop.ts:172 runLoop`）

```
outer loop（follow-up）:
    用户消息 → inner loop
inner loop（tool calls + steering）:
    prepareNextTurn → prepareRequest → streamAssistantResponse
    → executeToolCalls → finishTurn → 判定 end/continue
```

**五个扩展钩子**（都在 `AgentLoopConfig` 里，是回调不是中间件类）：

| 钩子 | 时机 | 用途 |
|---|---|---|
| `getSteeringMessages()` | 每轮开始 / compaction 期间 | 用户在 agent 等待时插入的"转向"消息 |
| `prepareNextTurn(lastCompletedTurn)` | 下一轮前 | 换模型、改思考级别、**注入 compaction 快照** |
| `prepareRequest({context, model, thinkingLevel})` | LLM 请求前 | 改上下文、改模型；可替换整个请求 |
| `finishTurn(lastCompletedTurn)` | 一轮结束后 | 返回 `{action: "end" | "continue"}`，决定继续还是停 |
| `convertToLlm` | LLM 边界 | AgentMessage → provider 原生消息 |

**这比 Octop 的 34 个中间件轻，比 FreeHand 的"零钩子"重**——一个恰到好处的折中：内核固定，策略注入。

### 3.3 三个值得抄的工程细节

- **steering vs follow-up 分离**（`how-pi-works.md:13`）：steering 在当前 assistant turn 之后进入，follow-up 在 agent 完成待办工作之后进入，abort 会把排队消息退回编辑器。这是"用户中途插话"的正确语义，很多 agent 做不对。
- **truncated tool call 防护**（`agent-loop.ts:273-279`）：如果 `stopReason === "length"`，说明输出被 token 上限截断，**所有 tool call 的参数都可能是不完整的**——pi 直接让这些调用全部失败，而不是执行可能被搞坏的命令。
- **durable 暂停点**：`prepareNextTurn` / `finishTurn` 都是 async 且支持 `signal`，`pi-durable` 就是靠这些点实现跨进程/跨重启的"可恢复执行"。

---

## 4. 会话模型：树结构 JSONL（最独特的设计）

`how-pi-works.md:3-5` 原文：**"Messages and events in a session form a tree. Each path through that tree is a branch. The branch ending at the current entry is the active branch."**

### 4.1 数据结构

- 每个 session 是一个 `.jsonl` 文件：`~/.pi/agent/sessions/--<path>--/<timestamp>_<id>.jsonl`
- 每个 entry 有 `id`（8 位 hex）+ `parentId`，构成树；`currentId` 指向 active branch 末端
- **从历史条目继续对话 = 在原文件里新建一个分支**，不复制文件；`/fork` / `/clone` 才复制
- 系统提示词也作为 `system` entry 存进树里，带 `sections`（按名 patch，`null` 表示删除）和 `toolsAdded`/`toolsRemoved`——顺序重放即得到当前 prompt 与工具集，**没有单独的状态快照文件**
- 版本演进：v1 线性 → v2 树 → v3 统一 hook 为 custom role；加载时自动迁移

### 4.2 为什么这个设计强

对比 FreeHand 的线性 transcript + checkpoint：

| 场景 | 线性 + checkpoint | pi 的会话树 |
|---|---|---|
| 改写历史第 3 轮 | 截断 + 新建 checkpoint 文件 | 直接挂新分支，原分支完整保留 |
| 对比两种改法 | 两份会话文件 | 同一棵树两条分支，可并排看 |
| compaction | 覆盖旧 transcript | 插入 summary entry，**原始条目仍在树里** |
| 恢复 | checkout 某个 checkpoint | `currentId` 指回任意 entry |

这是 Git 式思维用在会话上——**代价是 session manager 实现复杂，收益是"历史永不丢失"**。对个人 coding agent 来说，这是比 checkpoint 更优雅的"可恢复 + 可分支"方案，值得重点研究。

---

## 5. 扩展系统：把"重"能力移出内核

这是 pi 的核心哲学，也是它和 FreeHand 最大的区别。

### 5.1 扩展能做什么（`extensions.md`）

扩展是加载进 Pi 进程的 TypeScript 模块，可：

- 订阅**全生命周期事件**：session_start / agent_start / turn_start / tool_call / tool_result / message_update / session_end 等
- **拦截并修改**工具调用（`{block: true, reason}`）→ 这就是权限门的实现方式
- 注册自定义工具（`pi.registerTool()`）、命令（`/mycommand`）、 providers、MCP servers、虚拟模型
- 注入上下文、自定义 compaction、自定义渲染、自定义 TUI 组件
- 用 `pi.appendEntry()` 存跨重启状态

官方列的使用场景几乎就是 blueprint 里那些"重 harness 模块"：**权限门、Git checkpoint、路径保护、自定义压缩、对话摘要、todo list、外部集成**——全部不进内核。

### 5.2 关键实现文件

| 文件 | 行数 | 职责 |
|---|---|---|
| `extensions/types.ts` | 2364 | ExtensionAPI / ExtensionContext / 全部事件类型定义 |
| `extensions/runner.ts` | 1578 | 事件分发、handler 组合、拦截结果合并 |
| `extensions/loader.ts` | 936 | jiti 加载、热重载、虚拟模块、依赖解析 |
| `extensions/jiti-loader.ts` | — | TS 直接加载（无需预编译） |

**代价**：扩展和 Pi 进程同权限，文档明说*"It can inspect prompts, tool calls, files, credentials, and session history, so load extensions only from sources you trust"*——这是"灵活"的安全代价，和 FreeHand 的"只在信任文件夹加载 AGENTS.md"是同类问题。

### 5.3 其他可插拔资源

- **Skills**：按需加载的完整指令 + 配套文件（描述常驻、正文按需）
- **Prompt templates**：展开编辑器输入
- **Themes**：终端配色
- **Pi packages**：把上述打包，通过 npm 或 git 分发

→ 这套就是"内核极简 + 生态补位"的完整形态。你要 plan mode？装包或让 agent 写扩展；你不要权限门？默认就没有。

---

## 6. 工具集与安全模型

### 6.1 内置工具（9 个，coding-agent）

`bash` / `read` / `write` / `edit` / `find` / `grep` / `ls` + 辅助模块（`edit-diff` / `file-mutation-queue` / `output-accumulator` / `truncate` / `path-utils`）。

- 比 FreeHand 的"1 个 bash"多，但比 Octop 的 20+ 工具少
- `bash.ts` 507 行：spawn + 进程树 kill + 输出截断（structured output 上限 1MB）+ 可选 timeout（**默认无超时**，模型自定）
- 文件写入有 mutation queue 串行化，避免并发写冲突
- `pi-codemode`：沙箱化 JS 执行环境，唯一能力是调用注入的工具——这是"让模型写脚本编排工具"的尝试，比给模型一堆工具更省 token

### 6.2 安全：明确不做内置权限系统

README 原文：**"Pi does not include a built-in permission system for restricting filesystem, process, network, or credential access."**

`security.md` 说得很直白：模型生成的命令和代码视为不可信，但**每次工具调用前不征求批准**；安全来自"限制它能接触的文件/凭据/网络"，给出三种容器化模式：

1. **Gondolin 扩展**：pi 和凭据在宿主机，内置工具和 `!` 命令进本地 Linux 微 VM
2. **Plain Docker**：整个 pi 进容器
3. **OpenShell**：整个 pi 进策略控制的沙箱

项目信任（project trust）只控制"是否加载项目里的扩展/设置/skills"，**不是权限边界**——这点它比很多项目诚实。

---

## 7. 接入模式（五种，共用一套内核）

`how-pi-works.md:33-39`：**"All interfaces use the same agent and session mechanisms."**

| 模式 | 用途 |
|---|---|
| interactive | 差分渲染 TUI，终端主体验 |
| print | 跑一次 prompt，输出最终答复（脚本化） |
| JSON | agent 事件输出为 JSONL（程序消费） |
| RPC | stdin JSONL 命令 / stdout 响应与事件（编辑器/外部客户端） |
| SDK | 进程内 TypeScript API 创建/控制会话 |

外加 `pi-durable`（跨进程/重启的持久化执行）和 `pi-chat`（Slack/chat 自动化，独立 repo）。apps/ 下还有 p2/p4 及 mac/windows 原生壳。

---

## 8. 三派路线对照（Pi / FreeHand / Octop）

| 维度 | FreeHand | **Pi** | Octop |
|---|---|---|---|
| 核心主张 | 把决策全交回模型 | **内核极简，能力靠扩展** | 生产级能力全内置 |
| 内核语言 | Python 标准库 | TypeScript | Python + deepagents |
| 内核规模 | 1 loop + 1 bash + 200 词 prompt | 1 loop + 9 工具 + 5 回调钩子 | 34 中间件 + 多子系统 |
| 工具数 | 1 | 9 | 20+ |
| 上下文 | 模型自编辑 transcript | 会话树 + compaction entry | 中间件 + compaction.py |
| 历史模型 | 线性 transcript | **树（分支）JSONL** | checkpoint + SQLite |
| 扩展机制 | 无（刻意不加） | **全事件 TS 扩展 / skills / packages** | skill 系统 + ACP |
| 权限 | 无，靠容器 | 无，靠容器 + 扩展可做权限门 | 完整权限/HITL/PII |
| 接入 | CLI/Web/Desktop/ACP | 5 种模式 + SDK + durable | CLI/Web/ACP + IM gateway |
| 工程化 | 中（本地服务、calltrace） | **高（12 包、供应链加固、evals、Nix）** | 高 |
| 适合 | frontier 模型、单人、极简 | **想要可控可扩展、单人到小团队** | 企业/多人/合规 |

---

## 9. 对你的借鉴清单

### 🟢 强烈建议抄

| 借鉴点 | 源码位置 | 价值 |
|---|---|---|
| **会话树（id/parentId）代替线性 transcript** | `docs/session-format.md` / `how-pi-works.md` | 比 checkpoint 更优雅的"可恢复 + 可分支"；历史永不丢失，compaction 不毁原文 |
| **`AgentMessage` 全程 + LLM 边界转换** | `agent-loop.ts:1-4` | 内部模型不被 provider 绑架；接 DeepSeek/Qwen 只写一个 adapter |
| **回调钩子而非中间件栈** | `agent-loop.ts` 的 `AgentLoopConfig` | 5 个钩子就够覆盖 compaction/换模型/steering/终止决策，比 34 中间件轻得多 |
| **truncated tool call 全失败** | `agent-loop.ts:273-279` | 防止执行被 token 上限截断的坏命令——一行判断避免一类事故 |
| **steering / follow-up 语义分离** | `how-pi-works.md:13` | 用户中途插话的正确处理，很多 agent 做不对 |
| **TypeBox / 无 eval 的 schema 校验** | `pi-schema` | 工具参数校验安全且零 eval 风险 |

### 🟡 按需抄

- **扩展系统**：如果你要 plan mode / sub-agents / 权限门，照 pi 的做法做成扩展，别塞进内核。但 jiti 热加载 + 同源权限的复杂度不低——单人项目先用配置文件 + 少量内置钩子即可。
- **`pi-codemode`**（模型写 JS 编排工具）：省 token 的新思路，但生态不成熟，可以观察。
- **`pi-durable` / `chord`**：要跨进程/远程执行才需要，个人本地 agent 先跳过。
- **五模式接入（print/JSON/RPC/SDK）**：RPC + SDK 对"让 IDE 调你的 agent"很有价值，优先级高于 Web UI。

### 🔴 别抄

- 12 包 monorepo + 供应链加固（lockfile 门禁、生命周期脚本白名单、Nix 离线构建）——这是发布级开源项目的成本，个人工具一份 `package.json` 足够。
- `chord`（1078 文件）——分布式 object runtime，和 coding agent 核心无关。
- 全量生命周期事件 + 自定义 TUI 组件——扩展很强大，但空转到 2364 行类型定义才覆盖完，个人 agent 用不到。
- 原生模块三平台构建（tui native for darwin/linux/win32）——先用纯 TS TUI。

---

## 10. 一个针对你决策的关键判断

你之前定的是"**用 DeepSeek 跑 FreeHand，出问题再补**"。pi 给了一个更稳的演进路径：

1. **起步**：照 FreeHand 的极简 loop（1 bash + 模型自管上下文 + meter）跑 DeepSeek
2. **第一次补**：不要内置一堆模块，而是先加 pi 式的 **5 个回调钩子**（尤其 `prepareNextTurn` 和 `finishTurn`）——这样 compaction、换模型、终止决策都有注入点，改策略不动内核
3. **第二次补**：把线性 transcript 升级成**会话树**——这是比 checkpoint 更值的一次性投资，越晚改成本越高
4. **按需**：plan mode / sub-agents / 权限门做成配置或扩展，别默认开

⚠️ 关于模型档位：pi 和 FreeHand 一样明确不内置 plan mode，但 pi 内置了 9 工具 + compaction + 会话树——这恰恰是 FreeHand 论文里说的"低档模型需要的拐杖"。**你用 DeepSeek 时，pi 的"中间态"可能比 FreeHand 的纯极简更合适**——但不需要 pi 的 12 包和扩展系统。

---

## 11. 原始资料索引

- 本地源码：`C:/andy/codebase/octop-familiy/pi/`
- 关键文件：`packages/agent/src/agent-loop.ts`（内核）、`packages/coding-agent/docs/how-pi-works.md`（官方架构）、`session-format.md`（会话树）、`extensions.md`（扩展机制）、`security.md`（安全模型）、`packages/coding-agent/src/core/tools/`（9 工具）、`packages/coding-agent/src/core/extensions/`（扩展系统）
- 配套文档：`production-agent-blueprint.md`（重 harness）、`freehand-architecture-analysis.md`（极简 harness）
