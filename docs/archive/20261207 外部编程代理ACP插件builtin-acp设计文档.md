## 背景

### 现状与问题

`helmx` 当前已具备微内核持久会话（`@helmx/kernel`）、跨节点执行网络与双向子进程管道（`@helmx/envfabric` + `@helmx/node` 的 `/ws/node-pipe`）、对等序号黑板协同（`builtin:swarm`）、确定性工作流（`builtin:workflow`）、隔离工作树治理（`builtin:worktree`）以及跨节点持久交互终端（`builtin:terminal`）。但现有架构将所有受编排会话强绑定于进程内的 `@earendil-works/pi-durable` 模型推理循环，在将 `agy`（Antigravity CLI）等外部编程代理作为一等 Worker 或子代理纳入日常对话、`Swarm` 与 `Workflow` 编排时，存在四处机制性缺口：

- **内核模型预检与提交汇点耦合 `Pi` 运行时**：[conversation-lifecycle.ts](../../packages/kernel/src/runtime/conversation-lifecycle.ts#L152-L170) 与 [submit.ts](../../packages/kernel/src/runtime/conversation-service/submit.ts#L258-L260)、[submit.ts](../../packages/kernel/src/runtime/conversation-service/submit.ts#L734-L750) 在创建、更新会话与提交回合前强制调用 `resolveEffectiveModelDetails` 与 `assertModelEnabled` 校验 Hub 本地 `ModelRegistry`，最终经 [conversation-input.ts](../../packages/kernel/src/runtime/conversation-input.ts#L232-L248) 的 `conversation.submit` 驱动 `Pi` 循环。而 `agy` 等外部编程代理运行在目标计算节点本机，使用节点侧独立鉴权态与自有上下文引擎，既不在 Hub `ModelRegistry` 内，也不支持 `Pi` 的原地历史重写与整数锚点分叉。
- **跨节点终端插件无法承担结构化编排**：现有 `builtin:terminal` 通过隔离 `tmux -C` 为人工交互提供持久 TUI，无法将外部代理的流式思考、工具调用、权限确认与结构化结果投影进 `pi-durable` 时间线与 `AskDoc` 审批链路，也无法在 `builtin:workflow` 中承接 `schema` 校验与 `gate` 验收。
- **现有 `/ws/node-pipe` 管道默认只终止直接子进程**：[local-pipe.ts](../../packages/envfabric/src/local-pipe.ts#L310-L315)、[env-rpc-pipe.ts](../../packages/node/src/daemon/env-rpc-pipe.ts#L230-L236) 与 [pipe-client.ts](../../packages/node/src/daemon/pipe-client.ts#L523-L524) 为保护 `builtin:terminal` 的后台 `tmux` 守护进程，在关闭管道时仅向直接子进程发送 `SIGTERM`。若直接承载会派生语言服务与测试子树的外部编程代理进程，中止或超时清理时容易遗留孤儿进程组并占用受管工作树目录。
- **外部代理缺少按会话隔离的宿主工具回传与结构化输出出口**：`builtin:swarm` 的黑板协作工具（`swarm_board_*`）与 `builtin:workflow` 的 `schema` 结构化输出校验（[runtime-agent-spawn.ts](../../packages/kernel/src/runtime/runtime-agent-spawn.ts#L181-L190)）均运行在 Hub 内核侧。外部代理进程不能通过修改宿主机全局配置来挂载工具，且 [runtime-host-backend.ts](../../packages/kernel/src/runtime/runtime-host-backend.ts#L269-L274) 尚未向插件暴露本机 Hub 回调地址，远端节点亦可能存在未上报 `nodeHubUrl` 或网络隔离的场景。

### 目标与边界

本次设计基于标准 Agent Client Protocol（`ACP`）及官方 TypeScript SDK（`@agentclientprotocol/sdk`），优先打通本机及远端节点上 `agy`（实测内置 `agy acp --stdio`，`Antigravity ACP Server 1.5.25`）的原生接入，使外部编程代理能够以结构化运行时接入 `helmx` 全部编排形态：

1. **三端统一调度外部编程代理**：新增默认启用的内置插件 `builtin:acp`，在 **顶层独立会话**、**`builtin:swarm` 对等协同 Worker** 与 **`builtin:workflow` / `subagent` 子代理（含 `worktree`、`schema` 与 `gate`）** 三种场景下驱动本地或远端节点上的 `acp:agy`（并预留声明式扩展位以兼容 `@agentclientprotocol/claude-agent-acp`、`@agentclientprotocol/codex-acp` 等任意 `ACP` 代理）。
2. **复用单一时间线、完整输入管道与 4-Hook 机制**：外部会话与原生 `Pi` 会话共用同一套 `pi-durable` 条目日志、`FTS5` 全文检索、`Submission` 幂等与等待/排队撤回语义、附件/`@` 引用/`/skill` 预处理、`AskDoc` 审批（含 Web `AskDock` 与外部 `HumanChannel` 32 跳后代授权）以及 `input` / `before_turn` / `agent_spawn` / `turn_settled` 钩子。
3. **跨节点安全进程组隔离与零配置污染的 MCP 工具回传**：复用 `/ws/node-pipe` 传输层并补齐可选进程组级清理；通过按会话单回合签发的高熵令牌向外部代理瞬态注入本轮授权的宿主工具（含 `swarm_board_*` 与 `register_structured_output`），不修改目标节点全局 MCP 配置或业务仓库文件。
4. **只读强隔离与前端诚实降级**：将 `helmx` 的只读约束（`Swarm` `access === 'readonly'` 与 `Plan Mode`）映射为外部代理沙箱、规划模式与权限硬拒三层防护；Web 端按 `runtimeDriver` 适配模型选择并隐藏不支持的历史剪裁操作。

**非目标与明确排除的设计**：

- **不做节点侧常驻空闲进程池与断线环形帧缓冲重放**：首期采用回合级（Turn-scoped）子进程生命周期，回合结束即通过 `session/close` 退出进程，下轮凭持久化 `acpSessionId` 调用 `session/load` 恢复上下文。若回合执行期间 Hub 与远端节点 WebSocket 断开或 Hub 重启，当前回合诚实结算为错误状态，由上层 `Swarm` / `Workflow` 或用户发起续跑，不新造第二套节点长驻进程管理 RPC。
- **不引入伪终端屏幕解析与 `acpx` 外部状态机套壳**：不依赖 `node-pty` / `tmux` 文本抓取，也不在 `helmx` 会话状态机之外嵌套第三方无头编排队列；协议编解码直接使用 `@agentclientprotocol/sdk`，生命周期与调度归属 `helmx` 自身。
- **不支持外部会话的 `Pi` 专属历史剪裁与跨运行时分叉**：绑定外部驱动的会话调用 `rewind`、`replaceFromEntryId`、`compactConversation` 或从异构会话 `forkConversation` 时，统一显式返回 `400 unsupported_runtime`。同构 `acp:*` 会话基于 `sessionCapabilities.fork` 的分叉不在首期范围内。
- **不修改 `builtin:terminal`、`builtin:changes` 或其他插件既有交互语义**：`builtin:terminal` 继续服务于人工 TUI 终端交互，与 `builtin:acp` 正交互补。

建议分支：`feature/builtin-acp-runtime`（建议名称，当前尚未创建）。

---

## 整体设计

包依赖严格维持单向无环：`@helmx/hub` -> `@helmx/plugins` / `@helmx/kernel` -> `@helmx/envfabric` / `@helmx/protocol`，以及 `@helmx/web` -> `@helmx/plugin-client` -> `@helmx/ui` / `@helmx/protocol`。`@helmx/kernel` 仅增加与具体协议无关的外部会话驱动注册机制、提交汇点分流、被动条目写入与回调地址查询；`ACP` 客户端状态机、`@agentclientprotocol/sdk` 依赖、MCP 路由与 `agy` 预设全部收口于 `builtin:acp` 插件内。

```mermaid
flowchart LR
  subgraph Client["Web 工作台与 HumanChannel"]
    UI["统一时间线 + 适配 ModelPicker + AskDock"]
    IM["外部人类渠道 (已有 32 跳后代 Ask 授权)"]
  end

  subgraph Hub["Hub 进程 (@helmx/hub-http + @helmx/kernel + @helmx/plugins)"]
    Submit["submit.ts 前置管道 (幂等/附件/@引用/input Hook)"]
    DriverHost["ExternalSessionDriver 宿主端口 + 4-Hook 管道"]
    SwarmWf["builtin:swarm / builtin:workflow / builtin:worktree"]
    Acp["builtin:acp (@agentclientprotocol/sdk + agy 预设)"]
    McpRoute["Hub Streamable HTTP MCP 路由 (public + 单回合令牌)"]
  end

  subgraph Fabric["@helmx/envfabric + 目标节点 (local 或 @helmx/node)"]
    Pipe["openPipeProcess (/ws/node-pipe, killProcessGroup: true)"]
    Agy["agy acp --stdio 独立进程组"]
    StdioBridge["可选 stdio MCP 轻桥 (仅无 HTTP 回调时兜底)"]
  end

  UI --> Submit
  IM --> Submit
  Submit --> DriverHost
  SwarmWf <--> DriverHost
  DriverHost <--> Acp
  Acp <-->|"ndJsonStream(stdin, stdout)"| Pipe
  Pipe <-->|"stdio NDJSON (ACP JSON-RPC 2.0)"| Agy
  Agy -->|"POST /api/plugins/builtin%3Aacp/routes/mcp/<token>"| McpRoute
  Agy -.->|"无 HTTP 回调兜底"| StdioBridge
  McpRoute -->|"executeExposedTool (锁定 conversationId)"| DriverHost
```

核心架构决策与接受的代价如下：

1. **回合级进程生命周期 + `session/load` 冷恢复，直接复用 `/ws/node-pipe`**：实测本机 `agy acp 1.5.25` 在 `initialize` 响应中声明了 `loadSession: true` 及 `sessionCapabilities.{load, resume, close}`。每轮 `runTurn` 通过 `ctx.host.openPipeProcess(nodeId, { ..., detached: true, detachable: false, killProcessGroup: true })` 拉起独立进程组，活跃期间天然计入插件 `liveTasks`（阻断在途停用）与节点 `blockingPipes`（阻断节点自升级误杀）；回合结算后立即发送 `session/close` 退出，释放全部内存与任务计数。**接受的代价**：每次新回合需承担一次子进程拉起与 `session/load` 恢复耗时，且远端节点 WS 瞬断会中断当前在途回合（报错结算后凭 `acpSessionId` 续跑）。
2. **复用 `submit.ts` 全部前置管道，仅在提交汇点分流**：保留现有 `requestId` 幂等、附件鉴权、`@` 上下文引用展开、`/skill:<id>` 展开、`input` Hook、`whenPendingAsk` CAS 与 `supersedePendingAsks` 逻辑；外部会话仅跳过 Hub `ModelRegistry` 预检，并在 [conversation-input.ts](../../packages/kernel/src/runtime/conversation-input.ts#L232) 最终投递处转入内核外部会话运行器，同时沿用统一 `Submission` 标识、排队撤回与 `waitForInput` 契约，避免在内核维护第二套平行输入系统。
3. **默认走 Hub `ctx.route({ public: true })` Streamable HTTP MCP，显式校验可达性**：外部代理需要回调的宿主工具（`swarm_board_*`、`register_structured_output` 等）默认由 `builtin:acp` 在 Hub 侧暴露无状态 Streamable HTTP MCP 路由，鉴权依赖单回合随机能力令牌（注册入 `SecretStash`）而非用户长期凭据。当目标节点可达 `hubUrl` 缺失（如纯内存 `KernelRuntime` 单测或未上报 `nodeHubUrl` 的隔离节点）且当前回合存在需暴露工具时，优先切换受管 `stdio` MCP 桥（本地模式）或显式返回 `409 mcp_callback_unreachable`，绝不静默丢弃工具。
4. **以 `agy acp 1.5.25` 实测协议能力为准，消除盲猜映射**：基于实测握手返回，`session/new` 原生提供分离的 `configOptions`（`model`、`thought_level`、`mode`）与 `models.availableModels`，且 `http` MCP 握手前会先发探测方法 `server/discover`、`session/new` 会推送超 30 KiB 的 `available_commands_update`。驱动按真实协议逐项适配，将只读约束与 Plan Mode 同步映射为 `agy` 的 `--sandbox` + `mode: 'plan'` + `session/request_permission` 硬拒三层防护。

---

## 详细设计

### EnvFabric 管道进程组清理扩展

现有 `OpenPipeProcessInput`（[env-rpc.ts](../../packages/protocol/src/env-rpc.ts#L536-L551)）的 `detached: true` 用于 `builtin:terminal` 在断开 `tmux -C` 客户端时保全后台 `tmux` 服务，因此 `local-pipe.ts`、`env-rpc-pipe.ts` 与 `pipe-client.ts` 均刻意仅向直接子进程发送 `SIGTERM`。为在不影响 `builtin:terminal` 的前提下彻底回收外部编程代理的子进程树，本次设计新增一项默认关闭的可选字段：

- **协议扩展**：在 `OpenPipeProcessInput`（及 `NodePipeOpenInput`）新增可选布尔字段 `killProcessGroup?: boolean`（缺省 `false`），`local-pipe.ts` 与 `env-rpc-pipe.ts` 的 `ALLOWED_*_KEYS` 白名单同步放行。当 `killProcessGroup: true` 且 `detached !== true` 时，边界校验直接返回 `400 validation_error`（POSIX 需 `detached: true` 以建立独立进程组 leader）。
- **清理语义**：仅当 `killProcessGroup === true` 时，`close()`、`kill()`、节点连接断开或 `timeoutMs` 超时触发以下回收流程：
  1. 关闭子进程 `stdin` 并向进程组发出温和终止信号（POSIX：`process.kill(-pid, 'SIGTERM')`；Windows：待宽限期后统一进程树强杀）；
  2. 设定 `graceMs`（默认 `2000ms`）定时器；若到期子进程仍未退出，仅针对自身持有的 `pid` 执行强杀（POSIX：`process.kill(-pid, 'SIGKILL')`；Windows：`taskkill /PID <pid> /T /F`）。
- **旧版远端节点兼容**：在 `NodeCapabilities`（[env-rpc.ts](../../packages/protocol/src/env-rpc.ts#L38-L45)）新增布尔能力位 `pipeProcessGroupKill?: boolean`。当向尚未升级的远端节点请求 `killProcessGroup: true` 时，`EnvFabric` 在发起 RPC 前同步抛出 `409 node_upgrade_required`（附节点当前版本诊断），绝不降级为仅杀直接子进程或回退本机。

---

### 内核外部会话驱动机制与提交切点

#### 会话表与模型边界扩展

在 [sqlite.ts](../../packages/kernel/src/runtime/sqlite.ts#L27-L49) 的 `helmx_conversations` 表、`ConvMeta` 与 `@helmx/protocol` 的 `ConversationSummary` / `ConversationInit` 中新增可选字段 `runtimeDriver?: string`（SQLite 列 `runtime_driver TEXT`，原生 `Pi` 会话为 `NULL`，外部驱动格式固定为 `<namespace>:<preset>`，如 `'acp:agy'`）。`Profile` 配置同步新增可选默认字段 `runtimeDriver?: string`；新建会话未显式指定时继承目标 `Profile.runtimeDriver`。

`runtimeDriver` 非空时，内核各操作入口遵循以下确定性契约：

| 内核入口 | 原生 `Pi` 会话行为 | 外部驱动会话（`runtimeDriver` 非空）行为 |
| :--- | :--- | :--- |
| `createConversation` / `updateConversation` | 查 Hub `ModelRegistry` 并执行 `assertModelEnabled` | 跳过 Hub `ModelRegistry` 校验；查已注册驱动并调用 `driver.validateConfig`（驱动不存在或插件已停用报 `409 runtime_driver_unavailable`） |
| `submitInput` / `submitInputGuarded` | 经 `submit.ts` 预处理后调用 `conversation.submit` 入 `Pi` 队列 | 复用 `submit.ts` 全部预处理（幂等、附件、`@` 引用、`/skill`、`input` Hook、`supersedePendingAsks`），仅跳过 `ModelRegistry` 预检，在最终提交点转交外部会话运行器 |
| `waitForInput` / `withdrawQueuedInput` | 等待 `Pi` `Submission` 结算 / 从 `InboxDoc` 撤回排队项 | 由外部会话运行器维护等价 `Submission` 生命周期与会话级排队列表，保持原契约与错误码 |
| `abortConversation` / `abortConversationGuarded` | 中止 `Pi` 在途提交 | 触发当前回合 `AbortController`（驱动发送 `session/cancel` 并在宽限期后回收进程组） |
| `continueConversation` | 重跑末尾未完成消息 | 上一轮以 `error` 终止时重投最近失败回合输入；否则返回 `409 nothing_to_continue` |
| `forkConversation` / `rewind` / `replaceFromEntryId` / `compactConversation` | 执行原生分叉、截断或上下文压缩 | 立即抛出 `400 unsupported_runtime`（附 `runtimeDriver` 诊断） |

#### `ExternalSessionDriver` 宿主端口与被动条目写入

在 `@helmx/protocol` 与 `HelmxHostApi` 中为内置插件开放受控驱动注册端口（非内置插件调用直接拒绝 `403 forbidden`）：

```ts
// 设计级接口契约（位于 @helmx/protocol）
export interface ExternalExposedToolSpec {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export interface ExternalTurnContext {
  readonly conversation: ConversationSummary
  readonly inputs: ReadonlyArray<ConversationInput>
  readonly promptContent: ReadonlyArray<ExternalPromptBlock> // 已展开 @ 引用、/skill 与授权附件
  readonly sections: ReadonlyArray<{ id: string; text: string }> // before_turn 聚合的动态/恒定提示块
  readonly tools: ReadonlyArray<ExternalExposedToolSpec> // before_turn 过滤后的宿主授权工具清单
  readonly readOnly: boolean // 结合 before_turn 策略与 Plan Mode / Swarm 只读标签得出
  readonly signal: AbortSignal
  /** 推送流式思考、正文与工具状态快照（复用 ConversationTracker 节流帧出口） */
  publishLive(frame: ExternalLiveSnapshot): void
  /** 更新实时 doing 摘要（变化时推进 stateChangeSeq 并广播 conversation.upsert） */
  setDoing(doing: string | undefined): void
  /** 单事务追加标准条目（helmx.input / pi.assistant / pi.tool-result）并同步 lastEntryId 与 FTS5 */
  appendEntries(entries: ReadonlyArray<ExternalProjectedEntry>): Promise<number[]>
  /** 在当前 conversationId 作用域内执行授权宿主工具 */
  executeExposedTool(
    name: string,
    args: Record<string, unknown>,
    callId?: string,
  ): Promise<{ output: string; isError?: boolean; details?: Record<string, unknown> }>
}

export interface ExternalSessionDriver {
  readonly prefix: string // 例如 'acp:'
  validateConfig?(input: { runtimeDriver: string; model?: string; thinkingLevel?: string }): void
  runTurn(ctx: ExternalTurnContext): Promise<{
    stopReason: 'completed' | 'aborted'
    modelRef?: string
    usage?: { inputTokens?: number; outputTokens?: number; contextSize?: number }
  }>
  onConversationDeleted?(conversationId: number): Promise<void>
}
```

内核外部会话运行器统一维护以下不变量，不要求驱动重复实现：

1. **单一 `pi-durable` 存储与 `Submission` 一致性**：外部会话创建时仍调用 `harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { cwd } })` 分配全局会话 ID 与持久日志；回合输入与输出通过 `conversation.commit(tx => tx.appendEntry(...))`（与 [conversation-rewind.ts](../../packages/kernel/src/runtime/conversation-rewind.ts#L273) 同一底层事务机制）写入标准 `helmx.input`、`pi.assistant` 与 `pi.tool-result` 条目，并同步刷新 `helmx_fts_map` 与 `ConversationSummary`。由此，现有分页详情、单条目读取、`FTS5` 检索、`SwarmToolView` 与 `collectMemberLastReplySummary` 零分支复用。
2. **完整 4-Hook 穿透与忙时策略**：每轮开始前先调用 `before_turn`（收集 `turn.sections` 与过滤后的 `turn.tools`），回合开始推进 `stateChangeSeq`、置 `runStartedAt` 与 `working` 状态；忙时到达的 `whenBusy: 'followUp'` 挂入受管待办队列（支持 `requestId` 去重与 `withdrawQueuedInput` 撤回），当前回合结算后自动合并拉起下一轮；`whenBusy: 'steer'` 触发当前回合中止并在安全落盘后立即携带新输入启动新回合；回合终态统一累加 `runDurationMs`、递增 `completionSeq` 与 `stateChangeSeq`、广播最终 `conversation.upsert`、释放 `waitForInput` 等待者，最后触发 `turn_settled` 钩子。
3. **可达回调地址窄端口**：在 `ctx.host.nodeIpc` 补充只读查询 `resolveHubCallbackUrl(nodeId: string): string | undefined`——`nodeId === 'local'` 返回 Hub 实际绑定的本地监听地址（未启动 HTTP 监听时返回 `undefined`）；远端节点返回节点注册时上报的 `nodeHubUrl`（未上报或离线返回 `undefined`，绝不回退本机 `127.0.0.1`）。

---

### `builtin:acp` 插件与 `agy` 协议适配

新增默认启用的内置插件 `builtin:acp`（源码位于 `packages/plugins/src/acp/`），声明依赖 `@agentclientprotocol/sdk` 处理 ACP JSON-RPC 2.0 协议帧、类型校验与客户端连接状态机。

#### 插件配置、预设目录与环境探测

插件通过 `configSchema` 暴露基础运行参数，并采用声明式预设表支持多代理扩展：

- `presets`（内置默认包含 `agy` 预设，支持覆写可执行路径与附加参数；预留 `claude-acp` / `codex-acp` 预设槽位，默认仅启用 `agy`）；
- `agyPath`（默认 `'agy'`）：节点侧 `agy` 可执行文件名或绝对路径；
- `maxConcurrentTurnsPerNode`（默认 `4`，范围 `1..32`）：单节点同时执行的活跃 ACP 回合上限，超限时显式返回 `409 node_acp_concurrency_limit`；
- `sandboxMode`（默认 `'auto'`，枚举 `'auto' | 'on' | 'off'`）：`'auto'` 在 `ctx.readOnly === true` 时强制为 `agy acp` 附加 `--sandbox`。

同时提供 `builtin:acp.probe` 动作（面向 CLI、节点诊断与 Web 端）：按 `(nodeId, presetId)` 带短时缓存探测目标节点上 `agy --version` 可用性与模型目录（本机或远端离线时显式返回 `409 node_offline`，探测失败诚实返回 `probed: false` 与诊断原因）。

#### 回合级 ACP 生命周期与 `agy` 实测协议映射

每个绑定 `acp:*` 的会话在 `ctx.sessionDoc<AcpSessionState>('sessions')` 中仅存储轻量恢复状态：`{ acpSessionId?: string, presetId: string, nodeId: string, cwd: string, appliedSystemHash?: string, lastKnownModels?: AcpModelOption[] }`（不写入全局 `ctx.doc`）。

```mermaid
sequenceDiagram
  participant Kernel as 内核外部运行器
  participant Acp as builtin:acp (@agentclientprotocol/sdk)
  participant HubHttp as Hub Streamable HTTP MCP 路由
  participant Pipe as EnvFabric openPipeProcess
  participant Agy as agy acp --stdio (独立进程组)

  Kernel->>Acp: runTurn (inputs / sections / tools / readOnly)
  opt 存在宿主暴露工具 (tools 非空或含 schema)
    Acp->>HubHttp: 注册单回合高熵令牌 (入 SecretStash，锁定 conversationId + tools)
  end
  Acp->>Pipe: openPipeProcess(nodeId, { command: "agy", args: ["acp", "--stdio", ...], detached: true, killProcessGroup: true })
  Pipe-->>Acp: PipeProcessHandle (stdin / stdout / stderr)
  Acp->>Agy: acp.client().connectWith(ndJsonStream(stdin, stdout)) -> initialize
  Agy-->>Acp: agentCapabilities (loadSession: true, systemPrompt.append: true)
  alt 首次会话 (无 acpSessionId)
    Acp->>Agy: session/new (cwd, mcpServers, additionalDirectories, _meta.antigravity.systemPrompt.append)
    Agy-->>Acp: { sessionId, models, configOptions } (持久化至 ctx.sessionDoc)
  else 续接会话 (存在 acpSessionId)
    Acp->>Agy: session/load (sessionId, cwd, mcpServers)
    Agy-->>Acp: 恢复成功
  end
  Acp->>Agy: session/set_config_option (model / thought_level / mode)
  Acp->>Agy: session/prompt (文本块 + 图片/上下文块)
  loop 回合执行期间
    Agy-->>Acp: session/update (thought / message / tool_call / plan / usage)
    Acp->>Kernel: publishLive + setDoing (过滤 available_commands_update)
    opt 触发权限审批
      Agy->>Acp: session/request_permission
      Acp->>Kernel: readOnly 硬拒 或 createAsk (AskDock + HumanChannel)
      Kernel-->>Acp: AskResult
      Acp-->>Agy: selected optionId 或 cancelled
    end
    opt 调用宿主工具 (swarm_board_* / register_structured_output)
      Agy->>HubHttp: POST /api/plugins/builtin%3Aacp/routes/mcp/<token>
      HubHttp->>Kernel: executeExposedTool
      Kernel-->>HubHttp: CallToolResult
      HubHttp-->>Agy: JSON-RPC Result
    end
  end
  Agy-->>Acp: session/prompt result (stopReason)
  Acp->>Kernel: appendEntries (helmx.input + pi.assistant + pi.tool-result)
  Acp->>Agy: session/close (随后关闭管道并撤销 MCP 令牌)
```

针对本机 `agy acp 1.5.25` 实测协议行为的关键映射规则：

1. **三轴配置精确下发（`session/set_config_option`）**：
   - `agy` 在 `session/new` 返回独立的 `configOptions`：`model`（基础模型 ID，如 `gemini-4-neon`、`claude-opus-5-5`）、`thought_level`（`low | medium | high | xhigh`）与 `mode`（`default | accept-edits | auto | plan`）。
   - 会话 `model` 剥离可选 `'agy/'` 前缀后，若命中 `models.availableModels` 组合 ID 则调用 `session/set_model`，若命中 `configOptions[model]` 则分别通过 `session/set_config_option` 设置 `model` 与 `thought_level`；无法识别的模型 ID 诚实报错，绝不静默改用默认模型。
   - **只读与 Plan Mode 三层硬锁**：当 `ctx.readOnly === true`（来自 `Swarm` `access === 'readonly'` 或 `builtin:plan` 规划期）时：① 启动参数追加 `--sandbox`；② 回合前调用 `session/set_config_option('mode', 'plan')`；③ `session/request_permission` 收到任何写文件或执行命令请求时直接返回拒绝选项且不建 `AskDoc`。
2. **系统提示词注入与防套娃边界**：
   - `session/new` 时将 `before_turn` 产出的 `turn.sections` 拼接，并追加固定托管边界声明（说明当前处于 `helmx` 受管执行环境，**禁止调用 `agy` 自身的 `swarm`、`invoke_subagent`、`run_workflow` 或拉起脱离宿主的后台常驻服务**，协作汇报与结构化输出统一经挂载的 MCP 工具完成），通过 `_meta.antigravity.systemPrompt.append` 注入。
   - 若后续续接回合检测到 `turn.sections` 内容哈希变化（例如中途切换协作组状态），在当轮 `session/prompt` 头部追加 `<system_context_update>` 增量块。
3. **启动噪声过滤与流式投影**：
   - `agy` 在 `session/new` 后立即推送超 `30 KiB` 的 `available_commands_update`（包含宿主机本地全部技能描述）。驱动在消费 `session/update` 时直接丢弃 `available_commands_update`，避免冗余大包冲击 `EventHub` SSE；NDJSON 读缓冲按流增量解析且单帧上限放宽至 `4 MiB`。
   - 仅将 `agent_thought_chunk`、`agent_message_chunk`、`tool_call`、`tool_call_update`、`plan` 与 `usage_update` 映射为 `publishLive` 节流快照与最终 `pi.assistant` / `pi.tool-result` 落盘条目（标注真实 `provider: 'agy'` 与模型 ID）。
4. **权限审批闭环与 CAS 一致性**：
   - 非只读模式下收到 `session/request_permission` 时，调用 `ctx.host.createAsk` 创建 `kind: 'approval'` 的 `AskDoc`（附命令/路径摘要与映射自 `options` 的允许/拒绝按钮），自动接入 Web `AskDock` 后代聚合与外部 `HumanChannel` 的 `listAsks({ includeDescendants: true })` / `answerAsk`。
   - 当 `AskResult.status !== 'answered'`（例如被人类新消息 `supersede` 或用户中止会话）时，驱动先发送 `session/cancel` 再回复权限取消，严禁误放行。
5. **鉴权失败显式诊断**：
   - 若目标节点未登录 `agy`，驱动捕获 `ACP` 鉴权错误并转译为 `409 acp_auth_required`（附 `nodeId` 与 `agy acp --login` 提示），立即结算回合失败，不做无意义重试。

#### 宿主工具回传的 Streamable HTTP MCP 网关

`builtin:acp` 通过 `ctx.route({ method: 'POST', path: '/mcp/:token', public: true })`（依托 [hub.ts](../../packages/hub-http/src/hub.ts#L5-L6) 公开插件路由机制由插件自行验签）暴露无状态 JSON-RPC 2.0 Streamable HTTP MCP 端点：

- **令牌生命周期与作用域锁死**：仅当本轮存在需要向外部代理暴露的宿主工具（`ctx.tools` 非空，或 `Workflow` 注入了 `register_structured_output`）时，签发 32 字节 `base64url` 随机令牌，立即调用 `ctx.host.secrets.addRedaction(token)` 纳入 `SecretStash` 脱敏，并绑定 `{ conversationId, allowedTools, execute }`；回合 `finally` 阶段立即吊销。`GET` 请求返回 `405 Method Not Allowed`，请求体上限 `1 MiB`，越权工具名或无效令牌返回 `401/403`。
- **协议兼容细节**：
  - 针对实测 `agy` 客户端在 MCP 初始化前发送的 `server/discover` 探测请求，严格按 JSON-RPC 2.0 返回 `{ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }`（HTTP `200`），确保后续 `initialize`（兼容 `2025-03-26` 与 `2025-11-25` 协议版本协商）、`notifications/initialized`、`tools/list` 与 `tools/call` 顺利完成。
  - 在 `session/new` / `session/load` 中通过标准 `mcpServers: [{ type: 'http', name: 'helmx', url: '<hubCallbackUrl>/api/plugins/builtin%3Aacp/routes/mcp/<token>', headers: [{ name: 'Authorization', value: 'Bearer <token>' }] }]` 注入（路径令牌与 `Authorization` 头双向校验一致）。
- **不可达显式失败与无端口测试兜底**：
  - 生产运行中，若本轮存在需暴露的宿主工具且 `resolveHubCallbackUrl(nodeId)` 返回 `undefined`（例如远端节点未上报可达 `nodeHubUrl`），驱动在启动子进程前直接抛出 `409 mcp_callback_unreachable`，严禁静默丢弃 `swarm_board_*` 工具继续运行。
  - 在无外网 HTTP 监听的本机嵌入式/单测环境，允许通过内置 `stdio` MCP 轻桥将 `mcpServers` 切换为 `{ name: 'helmx', command: process.execPath, args: [...] }` 直连内存工具分发器，验证完整工具闭环。

#### `onAgentSpawn` 接管、`schema` 结构化输出与重启对账

`builtin:acp` 注册 `ctx.hook.onAgentSpawn`（优先级 `100`，位于 `builtin:swarm` 单轨守卫 `350`、[workflow/hooks.ts](../../packages/plugins/src/workflow/hooks.ts#L52-L89) 深度守卫 `300` 与 `builtin:worktree` 隔离工作树分配 `200` 之后），确保先享受外层全部治理能力再接管实际执行：

1. **接管判定**：当 `request.agentType` 匹配 `'acp:*'`、或目标 `Profile.runtimeDriver` 匹配 `'acp:*'`、或 `request.resume` / `request.reattach` 指向的已有子会话 `runtimeDriver` 匹配 `'acp:*'` 时，返回 `handled`。
2. **`Workflow` `schema` 结构化输出闭环**：
   - [runtime-agent-spawn.ts](../../packages/kernel/src/runtime/runtime-agent-spawn.ts#L181-L190) 在 `onAgentSpawn` 返回后强制校验返回值符合 `request.schema`（仅校验直接对象值，不解码 JSON 字符串）。
   - 当 `request.schema` 存在时，`builtin:acp` 在该回合的 MCP 暴露工具集中动态追加 `register_structured_output`（复用内核同一 Schema 编译校验逻辑），并在系统提示词中要求代理完成任务后必须调用该工具提交结构化结果。参数不合法时工具返回详细校验错误供代理同回合自愈重试；回合结束后以捕获的结构化对象作为 `onAgentSpawn` 返回值。若回合正常结束仍未调用该工具，最多追加一轮纠偏提示；仍失败则抛出 `502 schema_validation_failed`。
3. **门禁与 `reattach` 恢复**：
   - 回合完成后若存在 `request.gate`，调用 `ctx.host.runGate` 在有效工作目录执行验收并通过 `request.onGateResult` 上报。
   - Hub 重启后 `builtin:workflow` 发起 `request.reattach` 时，因 Turn-scoped 进程已随旧 Hub 进程退出，若目标子会话该 `requestId` 已有终态条目则直接返回已落盘结果；若回合中断未闭合则诚实结算为 `error`（`lastError: 'external_process_lost'`），交由工作流重试策略重新派发。
4. **`PluginServiceSpec` 对账与停用保护**：
   - 声明 `reconcileAfter: ['builtin:worktree', 'builtin:swarm']`。
   - Hub 重启进入 `reconcile()` 时，扫描 `ctx.sessionDoc` 与状态为 `working` / `blocked` 的 `acp:*` 会话：由于旧进程已退出，统一将其未闭合回合诚实结算为 `error`（`lastError: 'hub_restarted'`），推进 `completionSeq` / `stateChangeSeq` 并触发 `turn_settled`，使 `builtin:swarm` 与 `builtin:workflow` 立即感知并恢复。
   - 在途回合通过 `openPipeProcess({ detachable: false })` 与 `withTask` 自动纳入插件 `liveTasks`，执行期间停用插件被内核以 `409 plugin_has_live_tasks` 硬阻断；全部回合结束后可随时无痛停用。

---

### 编排联动与前端诚实适配

- **`builtin:swarm` 异构派工与运行中切模型**：
  - 在 [actions-worker.ts](../../packages/plugins/src/swarm/actions-worker.ts#L20-L24) 的 `DispatchInput` 与 `swarm_dispatch_worker` Schema 中新增可选 `runtime?: string`（如 `'acp:agy'`）。当目标运行时为外部驱动且同时传入 `forkFrom` 时，立即返回 `400 unsupported_runtime`。
  - `access === 'readonly'` 且协作组内存在其他成员的受管工作树时，`builtin:acp` 启动 `agy` 时通过 `additionalDirectories`（或 `--add-dir`）只读挂载同伴工作树路径，方便评审成员直接查阅 Diff。
  - `swarm_switch_worker_model` 更新成员 `model` / `thinkingLevel` 时直接更新会话配置，下一轮 `runTurn` 自动通过 `session/set_config_option` 生效；现有防哑巴退场与 `[blocker]` 升级依赖 `turn_settled` 钩子自动生效，零特判代码。
- **Web 端诚实界面适配**：
  - 会话顶栏、输入框菜单与时间线菜单根据 `ConversationSummary.runtimeDriver` 隐藏 `compact`、`rewind` 与 `fork` 操作入口（避免用户点击后遭遇 `400 unsupported_runtime`）。
  - 输入区模型选择器与新建会话/Profile 表单在选定 `acp:agy` 时，从 `builtin:acp.probe` 获取节点可用模型列表（探测不可用时允许输入自定义模型 ID 或使用节点默认模型），不再强制绑定 Hub `ModelRegistry`。

---

## 影响分析

- **`builtin:terminal` 与现有 `/ws/node-pipe` 调用方**：`killProcessGroup` 缺省为 `false`，现有终端插件（`detached: true, detachable: true`）保持仅向直接 `tmux -C` 客户端发 `SIGTERM` 的既有行为，零回归影响。
- **原生 `Pi` 会话与微内核吞吐**：`runtime_driver` 为 `NULL` 时完全沿用原路径，不增加额外数据库查询或 Hook 阶段；`pi-durable` 单一表结构、游标分页与 `FTS5` 索引保持不变。
- **远端 `@helmx/node` 守护进程**：新增 `killProcessGroup` 仅在收到显式参数时生效，不影响原生命令执行、文件读写与端口映射；向未升级的旧版远端节点派发 `acp:*` 会话时，在启动前同步返回 `409 node_upgrade_required`，不静默降级或回退本机。
- **文档与 CLI 门面同步**：按仓库约定，落地实现阶段需同步新增 `docs/plugins/acp.md`、更新 `docs/plugins/overview.md`（内置插件由 21 个增至 22 个）、中英文 `README.md`、`docs/README.md` 与 CLI 动态命令文档及快照测试。

---

## 发布

### 上线前检查

1. **数据库表结构**：确认 [sqlite.ts](../../packages/kernel/src/runtime/sqlite.ts) 的 `helmx_conversations` 包含 `runtime_driver TEXT` 列定义（遵循当前开发阶段不设历史兼容迁移层约定，开发库按标准流程重建）。
2. **依赖与构建**：确认 `packages/plugins/package.json` 声明 `@agentclientprotocol/sdk` 且无循环依赖；在独立工作树通过 `pnpm verify`（含 `build`、`typecheck:only`、`lint`、`check:hygiene` 与 `test:all:run`）。
3. **节点运行前置**：计划运行 `acp:agy` 的计算节点需安装 `agy`（实测验证基线 `1.5.25`）并完成本机登录（`agy acp --login`）；未安装 `agy` 的节点可继续正常运行原生 `Pi` 会话与 `builtin:terminal`。

### 发布顺序、观测与恢复方式

1. **发布顺序**：先部署并重启新版 `@helmx/hub`（含 `@helmx/kernel`、`@helmx/envfabric`、`@helmx/plugins`、`@helmx/web`）；在线远端 `@helmx/node` 由 `NodeAutoUpgradeCoordinator` 在空闲窗口自动热升级至含 `pipeProcessGroupKill` 的同版本包。节点完成升级前，发往该节点的 `acp:*` 请求确定性返回 `409 node_upgrade_required`。
2. **运行期观测入口**：通过 `builtin:acp.probe` 查看各节点 `agy` 版本、登录就绪态与模型探测结果；通过 `/api/events` 与系统日志监控 `acp_auth_required`、`mcp_callback_unreachable`、`node_acp_concurrency_limit`、`external_process_lost` 及 MCP 工具调用耗时。
3. **故障隔离与恢复**：
   - **插件级隔离**：若外部代理异常或协议变更影响业务，中止在途 `acp:*` 会话释放 `liveTasks` 后，可在插件中心直接停用 `builtin:acp`；停用后所有外部驱动入口即时消失，原生 `Pi` 会话、`Swarm` 原生派工与 `Workflow` 不受影响。
   - **版本回退与数据保留**：整包回退前先中止在途 `acp:*` 会话以确保进程组干净回收；历史外部会话已按标准 `helmx.input` / `pi.assistant` / `pi.tool-result` 格式落盘于 `pi-durable`，回退后历史时间线与 `FTS5` 搜索记录依然可读。

---

## 测试

所有新增自动化测试严格遵守仓库测试规范（`test` 与含清理逻辑的钩子显式传 `{ timeout: 60_000 }`），核心单测与集成测试使用确定性本地模拟 `ACP` 子进程脚本（复现 `initialize`、`server/discover`、`available_commands_update`、`session/new`、`session/load`、`session/request_permission`、`session/cancel` 与工具回调），不依赖公网大模型接口；涉及真实 `agy acp --stdio` 握手与登录态的用例归入受控本机集成验证。

| 验证域 | 前置条件与输入 | 目标路径 | 预期可观察结果 |
| :--- | :--- | :--- | :--- |
| 管道进程组清理与终端回归 | 分别以 `killProcessGroup: true`（派生孙子睡眠进程）和默认 `killProcessGroup: false` 启动 `openPipeProcess` 并调用 `close()` | `local-pipe.ts` / `env-rpc-pipe.ts` / `pipe-client.ts` | `killProcessGroup: true` 下父进程与全部孙子进程在宽限期内退出零残留；缺省 `false` 下仅终止直接子进程，不影响 `detached` 后台进程；旧节点缺能力位时返回 `409 node_upgrade_required` |
| 内核前置管道复用与操作拦截 | 创建 `runtimeDriver: 'acp:agy'` 会话，依次发送含 `@` 文件引用、图片附件、重复 `requestId` 与 `whenBusy: 'followUp'` 排队及撤回请求，再调用 `rewind` / `fork` / `compact` | `submit.ts` -> `conversation-input.ts` -> `ExternalSessionDriver` | 跳过 `ModelRegistry` 校验，附件/`@` 引用/幂等去重/`waitForInput` 与 `withdrawQueuedInput` 全部生效，标准条目落盘并进 `FTS5`；`rewind` / `fork` / `compact` 全部返回 `400 unsupported_runtime` |
| Turn-scoped 生命周期与冷恢复 | 完成首轮模拟 ACP 对话后核验子进程退出与 `liveTasks` 归零，再发第二轮追问 | `builtin:acp` -> `openPipeProcess` -> `session/load` | 首轮结束发送 `session/close` 后进程退出、节点 `blockingPipes` 归零且允许停用插件/自升级；第二轮自动拉起新进程并携带持久化 `acpSessionId` 调用 `session/load` 续接上下文 |
| Streamable HTTP MCP 网关与安全边界 | 模拟 ACP 进程依次向 MCP 路由发送 `server/discover`、`initialize`、`tools/list`、`tools/call`（含越权工具名、伪造令牌与 `GET`），并在无 `hubUrl` 节点发起含宿主工具的回合 | `builtin:acp` `ctx.route` -> `SecretStash` -> `executeExposedTool` | `server/discover` 返回 JSON-RPC `-32601` 且后续握手成功；授权工具在锁定 `conversationId` 下执行；越权/无效令牌返回 `401/403`，`GET` 返回 `405`，令牌在日志与事件流中脱敏为 `[REDACTED]`；回调不可达时直接报 `409 mcp_callback_unreachable` |
| 三层只读锁与全渠道权限审批 | 分别在 `readonly`（或 Plan Mode）与 `readwrite` 模式下模拟代理发出 `session/request_permission`；在 `readwrite` 下分别测试 Web `AskDock` 批准、外部 `HumanChannel` 后代 `answerAsk` 与新消息 `supersede` | `builtin:acp` -> `AskService` -> `HumanChannelHandle` | `readonly` 附带 `--sandbox` + `mode: 'plan'` 且写权限直接硬拒不建 `AskDoc`；`readwrite` 生成子会话 `AskDoc` 并允许祖先 `HumanChannel` 放行；被 `supersede` 或取消时发送 `session/cancel` 并拒绝权限 |
| `Swarm` 混编与防哑巴退场 | 主控调用 `swarm_dispatch_worker({ runtime: 'acp:agy', isolation: 'worktree' })`，分别模拟正常调 `swarm_board_post`、未发帖直接结束回合、以及传入 `forkFrom` | `builtin:swarm` + `builtin:worktree` + `builtin:acp` | `forkFrom` 报 `400 unsupported_runtime`；正常发帖唤醒主控；未发帖结束触发 `turn_settled` 自动执行单次续催或升级 `[blocker]`；`swarm_switch_worker_model` 变更在下轮经 `session/set_config_option` 生效 |
| `Workflow` `schema` + `gate` 与重启对账 | 调用 `subagent({ agentType: 'acp:agy', isolation: 'worktree', schema, gate })`，分别覆盖工具首调失败自愈、门禁失败、以及回合中途模拟 Hub 重启触发 `reconcile` 与 `reattach` | `RuntimeAgentSpawn` -> `builtin:acp` `onAgentSpawn` -> `runGate` | 代理经注入的 `register_structured_output` 完成自愈校验并返回结构化对象通过内核 Schema 校验；门禁失败报 `502 gate_failed`；重启后 `reconcile` 将未闭合回合诚实结算为 `hub_restarted` 并触发 `turn_settled` 供工作流恢复 |
| 启动噪声过滤、鉴权报错与并发上限 | 模拟代理在 `session/new` 推送 `> 64 KiB` `available_commands_update`；模拟未登录错误；同节点并发发起超过 `maxConcurrentTurnsPerNode` 的回合 | `builtin:acp` 协议状态机与并发控制 | `available_commands_update` 被丢弃不刷屏 SSE；未登录返回 `409 acp_auth_required`；超并发限额返回 `409 node_acp_concurrency_limit` |
