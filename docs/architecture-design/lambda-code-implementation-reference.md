# lambda-code · 实现参考手册（第二轮代码级精读）

> 2026-12-15 整理。这是 `lambda-code/docs/01-repo-survey.md`（第一轮概览）的**深度补充**。
> 第一轮回答"各仓设计了什么"，本轮回答"具体怎么实现、抄哪个函数、注意哪行"。
>
> 读法：先读 §1 的四个关键修正（第一轮判断哪里不够深），再按 §2–§6 的模块看接口契约。
> 每条都标了**来源文件:行号**，方便回查。本文不含 lambda-code 代码，只做实现前的共同底座。
>
> 范围：8 个目录全部精读（Octop / octop-harness / octop-gateway / octop-memory / octop-browser / FreeHand / pi / .workbuddy）。

---

## 0. 本轮精读的核心结论

三条路线在"实现层"其实收敛到同一组部件，差别只是**放在内核还是外壳**：

```
loop 内核（必写）
  ├─ 消息模型：内部统一表示 + LLM 边界转换
  ├─ 工具执行：参数校验 → before → 执行 → after → 结果回填
  ├─ 终止判定：无工具调用 / stop reason / 预算耗尽
  └─ 恢复：崩溃点、截断点、被拒点的兜底
扩展面（决定路线）
  ├─ 轻：无扩展，改代码（FreeHand）
  ├─ 中：回调钩子，进程内（pi）
  └─ 重：中间件链 + 插件 + 多后端（Octop/harness）
持久化（决定可恢复性）
  ├─ 单文件 transcript（FreeHand）
  ├─ JSONL 树 parent_id（pi）      ← 最值得抄
  └─ SQLite 控制面 + 检查点表（Octop）
治理（决定安全边界）
  ├─ 无权限 + 容器边界（FreeHand / pi）
  └─ 权限表 + HITL + 沙箱（Octop）
```

**对你最关键的一句**：内核该抄 FreeHand（175 行的恢复密度）和 pi（钩子契约），持久化抄 pi 的树，治理按你已定的 P0 顺序补，**别碰 harness 的 LangChain 绑定**。

---

## 1. 四个关键修正（第一轮 → 第二轮）

### 1.1 FreeHand `run_turn()`：不是"有兜底"，是 7 类恢复集中在一个 while

来源：`FreeHand/src/freehand/runtime/agent.py:1705-1879`（精确 175 行）

第一轮只知道"有恢复逻辑"。逐行读后发现它是**按错误类型分派的恢复状态机**，每类都有明确的"继续/终止"决策：

| # | 触发条件 | 动作 | 行号 |
|---|---|---|---|
| 1 | `max_turns` / `max_cost_usd` 达限 | 直接 `return` 停止 | 1716-1719 |
| 2 | 编辑过的 transcript 被 API 拒 | 回滚到 `transcript.last_good.json` + 追加说明 note + `continue` | 1753-1763 |
| 3 | 上下文溢出（`_compaction.overflow`） | 强制 compact 一次，`overflow_compacted` 防死循环 | 1746-1749 |
| 4 | tool call 未配对（400 + UNPAIRED） | `repair_tool_pairs()` 后重试 | 1764-1765 |
| 5 | 图片被拒（400/422 或 200+image error） | `strip_images()` 剥掉所有图片 + 提示模型先用 bash 看 | 1766-1781 |
| 6 | 加密 reasoning 被拒（换模型后） | `strip_reasoning()` + note | 1782-1790 |
| 7 | 空回复（连续 3 次无文本无工具） | 不污染上下文，计数重试，第 3 次报错 | 1817-1832 |

**两个必须抄的细节**：

1. **`last_good` 的写入时机**（`agent.py:1002-1011`）：只有 API **接受过**的 transcript 才能成为 `last_good`——"An edited transcript becomes 'last good' only once the API has accepted it; a crashed turn never does." 模型手动编辑但没被接受的版本，绝不能进恢复点。
2. **`sync()` 用 hash 区分两个写者**（`agent.py:1056-1066`）：`meta.json` 里的 `transcript_sha` 是进程写的标记；如果磁盘上的 transcript hash ≠ meta 里的 hash，说明是**人手动改的**（当作 transcript edit），而不是别的进程写的。这个双 hash 技巧解决了多写者冲突，很轻。

### 1.2 pi 钩子：契约比清单重要

来源：`pi/packages/agent/src/types.ts:193`（`AgentLoopConfig`）+ `agent-loop.ts:708-779`（`prepareToolCall`）

第一轮列了钩子名。逐行读发现**每个钩子都有硬契约**，写在注释里：

> "Contract: must not throw or reject. Return a safe fallback value instead. Throwing interrupts the low-level agent loop without producing a normal event sequence."

- `convertToLlm` / `transformContext` / `getApiKey` / `getSteeringMessages` / `getFollowUpMessages`：**禁止 throw**，无结果就返回 `[]` / `undefined`。
- `beforeToolCall(context, signal)` → `{block?: true, reason?: string, terminate?: boolean}`。block 时循环发一个 error tool result 而不是抛异常（`agent-loop.ts:754-764`）。
- `afterToolCall` → 可覆盖 `content / details / isError / usage / terminate`，**无深合并**，未给的字段保留原值（`types.ts` 注释）。
- **工具调工具也走同一套 hook**（`runToolCall()`，`agent-loop.ts:814-822`）——所以权限检查不会被嵌套工具绕过。这是审批机制正确性的关键，第一轮完全没注意到。
- `toolExecution: "sequential" | "parallel"`；parallel 是"先顺序预检（含 before hook），再并发执行，最后按 assistant 源顺序发结果消息"（`agent-loop.ts:592-660`）——避免并发导致结果乱序进上下文。

### 1.3 harness 中间件：只能抄思想，代码深度绑定 LangChain

来源：`octop-harness/src/octop_harness/middleware/*.py`

第一轮说"34 个中间件是扩展面"。逐行读 `model_retry.py`（继承 `langchain.agents.middleware.ModelRetryMiddleware`）、`context_usage.py`（用 `ContextVar`、`ModelRequest`、`ModelResponse`、`langgraph.config.get_config()`）后确认：

**这些代码不可直接移植**——类型、基类、ContextVar 全是 LangChain/LangGraph 私有概念，抄过来等于绑死框架。

可抄的只有**形状**：
- `context_usage` 的"从最终出向请求捕获真实 token 数"——用 ContextVar 跨中间件层级传递 holder，让外层能看到内层最终请求（`context_usage.py:28-44`）。思想：**估算一次 + 从真实请求校准一次**。
- `model_retry` 的 provenance 标记：失败回复打 `response_metadata["octop_runtime_error"]=True`，区分"模型说的"和"harness 造的"（`model_retry.py:17-19`）。这条思想是通用的——**任何 harness 合成的回复都要打标，别伪装成模型输出**。

### 1.4 octop-memory：反稀释 + append-only 弃用

来源：`octop-memory/src/octop_memory/types.py:151-228`

第一轮知道 L0→L3 分层。逐行读 dataclass 后发现两条可直接抄的硬规则：

- **反稀释规则（D25）**：`importance == "high"` 时，`assertion` **必须等于** `verbatim_quote`，抽取器禁止转述（`types.py:160-165`）。低重要性也要保留"不/先/暂/not/won't"等否定限定词。`id` 和 `target_entity_id` 由 worker 分配而非 LLM——防止幻觉出实体引用。
- **append-only + deprecation**：事实更新时**新建** atom，旧的 `superseded_by` 指向新的并设 `deprecated_at`；召回默认过滤已弃用的（`types.py:209-212`）。审计链永远不断。

---

## 2. 内核参考：loop 该长什么样

### 2.1 内部消息模型 + 边界转换（抄 pi）

- 内部用统一的 `AgentMessage`（pi 里是 extensible union，含 `custom` / `notification` 等 UI 专用品种）
- **只在调 LLM 时**转成 provider 的 `Message[]`（`agent-loop.ts:1-4` 文件头注释）
- `convertToLlm` 负责过滤 UI 专用消息、把 custom 转成 user——这样换 provider 不动内核

**lambda-code 落地形态**（待拍板）：Python 内部用 dataclass/TypedDict，provider adapter 里转 OpenAI-compatible messages。DeepSeek/Qwen 都是 Chat 格式，一套 adapter 就够。

### 2.2 工具执行管道（抄 pi 的形状 + FreeHand 的 bash 细节）

```
参数校验（JSON Schema，不用 eval）
  → before_hook（可 block / terminate）
  → 执行（signal 可取消；start_new_session 进程组）
  → after_hook（可改 result / isError / terminate）
  → 结果回填为 tool_result 消息
  → 每轮都持久化
```

**bash 工具的完整契约**（`FreeHand/agent.py:1502-1582`，值得逐条照抄）：

| 机制 | 实现 |
|---|---|
| undo gate | `while gate and not gate.wait(0.2)`——快照没建好前不跑任何命令 |
| timeout | 模型自定 `timeout_s`，校验 1–86400 秒，默认 120；超限直接返回错误不执行 |
| cwd | 配置 `workdir`，不存在就 mkdir |
| 环境 | `filter_env()` 按策略过滤，**不裸传 os.environ** |
| pre/post hook | `pre_bash_hook` 可拦；`post_bash_hook` 记指标；post 里的异常吞掉 |
| 进程组 | `start_new_session=True` + `os.killpg()` 杀整组（防孤儿子进程） |
| 取消 | 取消时 killpg，且**输出不展示给模型**（`_check_cancel()` 抛 Cancelled） |
| 输出落盘 | 全量写 `log/outputs/t{turn}_c{k}.txt`；>4MB 时取头 2MB + 尾 2MB |
| 给模型的 | `truncate_middle(text, tool_output_max_chars=40000, path)` + `[exit N, Xs]` 尾注 |

### 2.3 终止判定（三派一致）

- 模型回复无 tool call → 正常结束（FreeHand `run_turn` 1878-1879 / pi loop 的自然退出）
- 被截断（`stopReason=="incomplete"` 或 `"length"`）→ **不算模型决定停止**，继续下一轮
- 预算耗尽（turn / cost）→ 明确返回停止原因，不伪造回答

**pi 的额外保护**：`stopReason === "length"` 时所有工具调用**全部 fail 且不执行**（`agent-loop.ts:273-279, 488-513`），因为流式 salvage parser 可能让被截断的参数"看起来合法"——这是极重要的一条，否则会执行半截命令。

---

## 3. 持久化参考：JSONL 树（抄 pi）

来源：`pi/packages/coding-agent/docs/session-format.md` + `how-pi-works.md`

### 3.1 数据契约

```
每条 entry: {type, id, parentId, timestamp, ...}
SessionHeader: {type:"session", version:3, id, timestamp, cwd, parentSession?}
currentId → active branch 末端
```

- 从历史继续 = 同文件新建分支（不改旧 entry）
- `/fork` / `/clone` 才复制文件
- compaction = 插入一条 summary entry，**原 entry 全留**
- 系统提示词也进树：`system` entry 带 `sections`（按名 patch，`null` 删）+ `toolsAdded`/`toolsRemoved`——顺序重放得到当前 prompt/tools，**没有单独状态快照**
- 版本演进 v1 线性 → v2 树 → v3 统一 hook role；加载时自动迁移

### 3.2 为什么它同时解决三个 P0

| 蓝图的 P0 | pi 树的解法 |
|---|---|
| P0-1 Checkpoint（可恢复） | `currentId` 指向任意历史 entry 即恢复 |
| 分支对比 / 改写历史 | 挂新分支，原分支完整 |
| compaction 不毁证据 | summary 是新增 entry，原文都在 |

**这是你越晚改越贵的一块**——建议第一轮就把消息存储设计成 append-only + parent 指针，哪怕先用单文件 JSONL。

---

## 4. 扩展面参考：回调钩子（抄 pi，不抄 npm 包）

### 4.1 建议的最小钩子集（Python 函数，进程内）

按优先级排，**先实现前 6 个**：

| 钩子 | 时机 | lambda-code 用途 |
|---|---|---|
| `prepare_request(ctx)` | 每次 LLM 调用前 | 换模型、注入上下文、改 thinking level |
| `transform_context(messages)` | convertToLlm 前 | 裁剪/压缩，预算控制 |
| `before_tool(ctx)` | 参数校验后、执行前 | **审批门**（返回 block/reason/terminate） |
| `after_tool(ctx)` | 执行后、回填前 | 改结果、记 usage、terminate |
| `finish_turn(ctx)` | turn 结束 | 返回 continue/end |
| `prepare_next_turn(ctx)` | 下一轮前 | compaction 快照注入 |
| `get_steering()` / `get_followup()` | 轮间 | 用户中途插话 / 排队追问 |
| `get_api_key(provider)` | 每次请求 | OAuth 短时 token 刷新 |

**硬规则**（抄 pi 的契约）：所有钩子**不许抛异常**，出错返回安全兜底；`before_tool` 的 block 要生成 error tool result 回填，不能让循环崩掉。

### 4.2 工具集建议（7 个）

`bash / read / write / edit / find / grep / ls`，其中：

- `edit` 学 pi 的 diff 式（old_string → new_string），别整文件重写
- 写操作串行化（`file-mutation-queue` 思想），避免并发写冲突
- `bash` 完全照 §2.2 的契约

### 4.3 明确不做

- npm 式包分发、TS 扩展热加载、skills/themes 生态（pi 的 2364 行 types.ts 是代价）
- 34 个中间件链（harness）
- plan mode / sub-agent 工具（FreeHand 和 pi 都刻意不做）

---

## 5. 治理参考：按你已定的 P0 顺序

你的决策（附录 B）：**P0 = evals 基线 → 爆炸半径 → checkpoint**。三派的做法：

| 能力 | 轻路线做法 | 对你 |
|---|---|---|
| 爆炸半径 | FreeHand/pi 无内置权限，靠容器（Gondolin 微 VM / Docker / OpenShell） | **先做硬限制**：bash 进程组 kill、输出上限、cwd 约束、超时；沙箱按观测补 |
| 审批 | pi 的 `before_tool` block 形状；octop 的 HITL 四选一 | 先实现 block 钩子，UI 审批后补 |
| 鉴权 | FreeHand 三层（127.0.0.1 + token + Host/Origin）——**这是本地服务的，不是工具权限** | 如果做 Web UI，直接抄 |
| 证据 | FreeHand calltrace（Hash 去重、放会话目录外）；octop-memory Journal | 抄 calltrace，比 evals 更早见效 |
| evals | pi/packages/evals、octop-memory/evals 的目录形态 | P0-1，先建基线 |

**一个诚实提醒**：pi 和 FreeHand 的 `project trust` 都只控制"加不加载项目资源"，**不是权限边界**（`pi/docs/security.md` 原文）。别把信任决策当沙箱用。

---

## 6. 各仓"取用清单"（速查）

| 仓库 | 抄什么（具体到组件） | 别抄 |
|---|---|---|
| **FreeHand** | `run_turn` 的 7 类恢复；`transcript` 编辑 adoption + 双 hash sync；`last_good` 时机；`tool_bash` 全契约（进程组/双端截断/环境过滤/hook）；calltrace 放会话外；200 词 prompt 语气 | 四套 provider 并存（DeepSeek/Qwen 只需 Chat 一套）；把兜底塞一个函数——拆成模块 |
| **pi** | JSONL 树 session + summary entry；`AgentLoopConfig` 钩子契约（must-not-throw）；`before_tool` block；`runToolCall` 让嵌套工具也走 hook；parallel 的"顺序预检+并发执行+按源序发结果"；truncated tool call 全 fail | npm 包分发；TS 扩展；2364 行 types；chord（分布式 runtime，与 agent 核心无关） |
| **octop-harness** | `context_usage` 的估算+校准双 emit；harness 合成回复打 provenance 标；`BackendWorkspace` 接口形状 | **任何 LangChain/LangGraph 代码**；34 中间件链；decision 中间件（替模型做太多决定） |
| **octop-memory** | 反稀释规则（high importance 禁止转述）；append-only + `superseded_by` 弃用；召回只注入治理后的 atom + 预算 | 现在不做——按蓝图标 P2；FTS5 向量混合检索等做起来再说 |
| **octop-gateway** | `MessageProcessor = Callable[[InboundMessage], AsyncIterator[MessageEvent]]` 一个签名归一；`flush()` 分段发送；`allowed_tools` 单次调用工具上限 | 10 个平台 adapter；多租户；typing/限流 |
| **octop-browser** | CDP 直连（不用 Playwright 包一层）；ref 必须 `dom_tree()` 先取、失效明确报错；持久 profile | 现在不做——按蓝图标最后 |
| **Octop** | 一个 `GlobalProcessor` 吃所有入口的思想；控制面 DB ↔ 工作区分离 | 注入 15 个 repo 的复杂度；多租户；迁移体系 |

---

## 7. 需要你拍板的事（承接第一轮 §6）

第一轮列了五个待定（语言 / 路线 / 持久化 / 扩展面 / 交付形态）。精读后我的建议是：

| # | 问题 | 我的建议 | 理由（本轮证据） |
|---|---|---|---|
| 1 | 语言 | **Python 3.12** | FreeHand/octop 家族可直接借代码；你的 soul_buddy 也是 Python；DeepSeek SDK 成熟 |
| 2 | 路线 | **FreeHand 极简起步 + pi 钩子增量** | 论文证据：低档模型用重 harness 更好，但不需要 34 个中间件；钩子是中间态 |
| 3 | 持久化 | **JSONL 树（pi 式）** | 一次解决 checkpoint/分支/压缩；越晚改越贵 |
| 4 | 扩展面 | **6–8 个钩子函数（pi 式），进程内** | 够覆盖所有策略注入，不引入插件系统复杂度 |
| 5 | 交付形态 | **CLI 先行，Web 后置** | FreeHand 证明 Web 是"壳"；先把内核和证据链跑通 |

**尚未拍板，我不动手。** 这五条你给了我明确答复后，我再定 lambda-code 目录结构和第一批文件。

---

## 8. 资料索引

- 第一轮：`lambda-code/docs/01-repo-survey.md`
- 蓝图：`soul_buddy/docs/architecture-design/production-agent-blueprint.md`（v3.1，附录 B.0）
- 三派分析：`freehand-architecture-analysis.md` / `pi-architecture-analysis.md`
- 源码：`C:/andy/codebase/octop-familiy/{FreeHand,pi,Octop,octop-harness,octop-gateway,octop-memory,octop-browser}/`
- 本轮精读的精确行号：
  - FreeHand `agent.py:1002-1066`（transcript 编辑/sync）、`1499-1582`（bash）、`1705-1879`（run_turn）
  - FreeHand `prompt.md` 全文（200 词）
  - pi `agent-loop.ts:172-330`（双层循环）、`390-479`（流式）、`488-513`（截断 fail）、`518-688`（工具执行并发）、`689-952`（hook 执行/终止）
  - pi `types.ts:193`（AgentLoopConfig 全部钩子契约）
  - harness `middleware/model_retry.py` 全文、`context_usage.py:1-60`
  - memory `types.py:151-228`（Candidate / AtomCard）
  - gateway `channel.py:75`（MessageProcessor）、`models.py:127-256`（MessageEvent 类型）
