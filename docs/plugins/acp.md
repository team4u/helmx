# 外部 ACP 编码代理（`builtin:acp`）

`builtin:acp` 为 Helmx 提供显式 Opt-In 的外部 ACP（Agent Client Protocol）编码代理目录与运行时驱动，支持将标准 stdio ACP CLI（`claude-agent-acp`、`codex-acp`、`agy` 及任意自定义 ACP CLI）单轨接入既有的 `subagent`、`SubagentWorkflow`、`isolation: 'worktree'`、`gate`、`schema` 与 `builtin:swarm` 异构对等协同，无需造平行派工轮子。

## 为什么好用 / 适用场景

- **单轨接入既有编排，零平行派工界面**：通过 `onAgentSpawn`（`agentType: 'acp:<id>'`）与 `helmx.swarm-member-driver` 能力直接接入 `builtin:workflow`、`builtin:worktree` 与 `builtin:swarm`，原生复用自动后台唤醒、隔离 Git Worktree、验收门禁 `gate`、结构化输出 `schema`、热/冷 `resume`、`<ExecutionCard>`、工作树 Diff 与 Swarm 编排面板；同时为 `subagent` 与 Swarm 外部成员统一按父/角色 `Profile.skills` 自动挂载 `/api/mcp`（含 `builtin:notes`、`builtin:memory` 等默认激活业务插件与未来第三方插件）。
- **外部代理满血原生执行**：外部 ACP CLI 直接在目标 `(nodeId, cwd)`（本机或远端 `@helmx/node` 经 `openPipeProcess` `/ws/node-pipe`）中使用自身原生工具读写代码与执行命令。
- **显式 Opt-In、默认空白零打扰**：默认配置 `agents: []`，不扫描 `$PATH`；已启用代理数为 `0` 时 `before_turn` 零提示词注入；配置并启用代理后注入严格字节恒定的 `<available_acp_agents>` 目录（不含动态运行态字段，避免击穿主会话 Prompt Prefix Cache）。
- **Swarm 异构外部成员 + Streamable HTTP `/api/mcp`**：支持在 Swarm 协作组中通过 `swarm_dispatch_worker({ agentType: 'acp:<id>' })` 招募外部 ACP 代理作为正式成员；Hub 为每个外部成员签发内存态独立 `hxr~` 受限过程令牌并经标准 ACP `session/new.mcpServers` 注入 `/api/mcp`，成员可直接通过 MCP 发黑板帖、读写协作板并自动唤醒主控或对等成员，归档或结单时立即吊销令牌。
- **严守合规与诚实边界**：仅使用标准 ACP JSON-RPC 2.0 与官方公开 CLI 参数；`initialize.clientInfo` 如实申报 `{ name: 'helmx', version }`，零二进制补丁、零伪造 IDE 身份、零私有数据库或未公开接口访问、零 `PATH` 劫持。

## 快速上手

### 1. Web 界面配置代理

1. 点击左侧 Activity Rail 的「**ACP 代理**」（路由 `#/views/builtin:acp/acp`），或按 `Mod+K` 执行「**新建 ACP 代理**」，也可在设置页的「ACP 代理」摘要卡片跳转。
2. 点击顶栏「新建代理」（或空态页的 **Claude Code** / **Codex** 快捷入口）打开右侧 `<DetailDrawer>`：
   - 可点击顶部的**快捷预设**（**Claude Code** `claude-agent-acp`、**Codex** `codex-acp`、**Antigravity** `agy acp`、**Grok** `grok agent stdio`）一键预填命令与推荐环境变量（如 Codex 附带 `NO_BROWSER=1`、Antigravity 附带 `AGY_CLI_DISABLE_AUTO_UPDATE=true`），自动复用本机登录态，仅 API Key 模式需在下方添加对应密钥；同时保留已选运行节点与工作目录；
   - 选择默认运行节点（`local` 或在线远端 `@helmx/node`）及可选默认工作目录 `defaultCwd`（远端节点留空时，跨节点派工须显式传入 `cwd`）；统一采用标准 ACP 按需惰性鉴权（优先复用本机登录态，仅返回 `-32000`/`-32001` 时按非交互密钥优先尝试 `authenticate`），并自动兼容 `claude-agent-acp` 的 `effort` 思考档位与 `_meta.modelState`；
   - 按需填写非敏感 `env` 与敏感 `secretEnv`（只写不回显，存 `ctx.host.secrets`）；
   - 选择审批模式：`auto`（普通工具权限自动放行）或 `ask`（转发至父会话 `AskDoc` 审批）；
   - 点击「探测模型」实时调用 `builtin:acp.probe` 拉取该节点 CLI 版本、恢复/图片/HTTP MCP 能力与可用模型列表；
   - 勾选开放给派工的模型白名单并指定默认模型，保存生效。

### 2. CLI 管理与派工

```bash
# 探测本机 agy 的版本、能力与可用模型
helmx acp probe --node-id local --command agy --args '["acp"]' --json

# 保存配置并勾选允许的模型白名单（敏感变量仅在终端 CLI 或 Web UI 录入；远端节点建议同时配置 --default-cwd）
helmx acp save \
  --id agy \
  --name "Antigravity CLI" \
  --default-node-id local \
  --default-cwd /srv/repo \
  --command agy \
  --args '["acp"]' \
  --selected-models '[{"id":"gemini-3-pro","displayName":"Gemini 3 Pro"}]' \
  --default-model-id gemini-3-pro

# 查看已配置代理与活跃/热保活进程计数（密钥仅显示变量名 secretEnvKeys）
helmx acp list --json

# 优雅回收空闲热保活进程（不中断正在执行的任务）
helmx acp park --agent-id agy

# 检视某次外部执行的工具轨迹、思考摘要、输出预览与 token 用量
helmx acp inspect --execution-id <executionId> --json

# 删除代理配置、回收空闲进程并清理关联密钥（有在途任务时报 409 acp_agent_busy）
helmx acp remove --id agy
```

配置启用后，即可直接通过既有编排能力派工：

- **单次子代理 / 工作树隔离 / 门禁**：`subagent({ agentType: 'acp:agy', model: '<已勾选模型>', effort?, nodeId?, cwd?, isolation: 'worktree', gate?, schema?, prompt })`（省略 `nodeId` 时回退 `defaultNodeId`；省略 `cwd` 且目标节点等于 `defaultNodeId` 时回退 `defaultCwd`，显式 `cwd` 始终优先；远端节点未配 `defaultCwd` 时须显式传 `cwd`）
- **多轮追问与重启后冷恢复**：`subagent({ agentType: 'acp:agy', resume: '<executionId>', prompt })`（热进程优先复用，空闲回收或 Hub 重启后自动走 `session/resume` / `session/load` 并无条件重设模型与思考档位；禁止变更 `nodeId`/`cwd`，否则报 `409 resume_cwd_conflict`）
- **Swarm 异构成员**：`swarm_dispatch_worker({ name: 'coder', agentType: 'acp:agy', model: '<已勾选模型>', nodeId?, cwd?, isolation: 'worktree', prompt })`（需目标 CLI 声明 `mcpCapabilities.http: true`，同样复用 `defaultNodeId` / `defaultCwd` 规则）

## 核心能力与工作机制

### 1. 两段 `onAgentSpawn` 协同与进程池治理

- **前置节点与目录补齐（`priority: 250`）**：在 `builtin:worktree`（`priority: 200`）之前为新建 `acp:<id>` 请求按单真源规则补齐 `agent.defaultNodeId` 与同节点 `agent.defaultCwd`（仅当目标节点等于 `defaultNodeId` 且未显式传 `cwd` 时生效，绝不跨节点泄漏），并复核父会话 `Profile.restrictToCwd`，确保隔离工作树始终分配在正确节点与目录。
- **主执行认领（`priority: 100`）**：校验代理启用状态、模型白名单（拒绝 `tier/*` 引用并显式报 `400 acp_model_not_allowed`）、思考档位合法性及 `resume` 目标不可变性。
- **`detachable: true` + `liveTasks` 精确阻断**：子进程以 `detachable: true` 托管，空闲热保活进程不阻塞插件停用与节点排空；在途（`running` / `awaiting_ask`）执行由 `acp-pool` 的 `liveTasks()` 精确上报，硬阻断停用/重载（`409 plugin_has_live_tasks`）。
- **单槽位串行与容量上限**：同一 `executionId` 并发重入报 `409 subagent_in_use`；单代理活进程达到 `maxConcurrentSessions`（默认 `4`）时按 LRU 关闭最久未活跃的空闲进程，全忙时报 `429 acp_agent_capacity_exhausted`。
- **120s 不活跃看门狗与 `agy` 软错误识别**：运行期间连续 `120s` 无有效文本/思考/工具进度自动 `session/cancel` 并抛 `504 acp_turn_timeout`（等待 `AskDoc` 期间暂停计时）；检测到 `agy` 软错误终止且无有效 `usage` 时读取 `--log-file` 尾部并脱敏抛 `502 acp_upstream_error`。

### 2. 单轨 `AskDoc` 审批与交互提问

- **交互提问永远不自动放行**：标准 ACP `elicitation` 表单请求以及 `agy` 方言的 `interaction_*` 提问请求，无论 `approvalMode` 为 `'auto'` 还是 `'ask'`，一律挂起并经 `ctx.host.createAsk` 在父会话弹出带 CAS 保护的问答表单。
- **工具权限二选一**：`approvalMode: 'auto'` 自动放行普通权限请求并记入轨迹；`approvalMode: 'ask'` 单轨转父会话 `AskDoc` 审批。

### 3. `/api/mcp` 受限令牌、两级工具折叠与 Swarm 异构驱动

- **每会话独立 `hxr~` 受限令牌（`subagent` 与 Swarm 共用）**：通过 `ctx.host.issueScopedProcessToken` 在 Hub 内存签发绑定不可伪造 `callerPrincipal` 与精确 `allowActions` 白名单的 `hxr~` 令牌，经标准 ACP `session/new.mcpServers` / `session/resume.mcpServers` 注入 `Authorization: Bearer hxr~...`，绝不落盘。
  - 权限来源按 `Profile.skills` 真语义合成：`skills: undefined`（默认助手 `assistant`）开放全部已激活业务/第三方插件（如 `builtin:notes`、`builtin:memory` 等），`skills: []` 不扩展，`skills: [...]` 按白名单开放；自动排除编排/父会话治理插件（`swarm`、`workflow`、`acp`、`plan`、`worktree`，Swarm 成员额外授予 4 个核心黑板动作），并在父会话处于只读 Plan Mode（`CONVERSATION_ACTION_GUARD_CAPABILITY_ID`）时自动剔除非幂等写动作。
  - 普通 `subagent` 槽位在 `park`、空闲淘汰、进程退出、会话删除或插件停用时立即吊销令牌，冷恢复或父会话权限变化时自动轮换；目标 CLI 不支持 HTTP MCP 或远端节点未上报 `hubUrl` 时保持纯编码执行不挂载 MCP（绝不回退 `127.0.0.1`）。
- **两级动态 MCP 投影、`helmx_action` 三步用法与硬安全黑名单**：`/api/mcp` 永久屏蔽 `visibility: 'ui' | 'internal'`、`credentials.*`、`core:asks.answer` / `core:asks.cancel` 与 `action: false` 操作。
  - 授权动作 `<= 12` 个时，全部直铺为具名 MCP 工具；
  - 授权动作 `> 12` 个时，若存在 `1..12` 个声明了 `exposeAsTool` 的高频工具（如 Swarm 成员的 4 个 `swarm_board_*` 工具），则保留其直铺，同时挂载元工具 **`helmx_action`**；其余情形折叠为单个 `helmx_action`。
  - `helmx_action` 的工具描述会动态列出本次已授权的插件清单及动作数（如 `Permitted plugins (26 actions): builtin:notes (11), builtin:memory (4), ...`），外部代理按三步调用：① `{ "discover": true, "pluginId": "builtin:notes" }`（或 `query` 关键字）发现动作 ID 与参数摘要；② 按需 `{ "actionId": "builtin:notes.create_note", "describe": true }` 查看完整 Schema；③ `{ "actionId": "builtin:notes.create_note", "input": { ... } }` 执行。
- **Swarm 远端 `hubUrl` 诚实门禁与重启轮换**：Swarm 外部成员派往远端 `@helmx/node` 时若未上报可达 `hubUrl`，显式报 `409 acp_remote_hub_url_unconfigured`（绝不回退 `127.0.0.1`）；代理不支持 HTTP MCP 时报 `400 acp_mcp_http_unsupported`；Hub 重启冷恢复时重签 `hxr~` 令牌并随 `session/resume.mcpServers` 刷新；归档或结单时立即销毁会话并吊销令牌。

### 4. 机密边界与全局脱敏

- 在对话回合经 `run_action` 调用 `builtin:acp.save` 或 `builtin:acp.probe` 携带非空 `secretEnv` 时，立即拒绝并报 **`403 acp_secret_context_forbidden`**，阻止明文密钥落入会话 SQLite 与 SSE。
- 所有已保存 `secretEnv` 在 `start()` 与 `save` 阶段登记 `ctx.host.secrets.addRedaction`，并在结构化 `schema` 输出、`stderr`、日志文件与诊断信息中统一替换为 `[REDACTED]`。

## 公开动作与 CLI 速查

本插件不注册独立模型派工工具（派工统一复用 `subagent`、`SubagentWorkflow` 与 `swarm_dispatch_worker`），共暴露 **6 个**公开 `ctx.action`（均设 `visibility: 'public'`）并自举受管技能 **`acp`**：

| 动作 | CLI 命令 | 幂等 | 说明 |
| :--- | :--- | :---: | :--- |
| `list` | `helmx acp list` | 是 | 列出全部已配置 ACP 代理摘要（不含明文密钥）及在途/热保活进程计数 |
| `probe` | `helmx acp probe [--id <id>] [--node-id <id>] [--cwd <path>] [--command <cmd>] [--args <json>]` | 是 | 探测目标节点 ACP CLI 版本、恢复/图片/HTTP MCP 能力与可用模型（对话内禁传 `secretEnv`） |
| `save` | `helmx acp save --id <id> --name <name> [--default-node-id <id>] [--default-cwd <path>] --command <cmd> [--args <json>] --selected-models <json>` | 否 | 新增或更新代理配置、默认节点/目录、模型白名单与可选 `secretEnv`（有在途执行改运行参数时报 `409 acp_agent_busy`） |
| `remove` | `helmx acp remove --id <id>` | 否 | 删除代理配置、关闭空闲进程并清理关联密钥（有在途执行时报 `409 acp_agent_busy`） |
| `park` | `helmx acp park [--agent-id <id>] [--node-id <id>]` | 否 | 优雅关闭空闲热保活进程（可选按代理或节点过滤，跳过在途执行） |
| `inspect` | `helmx acp inspect --execution-id <id>` | 是 | 查询指定外部执行的工具调用轨迹、思考摘要、输出预览与 token 用量 |

## 存储与生命周期

| 存储项 | 载体 | 回收与对账策略 |
| :--- | :--- | :--- |
| 代理配置与模型白名单 | `ctx.doc('agents', ..., { public: true, durable: true })` | 低频配置（不含明文密钥），随 `save` / `remove` 更新 |
| 进程池计数摘要 | `ctx.doc('status', ..., { public: true, durable: false })` | 内存态，仅记录每代理 `{ active, idle }` 计数，不落盘 |
| 敏感环境变量 | `ctx.host.secrets`（`env:<agentId>:<VAR>`） | `0600` 凭据存储 + `SecretStash` 逐值脱敏；`remove`/`stop()` 释放句柄 |
| 外部执行与 Swarm 成员状态 | `ctx.kv('executions')` / `ctx.kv('swarm_members')` | `conversation.deleted` 增量清理 + `reconcile()` 全量对账淘汰（7 天 TTL / 上限 500 条） |

停用 `builtin:acp` 时：若存在在途执行或活跃 Swarm 外部回合，由 `acp-pool` `liveTasks()` 硬阻断 `409 plugin_has_live_tasks`；空闲时优雅关闭全部热保活进程、吊销全部内存 `hxr~` 令牌、释放脱敏句柄，动作、CLI、受管技能、`<available_acp_agents>` 提示段与 UI 贡献即时消失，零残留。
