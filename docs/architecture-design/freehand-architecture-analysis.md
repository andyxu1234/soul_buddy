# FreeHand 前后端技术与架构分析

> 2026-12-15 整理。源码：`C:/andy/codebase/octop-familiy/FreeHand`（microsoft/FreeHand，335 文件 / 17MB，源码包无 `.git` 历史）。
>
> 分析范围：完整读了 `pyproject.toml`、`desktop/package.json`、`AGENTS.md`、`docs/web-ui.md`、`docs/acp.md`、`desktop/README.md`、`server.py`（API/事件流/dispatch 段）、`runtime/agent.py` 头部、`runtime/providers.py` 头部、`web/state.js`、`prompt.md`；其余文件按目录结构与关键符号定位。**结论是关于设计边界，非逐行代码审计。**
>
> 用途：为个人 coding agent 选型时对照 `production-agent-blueprint.md` 的重/轻两条路线——本文是"轻路线"的实证样本。

---

## 0. 一句话结论

**FreeHand 是"一个标准库内核 + 三个 UI 壳 + 一个本地服务"的本地优先架构**：模型侧极简（一个 loop、一个 bash、一份 200 词 prompt、模型自管上下文、一个 meter），工程侧把复杂度搬到了"给人 usable 的多端界面 + 可审计的证据链 + 跨端一致的会话存储"。

它和 soul_buddy（Electron + FastAPI sidecar + 自研 loop）形态上像，但**分层更干净**：Electron 里零 agent 逻辑，所有 UI 壳都只是同一个本地 HTTP 服务的客户端。

---

## 1. 技术栈总览

| 层 | 技术 | 关键事实 |
|---|---|---|
| 入口 · CLI | Python + `prompt_toolkit` + `rich` | `freehand` 命令，TUI 交互，`prompt_toolkit>=3.0.43` |
| 入口 · Web | **原生 JS/CSS，零框架零构建** | `src/freehand/web/` 下 14 个 JS + 4 个 CSS，最大 `app.js` 6581 行；服务端直接静态托管 |
| 入口 · Desktop | Electron 45 + electron-builder 26 | `desktop/main.js` 492 行；**壳内无 agent 逻辑**，只加载 `freehand web` 页面 |
| 入口 · ACP | stdio JSON-RPC（Agent Client Protocol v1） | `freehand acp`，给 Zed / JetBrains 用；不是网络服务 |
| 服务层 | `http.server.ThreadingHTTPServer`，**纯标准库** | 仅监听 `127.0.0.1`，每会话一条 SSE 流；无 Flask/FastAPI |
| 控制层 | `control.py` Controller | 会话状态机、线程锁、listener 事件总线、undo/checkpoint、历史回放 |
| Agent 内核 | `runtime/`，**Python 标准库 only，3.9+** | 可被整目录拷进只有系统 python3 的任务容器；~1900 行 `agent.py` |
| Provider | `Responses` / `Chat` / `Anthropic` / `Copilot` 四套 | 统一接口，各家 transcript 用 API 原生格式保存；仅 Anthropic 超时才 import SDK |
| 持久化 | 文件系统（`~/.freehand`） | 会话、凭据、UI 状态、call trace、checkpoint 全在本地目录；无数据库 |
| 测试 | pytest + 真实浏览器（Chrome/Chromium） | `tests/` 60+ 文件，含 42 步固定种子 UI 序列测试、ACP SDK smoke |

关键反直觉点：**依赖极少**。整个 Python 侧只有 `prompt_toolkit`、`rich`、`anthropic<2`、`pillow` 四个运行依赖；Web 侧没有任何 npm 依赖；唯一 Node 依赖是 Electron 壳自己。

---

## 2. 前后端边界与通信契约

### 2.1 一次请求的路径

```
用户输入 → web/app.js  fetch POST /api/sessions/{id}/message
         → server.py  鉴权（token / Origin / Host）→ hub.controller(id)
         → control.py  Controller 起线程 → agent.py ReAct loop
         → providers.py 流式调用模型 → 工具（bash）执行
         → control.py 发事件到 listeners（每会话一个 queue）
         → server.py  SSE: /api/sessions/{id}/events（id: seq / data: JSON）
         → web/app.js  EventSource.onmessage 重绘 UI
```

### 2.2 SSE 事件流（核心设计）

`server.py:1058 events()` 的实现值得直接抄：

- 连接建立时先发 `hello` 事件（含完整 state + resumed 标记 + 当前 seq）
- 客户端带 `Last-Event-ID`（或 `?after=`）→ 服务端 `replay_after()` 补发断线期间的事件
- 每个事件带 `id: seq`，用于断线续传
- 每 15 秒一条 `: ping` 注释保活（穿透代理和休眠）
- 事件通过 `queue.Queue` 做 per-connection inbox，注册到 `c.listeners`；断开时移除
- 全程 `text/event-stream` + `Cache-Control: no-store`，不用 WebSocket

**这是"可恢复"的最轻实现**——比 WebSocket + 自建重连协议简单一个数量级，且天然支持读端背压。

### 2.3 三种鉴权机制（安全边界）

服务端注释原话：**"Whoever can call this API can run commands as you"**——所以它做了三层防护：

1. **只监听 127.0.0.1**（`freehand web` 启动时生成随机 token）
2. **token 走 Authorization 头**；浏览器无法设头的 URL（图片、PDF、EventSource、下载、UI bootstrap）改用**短时效（1800s）、路径限定（path-scoped）的 ticket**（`/api/ticket?scope=...`）
3. **Host 头校验**（防 DNS rebinding 把外网域名指到 127.0.0.1）+ **Origin 校验**（POST 必须来自自己的页面，防 CSRF）

另有 `Content-Security-Policy: default-src 'self'`，模型写的 HTML/SVG 永不被当作自己的页面渲染（`sandbox; frame-ancestors 'none'`），文件路径限制在会话工作目录 / Git worktree / 临时目录内（`server.py:101 linked_file()`）。

→ 这套是单人本地 agent 的**最小可信边界**，比做多用户 JWT 划算得多，值得直接借鉴。

### 2.4 前端状态同步（`web/state.js`）

一个很聪明的小设计：前端**劫持了 `Storage.prototype` 的 getItem/setItem/removeItem**，所有 `freehand.*` 前缀的 localStorage 写入自动 diff → 150ms 防抖 → POST `/api/workbench/state` 同步到服务端，并以 `window.freehandSavedState` 作为首屏初值（避免首帧闪烁）。

- 草稿、图片、附件、已读标记存在服务端，换端口/换浏览器还是同一份
- 用 `client` UUID + `seq` 版本号防止乱序覆盖；`pagehide` 时用 `keepalive` 尽力保存
- 同步失败会提示"改动尚未同步到本地服务"，并每 5 秒重试

---

## 3. 前端（Web/Desktop 共用）技术要点

### 3.1 纯原生 JS 的组织方式

| 文件 | 职责 |
|---|---|
| `app.js`（6581 行） | 主控制器：事件绑定、API 封装、视图渲染、`EventSource` 消费 |
| `workbench.js`（2729 行） | 工作台：Files / Changes / Git / Preview / Terminal 面板 |
| `md.js`（1049 行） | Markdown → HTML（自己实现，不引第三方库） |
| `panels.js` / `workbench.css` | 侧面板 UI |
| `state.js` | localStorage 拦截 + 服务端状态同步（见 2.4） |
| `i18n.js`（571 行） | 多语言 |
| `file-icons.js` / `auth.js` / `timeline.js` / `terminal.js` | 图标、鉴权头、时间线、终端 |
| `index.html` + 4 个 CSS | 静态骨架 + 主题样式（data-theme 由服务端首屏注入） |

**没有 React/Vue、没有打包器、没有虚拟 DOM**。服务端 `STATIC` 字典在启动时把 `web/` 全部文件读进内存一次性托管（`server.py:50`），目录即部署产物。

这对个人 agent 的启示：**如果 UI 主要是"消息流 + 侧面板 + 表单"，原生 JS 完全够用**，省掉整条前端工具链。代价是 `app.js` 已经 6500 行——状态复杂度上去后维护会吃力，这是它的边界。

### 3.2 人侧功能很重（与模型侧极简形成反差）

`docs/web-ui.md` 192 行列的全是人侧能力：深色/浅色主题、图片压缩到 4MB 预算、文件预览（PDF/图片/代码，HTML 永不执行）、紧凑文件标签页、Cmd-K 全局搜索、会话置顶/归档、模型收藏与最近使用、每轮 Undo、Changes diff 并排/折叠、终端（Cmd-J）、进度更新开关、ACP 接入……

**关键判断**：FreeHand 省掉的是"替模型做决策的 harness"（plan mode / todo 工具 / 固定阈值压缩 / 20 个预置工具），**没有省"让人用得顺手的 UI"**。这印证了之前那句：模型侧极简 ≠ 产品极简。

### 3.3 Desktop 壳的极简做法（值得抄）

`desktop/README.md` 开篇原文：**"A window around `freehand web`. The Electron shell has no agent logic."**

- Desktop = Electron 加载 `http://127.0.0.1:<port>/?token=...`，和浏览器看到的是**同一份页面**（`src/freehand/web/`）
- 后台服务 `freehand web --background` **比 App 活得久**：关窗、退出 App，正在跑的 turn 继续；重新打开原样接着看
- 服务发现走 `~/.freehand/web.json`（地址 + token，仅本账号可读）；空闲 10 分钟自动退出
- `preload.js` 只暴露 5 个 API：`pickFolder()` / `lastFolder()` / `rememberFolder()` / `onCommand()` / `attention()`
- 系统通知不用原生 API（签名问题），改用 App 内自绘卡片 `notice.js`

→ 对比 soul_buddy 的 Electron + sidecar：FreeHand 把 sidecar 做成了**独立于 App 生命周期的常驻服务**，这是"关掉 UI 任务不中断"的关键，值得借鉴。

---

## 4. 后端（Agent 内核）技术要点

### 4.1 内核设计：一个 loop + 文件即状态

`runtime/agent.py` 头部原文定义：

```
prompt.md         system prompt；启动时加载一次
config.json       运行时配置；启动时加载一次
task.md           任务陈述（第一条用户消息）
transcript.json   发给模型的 input items；每轮后重写；文件被改则用新版（API 拒绝则回滚）
src/              代码（拷进容器时）；编辑不热加载
log/              journal.jsonl（每次 call/tool/note）、harness.log、outputs/、result.md
calltrace.trace_dir(root)  调用轨迹放在模型看不到的目录
.state/           meta.json、transcript.last_good.json、last_error.txt
```

**核心不变量**：

1. `transcript.json` 是唯一真相，**模型可以直接编辑它来决定自己的上下文**（"if the file changes, your version is what gets sent next"）；API 拒绝则回滚到 `last_good`
2. `calltrace` 刻意放在模型不会去找的目录——避免模型读到"自己删掉的上下文"
3. runtime 保持 stdlib-only + Python 3.9 兼容，目的就是能整目录拷进只有系统 python3 的容器执行

### 4.2 Provider 抽象（接口极窄，值得抄）

`runtime/providers.py` 头部列出 agent loop 只依赖这些接口：

```
image_part / user(parts) / note(text) / tool_result(call_id, text)
digest(resp) / open_calls(items) / pair_calls(items, text)
strip_images / strip_reasoning(items) / send(agent, token, kind)
```

四种实现：`Responses`（OpenAI）、`Chat`（通用 chat completions）、`Anthropic`、`Copilot`。归一化响应统一成 Responses 形状（output / usage / status / model），并提供 `to_anthropic` / `to_responses` / `responses_to_chat` 等互转。

**设计精髓**：每个 provider 用**API 原生格式**保存 transcript（`language-native transcript`）——所以模型对上下文的编辑是"所见即所发"，不需要跨格式翻译损耗。代价是四种格式转换函数散落在文件末尾约 200 行。

### 4.3 保留的工程能力（不暴露给模型）

- `meter.py`：每轮记录轮次、上下文大小、token（含缓存占比）、费用、耗时
- `calltrace.py`：哈希去重存每次请求/响应/上下文编辑（可审计，且不进模型上下文）
- `compaction.py`：可选压缩（默认关，仅窗口放不下时兜底）
- `auth.py`（522 行）：ChatGPT / Claude / Copilot / API key 多来源凭据
- `shellenv.py`：子进程环境；`progress.py`：bash 描述作为进度状态
- 信任边界：只在用户信任的文件夹加载 `AGENTS.md`（`docs/security.md`）

### 4.4 恢复机制（书里的"纠正"功能）

`NON_RETRYABLE_CODES` 明确区分可重试/不可重试错误（quota、invalid_api_key、context_length_exceeded 等直接失败，不伪造回复）；`StreamStall` 看门狗处理流式卡死；`pair_calls()` 在崩溃后给所有未配对的工具调用补错误结果，避免上下文里留下悬空 call——这些都是"失败要显式、不要静默"的工程细节。

---

## 5. 对你做个人 coding agent 的借鉴清单

### 🟢 强烈建议抄（与模型强弱无关，纯赚）

| 借鉴点 | 源码位置 | 你会得到什么 |
|---|---|---|
| **SSE + Last-Event-ID 事件流** | `server.py:1058` | 断线续传、可恢复、天然背压；比自建 WebSocket 协议省一半代码 |
| **模型可编辑的 transcript** | `runtime/agent.py` 头部 / `prompt.md` | 上下文治理交给模型，harness 只需保证"改了就用新版 + 失败回滚" |
| **calltrace + meter** | `runtime/calltrace.py` / `meter.py` | "可观测、可验证"最小实现；价值密度最高的两件 |
| **本地服务三层鉴权** | `server.py:7-13, 253, 1100` | 127.0.0.1 + token + path-scoped ticket + Host/Origin 校验；单人 agent 够用 |
| **常驻服务与 UI 解耦** | `desktop/README.md:9-12` | 关掉界面任务继续跑；sidecar 生命周期独立于 App |
| **窄 provider 接口 + 原生 transcript 格式** | `runtime/providers.py` 头部 | 换模型不改内核；DeepSeek/Qwen 接入成本最低 |
| **localStorage 劫持同步** | `web/state.js` | 草稿/状态跨端一致，前端代码量极小 |

### 🟡 按需抄（看你走哪条路线）

- **纯原生 JS 前端**：UI 简单时省掉整条工具链；但 `app.js` 到 6581 行就是天花板信号——你的 UI 若复杂，React 反而更省。
- **`Last-Event-ID` + checkpoint 组合**：FreeHand 的 checkpoint 用于 Undo 和 Changes，不是完整的进程级恢复；要做"任意时刻 kill 后重启续跑"还得自己补（blueprint 的 P0-3）。
- **ACP 接入**：`docs/acp.md` 把协议面、MCP 绑定、信任边界写得很清楚，照着做能省很多试错。

### 🔴 别抄（单人本地项目是负担）

- 多语言 i18n（571 行）、模型品牌图标本地索引、主题动画、42 步 UI 序列测试——这些是"发布级产品"的成本，不是"能用"的前提。
- Electron 签名/公证/多平台打包矩阵（macOS + Linux × 3 包格式）——你做个人工具直接跑 CLI + Web 就够，Windows 原生版 FreeHand 自己都还没出。
- `pull_calls()` / 四种 transcript 格式互转——如果你只接 DeepSeek / Qwen（都是 Chat 格式），一套 provider 就够，不要一上来做四个。

---

## 6. 与 soul_buddy / blueprint 的对照

| 维度 | soul_buddy 现状 | FreeHand 做法 | 建议 |
|---|---|---|---|
| 形态 | Electron + FastAPI sidecar | Electron 壳 + 标准库本地服务 | sidecar 生命周期独立出来，UI 只做客户端 |
| Agent 内核 | 自研 loop（~935 行） | 标准库单 loop（~1900 行） | 两者量级相当；你的内核可保留，重点补外围 |
| 工具 | 14 个预置工具 | 1 个 bash | 按 DeepSeek 实测结果决定，别预设 |
| 上下文 | `compact.py` 自动压缩 | 模型自编辑 transcript + 兜底压缩 | **直接抄后者**，与模型强弱无关 |
| 前后端通信 | FastAPI（HTTP/WS） | 标准库 HTTP + SSE | SSE 更轻且够用，可考虑替换 |
| 可观测 | rubric/ | calltrace + meter | 抄 calltrace，比 eval 更早见效 |
| 安全 | permissions/ 6 文件 + 8 级权限表 | 127.0.0.1 + token + 信任边界 | 单人本地场景 FreeHand 够用；跑不可信代码仍需沙箱 |

**一句话定位**：FreeHand 证明了一件事——**"生产级"不等于"重 harness"**。它用 335 个文件、4 个 Python 运行依赖、零前端框架，做到了多端一致、断线可续、全程可审计。你用 DeepSeek 起步时，这套比 Octop 的 34 个中间件更现实。

---

## 7. 原始资料索引

- 本地源码：`C:/andy/codebase/octop-familiy/FreeHand/`
- 关键文件：`src/freehand/runtime/agent.py`（内核）、`providers.py`（模型抽象）、`server.py`（服务层）、`control.py`（控制器）、`web/app.js`（前端主逻辑）、`web/state.js`（状态同步）、`prompt.md`（200 词 system prompt）、`docs/acp.md`（ACP 契约）、`desktop/README.md`（壳架构）
- 配套设计文档：`production-agent-blueprint.md` 附录 B.0（重/轻两条路线）
