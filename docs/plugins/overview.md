# 插件系统设计与契约

Helmx 采用微内核 + 全业务插件化架构：内核包（`@helmx/kernel`）只保留持久会话与通用 Profile/技能底座、跨节点执行底座（EnvFabric）、Model/Auth 与插件宿主（`PluginHost`）四块通用机制；协作编排、记忆、界面渲染与运维连接器全部以插件形态承载，由产品组合根（`packages/hub/src/app.ts` 的 `createHelmx`）装配并开放统一扩展面。

本文面向内核/插件贡献者与技术选型开发者，系统说明 17 个内置插件生态、`definePlugin(ctx)` 完整契约、`ctx.action` 五端映射、`ctx.host` 八大切片与安全/归属权红线、存储与能力共享机制，以及依赖与两段式停用守卫。端到端开发教程见[插件与微应用开发实战](plugin-development.md)，4 个 Hook 与 10 个 UI surface 的逐项契约见[生命周期 Hook 与全界面扩展点](../architecture/extension-points.md)。

```mermaid
flowchart LR
  P["@helmx/protocol (跨端契约、零重依赖)"]
  K["@helmx/kernel (PluginHost 与四大通用机制)"]
  PL["@helmx/plugins (17 个内置插件与业务契约)"]
  PB["@helmx/plugin-build (TS 转译 / client 构建 / 包管理)"]
  H["@helmx/hub (createHelmx 组合根)"]
  EXT["external plugins (dataDir/installed-plugins/)"]

  P --> K
  P --> PL
  P --> PB
  K --> H
  PL --> H
  PB --> H
  EXT --> K
```

包依赖保持单向：`@helmx/kernel` 与 `@helmx/plugins` 互相独立、绝不反向依赖 `@helmx/hub`；`@helmx/ui` 零插件运行时依赖，`@helmx/plugin-client` 依赖 `@helmx/ui` 与 `@helmx/protocol`。

**可信执行前提**：Helmx 插件是**进程内可信代码，不设权限沙箱**。隔离体现于专属数据目录、持久化存储命名空间、凭据隔离（`SecretStash`）与会话归属权边界（`ownedBy`）；任意插件在进程内天然拥有宿主代码权限，只应安装与启用可信来源。

## 当前状态

`packages/hub/src/app.ts` 中的 `createHelmx` 共注册 **17 个官方内置插件**（全部默认启用，且均支持按需停用），随后调用 `loadExternalPlugins` 扫描并加载 `<dataDir>/installed-plugins/` 下的外部插件（首次发现默认停用；与运行期数据目录 `<dataDir>/plugins/<id>/` 物理隔离）。内核包 `@helmx/kernel` 自身不注册任何内置插件。

按生态分工分组总览如下：

| 分组 | 插件 ID | 名称 | 核心职责与关键能力 | 深度文档 |
| :--- | :--- | :--- | :--- | :--- |
| 协作与编排 | `builtin:plan` | 计划模式 | 只读调研、结构化澄清问答、计划草拟与 `AskDoc` 审批、产物归档与可选新上下文/模型交接；`CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 在规划期拦截非幂等写动作 | [plan](plan.md) |
| 协作与编排 | `builtin:swarm` | Swarm 对等协同 | 会话内扁平序号黑板、正交唤醒、`turn_settled` 纯事件防掉棒自愈、受管会话删除保护与按会话编排面板 | [swarm](swarm.md) |
| 协作与编排 | `builtin:workflow` | 工作流与子代理 | `subagent` / `SubagentWorkflow` 工具、确定性 JS DSL 引擎、持久化账本与跨重启恢复 | [workflow](workflow.md) |
| 协作与编排 | `builtin:worktree` | 受管工作树 | 经 `agent_spawn` around 钩子分配隔离 Git Worktree、持久租约与持有锁（`ctx.kv`）、`cleanup_worktree` 工具与 `worktrees` CLI | [worktree](worktree.md) |
| 协作与编排 | `builtin:mentions` | 角色点名 | 输入框 `@` 角色点名补全（`role-mentions`），并在存在派工工具时注入 `<available_profiles>` 协作目录 | [mentions](mentions.md) |
| 助手与模型治理 | `builtin:memory` | 长期记忆 | 按 Profile 管理两层长期记忆（L0 `MEMORY.md` + L1 `memory/<topic>.md`）、`update_memory` 工具、Profile 详情插槽与压缩/每日 Dream 整理 | [memory](memory.md) |
| 助手与模型治理 | `builtin:notes` | 笔记与速记 | 受管 `notes` 角色与技能自举、防 AI 味速记规范、「笔记库」浏览/轻量编辑视图与 `Mod+K` 全库秒搜 | [notes](notes.md) |
| 助手与模型治理 | `builtin:tiers` | 模型档位 | 语义模型档位（`tier/<id>`）、多套复用模板、`helmx.model-tiers` 能力提供与 `model-tiers` 受管技能 | [tiers](tiers.md) |
| 助手与模型治理 | `builtin:magpie` | Magpie 网关 | 动态模型网关接入：模型目录同步、配额诊断、供应商详情插槽（`MODEL_PROVIDER_DETAIL_SECTION_SLOT`）与设置面板 | [magpie](magpie.md) |
| 助手与模型治理 | `builtin:title` | 会话标题 | 人类顶层会话首轮完成后后台静默整理标题，提供 `/title` 命令按当前内容重整 | [title](title.md) |
| 助手与模型治理 | `builtin:token-speed` | 解码速率 | 输入区状态栏实时解码速率（tok/s）、首字延迟与终态对账（失败/中止回合直接清零，只读展示） | [token-speed](token-speed.md) |
| 界面渲染与过程 | `builtin:steps` | 实时步骤清单 | 由 `update_steps` 工具驱动的可折叠步骤进度条（`COMPOSER_DOCK_SLOT`）与紧凑时间线轨迹 | [steps](steps.md) |
| 界面渲染与过程 | `builtin:changes` | 通用改动检视 | 工作台 `Changes` 面板（单文件彩色 Diff、会话内工作区/工作树切换）、分屏检视台与跨插件槽位贡献 | [changes](changes.md) |
| 界面渲染与过程 | `builtin:json-render` | JSON 卡片渲染 | 接管 `ui` / `json-render` 代码围栏渲染安全声明式卡片，自举 `generative-ui` 受管技能 | [json-render](json-render.md) |
| 界面渲染与过程 | `builtin:mermaid` | Mermaid 图表 | 接管 `mermaid` 代码围栏，将 Mermaid 文本渲染为可缩放矢量图表 | [mermaid](mermaid.md) |
| 自动化与运维 | `builtin:triggers` | 触发器 | Cron 定时与防重放 Webhook 签名（`x-helmx-timestamp` + `x-helmx-delivery-id`）入站连接器，投递防逃逸信封 | [triggers](triggers.md) |
| 自动化与运维 | `builtin:port-forward` | 端口映射 | 基于 EnvFabric `openTunnel` 的持久化 Hub 到本地/远程节点 TCP 端口映射与节点详情插槽 | [port-forward](port-forward.md) |

## `definePlugin(ctx)` 完整契约与启动屏障

每个插件实现 `definePlugin(ctx)`（`PluginDefinition`，定义于 `packages/protocol/src/plugin.ts`）。内置插件通过 TypeScript 工厂函数构造；外部插件通过 `plugin.json` 或 `package.json` 的 `helmx` 字段声明入口并默认导出定义对象。

### `HelmxPluginContext` 能力面全览

| 接口成员 | 职责 | 关键契约与约束 |
| :--- | :--- | :--- |
| `ctx.pluginId` / `ctx.dataDir` | 只读插件 ID 与专属目录 | `ctx.dataDir` 位于 `<dataDir>/plugins/<id>/`（不参与外部代码扫描） |
| `ctx.configSchema(schema)` / `ctx.getConfig()` | 声明配置架构与读取生效值 | 支持 `type: 'string' \| 'number' \| 'boolean' \| 'string[]'`、`enum`、`format: 'model' \| 'node' \| 'profile' \| 'directory' \| 'file'`、`minimum`/`maximum`/`integer`、`secret: true`（分离到 `credentials.json`）；`getConfig()` 在 `defining`、active 与 `stopWindow` 内可用，停用后抛 `409 plugin_context_closed` |
| `ctx.hook` | 注册 4 个后端生命周期钩子 | `onInput`、`onBeforeTurn`、`onAgentSpawn`、`onTurnSettled`，支持 `{ priority }`；仅 `input` 允许返回 `block`；`agent_spawn` 第二参数 `next(finalRequest)` 支持 around 包裹 |
| `ctx.action(spec)` | 注册五端复用动作 | 必填 `id`（禁含 `.`）、`description`、`inputSchema`、`outputSchema`；支持 `visibility`、`cli`、`exposeAsTool`、`presentationMetaSchema` / `projectPresentationMeta`、`exposeToPrompt`、`idempotent`、`scope`、`promptSnippet` / `promptGuidelines`；工具名与 CLI 路径跨插件唯一校验（`409 duplicate_tool_name` / `409 duplicate_cli_command`） |
| `ctx.tool(spec)` | 注册仅对模型可见的工具 | 支持 `structuredOutputSchema`、`presentationMetaSchema`、`scope`、`replay: 'safe' \| 'unsafe'`；`execute` 上下文提供 `conversationId`、`callId`、`signal`、`onUpdate`（全量累计快照脱敏转发）与 `setAbortFallback`；返回字符串或 `PluginToolResultEnvelope`（`presentationMeta` 上限 64 KiB UTF-8 / 深度 12 / 2000 节点） |
| `ctx.route(spec)` | 挂载 Web Standard 原始路由 | 支持 `GET \| POST \| PUT \| PATCH \| DELETE \| HEAD`，路径须以 `/` 开头且非 `/` 或 `/api/*`；`:param` 经第二参数 `{ params }` 注入；冲突路由注册期报 `400 validation_error`；`public: true` 跳过鉴权；流式响应计入 `liveTasks`；响应自动经 `SecretStash` 脱敏（见下文） |
| `ctx.doc(name, initial, opts)` | 全局插件文档 | 默认持久化到 `state.sqlite`，`opts.public: true` 进入全局首帧 `pluginDocs` 与 SSE 广播；`opts.durable: false` 仅驻留内存；单文档 JSON 上限 **2 MiB**（`413 plugin_doc_too_large`）；`flush()` 等待排队落盘 |
| `ctx.sessionDoc(name, initial, opts)` | 按会话分片文档 | 键为 `(pluginId, name, conversationId)`，与 `ctx.doc` 共享插件内文档名空间（禁止重名）；不进全局首帧，仅走专用 SSE；会话删除自动级联清理；同样受 2 MiB 上限与 `durable: false` 内存模式支持 |
| `ctx.kv<T>(namespace)` | 轻量按键持久键值存储 | 落盘于 `state.sqlite` 表 `helmx_plugin_kv`；`namespace` 须匹配 `^[A-Za-z0-9._-]{1,64}$`，`key` 为 1..256 可打印字符；提供 `get / set / delete / list({ prefix?, limit?, cursor? }) / clear / flush`（`limit` 上限 1000）；写入自动过 `SecretStash` 脱敏；单条上限 **256 KiB** UTF-8 JSON（`413 plugin_kv_too_large`）；受 epoch 与 `stopWindow` 守卫，停用保留、卸载清除 |
| `ctx.provide<T>(id, impl)` / `ctx.consume<T>(id)` / `ctx.onCapabilityChanged(id, listener)` | 类型化跨插件能力注册、消费与变更订阅 | `id` 须匹配 `^[a-z0-9][a-z0-9._-]{0,63}$`；`provide` 返回幂等释放函数并在停用/停止/回滚时自动释放；`consume` 仅返回活跃插件的实现；内核亦通过 `PluginHost.consumeCapability` 消费（如 `helmx.dispatch-tools`、`helmx.model-tiers`、`helmx.search`、`helmx.conversation-action-guard`） |
| `ctx.service(spec)` | 注册后台长驻服务 | `id`、`prepare?()`、`start()`、`reconcile?()`、`reconcileAfter?`、`stop()`、`liveTasks?()`、`inUse?()` |
| `ctx.provider(provider)` | 注册模型供应商网关 | 在服务 `start()` 前按声明序挂载，在服务 `stop()` 后逆序卸载；宿主未注入 provider 端口时启用阶段显式报 `501` |
| `ctx.ui` | 前端 10 个 React 扩展点 | `sidebarItem`、`screen`、`timelineRenderer`、`markdownCodeBlock`、`toolView`、`composerCompleter`、`workbenchPanel`、`command`（wire `commandPalette`）、`settingsPanel`、`slot`（wire `plugin.slot`） |
| `ctx.humanChannel(spec)` | 声明人类交互渠道并获取受控句柄 | 每插件至多声明一次；停用态仍在 `PluginSummary.humanChannel` / `PluginManifestProjection.humanChannel` 可见；启用期返回受 `epoch` 与 `ownedBy: 'human'` 约束的 `HumanChannelHandle`；停用立即失效（`409 plugin_context_expired`） |
| `ctx.host` | 宿主运行时能力 | 8 个领域切片组合而成的 `HelmxHostApi`（见下文） |

`ctx.route` 响应脱敏细则（`packages/kernel/src/http/plugin-routes.ts`）：当 `SecretStash` 启用时，未压缩的 `text/*`（含 `text/event-stream`）与 `application/x-ndjson` 直接经流式转换脱敏；`application/json` 与 `*+json` 在 **4 MiB** 以内做 JSON 感知逐值脱敏（`redactJsonValue`），超限无缝降级为流式脱敏；对预压缩的 `gzip` / `x-gzip` / `deflate` / `br` 文本/JSON 响应在 **16 MiB** 解压上限内先解压脱敏再返回（未知 `content-encoding` 显式报 `502 unsupported_plugin_response_encoding`）；二进制与非文本流零缓冲透传。

### 全局启动屏障与受控停止窗口

```mermaid
sequenceDiagram
  participant H as PluginHost
  participant S as Plugin Services
  participant K as Kernel Scheduler

  H->>S: 1. 全局 prepare()（按 dependencies 拓扑序）
  S-->>H: 全部 prepare 完成
  H->>S: 2. 挂载 providers 并执行 start()（按 dependencies 拓扑序）
  H->>K: 3. 恢复持久化会话调度（harness.resume）
  H->>S: 4. reconcile()（dependencies + 活跃 soft reconcileAfter 拓扑序）
  Note over H,S: 停用或关闭：逆拓扑序进入 stopWindow -> stop() -> 句柄失效
```

1. **全局 `prepare` 后 `start` 屏障**：`PluginHost.start` 先等待全部已启用服务执行完 `prepare()`（例如编排引擎落盘恢复中断标记），再依次执行 `start()`，随后才恢复内核调度；热启用单个插件同样先 `prepare` 后 `start`（若宿主已完成对账则紧接执行 `reconcile()`）。
2. **`reconcile()` 对账阶段**：在调度器恢复后执行，排序图合并硬依赖 `dependencies` 与各服务声明的软排序边 `reconcileAfter`（如 `builtin:worktree` 声明在 `builtin:workflow` 之后对账；未注册或停用的软目标自动忽略，不造成硬启停耦合）。
3. **受控停止窗口（`stopWindow`）**：在 `await stop()` 链执行期间，宿主对当前周期开启 `stopWindow`，允许本周期 `doc` / `kv` 句柄写入并 `await flush()` 最终状态，且仅放行 `STOP_WINDOW_HOST_CALLS` 白名单中的只读/取消/节点清理端口（`listConversations`、`getConversation`、`abortConversationGuarded`、`cancelAsk`、`emitEvent`、`redact`、`nodeIpc.*`、`openTunnel`）；新业务入口一律拒绝。`stop()` 返回后本周期所有句柄立即失效。

## `ctx.action` 五端映射与可见性分层

`ctx.action()` 是业务能力单点声明入口，宿主按一份 JSON Schema 自动衍生到五个消费端：

| 消费端 | 映射形态 | 边界与补充说明 |
| :--- | :--- | :--- |
| HTTP | `POST /api/actions/:pluginId/:actionId` | `pluginId` 含 `:` 时 URL 编码；入参出参均经 Schema 校验，出参经 `SecretStash` 脱敏 |
| CLI | `helmx <plugin> <action>` | 自动剥离 `builtin:` 前缀，`cli.command` 可整体覆写路径；支持 `cli.positional`（含 `readFileInto` 本地文件读取）与 `cli.timeoutMs`（`0` 表示无超时） |
| Agent Tool | 直投模型工具或 `run_action` 元工具 | `exposeAsTool: true \| { name?, description?, replay?, formatOutput? }` 直接注入工具列表；缺省经 `run_action({ actionId, input })` 调用、`run_action({ discover: true, query?, pluginId? })` 检索目录、`run_action({ actionId, describe: true })` 查看完整 Schema |
| Workflow | 编排脚本 `action('pluginId.actionId', input, options)` | 在第一个 `.` 拆分 `pluginId` 与 `actionId` |
| Web UI | `usePluginContext().callAction` / `usePluginAction` 或声明式 `helmx:action` Spec | 受 `visibility` 与运行时鉴权约束 |

动作可见性分三级（`visibility`，缺省 `'public'`）：

- **`'public'`**：五端全可达。未设 `exposeAsTool` 且 `exposeToPrompt !== false` 的公开动作，只要匹配当前会话 `scope`，会自动投射进系统提示词 `<available_actions>` 目录，随插件启停即时增删。
- **`'ui'`**：保留 HTTP、`Web callAction`（含 `GET /api/actions` 清单供前端校验）与 `ctx.host.invokeAction`；从 CLI 动态命令与 `<available_actions>` 目录隐藏，并拒绝 `run_action`（执行与自省）、Workflow DSL 与 `exposeAsTool`。
- **`'internal'`**：仅限插件间通过 `ctx.host.invokeAction` 调用（内核在 `PluginActionContext` 上盖章写入不可伪造的 `callerPluginId`，忽略调用方自填值）；从 `GET /api/actions` 省略，拒绝 HTTP、`run_action`、Workflow DSL、`exposeAsTool` 与 `composer.completer` 绑定。

幂等承诺（`idempotent: true`）：工作流引擎在运行前通过 `prepareAction` 读取定义端 `idempotent`。`idempotent: true` 的动作在成功后进入前缀缓存复用，并在中断恢复（`resume`）时允许安全重跑；缺省 `false` 的动作一旦处于已发起未结算状态，账本会标记 `workflow_action_uncertain` 并阻止自动重跑副作用。

## `ctx.host` 八大切片与安全 / 归属权边界

`ctx.host`（`HelmxHostApi`）在运行时是绑定当前插件 ID 的单一扁平对象；在协议类型上按职责拆为 **8 个能力切片**（窄依赖方可直接引用切片或 `Pick<HelmxHostApi, ...>`）：

| 能力切片 | 端口成员 | 核心约束与 501 / 权限语义 |
| :--- | :--- | :--- |
| 外部事件 `HelmxHostTriggerApi` | `dispatchTrigger(envelope)` | 经统一防逃逸包裹投递；无显式目标会话时选最新无父链 `human` 归属 assistant 会话 |
| 输入与会话 `HelmxHostConversationApi` | `deliverAgentReport`、`submitInputGuarded`、`createConversation`、`forkConversation`、`listConversations`、`searchConversations`、`getConversation`、`getConversationDetail`、`getConversationSubmission`、`updateConversation`、`updateConversationGuarded`、`setConversationRuntimeModel`、`abortConversationGuarded`、`deleteConversationGuarded`、`resetConversationGuarded`、`compactConversationGuarded`、`getConversationOwnership`、`manageConversation`、`markConversationOwnership` | 严格执行 `ownedBy: 'human' \| 'helmx'` 归属红线（见下文）；可选后端端口未接线时显式报 `501 not_supported`；`manageConversation` 保护活跃会话免被删除（`409 conversation_managed_by_plugin`） |
| 人机审批 `HelmxHostAskApi` | `createAsk`、`cancelAsk` | `AskDoc` 支持 `expectedStateSeq` 乐观锁；`createAsk` 在 answered / cancelled / superseded 三态均正常 resolve |
| 子代理与执行 `HelmxHostAgentApi` | `spawnAgent`、`runGate`、`execEnv`、`resolveSpawnTarget`、`listActiveSpawnExecutions` | 靶点继承或显式覆盖 `nodeId`/`cwd`，节点离线显式报 `409 node_offline`，绝不静默回退 `local` |
| 动作互调与治理 `HelmxHostActionApi` | `prepareAction`、`invokeAction`、`listActions`、`listPlugins`、`listUi` | 由 `PluginHost` 直接提供；`invokeAction` 返回值自动过 `redactJsonValue`；非内置插件禁调非幂等 `core:*` 动作 |
| 资产端口 `HelmxHostAssetApi` | `profiles`、`skills`、`secrets`、`listArtifacts`、`createArtifact`、`readArtifact` | `profiles`（含 `directory` / `getSystem` / `save`）、`skills`（含 `ensureSkill`）、`secrets`（绑定自身 `pluginId`）；`readArtifact` 按会话或祖先链（上限 32 跳）授权并返回隔离字节拷贝，不暴露磁盘路径 |
| 节点与文件 `HelmxHostEnvApi` | `nodeIpc`（`isOnline` / `getNodeHubUrl` / `nodePlatform` / `listNodes`）、`openTunnel`、`executionEnv`、`withFileLock`、`atomicWriteFile`、`inspectNodePathUsage` | `listNodes()` 返回无凭据只读快照；`openTunnel` 跟踪活动 Duplex 并在停用预检体现；`executionEnv` 代理受 epoch 守卫、用后即弃 |
| 通用机制 `HelmxHostCoreApi` | `isClosing`、`redact`、`completeText`、`refreshModels`、`listModels`、`onEvent`、`emitEvent` | `onEvent`/`emitEvent` 对内建事件经 `HostEventMap` 提供强类型重载，支持 `{ broadcast?: boolean }` 进程内派发，停用自动退订 |

### 安全与归属权红线（内核执行层强制）

1. **会话归属权隔离（`ownedBy: 'human' | 'helmx'`）**：
   - `helmx_conversations.owned_by` 缺省为 `'human'`。旧版无守卫的会话提交/中止/重置/压缩接口已从 `HelmxHostConversationApi` 移除。
   - **自动化受控汇报（`deliverAgentReport`）**：仅限内置插件（`builtin:*`）调用（外部插件报 `403 forbidden`）；强制锁定 `origin: 'agent'`、必填非空 `requestId` 与 `meta.renderer`、缺省 `whenBusy: 'followUp'`（仅支持 `'followUp' | 'steer'`），禁止附件挂载或历史截断。
   - **守护变更端口（`*Guarded`）**：`submitInputGuarded`、`updateConversationGuarded`、`abortConversationGuarded`、`deleteConversationGuarded`、`resetConversationGuarded`、`compactConversationGuarded` 在会话串行域内、于不可逆 SDK 调用前同步复核会话存在性、`ownedBy === 'helmx'`（严禁 `'human'`）与可选 `expectedStateSeq` CAS 水位；失配抛 `404` / `409 ownership_conflict` / `409 state_seq_conflict`，绝不执行副作用。
   - **非内置与内置插件的 `ctx.host` 约束**：
     - `createConversation` 与 `forkConversation` 默认锁定 `ownedBy: 'helmx'`，显式传入 `'human'` 一律报 `403 ownership_violation`；
     - `updateConversation` 与 `setConversationRuntimeModel` 对非内置插件严格限制在 `'helmx'` 归属会话（`'human'` 会话报 `409 ownership_conflict`）；内置插件对 `'human'` 会话调用 `updateConversation` 也仅允许修改 `title` 与 `tags`；
     - `markConversationOwnership` 仅限 `builtin:*` 调用（外部插件报 `403 forbidden`）。
2. **第一方人类交互渠道（`ctx.humanChannel`）**：
   - 外部聊天终端（微信、飞书、Telegram、Discord 等）必须通过 `ctx.humanChannel(spec)` 获取 `HumanChannelHandle`。
   - 句柄的每项操作均严格检验目标会话 `ownedBy === 'human'`（操作 `'helmx'` 会话报 `409 ownership_conflict`），并在提交前再次执行同步 `commitGuard`；`submitInput` 由宿主盖章写入 `origin: 'human'` 与不可伪造的 `input.channel = { pluginId, externalMessageId?, externalThreadId?, senderName? }`（任何 `onInput` 钩子不得篡改 `input.channel`，违规报 `500 invalid_hook_result`）；启用即授权、停用或重载立即吊销（`409 plugin_context_expired`）。
3. **非内置插件 `core:*` 动作与 `process` 令牌隔离**：
   - 非内置插件不得通过 `ctx.host.invokeAction` 调用非幂等 `core:*` 写动作（返回 `403 forbidden`；只读幂等查询不受影响），防止绕过 `ctx.humanChannel` 与归属权守卫；内置插件调用非幂等 `core:*` 动作必须显式提供 `conversationId` 并通过 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 校验。
   - HTTP `process` 凭证调用 `ownedBy: 'human'` 作用域动作、`core:asks.answer` 或非幂等 `core:plugins.*` 动作同样被 `403 forbidden` 拦截；面向用户的 `/api/plugins/*` 接口对完整 `HELMX_TOKEN` 保持开放，支持 Agent 自主开发与管理插件。
4. **`SecretStash` 如实边界**：
   - `configSchema` 声明 `secret: true` 的字段与 `ctx.host.secrets` 写入的值均存储于 `credentials.json`（权限 `0600`）并自动登记 `SecretStash` 逐值脱敏，覆盖日志、SSE、`ctx.doc` / `ctx.sessionDoc` / `ctx.kv`、动作输出、`ctx.route` 文本与 JSON 响应、文本产物及工作流详情；但不承诺对 shell 子进程或同进程内可信插件代码零泄漏。
5. **EnvFabric 目标与工作树纪律**：
   - `execEnv` / `runGate` 不得静默回退到本机；插件不得通过 `execEnv`/`executionEnv` 反向调用宿主机 `helmx` CLI 来绕过类型契约与归属权守卫；受管 Git Worktree 清理由 `builtin:worktree` 的 `cleanup_worktree` 动作承担，不在 `ctx.host` 暴露。

## 配置、持久状态与只读契约自省

### 三种插件状态存储对比

| 存储接口 | 作用范围 | 底层载体 | 大小与条目限制 | SSE 与生命周期语义 |
| :--- | :--- | :--- | :--- | :--- |
| `ctx.doc` | 插件全局状态 | `state.sqlite`（`durable: false` 仅内存） | 单文档 JSON <= **2 MiB**（`413 plugin_doc_too_large`） | `public: true` 进全局首帧 `pluginDocs` 与全局 SSE；停用保留，卸载清除 |
| `ctx.sessionDoc` | 按 `conversationId` 分片 | `state.sqlite`（`durable: false` 仅内存） | 单文档 JSON <= **2 MiB**（`413 plugin_doc_too_large`） | 不进全局首帧；`public: true` 仅走专用 SSE；会话删除级联清理 |
| `ctx.kv<T>(namespace)` | 高频独立键值 / 索引 / 游标 | `state.sqlite` `helmx_plugin_kv` | 单条 JSON <= **256 KiB**（`413 plugin_kv_too_large`）；`list` 单页 <= 1000 | 不进 SSE；写入自动经 `SecretStash` 脱敏，免整命名空间序列化；停用保留，卸载清除 |

提示：`ctx.doc` 与 `ctx.sessionDoc` 共享同一插件文档名空间，不能声明同名文档；修改持久化文档或 KV 后若要对外宣称“已落盘”，应先 `await handle.flush()`。

### 只读契约自省（`PluginManifestProjection`）

宿主直接基于 `CapabilityRegistry`、`UiRegistry`、`PluginDocRegistry` 与 `PluginState` 按需投影单一插件的完整契约（`GET /api/plugins/:id/manifest`、`helmx plugins manifest <id>`，或在 `doctor` `register` dry-run 阶段随 `PluginDoctorReport.manifest` 返回）。输出按 UTF-16 code unit 与规范 Hook 序确定性排序，**绝不执行** Provider 或动作处理器，也**绝不暴露**运行期配置值、`secret: true` 字段默认值或私有文档。

## 插件依赖、两段式停用守卫与故障隔离

### 插件间依赖

插件可在定义对象、`plugin.json` 或 `package.json` 的 `helmx` 字段中声明 `dependencies: string[]`（仅支持插件 ID，合并去重，不做版本解析）：

- **环路拒绝**：注册边界检测自依赖与传递环路，成环报 `409 plugin_dependency_cycle`。
- **启用门禁**：启用时依赖必须已注册且处于活跃状态，否则分别报 `409 plugin_dependency_missing` / `409 plugin_dependency_not_enabled`。
- **拓扑启停**：启动屏障按依赖拓扑序 `prepare` / `start`，关闭时按逆拓扑序 `stop`。
- **依赖者保护**：常规停用被依赖插件时，活跃依赖者（含传递依赖者）以 `plugin_dependency` 占用项触发 `409 plugin_in_use`；若传 `--force` 强制停用，宿主**不会**静默停用依赖者，而是将其显式标记为 `status: 'failed'`（诊断码 `plugin_dependency_not_enabled`）；卸载/移除（`unregister` / `plugins remove`）在存在活跃依赖者时直接拒绝，不可 `--force` 绕过。

### 两段式停用守卫

内建命名空间（`builtin:*` / `core:*`）禁止外部热重载与受管卸载（`403 plugin_locked`）。停用任意插件固定经过两道关卡：

1. **在途任务硬阻断（不可 `--force`）**：汇总 `PluginTaskTracker` 活跃追踪任务、各服务 `liveTasks()` 返回标签与活跃模型供应商流；非空即拒 `409 plugin_has_live_tasks`。若 `liveTasks()` 抛错或返回非法格式，按 `500 plugin_live_tasks_check_failed` 拒绝，绝不默认放行。
2. **持久资源知情确认（可 `--force` 越过）**：聚合依赖者占用（`plugin_dependency`）、服务 `inUse()` 声明（如 `cron_job`、`webhook_endpoint`、`profile_runtime`）以及 Profile/会话对本插件所提供模型的引用（`profile_model` / `conversation_model`）；非空默认 `409 plugin_in_use` 并附带 `usages` 详情。显式 `--force` 可强制停用（磁盘配置与 KV/文档保留，重新启用后恢复）；`inUse()` 抛错或返回非法格式同样以 `500 plugin_in_use_check_failed` 拒绝。

停用成功后，该插件注册的 Hook、工具、动作、动态 CLI 命令、受管技能与 UI 贡献**即时从运行面消失，不留幻影提示词**。外部插件在扫描、加载、定义或启用阶段的异常只隔离自身（`PluginSummary.status = 'failed'`，附带 `{ code, message, stage: 'scan' | 'load' | 'define' | 'enable', details }`），不会拖垮内核或其他插件，修复源码后通过 `helmx plugins reload <id>` 或重启恢复。

## 源码与测试入口

| 内容 | 位置 |
| :--- | :--- |
| 内置插件实现与导出 | `packages/plugins/src/index.ts` 与各 `<name>.ts` / `<name>/` |
| 编排与协作共享契约 | `packages/plugins/src/contracts.ts`、`packages/plugins/src/contracts-types.ts` |
| 插件宿主、依赖、KV、doctor 与渠道实现 | `packages/kernel/src/plugins/` |
| 路由与响应脱敏实现 | `packages/kernel/src/http/plugin-routes.ts` |
| 宿主能力切片、Hook 与 UI 契约 | `packages/protocol/src/plugin.ts`、`plugin-dto.ts`、`ui.ts`、`core-ops/plugins.ts` |
| 产品组合根与默认注册列表 | `packages/hub/src/app.ts` |
| 宿主与契约测试 | `packages/kernel/test/plugins-contract.test.ts`、`packages/kernel/test/plugins.test.ts`、`packages/kernel/test/plugin-*.test.ts`、`packages/plugins/test/contracts.test.ts` |

## 相关文档

- 各内置插件深度文档：[mentions](mentions.md) · [workflow](workflow.md) · [worktree](worktree.md) · [changes](changes.md) · [swarm](swarm.md) · [memory](memory.md) · [notes](notes.md) · [triggers](triggers.md) · [magpie](magpie.md) · [json-render](json-render.md) · [mermaid](mermaid.md) · [token-speed](token-speed.md) · [tiers](tiers.md) · [title](title.md) · [plan](plan.md) · [steps](steps.md) · [port-forward](port-forward.md)
- [插件与微应用开发实战](plugin-development.md)：脚手架、后端、`client.tsx`、8 大宿主插槽、`ctx.humanChannel` 与 DX 闭环
- [生命周期 Hook 与全界面扩展点](../architecture/extension-points.md)：4 个 Hook 与 10 个 UI surface 逐项契约
- [微内核架构总览](../architecture/overview.md)：微内核四块机制与单向依赖图
- [CLI 参考手册](../cli/reference.md)：静态与动态插件命令行用法
