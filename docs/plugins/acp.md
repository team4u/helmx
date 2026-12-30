# 外部 ACP 编码代理（`builtin:acp`）

`builtin:acp` 将标准 stdio ACP（Agent Client Protocol）外部编码代理（`claude-agent-acp`、`codex-acp`、`agy` 及任意自定义 ACP CLI）作为**一等运行时模型供应商（`provider: 'acp'`）**接入 Helmx。启用代理并勾选模型后，即以 `acp/<agentId>/<modelId>`（无静态模型列表的 CLI 为 `acp/<agentId>/default`）暴露进全局 `ModelCatalog`，贯通主对话、待命页、Profile、Template、`builtin:tiers`、`subagent`、`SubagentWorkflow`、`isolation: 'worktree'` 与 `builtin:swarm`。

## 为什么好用 / 适用场景

- **统一模型寻址与档位路由**：外部 ACP 代理直接进入模型选择器、Profile 与 `builtin:tiers`（如 `tier/coding -> acp/codex/gpt-5.3-codex`），无需维护平行派工参数（旧 `agentType: 'acp:<id>'` 与 `<available_acp_agents>` 冗余提示词已移除）。
- **单轨接入 `pi-durable` 与跨模型无缝互切**：主对话、原生子会话与 Swarm Worker 选用 `acp/*` 模型时全部走唯一 `pi-durable` `GenerationTask` 状态机，支持同一会话内普通 LLM 与 ACP 代理自由互切、非系统消息游标精确对齐、基于插件无关能力 `HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID` 的首次 `session/new` `<= 8 KiB` `<helmx_session_context>` 与每回合 `<= 4 KiB` 动态 `turn_constraint` 组装（覆盖 `memory` / `plan` / `swarm` / `worktree` / `workflow` 5 个内置插件并严格排除宿主原生工具说明）、32 KiB 历史交接（单条工具输出头尾截断 `<= 1.5 KiB` 并附已执行 `[Executed: ...]` 摘要）、崩溃中断恢复、分叉会话 `acp_turns` 深拷贝继承与切回 LLM 时的 `<= 2 KiB` 工作区变更摘要注入。
- **主对话全量 `/api/mcp` 能力平权与只读模式热保持**：顶层主会话的 ACP 代理保留自身原生编码工具，同时经统一受限 `hxr~` 令牌（绝不签发全路由 `hxp~`）按 `Profile.skills` 挂载 `/api/mcp`，可发现并调用 `core:*`、业务插件与编排动作（含 `builtin:workflow.subagent`、`builtin:workflow.run_graph`、`swarm`、`worktree`、`plan`、`steps`、`tiers`）；子代理会话继续维持防套娃收紧策略，活跃 Swarm Worker 通过通用 `helmx.external-mcp-extra-actions` 能力获得黑板协同动作；严守 `409 self_mutation_forbidden` 与 `/api/mcp` 实时 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 拦截（`tools/list` 与 `tools/call` 动态生效，切换 `/plan` 只读模式不再变更 `mcpAllowKey` 或重启热保活进程，同时以 `session/set_mode` 协议切换、写权限审批降级人工 `AskDoc` 与本轮只读约束三层兜底）。
- **原生时间线融合与界面诚实展示**：模型选择器将 `acp/*` 模型无缝融入统一可用模型列表（无独立分组或多余徽章），上下文压缩模型选择器自动过滤 `executionMode === 'agent_turn'` 模型；ACP 回合通过统一的 `turnTrace` 通道将归一化后的工具步骤（`bash` / `read` / `write` / `edit` / MCP 工具）与 `thinking` / `text` 按 `afterContentIndex` 交错组装，再由会话时间线统一展示执行过程与回复（直接复用原生 `BashBody` / `ReadBody` / `WriteBody` / `EditBody` 与 `TurnTouchedFilesBar`），零平行对话抽屉与冗余托盘；文件编辑优先采用 `rawOutput.metadata` / `rawInput` 中的 `@@` 补丁，对 ACP 整文件 `content[type='diff']` 按 `±3` 行窗口与偏移补偿计算真实文件行号，多文件补丁（`diff --git` / `*** Begin Patch` / Codex `changes[]`）按文件拆分展示，对无文件坐标的局部替换诚实标为 `lineNumbersKnown: false` 隐藏假行号且不误跳第 1 行；底部 `COMPOSER_STATUS_SLOT` 按 Quiet Surface `helmx-toolbar-pill` 样式仅在收到上游 ACP `usage_update` 或 `hub_url_missing` 时出现：直接显示 `2.3%/1M` 或 `24.5k` 等文字读数，`>70%` 使用警告色，`>90%` 使用高压色。`hub_url_missing` 时显示「MCP 未连通」提示。点击打开 Popover 展示上游上下文占用、最近回合用量、进程态、MCP 状态与节点/目录，静默健康时返回 `null` 零噪音。
- **严守合规与诚实边界**：仅使用标准 ACP JSON-RPC 2.0 与官方公开 CLI 参数；`initialize.clientInfo` 如实申报 `{ name: 'helmx', version }`，零二进制补丁、零伪造 IDE 身份、零私有数据库访问、零 `PATH` 劫持。

## 快速上手

### 1. Web 界面配置代理

1. 点击左侧 Activity Rail 的「**ACP 代理**」（路由 `#/views/builtin:acp/acp`），或按 `Mod+K` 执行「**新建 ACP 代理**」；在插件中心打开「外部 ACP 代理」详情弹窗点「打开视图」即直达（摘要式的设置面板只是重复同一跳转，已不再注册），模型中心 `acp` 供应商抽屉同样列出已启用代理并可「管理 ACP 代理」。
2. 点击顶栏「新建代理」打开`<ModalDialog>`：
   - 可点击顶部**快捷预设**（Claude Code、Codex、Antigravity、Grok）一键预填命令与推荐环境变量；
   - 选择默认运行节点（`local` 或在线远端 `@helmx/node`）及可选默认工作目录 `defaultCwd`；
   - 按需填写非敏感 `env` 与敏感 `secretEnv`（只写不回显，存 `ctx.host.secrets`）；
   - 选择审批模式：`auto`（普通工具权限自动放行）或 `ask`（转发至 `AskDoc` 审批）；
   - 点击「探测模型」调用 `builtin:acp.probe` 拉取 CLI 版本、恢复/图片/HTTP MCP 能力与可用模型列表；
   - 勾选开放模型白名单并保存——`acp.save` 立即刷新 `acp` 运行时模型目录并广播 `models.changed`。
3. 回到对话输入框模型选择器，直接选中 `acp/<agentId>/<modelId>`（或在 `builtin:tiers` 绑定 `tier/<id>`）即可对话或派工。

### 2. CLI 管理与使用

```bash
# 探测本机 agy 的版本、能力与可用模型
helmx acp probe --node-id local --command agy --args '["acp"]' --json

# 保存配置并勾选允许的模型白名单（自动刷新 acp 模型目录）
helmx acp save \
  --id agy \
  --name "Antigravity CLI" \
  --default-node-id local \
  --default-cwd /srv/repo \
  --command agy \
  --args '["acp"]' \
  --selected-models '[{"id":"gemini-3-pro","displayName":"Gemini 3 Pro","supportedThinkingValues":["low","high"]}]' \
  --default-model-id gemini-3-pro

# 查看已配置代理与活跃/热保活进程计数（密钥仅显示变量名 secretEnvKeys）
helmx acp list --json

# 优雅回收空闲热保活进程（不中断正在执行的回合）
helmx acp park --agent-id agy

# 删除代理配置、关闭空闲进程、清理关联密钥并刷新模型目录（在途时报 409 acp_agent_busy）
helmx acp remove --id agy
```

配置启用后，即可在所有模型入口统一寻址：

- **主对话**：在输入框选中 `acp/agy/gemini-3-pro`（或指向它的 `tier/coding`）直接多轮对话，支持随时与普通 LLM 互切。
- **子代理 / 工作流 / Worktree / 门禁 / Schema**：`subagent({ model: 'acp/agy/gemini-3-pro', effort: 'high', isolation: 'worktree', gate, schema, prompt })` 或 `model: 'tier/coding'`（省略 `nodeId`/`cwd` 时由 `priority: 250` 钩子按完整模型继承链预解析并补齐 `defaultNodeId` 与同节点 `defaultCwd`）。
- **Swarm 异构成员**：`swarm_dispatch_worker({ name: 'coder', model: 'acp/agy/gemini-3-pro', isolation: 'worktree', prompt })` 或 `model: 'tier/coding'`（需目标 CLI 声明 `mcpCapabilities.http: true`）。

## 核心机制与安全边界

### 资源授权

在[资源授权策略](../guides/resource-access.md)中，代理范围为 `builtin:acp / agent / <代理 ID>`，上级为 `builtin:acp / agents / all`。节点 `core:nodes / node / <节点 ID>` 及会话单独授权。

| 入口 | 权限与范围 |
| --- | --- |
| `list`、公开配置、供应商模型投影 | 代理和默认节点均需 `read`。清单和公开配置会隐藏无权读取的其他节点上的探测记录。进程计数只汇总可读代理中实际节点、所属会话也可读的进程。 |
| `save`、`remove` | 代理 `manage` 和默认节点 `run`。修改默认节点时检查新旧节点。如果操作需要回收进程，还会检查相应进程的控制权限。 |
| `probe` | 指定 ID 时需要该代理 `manage`，未指定 ID 时需要 `agent / @probe` 的 `manage`。使用已有配置时检查默认节点 `run`，并在读取密钥和启动 CLI 前检查实际节点 `run`。CLI 可被参数覆盖，且探测能更新配置，因此只读调用不能执行。 |
| `park` | 指定代理时检查该代理 `control`，未指定时检查 `agent / @pool` 的 `control`。指定节点也需要节点 `control`。先检查所有匹配进程的代理、节点、会话 `control`，再关闭空闲进程。 |
| 子代理启动与模型执行 | 派发时检查父会话、代理和目标节点 `run`。执行时复核实际会话、代理和实际节点的 `run`，包括排队后、创建进程、冷恢复、热复用、每次发送 `session/prompt` 和处理权限请求。MCP 动作清单受原始委托上限约束。 |

公开的 `acp_runtime` 和 `acp_turns` 遵循会话可见性，并按绑定的代理和执行节点逐条检查 `read`。跨模型交接的工具摘要也按当前权限筛选。撤权作用于下一次检查，无法撤回已经发给外部 CLI 的内容。空闲进程在复用或定期清理时重新校验，失去权限的进程会被关闭并释放令牌。

### 1. 运行时 Provider 与无状态补全门禁

- `builtin:acp` 通过 `ctx.provider(acpProvider, { executionMode: 'agent_turn', disableAutoCompaction: true, statelessCompletionErrorCode: 'acp_stateless_completion_unsupported', turnTrace: { liveDoc: 'acp_runtime', archiveDoc: 'acp_turns' } })` 注册单一供应商 `acp`。
- `acp.probe` 会捕获探测期间上游发出的 `usage_update.size` 并回填至对应激活/唯一模型的 `contextWindow`；上游未上报真实窗口大小时，内部填占位正数并打标 `helmxContextWindowKnown: false`，对外 `ModelCatalogEntry` 省略 `contextWindow`，绝不伪造上下文百分比；同时透出 `helmxDefaultNodeId` / `helmxDefaultCwd` 供待命页无耦合初始化节点与目录。
- **逐模型思考档位探测、内联后缀锁定、家族聚合与动态 `configOptions` 协商**：当 `session/new` 提供标准 `configOptions`（`category: 'model'`）时，以其为唯一权威模型目录，仅从旧版 `models.availableModels` 回填缺失的 `contextWindow` 等元数据而不引入重复的档位后缀模型；优先读取各模型选项自带的逐模型能力声明（顶层或 `_meta.supportedThinkingValues` / `_meta.defaultEffort`，显式空数组 `[]` 视为确认不支持思考档位），对未自带逐模型声明的裸模型在 `acp.probe` 阶段通过标准 ACP `session/set_config_option` 逐一探测真实 `thought_level` 支持集合与默认档位（兼容 RPC 响应与 `config_option_update` 通知，静态服务返回 `{}` 时保留会话级回退；按 `id` 重探时同步刷新已勾选模型能力元数据且绝不自动增删白名单）。探测阶段永不把会话级 `thought_level` 广播到带内联档位后缀（`-(minimal|low|medium|high|xhigh|max)`）的模型上；当上游扁平列表存在同一基础模型的 `>= 2` 个不同档位后缀变体且无裸模型 ID 时自动聚合为单一家族模型（记录 `effortModelIds` 与 `defaultEffort`），单变体后缀模型保持锁定为 `reasoning: false`。运行时按槽位实时跟踪 `session/new` / `load` / `resume` / `set_config_option` 响应与 `config_option_update` 通知，对家族模型、内联锁定模型（忽略会话默认 `thinkingLevel`，避免降级）和裸模型（仅在最新 `configOptions` 声明 `thought_level` 时经 `closestEffort` 协商，无该项时静默跳过）走三路确定性路由。
- `completeSimple` / `ctx.host.completeText` 等无状态补全入口（`ctx.host.resolveTurnRequest(signal)` 为 `undefined`）一律拒绝并返回 **`409 acp_stateless_completion_unsupported`**，绝不拉起子进程；`defaultCompactionModel` 拒绝 `agent_turn` 模型（`400 compaction_model_unsupported`），自动阈值压缩对 `acp/*` 动态关闭。
- 若将全局 `defaultModel` 设为 `acp/*`，建议同时在设置中配置一个可用 LLM 作为 `defaultCompactionModel`（以及按需为 `builtin:title` / `builtin:btw` 配置独立 LLM）。

### 2. 节点归属、游标同步与崩溃恢复

- **已有会话零漂移**：已有会话的 ACP 回合严格在 `(turnCtx.nodeId, turnCtx.cwd)` 执行，绝不漂移到 `defaultNodeId`/`defaultCwd`。
- **剔除 `role === 'system'` 的游标哈希与插件无关外部上下文组装**：在私有持久 `ctx.sessionDoc('acp_session', null, { public: false, durable: true })` 保存 `{ agentId, acpSessionId, nodeId, cwd, syncedNonSystemCount, syncedNonSystemHash, mcpAllowKey, mcpStatus, inFlight, resumable, loadable }`，过滤全部 `role === 'system'` 消息以避免动态系统段或记忆更新误触发重建。外部上下文通过通用能力 **`HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID`**（`helmx.external-agent-context`，零插件 ID 硬编码，按 `(priority DESC, pluginId ASC, id ASC)` 确定性排序、逐块脱敏与 UTF-8 公平配额分配，且单插件故障隔离、中止信号透传）分两类作用域注入：
  - **`session_open`（`<= 8 KiB`）**：仅在全新 `session/new` 槽位就绪并确认真实 `slot.mcpStatus === 'mounted'` 后收集，与 Profile 系统提示一同封装为 `<helmx_session_context>`（热复用与冷恢复绝不重复注入）；
  - **`turn_constraint`（`<= 4 KiB`）**：每次普通回合、冷恢复与回合内 Steer 接力实时刷新并前置至当轮请求，无需重启热保活进程；当会话处于只读态且无非空贡献声明 `coversReadOnly: true` 时自动回退前置通用 `<read_only_mode>`。
  - **已接入的 7 个内置插件提供方**（均严格不泄漏 `update_memory`、`run_action`、`load_skill`、`ask_user`、`plan_save`、`plan_propose` 等宿主原生工具名）：
    1. `builtin:memory`（`session_open`，`priority: 100`）：顶层启用记忆会话注入 `<memory>`、`<memory_topics>`、`<memory_assets_missing>` 及按真实 MCP 投影适配的调用指引（MCP 未挂载时零幻影提示，空白记忆仅在 MCP 连通时注入 `<memory_guide>`）；
    2. `builtin:plan`（`turn_constraint`，`priority: 100`，`coversReadOnly: true`）：规划只读模式下注入外部代理专用 `<plan_mode>` 约束并覆盖通用 `<read_only_mode>`；
    3. `builtin:swarm`（`priority: 80`）：活跃组内 Worker 经 `session_open` 注入角色协作规则，Coordinator 经 `turn_constraint` 热切换 `<active_swarm_group role="coordinator">`（按需指引 `core:skills.read` 与真实 MCP 工具名）；
    4. `builtin:worktree`（`session_open`，`priority: 60`）：按 `conversationId` 或 `(nodeId, cwd)` 为受管工作树会话注入 `<worktree_context>`；
    5. `builtin:projects`（`turn_constraint`，`priority: 60`）为项目成员提供当前项目的共享说明、资源索引与可用查询入口。
    6. `builtin:collaboration`（`priority: 59`）仅在 `session_open` 说明如何提议讨论。只有当前会话有待回报委托且可使用回报工具时，才通过 `turn_constraint` 提醒回报。
    7. `builtin:workflow`（`session_open`，`priority: 50`）：为受管分叉子代理注入 `<forked_subagent_context>`。
  - **浏览器安全 MCP 工具投影单真源**：`@helmx/protocol`（同步经 `@helmx/protocol/browser` 导出）提供纯 JS、零 Node/TypeBox/pi 依赖的 `resolveMcpToolProjection` 与 `createExternalMcpActionToolResolver`（`MCP_DIRECT_TOOL_LIMIT = 12`、`MCP_META_TOOL_NAME = 'helmx_action'`），由 `@helmx/hub-http` `/api/mcp` 与 `builtin:acp` 共同消费，确保外部上下文指引的直接工具名或 `helmx_action` 元工具调用方式与 `/api/mcp` 实际暴露清单完全一致。
- **四路确定性路由**：
  1. **正常连续多轮**：`inFlight === false`、身份/权限一致、前缀哈希吻合且尾部仅新增用户输入 → 优先热复用（或 `session/resume` / `session/load` 冷恢复），仅发增量用户输入；
  2. **跨模型切入 / `rewind` / `reset` / `compact` / 目标或权限变更**：销毁旧槽位、`session/new` + 受 **32 KiB** 预算约束的 `<conversation_history_handoff>`（单条 `toolResult` 头尾截断 `<= 1536 B`、已归档 ACP 助手消息附 `<= 300 B` `[Executed: ...]` 摘要，超预算保留首尾并显式标明省略消息数）；若已有对话仅因 `mcpAllowKey` 变化（如 Profile 技能调整）重建，发出 `info` 通知说明已应用最新 MCP 权限；
  3. **不可恢复进程丢失**：热槽位已回收且 `resumable === false && loadable === false` → `session/new` + 历史交接重建，并发出 `info` 通知；
  4. **半途崩溃恢复**：发 `session/prompt` 前落盘 `inFlight: true`，正常结算置 `false`；检测到 `inFlight: true` 时禁止盲目增量续发，尝试冷恢复（附 `<interruption_recovery>` 提示）或重建并向用户发出可观测通知。
- **三层只读模式集成（零插件 ID 硬编码）**：通过通用 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 能力检测会话只读态，解耦瞬态只读门禁与静态 `hxr~` `mcpAllowKey`（进出 `/plan` 全程保留同一热保活进程，`/api/mcp` 在 `tools/list` 与 `tools/call` 实时拦截非幂等写动作）：① 协议层解析 `SessionModeState`（`modes.availableModes` / `currentModeId`），命中 `plan`/`read_only`/`architect` 时原地调用 `session/set_mode` 切入、退出时切回默认模式；② 权限桥接层在只读态下对非纯只读工具（`read`/`search`/`think` 之外）禁用 `approvalMode: 'auto'` 并升级为带只读警示的人工 `AskDoc` 审批；③ 提示词层通过 `HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID` 的 `turn_constraint` 注入规划专用 `<plan_mode>`（声明 `coversReadOnly: true`），无覆盖提供方时自动回退前置通用 `<read_only_mode>` 约束。
- **副作用防自动重放护栏、按需 Form Elicitation 与坏槽位自愈**：按 `taskId` 记录是否已发出 `session/prompt`；发出后进程异常退出时返回不可重试终端错误，使回合直接进入 `error` 态待人类核查工作区后再决定是否执行 `continue`，绝不自动重放。仅对人类顶层交互会话在 `initialize` 中声明 `clientCapabilities.elicitation.form`（探测与后台无头子会话不声明，且不声明 `url` 模式），支持 `oneOf`、`array` 多选与 `_other` 伴生自由文本回填，权限审批透出 `_meta['agy.security.warning']` 警示且 `interaction_*` 严格限定预设选项。同时自动过滤上游中间空输出重试噪音行，识别 401 / `Failed to rebuild agent` / session 失效等软错误，在判定上游会话损坏时立即销毁热槽位并清空 `acp_session` 绑定，确保下轮干净重建。
- **回合内 Steer 接力（标准 ACP v1）**：在途 ACP 回合收到 `whenBusy: 'steer'`（含 queued `followUp` 经 `promote` 升级，所有来源全平权）时，仅使用标准 ACP v1 `session/cancel` 软中断当前 `session/prompt` 并在 `cancelDrainMs` 窗口内排空（若处于 `awaiting_ask` 则先由 `whenPendingAsk: 'supersede'` 取消 `AskDoc`）。排空结束后原子消费仍保留的 steer（自然合批快速连发、跳过排空期间被撤回的消息），在同一 `streamSimple` 流与同一 `live.run` 内记录精确 `steeredInputs: [{ entryId, afterContentIndex }]` 锚点并实时发布到 `acp_runtime.activeTurn`（时间线无跳变）：若热槽位在排空窗口内收敛，复用同一热进程并前置 `<= 3 KiB` 的 `<steered_turn_context>`（原请求摘要、中断前工具状态与部分输出尾部）继续执行；若上游 CLI 挂起导致排空超时，诚实销毁旧槽位并在同一循环内新建槽位 + 32 KiB 历史交接续跑。回合最终结算时将已消费 steer 纳入 `acp_session` 游标，使下一轮普通输入继续命中 `incremental_warm`。`followUp` 不触发 `session/cancel`、在整轮结束后顺序执行；显式 `abort` 始终优先生效并按硬中止结算 `aborted`。

### 3. 纯净流式输出、轨迹双通道与切回 LLM 衔接

- **纯净 `AssistantMessage` 与精确块切分**：仅流式发出 `thinking_delta` + `text_delta`（回合以 `stopReason: 'stop'` 与真实 `usage` 结算，不写无配对的裸 `toolCall` 块，也不把机器日志摘要拼进助手正文）；每次出现新工具调用（`toolCallId` 首次出现或权限请求）时立即切分闭合当前 `thinking` / `text` 块并记录精确的 `afterContentIndex = partial.content.length`，供宿主时间线按原生顺序交错渲染。
- **实时/归档分离的零抖动轨迹通道与分叉继承**：进行中的 `activeTurn` 仅写入内存态 `ctx.sessionDoc('acp_runtime', null, { public: true, durable: false })`（零回合中 SQLite 抖动、保持 `settledTimelinePrefix` 引用稳定）；回合结算时才一次性归档至持久 `ctx.sessionDoc('acp_turns', null, { public: true, durable: true })`（上限 50 轮，记录 `assistantEntryId` 与归一化 `toolSteps`）；通过 `conversation.fork` 创建分叉会话时，服务端幂等深拷贝源会话截至 `forkedFrom.entryId` 的归档 `acp_turns.turns`（不复制 `acp_session` 或 `lastBinding`），确保源会话后续删除、撤回或滚动淘汰不影响分叉子会话的工具轨迹；`pi.reset` 自动清空 `acp_turns.turns`，`helmx.rewind` 按 `omittedEntryIds` 精确裁剪被撤回的归档回合（回合上的 `llmHandedOverAt` 标记随回合保留）；全生命周期捕获上游 `usage_update` `{ used, size }` 并与回合计费 `usage` 严格分离，结算或异常结束时持久化至 `acp_turns.lastBinding`。
- **按需工作区摘要**：仅在切回非 `acp/*` 模型且存在未被普通 LLM 吸收的 `acp_turns` 工具记录时，`onBeforeTurn` 注入 `<= 2 KiB` 只读 `<acp_workspace_summary>` 段落；连续 ACP 对话或无新轨迹时零注入。摘要在交给 LLM 的当下就记为已交付（标记写在归档回合上，不依赖回合结算钩子，Hub 重启或插件重载后结论不变）：接收它的那个 LLM 回合每次模型请求都保留该段落，之后的回合即使紧跟着开始也不会重复拿到；该回合失败或被中止同样视为已交付，包括模型请求发出前就失败的情况，不会补发。归档写满导致标记写不进去时，本次插件实例内仍视为已交付，插件重载或 Hub 重启后至多再交付一次；Hub 若恰好在回合结算计数落盘前异常退出，重启后的下一个回合也可能再收到一次。分叉继承的归档不带回已交付标记。

### 4. 统一 `hxr~` 令牌、MCP 就绪校验、FIFO 容量排队与归档回收

- 主会话与子会话统一仅签发内存态 `hxr~` 受限令牌（绑定 `nodeId`、`conversationId`、不可伪造 `principal` 与精确 `allowActions`），绝不签发全路由 `hxp~`。
- 目标 CLI 不支持 HTTP MCP 时记录 `mcpStatus: 'unsupported'`，本地实例未发布回连地址或远端节点未上报可达 `hubUrl` 时记录 `mcpStatus: 'hub_url_missing'`，不挂载 MCP，也不从进程环境或默认端口猜测地址；同时提供 `helmx.model-mcp-readiness` 能力供协作插件前置校验（对 `supportsMcpHttp === false` 报 `409 acp_mcp_http_unsupported`，对远端缺 `hubUrl` 报 `409 acp_remote_hub_url_missing`）。
- 同步阻塞嵌套派发与当前运行父槽位同属一个 `agentId` 的子代理且剩余非可淘汰槽位不足时，在 `onAgentSpawn` (`priority: 250`) 提前返回 **`429 acp_nested_capacity_risk`** 防止自锁；并发异步会话（如主对话、后台 subagent 与 Swarm Worker）在 `maxConcurrentSessions` 占满时进入按 `agentId` 隔离的可取消 FIFO 等待队列，槽位转为空闲/关闭/打开失败时立即按顺序唤醒，支持 `AbortSignal` 即时取消（代理停用或移除时立即拒绝排队项）。
- 当 `conversation.upsert` 表明会话已归档（`tags` 新增 `swarm-worker-archived` 或不再持有额外 MCP 动作）时，自动优雅回收该会话的空闲热保活进程并吊销其 `hxr~` 令牌，避免闲置子进程驻留内存。

## 公开动作与 CLI 速查

本插件暴露 **5 个**公开 `ctx.action`（`visibility: 'public'`）并自举受管技能 **`acp`**：

| 动作 | CLI 命令 | 幂等 | 说明 |
| :--- | :--- | :---: | :--- |
| `list` | `helmx acp list` | 是 | 列出可读的 ACP 代理摘要（不含明文密钥）及可见在途/热保活进程计数 |
| `probe` | `helmx acp probe [--id <id>] [--node-id <id>] [--cwd <path>] [--command <cmd>] [--args <json>]` | 否 | 探测目标节点 ACP CLI 版本、恢复/图片/HTTP MCP 能力与可用模型，支持与界面相同的 `secretEnv` 参数 |
| `save` | `helmx acp save --id <id> --name <name> [--default-node-id <id>] [--default-cwd <path>] --command <cmd> [--args <json>] --selected-models <json>` | 否 | 新增或更新代理配置、默认节点/目录与模型白名单，立即刷新 `acp` 目录（在途时报 `409 acp_agent_busy`） |
| `remove` | `helmx acp remove --id <id>` | 否 | 删除代理配置、关闭空闲进程、清理关联密钥并刷新 `acp` 目录（在途时报 `409 acp_agent_busy`） |
| `park` | `helmx acp park [--agent-id <id>] [--node-id <id>]` | 否 | 优雅关闭空闲热保活进程（可选按代理或节点过滤，跳过在途执行） |

## 存储与生命周期

| 存储项 | 载体 | 回收与对账策略 |
| :--- | :--- | :--- |
| 代理配置与模型白名单 | `ctx.doc('agents', ..., { public: true, durable: true })` | 低频配置（不含明文密钥），随 `save` / `remove` / `probe` 更新并刷新 `acp` 模型目录 |
| 进程池计数摘要 | `ctx.doc('status', ..., { public: true, durable: false })` | 内存态，仅记录每代理 `{ active, idle }` 计数，不落盘 |
| 会话绑定游标 | `ctx.sessionDoc('acp_session', null, { public: false, durable: true })` | 单会话私有持久化，随会话删除同事务级联清零 |
| 工具轨迹归档与最后绑定 | `ctx.sessionDoc('acp_turns', null, { public: true, durable: true })` | 单会话公开持久化（仅存 `{ turns, lastBinding }`，最多保留 50 轮归档，回合结算时一次性落盘），随 `pi.reset` 清空、`helmx.rewind` 裁剪、会话删除同事务级联清零 |
| 实时进程态、MCP 与在途轨迹 | `ctx.sessionDoc('acp_runtime', null, { public: true, durable: false })` | 单会话内存态（含 `activeTurn` 与实时归一化 `toolSteps`），零回合中 SQLite 写入，进程回收/关闭或 Hub 重启自动回落 `standby` |
| 敏感环境变量 | `ctx.host.secrets`（`env:<agentId>:<VAR>`） | `0600` 凭据存储 + `SecretStash` 逐值脱敏；`remove`/`stop()` 释放句柄 |

ACP 权限审批、`interaction_*` 提问和表单 elicitation 卡只在对应请求仍有接收方时有效。Hub 重启时会将这些挂起的 `AskDoc` 标为 `superseded`。

停用 `builtin:acp` 时：若存在在途回合或挂起 `AskDoc` 审批，由 `RuntimeProviderTracker` 与 `acp-pool` `liveTasks()` 硬阻断 `409 plugin_has_live_tasks`；空闲停用后 `acp/*` 从模型目录与选择器即时消失，关联 `tier/*` 标记不可用，动作、CLI、受管技能与 UI 贡献即时卸载，零残留。
