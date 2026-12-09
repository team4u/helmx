## 背景

### 现状与痛点

当前 `helmx` 已具备完整的微内核子代理派生管道、工作树隔离与跨节点进程承载机制：

- **通用外部运行时派生扩展点**：`@helmx/protocol`（`packages/protocol/src/utils.ts:145-178`、`plugin.ts:130-133`）与 `@helmx/kernel`（`packages/kernel/src/runtime/spawn.ts:543-550`）原生支持在 `AgentSpawnRequest.agentType` 中传入 `<namespace>:<kind>` 外部运行时标识；`builtin:workflow` 的 `subagent` 工具（`packages/plugins/src/workflow/tools.ts:195-212,731`）与 `SubagentWorkflow` JS DSL（`boundary.ts:529-534`）已完整支持透传 `agentType`、任意字符串 `model`、`effort`、`nodeId`、`cwd`、`isolation`、`gate`、`schema`、`attachments`，以及按外部 `executionId` 续接 `resume`（并自动继承 `agentType`），前端 `<ExecutionNodeRow>`（`ExecutionNodeRow.tsx:310`）亦已内置 `agentType` 后端标识展示。
- **跨节点双向子进程管道**：`ctx.host.openPipeProcess(nodeId, input, signal)`（`packages/protocol/src/plugin.ts:736`、`env-rpc.ts:536`）已打通本机直连与远端 `@helmx/node` `/ws/node-pipe` 帧协议，无需扩展 `EnvFabric`。
- **单轨人机问答与门禁校验**：插件可通过 `ctx.host.createAsk(spec)`（`packages/protocol/src/ask.ts:79`）在父会话弹出带 CAS 保护的审批或提问表单，通过 `ctx.host.runGate`（`runtime-agent-spawn.ts:581`）在目标节点实际工作目录执行一次验收命令。

目前缺失的是承接标准 ACP（Agent Client Protocol）外部编码代理（`agy`、`grok`、`claude-agent-acp`、`codex-acp` 及自定义 stdio ACP CLI）的内置运行时插件，导致三类痛点：

1. **缺少结构化外部代理驱动**：通过 `builtin:terminal` 或 `bash` 调外部 CLI 只能面对非结构化终端字节流，无法接入 `subagent` / `SubagentWorkflow` 的自动后台唤醒、`gate` 门禁、`schema` 校验、`isolation: 'worktree'` 与统一执行卡片。
2. **缺乏显式 Opt-In 的代理与模型目录治理**：各外部代理及账号支持的模型与思考档位不同，缺少“按需配置、探测目标节点真实可用模型、勾选开放模型白名单与默认模型”的管理面。
3. **非官方魔改存在封号与维护风险**：部分社区方案依赖补丁修改官方二进制、伪造 `clientInfo` 冒充第三方 IDE、直读私有本地数据库或未公开接口，不符合合规红线。

### 目标

遵循 `AGENTS.md` §2 第一性原理、单一职责与存储即生命周期原则，交付内置插件 **`builtin:acp`**：

1. **单轨接入 `onAgentSpawn`（`agentType: 'acp:<agentId>'`），零平行派工轮子**：`builtin:acp` 不另造平行于 `builtin:workflow` 的派工工具、后台队列或任务监控表，而是作为纯粹的 `acp:<agentId>` 外部运行时驱动挂载到 `ctx.hook.onAgentSpawn`（`action: 'handled'`），直接复用 `subagent`、`SubagentWorkflow`、自动后台唤醒、`isolation: 'worktree'`、`gate`、`schema`、`resume`、取消与 `<ExecutionCard>` UI。
2. **外部代理原生工具满血执行**：外部 ACP CLI 直接在目标 `(nodeId, cwd)` 中使用自身原生工具循环读写代码与执行命令，不做工具反转、零工具冲突、无需注入匿名反向 MCP。
3. **显式 Opt-In、默认空白零打扰**：默认不扫描 `$PATH`、不注册任何代理；已启用代理数为 0 时 `before_turn` 零提示词注入；用户显式配置代理、执行 `probe` 探测真实模型与思考等级并勾选模型白名单后才可派工。
4. **极简权限二选一 + 单轨 `AskDoc` 桥接**：不做五档权限引擎，仅提供代理级 `approvalMode: 'auto' | 'ask'`，所有审批与 ACP 交互提问（`elicitation` / `interaction_*`）100% 单轨转发至父会话 `ctx.host.createAsk`。
5. **严守标准协议与官方参数红线**：仅使用标准 ACP JSON-RPC 2.0 与各 CLI 官方公开参数，零二进制补丁、零 `clientInfo` 伪造、零私有数据库/未公开接口读取。

### 非目标与合规红线

| 边界项 | 明确约束 |
| :--- | :--- |
| **不造平行子代理系统，也不伪装为 `pi-ai` 虚拟模型** | 不新增 `acp.run/send/cancel` 等平行派工动作，也不注册 `ctx.provider` 进 `ModelPicker`；派工与编排统一走既有 `subagent` / `SubagentWorkflow`（`agentType: 'acp:<id>'`） |
| **一期不侵入 `builtin:swarm`，不注入专属 MCP** | 本期保持 `builtin:swarm` 原生 `pi-durable` 会话成员模型零改动，不在一期向外部 CLI 注入反向 MCP 或宿主 `HELMX_TOKEN`（二期演进边界见「整体设计」） |
| **禁止魔改官方二进制与伪造身份** | 不提供任何二进制补丁；ACP `initialize.clientInfo` 如实申报 `{ name: 'helmx', version }`，绝不伪装为 `zed` 或其他 IDE |
| **禁止使用未公开参数与私有存储** | 仅使用官方 `--help` 公开参数；不传隐藏参数，不直读 `agy` 私有 SQLite 会话库，不调未公开 CloudCode 私有 HTTP 接口 |
| **不做五档权限引擎** | 不实现 `read_only / ask / edits / auto / full` 多档策略或路径拦截器；仅提供 `approvalMode: 'auto' \| 'ask'` |

### 建议分支

`feat/builtin-acp-runtime`

---

## 整体设计

### 架构分层与单轨协同链路

`builtin:acp` 只承担两项高内聚职责：**「外部 ACP 代理目录治理」** 与 **「`acp:<agentId>` `agent_spawn` 运行时驱动」**；派工调度、工作流账本、后台唤醒、工作树隔离与执行卡片全部复用既有模块：

```mermaid
flowchart LR
  subgraph Existing["既有编排与隔离层 (复用)"]
    WF["builtin:workflow (subagent / SubagentWorkflow / 自动后台唤醒 / ExecutionCard)"]
    WT["builtin:worktree (priority 200: isolation='worktree' 自动建树与租约)"]
    K["@helmx/kernel RuntimeAgentSpawn (CWD 边界 / schema 校验 / gate 验收 / AskDoc)"]
  end

  subgraph AcpPlugin["builtin:acp (packages/plugins/src/acp)"]
    Cat["代理配置与模型白名单 (ctx.doc 'agents' + ctx.host.secrets)"]
    Pre["onAgentSpawn (priority 250, 补齐 defaultNodeId)"]
    Hook["onAgentSpawn (priority 100, 认领 agentType='acp:<id>')"]
    Pool["ACP 进程池 (ctx.service liveTasks + 单槽位互斥 + 空闲热保活 + resume)"]
    Proto["标准 ACP JSON-RPC 2.0 + 方言适配 (agy / grok / generic)"]
  end

  subgraph Target["目标计算节点 (local 或远端 @helmx/node)"]
    Pipe["ctx.host.openPipeProcess (/ws/node-pipe, detachable: true)"]
    Cli["外部 ACP CLI (原生工具读写目标 cwd / worktree)"]
  end

  WF --> K --> Pre --> WT --> Hook
  Cat --> Pre
  Cat --> Hook --> Pool --> Proto
  Proto <-->|"stdin / stdout JSON-RPC 2.0"| Pipe <--> Cli
  Proto -->|"approvalMode=ask / elicitation / interaction_"| K
  Hook -->|"ctx.host.runGate + onResolved(executionId)"| K
```

### 既有机制层的 3 处通用外部运行时对齐（零 `'acp'` 硬编码）

一期落地 `builtin:acp` 时，顺带补齐既有机制层对 `<namespace>:<kind>` 外部运行时的 3 处通用对齐（全部基于通用 `agentType.includes(':')` / `executionId` 语义，不含任何插件名特判）：

1. **内核 `resolveSpawnTarget` 跳过外部运行时 Profile 读取（3 行）**：`packages/kernel/src/runtime/runtime-agent-spawn.ts` 的 `assertSpawnCwdScope`（L306）已用 `!profileId.includes(':')` 跳过外部运行时本地 Profile 查询，但同文件供 `builtin:worktree` 调用的 `resolveSpawnTarget`（L625）漏了该判断；对齐为 `const profile = profileId.includes(':') ? undefined : await this.deps.conversations.readProfile(profileId)`，原生打通 `isolation: 'worktree'`。
2. **`builtin:worktree` 补齐 `executionId` 对等绑定与重启租约对账**：
   - `isolation-spawn.ts` 在 `onResolved` 收到 `info.executionId` 时与 `conversationId` 对等登记 `(executionId -> worktreeId)` 绑定；
   - `isolation.ts` 在 `resume` 时同时支持按 `executionId` 命中已有受管 worktree，加挂活跃租约并在 `onResolved` 回填 `meta['builtin:worktree']`（避免续跑期被并发 `cleanup_worktree` 误删目录或前端卡片丢掉分支/Diff 入口）；
   - `worktree-store.ts` 的 `reconcileStoppedNativeLeases` 在 Hub 重启对账阶段（`reconcileAfter: ['builtin:workflow']`）安全回收已不在 `listActiveSpawnExecutions()` 中的孤儿外部租约，彻底消除重启后清理旧 worktree 永久抛 `409 worktree_execution_unknown` 的死锁。
3. **`builtin:workflow` 重启恢复严守外部运行时非幂等边界**：`subagent-driver.ts` / `recovery.ts` 在 `startup_in_place` 恢复阶段遇到无 `conversationId` 的外部运行时（仅有 `executionId`，进程随 Hub 退出已断连且可能已在磁盘产生写副作用）时，**禁止静默新建第二个 worktree 从头重跑原始 `prompt`**；应诚实收口为重启中断失败，保留原 `executionId` 与原 worktree 现场，由用户或主 Agent 检视改动后按需显式调用 `resume` 经 ACP `session/resume` 在原 worktree 续接。

### 分期交付架构与二期演进设计（一期零返工）

本项目分两期正交推进：**一期（本期交付范围）** 落地 `builtin:acp` 代理目录与 `onAgentSpawn`（`acp:<id>`）运行时驱动；**二期（预留演进设计，不在一期施工范围）** 在不推翻一期任何代码的前提下，通过标准 `helmx mcp` 六端映射与薄驱动接口让外部 ACP 代理直接作为异构成员接入 `builtin:swarm` 蜂窝黑板。

二期完整架构约束与机制设计如下：

1. **`ctx.action` 六端同源映射与纯 HTTP MCP 会话级动态注入（`@helmx/hub-http` `/api/mcp`）**
   - **插件侧零新概念、零插件 ID 硬编码**：所有内置与未来第三方外部插件继续仅声明标准 `ctx.action({ id, description, inputSchema, outputSchema, exposeAsTool?, idempotent? })`（五端映射自动扩为 HTTP / CLI / Pi Tool / Workflow / Web / **MCP 六端映射**，`idempotent: true` 自动映射 MCP `annotations.readOnlyHint: true`）。
   - **单一路径、归属 `@helmx/hub-http`、零旧 CLI 包袱（已实机验证 `agy 1.5.26` 支持）**：本机 `agy 1.5.26` 实测确认标准 ACP `session/new.mcpServers` 工具直接对模型可见，且 `initialize.agentCapabilities.mcpCapabilities` 原生声明 `{ http: true }`。因插件 `ctx.route` 禁止注册 `/api/*`（`docs/plugins/overview.md:73`），二期由 **`@helmx/hub-http`** 直接暴露通用标准 Streamable HTTP MCP 端点 `/api/mcp`（消费内核动作目录窄端口，**不改 `@helmx/cli`、不改 `@helmx/node`、不写本地令牌文件、不起任何 stdio MCP 桥接子进程、不保留老 CLI 兼容分支**）：
     - **Streamable HTTP 协议与安全门禁**：`POST /api/mcp` 返回无状态 JSON 响应（复用 `@helmx/hub-http` 请求体上限与 `SecretStash` 出站统一脱敏）；`GET /api/mcp` 按规范返回 `405 Method Not Allowed`（避免客户端挂起 SSE）；`Origin` 校验放行无 `Origin` 头的 CLI 直连，携带非同源浏览器 `Origin` 一律 `403` 拒绝；
     - **远端 `hubUrl` 强校验**：派生 Swarm 外部成员时通过 `session/new.mcpServers` 传入 `{ type: 'http', name: 'helmx', url: '<hubUrl>/api/mcp', headers: [{ name: 'Authorization', value: 'Bearer hxr~<成员专属受限令牌>' }] }`；当目标为远端 `@helmx/node` 时，必须先校验 `ctx.host.nodes.getNodeHubUrl(nodeId)` 非空，缺失时立即报 **`409 acp_remote_hub_url_unconfigured`**（绝不回退传 `127.0.0.1`）；不绕经 `helmx-node` 守护进程 IPC/`birpc`；目标代理未声明 `mcpCapabilities.http: true` 时显式报 `400 acp_mcp_http_unsupported`。
2. **每 Worker 独立受限令牌、同机并发隔离与重启热刷新**
   - 派生 Swarm 外部成员时按成员在 Hub 内存签发独立 `hxr~` 受限过程令牌（复用 `20261207` `ProcessTokenScope` 设计，绑定不可伪造 `callerPrincipal` 与 `allowActions` 精确白名单），随 `session/new.mcpServers` HTTP `Authorization` 头注入内存，不落盘；同机并发多个成员各自持有独立会话与令牌，绝不复用无令牌公共空闲进程，归档或结单时销毁会话并吊销令牌；
   - **跨 Hub 重启令牌轮换**：因 `ProcessTokenAuthority` 密钥驻留内存，Hub 重启后 Swarm 再次唤醒外部成员触发 `session/resume` / `session/load` 时，当场重签新 `hxr~` 令牌并随标准 ACP `session/resume.mcpServers` 覆盖旧 `Authorization` 头。
3. **动态 `tools/list` 两级折叠（防上下文膨胀）**
   - **窄白名单直铺**：当令牌 `allowActions` 授权集合较小时（如 `<= 12` 个动作），直接平铺展开为具名 MCP 工具（优先取 `exposeAsTool.name`，缺省 `<plugin>_<action>`，如 `swarm_board_post`），模型一步直调。
   - **宽范围元工具折叠**：当授权范围覆盖大量公开动作（或外部 IDE 主动以用户令牌直连 `/api/mcp`）时，折叠为单个通用元工具 **`helmx_action`**（与 `Pi` 内核 `run_action` 同构：支持 `discover: true`、`describe: true` 与 `actionId + input` 执行），恒定 ~300 tokens 即可按需发现并调用未来任意内置或第三方插件。
4. **跨插件白名单自动合成与硬安全黑名单**
   - **`Profile.skills` 驱动跨插件授权**：派生外部 Worker 签发 `hxr~` 令牌时，`allowActions` 自动由「当前编排协议必需动作（如 Swarm 4 个 `builtin:swarm.board_*`）」**∪**「目标成员绑定 `Profile.skills` 所关联 `managedByPlugin` 插件的公开动作」合成——给角色勾选哪个插件技能（如 `notes` 或未来的第三方插件），外部 Agent 的 MCP 中即自动开放该插件工具，无需修改 `helmx mcp` 或 `builtin:swarm`。
   - **服务端永久排除黑名单**：`visibility: 'ui' | 'internal'` 动作、`credentials.*` 凭据动作、以及 `core:asks.answer` / `core:asks.cancel` 审批裁决动作永远不进入 MCP（严禁外部 Agent 自批自身 `AskDoc` 弹窗，叠加服务端既有 `409 self_mutation_forbidden` 双重兜底）。
5. **`builtin:swarm` 异构成员薄驱动（`helmx.swarm-member-driver`）**
   - 抽象 `spawn / getLiveSnapshot / deliverInput / abort / switchModel / onSettled` 窄接口：`builtin:acp` 为每个外部成员同样维护单调递增的 `stateChangeSeq` 与 `completionSeq`，使 Swarm 现有的 `wake-dispatcher` CAS 水位防重与 `member-healing` 哑巴退场自动续催（Silent-Exit Nudge）、16 跳防死循环熔断**原封不动复用**；
   - 在首轮 `brief` 与冷恢复 `<swarm_board_wakeup>` 信封头部内嵌精简 `<active_swarm_group>` 黑板纪律；外部成员显式禁用跨引擎 `forkFrom`，Web 右侧 Swarm 面板点击外部成员时展示只读 ACP 轨迹抽屉（读取 `builtin:acp.inspect`）。

---

## 详细设计

### 1. 显式 Opt-In 代理配置与模型目录

#### 1.1 默认空白与零打扰注入

- 插件默认 `agents: []`。
- **0 代理零噪音**：当已启用代理数为 `0`（或当前回合不存在派工工具 `subagent`）时，`before_turn` Hook 不做任何修改，零额外 token 开销。
- **按需字节恒定目录注入**：当存在至少 1 个已启用且已勾选模型的代理，且当前回合工具集包含 `subagent` 时，`before_turn` 注入**严格字节恒定**的 `<available_acp_agents>` 提示段（按 `agent.id` 字典序排列，仅含静态配置：`agentType: "acp:<id>"`、默认节点、默认模型、开放模型白名单与思考档位；**严禁混入活跃进程数、探测时间戳等动态运行态字段**，避免击穿主会话 Prompt Prefix Cache）。

#### 1.2 代理配置数据结构

持久化于 `ctx.doc('agents', { version: 1, agents: [] }, { public: true, durable: true })`（**严禁包含任何明文密钥**）：

```ts
export type AcpDialect = 'agy' | 'grok' | 'generic'
export type AcpApprovalMode = 'auto' | 'ask'

export interface AcpModelOption {
  /** 上游 ACP 协议申报的原始 modelId */
  id: string
  displayName?: string
  /** 上游思考配置项 ID 与可选档位（由 probe 探测填充） */
  thinkingOptionId?: string
  supportedThinkingValues?: string[]
  /** 仅上游官方协议明确上报正整数窗口时记录 */
  contextWindow?: number
}

export interface AcpAgentConfig {
  /** 代理 ID（正则 ^[a-z0-9][a-z0-9_-]{0,31}$，派工时写为 agentType: `acp:${id}`） */
  id: string
  name: string
  dialect: AcpDialect
  enabled: boolean
  /** 默认运行节点 ID（缺省 'local'；派工显式传 request.nodeId 时以请求为准） */
  defaultNodeId: string
  /** 可执行文件名或路径（agy 默认 'agy'，grok 默认 'grok'，generic 必填） */
  command: string
  /** 启动参数（agy 默认 ['acp']，grok 默认 ['agent', 'stdio']） */
  args: string[]
  /** 非敏感环境变量 */
  env: Record<string, string>
  /** 敏感环境变量名列表：明文值存于 ctx.host.secrets（键 `env:<agentId>:<VAR>`） */
  secretEnvKeys: string[]
  /** 工具权限模式：'auto' 自动放行 / 'ask' 转父会话 AskDoc 审批（默认 'auto'） */
  approvalMode: AcpApprovalMode
  /** 进程空闲热保活时间（秒，默认 600，范围 30..7200） */
  idleTimeoutSec: number
  /** 单代理最大并发活进程数（默认 4，范围 1..16） */
  maxConcurrentSessions: number
  /** 用户显式勾选开放的模型白名单（默认 []） */
  selectedModels: AcpModelOption[]
  /** 默认模型 ID（缺省取 selectedModels[0]?.id） */
  defaultModelId?: string
  /** 默认思考等级（缺省沿用模型默认） */
  defaultThinkingLevel?: string
  /** 最近一次 probe 快照（仅供 UI 勾选与诊断，不自动开放模型） */
  lastProbe?: {
    at: number
    nodeId: string
    ok: boolean
    agentVersion?: string
    resumable?: boolean
    loadable?: boolean
    availableModels?: AcpModelOption[]
    error?: string
  }
}
```

#### 1.3 机密变量边界与全局脱敏

- 敏感环境变量经 `ctx.host.secrets.set('env:<agentId>:<KEY>', value)` 存储于 `0600` 权限的 `credentials.json`。
- **阻断会话上下文传明文密钥**：`save` 与 `probe` 在入口检查 `actionCtx.conversationId`——凡来自 Agent 会话 `run_action` 且携带非空 `secretEnv` 值时，立即拒绝并抛 **`403 acp_secret_context_forbidden`**（提示改由 Web UI 或终端 CLI `helmx acp save` 录入），防止明文密钥落入会话 SQLite 与 SSE。
- **全生命周期 `SecretStash` 脱敏**：在 `start()` 加载已有密钥及 `save` 写入新值时，逐项调用 `ctx.host.secrets.addRedaction(value)` 并持有解除句柄（覆盖、`remove` 或 `stop()` 时释放），确保子进程 `stderr`、日志文件与诊断信息自动替换为 `[REDACTED]`。

---

### 2. `onAgentSpawn` 外部运行时驱动与 ACP 会话生命周期

#### 2.1 请求认领、目标解析与边界校验

在 `onAgentSpawn` 管道中注册两段职责分明的钩子：

- **前置节点补齐钩子（`priority: 250`，位于 `builtin:workflow` 深度守卫 `300` 之后、`builtin:worktree` `200` 之前）**：仅对新建（`request.resume === undefined`）、未显式传 `request.nodeId`、且 `request.agentType` 为 `'acp:<id>'` 的请求生效——若目标代理配置了非空 `defaultNodeId`，提前经 `resolveSpawnTarget` 复核父会话 `Profile.restrictToCwd` 边界并 `transform` 写入 `nodeId: agent.defaultNodeId`，确保下游 `builtin:worktree (200)` 始终在正确的目标节点上分配隔离工作树，彻底杜绝跨节点路径错配。
- **主执行认领钩子（`priority: 100`，位于 `builtin:worktree` `200` 之内，接收已解析好的目标节点与 worktree `cwd`）**：

1. **前缀匹配**：仅当 `request.agentType` 以 `'acp:'` 开头时认领；否则直接 `return { action: 'continue' }`。
2. **代理与模型强校验**：
   - 提取 `agentId = request.agentType.slice(4)`；若代理不存在或 `enabled === false`，显式抛 `404 acp_agent_not_found` / `409 acp_agent_disabled`；
   - 若 `agent.selectedModels.length === 0`，显式抛 `400 acp_agent_no_models_configured`；
   - 解析目标模型：`request.model ?? agent.defaultModelId ?? agent.selectedModels[0].id`（拒绝 `tier/*` 引用并给出清晰纠错提示，要求直接传该 ACP 代理已勾选的型号）；若不在 `agent.selectedModels` 白名单内，显式抛 `400 acp_model_not_allowed`；
   - 解析思考档位：将 `request.effort ?? agent.defaultThinkingLevel` 按该模型的 `supportedThinkingValues` 映射（不支持思考或 `'off'` 时省略，非法值显式报错）。
3. **目标 `(nodeId, effectiveCwd)` 解析与 `resume` 一致性**：
   - **新建执行（无 `request.resume`）**：目标节点取上游已补齐的 `request.nodeId ?? agent.defaultNodeId`；`effectiveCwd` 通过 `ctx.host.resolveSpawnTarget({ parentConversationId: request.parentConversationId, requestNodeId: targetNodeId, requestCwd: request.cwd })` 统一解析并规范化；生成 `executionId = 'acp_' + ulid()` 并立即回调 `request.onResolved?.({ executionId, nodeId, effectiveCwd })`。
   - **续接执行（有 `request.resume`）**：在 `ctx.kv('executions')` 中按 `executionId = request.resume` 查找记录，校验 `record.parentConversationId === request.parentConversationId` 且 `record.agentId === agentId`（不匹配抛 `404 not_found` / `409 resume_agent_mismatch`）；若请求试图改写 `nodeId` 或传入与 `record.cwd` 不同的 `cwd`，显式抛 `409 resume_cwd_conflict`；使用既有 `(record.executionId, record.nodeId, record.cwd)` 回调 `request.onResolved`。

#### 2.2 跨节点管道、`detachable: true` 与 `liveTasks` 精准分工

通过 `ctx.host.openPipeProcess(nodeId, { command, args, cwd: effectiveCwd, env, detachable: true, timeoutMs: 30_000 }, request.signal)` 启动子进程：

- **禁止静默降级**：节点离线（`409 node_offline`）、排空（`node_draining`）或老节点不支持管道（`501 node_capability_unsupported`）原样上抛，绝不回退本机。
- **`detachable: true` + `service.liveTasks()` 配合**：
  - 设 `detachable: true` 使回合结束后留在池中热保活的空闲 ACP 进程**不阻塞**插件停用与远端节点排空升级；
  - 由 `ctx.service({ id: 'acp-pool', liveTasks })` 精确返回所有处于 **`running` 或 `awaiting_ask`** 的在途 `executionId` 标签，结合内核对 `onAgentSpawn` continuation 的在途追踪，确保有任务执行时硬阻断停用/重载（`409 plugin_has_live_tasks`）。
- **单槽位串行互斥与容量上限**：
  - 按 `executionId` 复用 `createKeyedQueue`（`packages/plugins/src/shared-helpers.ts`）串行化回合执行、取消排水与回收；同一 `executionId` 并发重入直接报 `409 subagent_in_use`；
  - 单代理活进程数超过 `maxConcurrentSessions`（默认 4）时，按 LRU 优雅关闭最久未活跃的**空闲（`idle`）**进程；若全部在途繁忙则显式抛 `429 acp_agent_capacity_exhausted`。

#### 2.3 标准 ACP 握手、附件、冷恢复与方言处理

采用换行分隔 JSON-RPC 2.0 over stdio（单帧上限 16 MiB）：

1. **`initialize`**：`protocolVersion: 1`，`clientInfo: { name: 'helmx', version }`，`clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }`。
2. **`authenticate`**：`agy` 不调用（沿用目标节点已有 CLI 登录态，默认传 `['acp', '--log-file', '<tempLogPath>']` 与 `AGY_CLI_DISABLE_AUTO_UPDATE=true`）；`grok` / `generic` 在 `authMethods` 非空时按标准顺序调用 `authenticate`。
3. **打开或冷恢复会话**：
   - 新建执行调用 `session/new`（`cwd: effectiveCwd, mcpServers: []`）；
   - `resume` 执行优先复用池中热进程；若进程已被空闲回收或 Hub 重启过，优先调用标准 `session/resume`（`sessionCapabilities.resume` 为真时），次之调用 `session/load`（RPC 返回前设 `loading = true` 抑制历史回放通知）；若两者均不支持或上游会话已过期，显式抛 **`409 acp_session_unresumable`**，绝不伪造新空会话冒充续聊；
   - **打开或恢复后无条件重设模型与思考等级**：按协议能力依次调用 `session/set_config_option`（`model` / `thought_level`）或 `session/set_model`。
4. **产物附件透传（`request.attachments`）**：
   - 通过宿主已授权端口 `ctx.host.readArtifact(request.parentConversationId, artifactId)` 读取字节；
   - 图片 MIME 在 `promptCapabilities.image === true` 时编码为标准 ACP `{ type: 'image', data, mimeType }` 块（不支持图片时显式抛 `400 acp_attachment_unsupported`），UTF-8 文本产物作为带文件名边界的 `{ type: 'text' }` 块一并送入 `session/prompt`。
5. **120s 不活跃看门狗、取消与软错误识别**：
   - `running` 期间若连续 120s 未收到任何非空文本、思考或工具进度 `session/update`，自动发 `session/cancel` 并抛 `504 acp_turn_timeout`；等待 `AskDoc`（`awaiting_ask`）期间**暂停计时**；
   - `request.signal` 触发 `abort` 时立即发送 `session/cancel`，给 1500ms 排水窗口后若仍未结束则关闭 `PipeProcessHandle`；
   - **`agy` 软错误识别**：检测到 `⚠ Agent execution terminated due to error.` 且无有效 `usage` 时，读取 `--log-file` 尾部（经 `ctx.host.redact` 脱敏）抛 `502 acp_upstream_error`，绝不将报错文本当作成功返回值交给工作流。

#### 2.4 单轨 `AskDoc` 审批/提问桥、`schema` 与 `gate` 收尾

1. **权限与提问单轨桥接（`ctx.host.createAsk`）**：
   - **提问优先识别**：凡 ACP `elicitation` 表单请求，或 `session/request_permission` 中 `toolCallId.startsWith('interaction_')` 的伪装提问（`agy` 方言特征），**无论 `approvalMode` 为何均不自动放行**，切换至 `awaiting_ask` 并调用 `ctx.host.createAsk({ conversationId: request.parentConversationId, ownerPluginId: 'builtin:acp', kind: 'question', ... })` 将用户答案回填给 ACP；
   - **工具权限请求**：`approvalMode === 'auto'` 时自动回 `allow_once` 并记入轨迹；`approvalMode === 'ask'` 时调用 `ctx.host.createAsk({ kind: 'approval', ... })`，按用户批准/拒绝/取消回传对应 `optionId` 或 `cancelled`。
2. **`request.schema` 结构化输出收敛与返回类型契约**：
   - 无 `request.schema` 时：`onAgentSpawn` 返回脱敏后的最终助理回复文本 `string`；
   - 有 `request.schema` 时：因内核 `RuntimeAgentSpawn.spawnAgent`（`runtime-agent-spawn.ts:158`）只对已解析的 JS 值执行 `validateJsonSchema`（不自动 `JSON.parse` 字符串），桥接器在 `session/prompt` 尾部附加确定性 JSON Schema 输出约束，回合结束后提取并 `JSON.parse` 为目标 JS 值（Object / Array 等）返回；若首次解析失败或未通过 Schema 校验且进程仍存活，在同一 ACP 会话内至多发起 **1 次**带校验错误详情的纠正追问，仍不合格则原样返回交由内核统一抛出 `502 schema_validation_failed`。
3. **`request.gate` 验收门禁恰好执行一次**：
   - 当 `request.gate !== undefined` 时，在 `effectiveCwd` 与 `nodeId` 上调用 `ctx.host.runGate(request.gate, { nodeId, cwd: effectiveCwd, timeoutMs: request.gateTimeoutMs, signal: request.signal })`，通过 `request.onGateResult({ ok: gate.exitCode === 0 && !gate.timedOut, exitCode: gate.exitCode, output: gate.output, timedOut: gate.timedOut })` 回报内核统一判定（满足 `runtime-agent-spawn.ts:165-170` 契约）。

---

### 3. 五端动作契约与 Web 管理界面

#### 3.1 公开 `ctx.action` 清单（6 个，无平行派工动作）

全部声明为默认 `visibility: 'public'`，单点映射 HTTP、CLI（`helmx acp <subcommand>`）、`run_action`、Workflow 与 Web：

| Action ID | `idempotent` | 关键入参 | 返回摘要 / 主要错误码 |
| :--- | :---: | :--- | :--- |
| `builtin:acp.list` | `true` | `{}` | `{ agents: AcpAgentSummary[], activeExecutions: number, warmIdleProcesses: number }`（脱敏，仅含 `secretEnvKeys`） |
| `builtin:acp.probe` | `true` | `{ id?, nodeId?, dialect?, command?, args?, env?, secretEnv? }` | `{ ok, nodeId, agentVersion?, resumable, loadable, supportsImages, availableModels, diagnostics }`；`403 acp_secret_context_forbidden`、`409 node_offline`、`502 acp_probe_failed`、`504 acp_probe_timeout` |
| `builtin:acp.save` | `false` | `{ id, name, dialect, enabled?, defaultNodeId?, command, args?, env?, secretEnv?: Record<string, string \| null>, approvalMode?, idleTimeoutSec?, maxConcurrentSessions?, selectedModels, defaultModelId?, defaultThinkingLevel? }` | `{ agent: AcpAgentSummary, parkedProcesses: number }`；`400 validation_error`、`403 acp_secret_context_forbidden`、`409 acp_agent_busy` |
| `builtin:acp.remove` | `false` | `{ id }` | `{ removed: true, id, parkedProcesses: number }`；`404 not_found`、`409 acp_agent_busy` |
| `builtin:acp.park` | `false` | `{ agentId?, nodeId? }` | `{ parkedProcesses: number, busySkipped: number }` |
| `builtin:acp.inspect` | `true` | `{ executionId }` | `{ executionId, agentId, nodeId, cwd, model, status, toolCalls, thoughtSummary?, outputPreview, usage?, updatedAt }`；`404 not_found` |

#### 3.2 Web 界面（纯粹的代理配置面，执行态零重复造轮子）

遵循 `AGENTS.md` §4 与 `.helmx/skills/helmx-ui/SKILL.md`（零 Emoji，统一 `HelmxIcon`、`<Screen toolbar>`、右侧 `540px` `DetailDrawer`、Radix 原语，禁原生 `<select>` 与居中管理弹窗）：

1. **`ctx.ui.screen('acp', ...)`（ACP 代理管理屏）**：
   - 单一 `<Screen toolbar>`（新建代理、回收空闲进程）+ 已配置代理列表（展示 `acp:<id>` 标识、方言、默认节点、已开放模型数、审批模式、在途/热保活进程计数）；
   - 点击新建或编辑打开右侧 `DetailDrawer`：选择方言（`Radix Select`：`agy` / `grok` / `generic`，自动预填官方默认命令与参数）、目标节点、命令/参数、普通 env 与敏感 `secretEnv`（只写不回显）、审批模式（`auto` / `ask`），点击「探测模型」调用 `builtin:acp.probe` 实时拉取该节点 CLI 可用模型与思考档位，复选框勾选开放白名单并指定默认模型后保存。
2. **`ctx.ui.settingsPanel`（设置页摘要卡片）**：展示已启用代理数、在途/空闲进程数与跳转按钮。
3. **任务执行卡片与 Diff 检视 100% 复用既有界面**：所有 `acp:<id>` 派工任务直接在对话时间线与工作台右侧复用 `builtin:workflow` 的 `<ExecutionCard>`（展示 `agentType: acp:<id>`、分支、门禁结果、中止按钮）及 `builtin:changes` 的工作树彩色 Diff，不另建平行监控面板。

---

### 4. 存储生命周期、故障恢复与热停用清理

严格遵守 `AGENTS.md` §2 规则 4.②（**禁将高频运行态塞入全局 `ctx.doc`**）：

| 存储项 | 载体 | 权限 / 上限 | 回收与对账策略 |
| :--- | :--- | :--- | :--- |
| 代理配置与模型白名单 | `ctx.doc('agents', ..., { public: true, durable: true })` | `< 2 MiB`（低频配置，无密钥） | 随 `save` / `remove` 更新 |
| 进程池计数摘要 | `ctx.doc('status', ..., { public: true, durable: false })` | 内存态，仅每代理 `{ active, idle }` 整数计数 | 进程启停时更新，不落盘 |
| 敏感环境变量 | `ctx.host.secrets`（`credentials.json`） | `0600`，`SecretStash` 逐值脱敏 | `start()`/`save` 登记；`remove`/`stop()` 释放清理 |
| 外部执行续接句柄与末次轨迹 | `ctx.kv('executions')`（按 `executionId` 单键存储） | 单键 `<= 64 KiB`（超出截断轨迹），TTL 7d / 上限 500 条 | `conversation.deleted` 增量清理 + `reconcile()` 全量对账淘汰 |

生命周期钩子：
- **`prepare()`**：加载并校验 `ctx.doc('agents')`，不启动外部子进程。
- **`start()`**：为所有 `secretEnv` 登记 `ctx.host.secrets.addRedaction`；订阅 `conversation.deleted`（父会话删除时关闭其关联的热保活进程并删除 `ctx.kv('executions')` 对应键）；启动 60s 空闲进程巡检器；自举 `acp` 受管技能。
- **`reconcile()`**：清理 `ctx.kv('executions')` 中父会话已不存在、代理已删除或超过 7 天 TTL 的记录（Hub 重启后存活记录保留 `acpSessionId`，后续 `subagent({ resume })` 自动走冷恢复 `session/resume`）。
- **停用 / 重载**：存在在途任务时由 `acp-pool` `service.liveTasks()` 硬阻断 `409 plugin_has_live_tasks`；空闲时 `stop()` 优雅关闭所有热保活 `PipeProcessHandle` 并释放脱敏句柄，动作、CLI、技能、提示词段与 UI 即时消失，零残留。

---

## 影响分析

### 改动范围清单

| 包 / 路径 | 变更类型 | 说明 |
| :--- | :--- | :--- |
| `packages/kernel/src/runtime/runtime-agent-spawn.ts` | 修改（3 行） | `resolveSpawnTarget` 对含 `:` 的 `<namespace>:<kind>` 外部 `agentType` 跳过本地 Profile 文件读取（与同文件 `assertSpawnCwdScope` L306 通用规则对齐，零插件名硬编码），打通 `isolation: 'worktree'` |
| `packages/plugins/src/worktree/` | 修改（少量通用补齐） | `isolation-spawn.ts` / `isolation.ts` / `worktree-store.ts` 支持按外部 `executionId` 对等绑定、续接加租约与回填 `meta['builtin:worktree']`，并在 `reconcile()` 安全释放重启遗留孤儿外部租约 |
| `packages/plugins/src/workflow/` | 修改（少量通用补齐） | `runs/recovery.ts` / `runs/subagent-driver.ts` 在 Hub 重启恢复阶段对无 `conversationId` 的外部运行时禁止静默重建 worktree 重跑非幂等 `prompt`，诚实收口为重启中断并保留原 `executionId` 供显式 `resume` |
| `packages/protocol/`、`packages/platform/`、`packages/envfabric/`、`packages/hub-http/`、`packages/web/` | **无改动（一期）** | 完全复用既有 `onAgentSpawn`、`openPipeProcess`、`createAsk`、`runGate`、`readArtifact`、`ctx.host.secrets` 与 `ctx.kv`（二期 `/api/mcp` 端点落地于 `@helmx/hub-http`） |
| `packages/plugins/src/acp/` | 新增 | 插件主入口、ACP JSON-RPC 2.0 传输层、方言适配（`agy`/`grok`/`generic`）、`onAgentSpawn` 运行时驱动与进程池（单槽位互斥、冷热续接、`AskDoc` 桥、`schema`/`gate` 收尾、120s 看门狗）、6 个 `ctx.action`、`before_turn` 目录注入、`client.tsx` 配置页、受管技能 `skill/SKILL.md` |
| `packages/plugins/package.json` | 修改 | 新增 `@helmx/plugins/acp` 导出项 |
| `packages/hub/src/app.ts` | 修改 | 在默认启用内置插件列表中挂载 `createAcpPlugin()`（21 → 22 个内置插件） |
| 内置插件清单契约测试 | 修改 | 同步更新默认启用内置插件集合/数量断言（21 → 22） |
| `AGENTS.md`、`docs/plugins/acp.md`、`docs/plugins/overview.md`、`docs/cli/reference.md`、`README.md`、`docs/README.md` | 修改 | 按 `AGENTS.md` §4 同步内置插件计数、独立插件文档、CLI 动态命令表与中英文门面索引 |

### 已知取舍与运行前提

1. **目标节点 CLI 前提**：派往远端 `@helmx/node` 时，目标节点须已安装对应 ACP CLI 并完成登录（或由 `secretEnv` 提供 API Key）；缺失、离线或排空时显式报错，绝不回退本机。
2. **跨引擎不支持 `fork: true`**：内核 `preflightForkRequest`（`runtime-agent-spawn.ts:325`）对 `<namespace>:<kind>` 外部运行时已明确拒绝 `fork: true`（`400 unsupported_runtime`），保持诚实边界。

---

## 发布

### 交付与启用策略

- `builtin:acp` 随内置插件默认启用；默认配置空白，升级后对未配置外部代理的用户零进程、零提示词注入、零感知。
- 配置代理并通过 `probe` 勾选开放模型后，主 Agent 与 `SubagentWorkflow` 即可直接以 `agentType: 'acp:<id>'` 派工（含 `isolation: 'worktree'`、`gate`、`schema`、`resume`）。

### 回滚与停用恢复

- 单代理停用或移除：在 Web ACP 配置页关闭开关或执行 `helmx acp remove <id>`（有在途执行时报 `409 acp_agent_busy`）。
- 整插件停用：执行 `helmx plugins disable builtin:acp`（受 `409 plugin_has_live_tasks` 保护），停用后热保活进程全部优雅关闭，再调用 `agentType: 'acp:*'` 时内核自动报 `400 unsupported_runtime`。

### 上线前检查

- [ ] **实机验证 `agy 1.5.26` 全链路派生**：验证 `probe` 探测模型与思考档位、`subagent({ agentType: 'acp:agy', model, effort, isolation: 'worktree', gate })` 自动后台运行并完成汇报、`subagent({ resume })` 热进程续聊与 `park` 后 `session/resume` 冷恢复（含无条件重设模型与思考档位）、`approvalMode: 'ask'` 与 `interaction_*` 经父会话 `AskDoc` 闭环，以及 `--log-file` 软错误识别。
- [ ] **实机验证 `SubagentWorkflow` 异构编排与跨节点执行**：在同一工作流脚本中混排原生 `Pi` 子代理与 `acp:<id>` 节点（本机 + 远端 `@helmx/node`），验证断点重放、`schema` 校验与节点离线 `409 node_offline` 显式报错。
- [ ] **合规静态审计**：确认源码与测试中零二进制补丁、零 `zed` 伪造 `clientInfo`、零隐藏参数、零私有 SQLite / CloudCode API 访问、零 `PATH` 劫持。
- [ ] **全量校验通过**：在独立 worktree 跑通 `pnpm verify`（`build + typecheck:only + lint + check:hygiene + test:all:run`）。

---

## 测试

测试全部基于 `vitest` 与 `@helmx/test-kit`，通过可控的 **Fake ACP CLI（stdio JSON-RPC 2.0 测试脚本）** 完成无外部网络与无真实账号依赖的确定性覆盖。

| 层级 | 测试文件（规划） | 核心覆盖场景 |
| :--- | :--- | :--- |
| 单元测试 | `packages/plugins/test/acp-protocol.test.ts` | 换行分隔 JSON-RPC 2.0 编解码、16 MiB 单帧上限拦截、方言适配（`agy` 免 `authenticate` 与 `--log-file` 软错误提取 / `grok` `initialize` 模型目录与认证 / `generic` 透传）、官方 `usage` 非重复计费校验 |
| 单元测试 | `packages/kernel/test/spawn-external-worktree.test.ts` | `resolveSpawnTarget` 对 `<namespace>:<kind>` 外部 `agentType` 跳过本地 Profile 读取、严格遵守父会话 `Profile.restrictToCwd` 跨节点与目录边界校验 |
| 集成测试 | `packages/plugins/test/acp-spawn-runtime.test.ts` | 经 Fake ACP Server 验证：`priority: 250` 前置补齐 `defaultNodeId` 与 `worktree` 节点一致性（无跨节点路径错配）、`subagent({ agentType: 'acp:fake' })` 异步后台派生与自动唤醒、`SubagentWorkflow` 异构混排与账本重放、`isolation: 'worktree'` 自动分配与 `resume` 租约/分支元数据保活、Hub 重启后不静默重跑外部副作用且旧 worktree 租约可正常对账清理、`request.gate` 恰好一次执行与失败阻断、`request.schema` 返回解析后 JS 对象及单次纠正追问、图片与文本 `attachments` 透传、热进程 `resume` 与 `park` 后 `session/resume`/`session/load` 冷恢复并重设模型、篡改 `resume` `cwd`/`nodeId` 报 `409 resume_cwd_conflict`、不可恢复报 `409 acp_session_unresumable`、取消信号及时 `session/cancel` |
| 集成测试 | `packages/plugins/test/acp-approval-and-lifecycle.test.ts` | `approvalMode: 'auto'` 自动放行普通权限但绝不放行 `interaction_*` 提问、`approvalMode: 'ask'` 与 `elicitation` 单轨走父会话 `AskDoc` 且期间暂停 120s 看门狗、未勾选或越出白名单的模型拒绝派工、会话 `run_action` 传明文 `secretEnv` 报 `403 acp_secret_context_forbidden` 与 `addRedaction` 脱敏、0 代理时 `before_turn` 零注入且多代理时 `<available_acp_agents>` 严格字节恒定（不含活跃进程数/时间戳）、在途任务 `service.liveTasks()` 硬阻断 `409 plugin_has_live_tasks` 而空闲期正常停用、`conversation.deleted` 与 `reconcile()` 双轨清理 `ctx.kv('executions')` |
| UI 组件测试 | `packages/plugins/test/acp-client.test.tsx` | Happy-DOM 下验证 `<Screen>` 代理列表、右侧 `DetailDrawer` 探测/勾选开放模型/设默认模型/保存交互、零敏感明文回显 |
| 手工实机验收 | 本地与远端节点实机 | `HELMX_PORT=3202 pnpm dev` 下配置本机 `agy 1.5.26`：探测并勾选模型 → 在主会话发起带 `isolation: 'worktree'` 与 `gate` 的 `subagent({ agentType: 'acp:agy' })` → 在既有 `<ExecutionCard>` 与 `Changes` 面板检视进度与 Diff → `resume` 多轮追问与重启后冷恢复 |
