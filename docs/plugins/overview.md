# 插件系统设计与契约

Helmx 采用微内核 + 全业务插件化架构：内核包（`@helmx/kernel`）只保留持久会话与通用 Profile/技能底座、跨节点执行底座（EnvFabric）、Model/Auth 与插件宿主（`PluginHost`）四块通用机制；协作编排、记忆、界面渲染与运维连接器全部以插件形态承载，由产品组合根（`packages/hub/src/app.ts` 的 `createHelmx`）装配并开放统一扩展面。

本文面向内核/插件贡献者与技术选型开发者，系统说明 内置插件生态、`definePlugin(ctx)` 完整契约、`ctx.action` 六端映射（含 `/api/mcp`）、`ctx.host` 八大切片与安全/协作边界、存储与能力共享机制，以及依赖与两段式停用守卫。端到端开发教程见[插件与微应用开发实战](plugin-development.md)，4 个 Hook 与 10 个 UI surface 的逐项契约见[生命周期 Hook 与全界面扩展点](../architecture/extension-points.md)。

```mermaid
flowchart LR
  P["@helmx/protocol (跨端契约、零重依赖)"]
  K["@helmx/kernel (PluginHost 与四大通用机制)"]
  PL["@helmx/plugins (内置插件与业务契约)"]
  PB["@helmx/plugin-build (外部插件管理 / TS 转译 / client 构建)"]
  H["@helmx/hub (createHelmx 组合根)"]
  EXT["external plugins (dataDir/installed-plugins/)"]

  P --> K
  P --> PL
  P --> PB
  PB -->|"PluginManagementHost 端口驱动注册 / 守卫 / 清理"| K
  K --> H
  PL --> H
  PB --> H
  EXT --> PB
```

包依赖保持单向：`@helmx/kernel` 与 `@helmx/plugins` 互相独立、绝不反向依赖 `@helmx/hub`，内核也不依赖 `@helmx/plugin-build`（外部插件管理只通过 `@helmx/protocol` 端口驱动通用宿主）；`@helmx/ui` 零插件运行时依赖，`@helmx/plugin-client` 依赖 `@helmx/ui` 与 `@helmx/protocol`。

**可信执行前提**：Helmx 插件是**进程内可信代码，不设权限沙箱**。隔离体现于专属数据目录、持久化存储命名空间、凭据隔离（`SecretStash`）、来源诚实（`origin` / `input.channel`）与内部后台 GC 守卫（`*Guarded`）；任意插件在进程内天然拥有宿主代码权限，只应安装与启用可信来源。

## 当前状态

`packages/hub/src/app.ts` 中的 `createHelmx` 共注册 **27 个官方内置插件**（隐私掩码默认关闭，其他插件默认启用），随后调用 `kernel.pluginManagement.scan()`（`@helmx/plugin-build` 外部插件管理端口，经 `PluginHost.managementHost()` 驱动通用宿主）扫描并加载 `<dataDir>/installed-plugins/` 下的外部插件（首次发现默认停用；与运行期数据目录 `<dataDir>/plugins/<id>/` 物理隔离）。内核包 `@helmx/kernel` 自身不注册任何内置插件，也不含任何外部插件管理策略：未装配 `pluginManagementProvider` 时 doctor / reload / rescan / install / update / remove 一律显式 `501 unsupported_plugin_management`。

只有 Hub 组合根可在注册时标记 `required`，目前仅 `builtin:projects` 为系统必需。插件清单、外部安装包和用户配置均不可声明或取消此属性。必需插件缺失、初始化失败或无法建立有效会话归属时，Hub 报告插件、阶段和原因后停止启动。其他插件可按需停用。

| 分组 | 插件 ID | 名称 | 核心职责与关键能力 | 深度文档 |
| :--- | :--- | :--- | :--- | :--- |
| 协作与编排 | `builtin:plan` | 计划模式 | 只读调研、结构化澄清问答、计划草拟与 `AskDoc` 审批、产物归档与可选新上下文/模型/跨角色交接（含独立 `/handoff`）；`CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 在规划期拦截非幂等写动作 | [plan](plan.md) |
| 协作与编排 | `builtin:collaboration` | 会话协作 | 临时咨询、项目事件通知、独立讨论、跨会话通信、等待恢复、指定消息回复、结果复核与外部操作回执 | [collaboration](collaboration.md) |
| 协作与编排 | `builtin:projects` | 项目（系统必需） | 个人空间、会话归属与移动、默认角色、工作区、项目指令与资料、活动与历史检索 | [projects](projects.md) |
| 协作与编排 | `builtin:swarm` | Swarm 对等协同 | 会话内扁平序号黑板、正交唤醒、`turn_settled` 纯事件防掉棒自愈、受管会话删除保护与按会话编排面板 | [swarm](swarm.md) |
| 协作与编排 | `builtin:workflow` | 工作流与子代理 | `subagent` / `SubagentWorkflow` 工具、确定性 JS DSL 引擎、持久化账本与跨重启恢复 | [workflow](workflow.md) |
| 协作与编排 | `builtin:worktree` | 受管工作树 | 当前会话经 `worktree_attach_current` / `worktree_detach_current` 原地取得 / 释放隔离 Git Worktree（不派子代理）；经 `agent_spawn` around 钩子为子代理分配、持久租约与持有锁（`ctx.kv`）、`cleanup_worktree` 工具与 `worktrees` CLI | [worktree](worktree.md) |
| 协作与编排 | `builtin:acp` | 外部 ACP 代理 | 显式 Opt-In 外部 ACP 编码代理目录与一等运行时模型供应商（`acp/<agentId>/<modelId>`），直入模型选择器、Profile、`builtin:tiers`、主对话、`subagent`、`SubagentWorkflow` 与 Swarm 标准会话，经 `hxr~` 令牌与 `/api/mcp` 挂载全量工具并经 `helmx.model-mcp-readiness` 声明就绪前置门禁 | [acp](acp.md) |
| 协作与编排 | `builtin:mentions` | 提及与引用 | 输入框统一 `@` 结构化分组补全（`role-mentions` 角色、`workspace-files` 工作区文件、`artifact-mentions` 当前会话产物与 `conversation-at-mentions` 引用会话）、`profile:<id>` 与 `artifact:<id>` 上下文解析，以及存在派工工具时注入 `<available_profiles>` 协作目录 | [mentions](mentions.md) |
| 助手与模型治理 | `builtin:memory` | 长期记忆 | 按 Profile 和项目管理两层长期记忆（L0 `MEMORY.md` + L1 `memory/<topic>.md`）、`update_memory` 工具、Profile 详情插槽与每日 Dream 整理 | [memory](memory.md) |
| 助手与模型治理 | `builtin:notes` | 笔记 | 受管 `notes` 角色与技能自举、本机与远端节点多笔记本平权挂载与「笔记库」视图、隔离 SQLite FTS5 全文检索（离线保缓存）与标准 Markdown 反向链接、AI `/capture` 与会话菜单静默对话沉淀、`@` 行片引用解析、阅读/编辑统一划词问 AI、及手动初始化 Git、查看历史与恢复版本 | [notes](notes.md) |
| 助手与模型治理 | `builtin:tiers` | 模型档位 | 语义模型档位（`tier/<id>`）、多套复用模板、`helmx.model-tiers` 能力提供与 `model-tiers` 受管技能 | [tiers](tiers.md) |
| 助手与模型治理 | `builtin:magpie` | Magpie 网关 | 动态模型网关接入：模型目录同步、配额诊断与供应商详情插槽（`MODEL_PROVIDER_DETAIL_SECTION_SLOT`，网关状态的唯一入口） | [magpie](magpie.md) |
| 助手与模型治理 | `builtin:privacy` | 隐私掩码 | 默认关闭。按类型处理敏感值，预览规则、控制供应商例外、按用途授权还原并在上下文回执核对命中 | [privacy](privacy.md) |
| 助手与模型治理 | `builtin:follow-up` | 回复预测 | 在最新回答下显示最多两条用户可能发送的消息，点选后填入草稿 | [follow-up](follow-up.md) |
| 助手与模型治理 | `builtin:title` | 会话标题 | 人类顶层会话首轮完成后后台静默整理标题，可从会话菜单或用 `/title` 按当前内容重整 | [title](title.md) |
| 助手与模型治理 | `builtin:btw` | 临时问 (/btw) | `/btw` 临时分叉与跨角色（`@<profileId>`）临时问（右舞台原生 `ConversationPane` 多轮追问、注意力门控 `<DockTrayRow>`、同角色继承历史并独立装配工具与动作目录、按回合带回 `turns` / `join`、Plan Mode 只读与 `agent_spawn` 守卫、一键转正 `keep` / 销毁 / 闲置回收） | [btw](btw.md) |
| 助手与模型治理 | `builtin:token-speed` | 解码速率 | 输入区状态行显示实时解码速率（tok/s），回合成功结算后显示该回合的速率。悬停可查看首字延迟 | [token-speed](token-speed.md) |
| 助手与模型治理 | `builtin:context-receipt` | 上下文回执 | 每次请求的四桶上下文结构拆解、Prompt 前缀 SHA-256 稳定性对比（按模型与边界防误报）、近期历史查看与状态胶囊浮层 | [context-receipt](context-receipt.md) |
| 界面渲染与过程 | `builtin:steps` | 实时步骤清单 | 由 `update_steps` 工具驱动的可折叠步骤进度条（`COMPOSER_DOCK_SLOT`）与紧凑时间线轨迹 | [steps](steps.md) |
| 界面渲染与过程 | `builtin:changes` | 通用改动检视 | 工作台 `Changes` 面板（单文件彩色 Diff、会话内工作区/工作树切换）、分屏检视台与跨插件槽位贡献 | [changes](changes.md) |
| 界面渲染与过程 | `builtin:visual` | 视觉卡片 | `visual` 和 `svg` 围栏在隔离环境内排版绘图，支持 `validate`、`present` 和 `visual-cards` 技能 | [visual](visual.md) |
| 界面渲染与过程 | `builtin:openui` | 交互卡片 | `ui` 围栏用 OpenUI Lang 驱动原生控件、表格、图表和宿主动作，配套工作台、`generative-ui` 技能、`validate_spec` 和 `present` | [openui](openui.md) |
| 界面渲染与过程 | `builtin:mermaid` | Mermaid 图表 | 接管 `mermaid` 代码围栏，将 Mermaid 文本渲染为可缩放矢量图表 | [mermaid](mermaid.md) |
| 自动化与运维 | `builtin:triggers` | 触发器 | Cron 定时与防重放 Webhook 签名（`x-helmx-timestamp` + `x-helmx-delivery-id`）入站连接器，独立启动工作流预设或向会话投递防逃逸信封，并提供 Profile 详情触发器插槽 | [triggers](triggers.md) |
| 自动化与运维 | `builtin:port-forward` | 端口映射 | 基于 EnvFabric `openTunnel` 的持久化 Hub 到本地/远程节点 TCP 端口映射与节点详情插槽 | [port-forward](port-forward.md) |
| 自动化与运维 | `builtin:terminal` | 跨节点持久终端 | 基于 EnvFabric `openPipeProcess`（`/ws/node-pipe`）、传输中立 `ctx.channel` 与按 Hub 隔离复用器的交互式 Web 终端（POSIX 节点 `tmux -C`，原生 Windows 节点 `psmux`，按节点平台路由），内置 `shell`/`agy`/`claude`/`codex` 预设、三轴状态角标、工作台/顶层分屏、`@` 引用与 `terminal` 受管技能 | [terminal](terminal.md) |
| 自动化与运维 | `builtin:skill-kits` | 伴生技能套件 | `status` 对比 `helmx/kit.json` 与本机资产，`record` 记录同步基线，`export` 经两级密钥检查后返回脱敏文件树。三者均为公开插件动作 | [skill-kits](skill-kits.md) |

## `definePlugin(ctx)` 完整契约与启动屏障

每个插件实现 `definePlugin(ctx)`（`PluginDefinition`，定义于 `packages/protocol/src/plugin.ts`）。内置插件通过 TypeScript 工厂函数构造；外部插件通过 `plugin.json` 或 `package.json` 的 `helmx` 字段声明入口并默认导出定义对象。

### `HelmxPluginContext` 能力面全览

| 接口成员 | 职责 | 关键契约与约束 |
| :--- | :--- | :--- |
| `ctx.pluginId` / `ctx.dataDir` | 只读插件 ID 与专属目录 | `ctx.dataDir` 位于 `<dataDir>/plugins/<id>/`（不参与外部代码扫描） |
| `ctx.configSchema(schema)` / `ctx.getConfig()` | 声明配置架构与读取生效值 | 根为闭合 JSON Schema 对象。支持固定对象、数组、标量字典和 `x-helmx` 展示提示。`getConfig()` 在 `defining`、active 与 `stopWindow` 内可用，停用后抛 `409 plugin_context_closed` |
| `ctx.hook` | 注册 4 个后端生命周期钩子 | `onInput`、`onBeforeTurn`、`onAgentSpawn`、`onTurnSettled`，支持 `{ priority }`；仅 `input` 允许返回 `block`；`agent_spawn` 第二参数 `next(finalRequest)` 支持 around 包裹 |
| `ctx.action(spec)` | 注册五端复用动作 | 必填 `id`（禁含 `.`）、`description`、`inputSchema`、`outputSchema`；支持 `visibility`、`cli`、`exposeAsTool`、`presentationMetaSchema` / `projectPresentationMeta`、`exposeToPrompt`、`idempotent`、`scope`、`promptSnippet` / `promptGuidelines`；工具名与 CLI 路径跨插件唯一校验（`409 duplicate_tool_name` / `409 duplicate_cli_command`） |
| `ctx.tool(spec)` | 注册仅对模型可见的工具 | 支持 `structuredOutputSchema`、`presentationMetaSchema`、`scope`、`replay: 'safe' \| 'unsafe'`；`execute` 上下文提供 `conversationId`、`callId`、`signal`、`onUpdate`（逐块追加进度，宿主跨块脱敏）与 `setAbortFallback`；返回字符串或 `PluginToolResultEnvelope`（`presentationMeta` 上限 64 KiB UTF-8 / 深度 12 / 2000 节点） |
| `ctx.route(spec)` | 挂载 Web Standard 原始路由 | 支持 `GET \| POST \| PUT \| PATCH \| DELETE \| HEAD`，路径须以 `/` 开头且非 `/` 或 `/api/*`；`:param` 经第二参数 `{ params }` 注入；冲突路由注册期报 `400 validation_error`；`public: true` 跳过鉴权；流式响应计入 `liveTasks`；响应自动经 `SecretStash` 脱敏（见下文） |
| `ctx.channel(spec)` | 注册传输中立双向 WS 通道 | 配合 `POST /api/plugins/:pluginId/channels/:channelId/ticket` 签发资源绑定单次 `10s` Ticket（仅 `user` 鉴权）与 `/ws/plugins/:pluginId/:channelId`（`upgrade` 阶段强校验 `Origin`，首帧纯 Ticket 认证）；停用/重载自动撤销 Ticket 并以 `4009 plugin_stopped` 断开活跃连接 |
| `ctx.doc(name, initial, opts)` | 全局插件文档 | 默认持久化到 `state.sqlite`，`opts.public: true` 进入全局首帧 `pluginDocs` 与 SSE 广播；`opts.durable: false` 仅驻留内存；单文档 JSON 上限 **2 MiB**（`413 plugin_doc_too_large`）；`flush()` 等待排队落盘 |
| `ctx.sessionDoc(name, initial, opts)` | 按会话分片文档 | 键为 `(pluginId, name, conversationId)`，与 `ctx.doc` 共享插件内文档名空间（禁止重名）；不进全局首帧，仅走专用 SSE；会话删除自动级联清理；同样受 2 MiB 上限与 `durable: false` 内存模式支持 |
| `ctx.kv<T>(namespace)` | 轻量按键持久键值存储 | 落盘于 `state.sqlite` 表 `helmx_plugin_kv`；`namespace` 须匹配 `^[A-Za-z0-9._-]{1,64}$`，`key` 为 1..256 可打印字符；提供 `get / set / delete / list({ prefix?, limit?, cursor? }) / clear / flush`（`limit` 上限 1000）；写入自动过 `SecretStash` 脱敏；单条上限 **256 KiB** UTF-8 JSON（`413 plugin_kv_too_large`）；受 epoch 与 `stopWindow` 守卫，停用保留、卸载清除 |
| `ctx.provide<T>(id, impl)` / `ctx.consume<T>(id)` / `ctx.onCapabilityChanged(id, listener)` | 类型化跨插件能力注册、消费与变更订阅 | `id` 须匹配 `^[a-z0-9][a-z0-9._-]{0,63}$`；`provide` 返回幂等释放函数并在停用/停止/回滚时自动释放；`consume` 仅返回活跃插件的实现；内核亦通过 `PluginHost.consumeCapability` 消费（如 `helmx.dispatch-tools`、`helmx.model-tiers`、`helmx.search`、`helmx.conversation-action-guard`） |
| `ctx.service(spec)` | 注册后台长驻服务 | `id`、`prepare?()`、`start()`、`reconcile?()`、`reconcileAfter?`、`stop()`、`liveTasks?()`、`inUse?()` |
| `ctx.provider(provider)` | 注册模型供应商网关 | 在服务 `start()` 前按声明序挂载，在服务 `stop()` 后逆序卸载；宿主未注入 provider 端口时启用阶段显式报 `501` |
| `ctx.ui` | 前端 10 个 React 扩展点 | `sidebarItem`、`screen`、`timelineRenderer`、`markdownCodeBlock`、`toolView`、`composerCompleter`、`workbenchPanel`、`command`（wire `commandPalette`）、`settingsPanel`、`slot`（wire `plugin.slot`） |
| `ctx.humanChannel(spec)` | 声明人类交互渠道并获取受控句柄 | 每插件至多声明一次；停用态仍在 `PluginSummary.humanChannel` / `PluginManifestProjection.humanChannel` 可见；启用期返回受 `epoch` 与 `ownedBy: 'human'` 约束的 `HumanChannelHandle`；停用立即失效（`409 plugin_context_expired`） |
| `ctx.host` | 宿主运行时能力 | 8 个领域切片组合而成的 `HelmxHostApi`（见下文） |

`ctx.route` 响应脱敏细则（`packages/hub-http/src/plugin-routes.ts`）：当 `SecretStash` 启用时，未压缩的 `text/*`（含 `text/event-stream`）与 `application/x-ndjson` 直接经流式转换脱敏；`application/json` 与 `*+json` 在 **4 MiB** 以内做 JSON 感知逐值脱敏（`redactJsonValue`），超限无缝降级为流式脱敏；对预压缩的 `gzip` / `x-gzip` / `deflate` / `br` 文本/JSON 响应在 **16 MiB** 解压上限内先解压脱敏再返回（未知 `content-encoding` 显式报 `502 unsupported_plugin_response_encoding`）；二进制与非文本流零缓冲透传。

### 全局启动屏障与受控停止窗口

```mermaid
sequenceDiagram
  participant H as PluginHost
  participant S as Plugin Services
  participant K as Kernel Scheduler

  Note over H,K: 注册内置插件，默认项目就绪后登记初始会话
  H->>S: 1. 全局 prepare()（按 dependencies 拓扑序）
  S-->>H: 全部 prepare 完成
  H->>S: 2. 挂载 providers 并执行 start()（按 dependencies 拓扑序）
  Note over H,K: 完成中断的项目删除并校验已有会话归属
  H->>K: 3. 恢复持久化会话调度（harness.resume）
  H->>S: 4. reconcile()（dependencies + 活跃 soft reconcileAfter 拓扑序）
  Note over H,S: 停用或关闭：逆拓扑序进入 stopWindow -> stop() -> 句柄失效
```

1. **全局 `prepare` 后 `start` 屏障**：`PluginHost.start` 先等待全部已启用服务执行完 `prepare()`（例如编排引擎落盘恢复中断标记），再依次执行 `start()`，随后才恢复内核调度；热启用单个插件同样先 `prepare` 后 `start`（若宿主已完成对账则紧接执行 `reconcile()`）。
2. **`reconcile()` 对账阶段**：在调度器恢复后执行，排序图合并硬依赖 `dependencies` 与各服务声明的软排序边 `reconcileAfter`（如 `builtin:worktree` 声明在 `builtin:workflow` 之后对账；未注册或停用的软目标自动忽略，不造成硬启停耦合）。
3. **受控停止窗口（`stopWindow`）**：在 `await stop()` 链执行期间，宿主对当前周期开启 `stopWindow`，允许本周期 `doc` / `kv` 句柄写入并 `await flush()` 最终状态，且仅放行 `STOP_WINDOW_HOST_CALLS` 白名单中的只读/取消/节点清理端口（`listConversations`、`visitConversations`、`getConversation`、`abortConversationGuarded`、`cancelAsk`、`emitEvent`、`redact`、`nodeIpc.*`、`openTunnel`）；新业务入口一律拒绝。`stop()` 返回后本周期所有句柄立即失效。

## `ctx.action` 五端映射与可见性分层

`ctx.action()` 是业务能力单点声明入口，宿主按一份 JSON Schema 自动衍生到五个消费端：

| 消费端 | 映射形态 | 边界与补充说明 |
| :--- | :--- | :--- |
| HTTP | `POST /api/actions/:pluginId/:actionId` | `pluginId` 含 `:` 时 URL 编码；入参出参均经 Schema 校验，出参经 `SecretStash` 脱敏 |
| CLI | `helmx <plugin> <action>` | 自动剥离 `builtin:` 前缀，`cli.command` 可整体覆写路径；支持 `cli.positional`（含 `readFileInto` 本地文件读取）与 `cli.timeoutMs`（`0` 表示无超时）；停用插件后对应动态命令即时消失 |
| Agent Tool | 直投模型工具或 `run_action` 元工具 | `exposeAsTool: true \| { name?, description?, replay?, formatOutput? }` 直接注入工具列表；缺省经 `run_action({ actionId, input })` 调用、`run_action({ discover: true, query?, pluginId? })` 检索目录、`run_action({ actionId, describe: true })` 查看完整 Schema |
| Workflow | 编排脚本 `action('pluginId.actionId', input, options)` | 在第一个 `.` 拆分 `pluginId` 与 `actionId` |
| Web UI | `usePluginContext().callAction` / `usePluginAction` 或声明式 `helmx:action` Spec | 受 `visibility` 与运行时鉴权约束 |

动作可见性分三级（`visibility`，缺省 `'public'`）：

- **`'public'`**：五端全可达。未设 `exposeAsTool` 且 `exposeToPrompt !== false` 的公开动作，只要匹配当前会话 `scope`，会自动投射进系统提示词 `<available_actions>` 目录，随插件启停即时增删。
- **`'ui'`**：保留 HTTP、`Web callAction`（含 `GET /api/actions` 清单供前端校验）与 `ctx.host.invokeAction`；从 CLI 动态命令与 `<available_actions>` 目录隐藏，并拒绝 `run_action`（执行与自省）、Workflow DSL 与 `exposeAsTool`。
- **`'internal'`**：仅限插件间通过 `ctx.host.invokeAction` 调用（内核在 `PluginActionContext` 上盖章写入不可伪造的 `callerPluginId`，忽略调用方自填值）；从 `GET /api/actions` 省略，拒绝 HTTP、`run_action`、Workflow DSL、`exposeAsTool` 与 `composer.completer` 绑定。

幂等承诺（`idempotent: true`）：工作流引擎在运行前通过 `prepareAction` 读取定义端 `idempotent`。`idempotent: true` 的动作在成功后进入前缀缓存复用，并在中断恢复（`resume`）时允许安全重跑；缺省 `false` 的动作一旦处于已发起未结算状态，账本会标记 `workflow_action_uncertain` 并阻止自动重跑副作用。

## `ctx.host` 八大切片与安全 / 协作边界

`ctx.host`（`HelmxHostApi`）在运行时是绑定当前插件 ID 的单一扁平对象；在协议类型上按职责拆为 **8 个能力切片**（窄依赖方可直接引用切片或 `Pick<HelmxHostApi, ...>`）：

| 能力切片 | 端口成员 | 核心约束与 501 / 权限语义 |
| :--- | :--- | :--- |
| 外部事件 `HelmxHostTriggerApi` | `dispatchTrigger(envelope)` | 插件须提供 `targetConversationId`。宿主对事件脱敏、转义后只向该会话投递，目标不存在时返回 `404 not_found` |
| 输入与会话 `HelmxHostConversationApi` | `deliverAgentReport`、`submitInputGuarded`、`createConversation`、`forkConversation`、`listConversations`、`visitConversations`、`searchConversations`、`getConversation`、`getConversationDetail`、`getConversationSubmission`、`updateConversation`、`updateConversationGuarded`、`setConversationRuntimeModel`、`abortAgentSubmission`、`abortConversationGuarded`、`deleteConversationGuarded`、`resetConversationGuarded`、`compactConversationGuarded`、`getConversationOwnership`、`manageConversation`、`markConversationOwnership` | 支持全平权会话协作（`*Guarded` 端口专供内部后台 GC 与恢复回路做 `expectedOwnership` / `expectedStateSeq` 原子复核）；可选后端端口未接线时显式报 `501 not_supported`；`manageConversation` 保护活跃会话免被删除（`409 conversation_managed_by_plugin`） |
| 人机审批 `HelmxHostAskApi` | `createAsk`、`cancelAsk` | `AskDoc` 支持 `expectedStateSeq` 乐观锁；`createAsk` 在 answered / cancelled / superseded 三态均正常 resolve |
| 子代理与执行 `HelmxHostAgentApi` | `spawnAgent`、`runGate`、`execEnv`、`resolveSpawnTarget`、`listActiveSpawnExecutions` | 靶点继承或显式覆盖 `nodeId`/`cwd`，节点离线显式报 `409 node_offline`，绝不静默回退 `local` |
| 动作互调与治理 `HelmxHostActionApi` | `prepareAction`、`invokeAction`、`listActions`、`listPlugins`、`listUi` | 由 `PluginHost` 直接提供；`invokeAction` 返回值自动过 `redactJsonValue`；内置与外部插件均可在 Plan Mode 守卫（`CONVERSATION_ACTION_GUARD_CAPABILITY_ID`）约束下调用 `core:*` 与插件动作 |
| 资产端口 `HelmxHostAssetApi` | `profiles`、`skills`、`secrets`、`listArtifacts`、`createArtifact`、`readArtifact`、`assetSources` | `profiles`（含 `directory` / `getSystem` / `save`）、`skills`（含 `ensureSkill`）、`secrets`（绑定自身 `pluginId`）；`readArtifact` 对任意存活会话的产物全平权只读（已删除会话保留的产物仅沿存活分叉/祖先链可读，上限 32 跳），返回隔离字节拷贝，不暴露磁盘路径；`assetSources`（`HelmxHostAssetSources`）提供 Hub 数据目录、技能来源与受限读取、模板、密钥命中检查、模型档位、插件管理与构建、存储写保护。宿主未接线时返回 `501 not_supported` |
| 节点与文件 `HelmxHostEnvApi` | `nodeIpc`（`isOnline` / `getNodeHubUrl` / `nodePlatform` / `listNodes`）、`openTunnel`、`executionEnv`、`withFileLock`、`atomicWriteFile`、`inspectNodePathUsage`、`withTargetLock`、`scanNodeTree`、`scopedFs`、`readOnlyGitHistory` | `listNodes()` 返回无凭据只读快照；`openTunnel` 跟踪活动 Duplex 并在停用预检体现；`executionEnv`、`scopedFs`、`scanNodeTree`、`withTargetLock` 与 `readOnlyGitHistory` 受 epoch 守卫与 0ms `409 node_offline` 快失败保护 |
| 通用机制 `HelmxHostCoreApi` | `isClosing`、`redact`、`completeText`、`refreshModels`、`listModels`、`onEvent`、`emitEvent` | `completeText` 支持可选 `conversationId`（省略时走显式 `model` 或全局 `defaultModel` 无状态单次补全，未配置报 `409 model_not_configured`）；`onEvent`/`emitEvent` 对内建事件经 `HostEventMap` 提供强类型重载，支持 `{ broadcast?: boolean }` 进程内派发，停用自动退订 |

`ctx.host.visitConversations` 同步只读遍历会话索引，回调返回 `false` 即停止。`{ visit, sort, after }` 按排序字段（默认 `id`）和 ID 降序访问元数据，跳过 `after: { value, id }` 及更靠前的记录。`{ parent(id, parentConversationId) }` 只遍历执行子会话的父子关系，按子会话 ID 降序。需要实时状态时用 `getConversation(id)` 点读。插件自行判断业务范围，搜索和输出时按需调用 `redact`。

### 协作投递与重启对账

宿主按接收会话和 `requestId` 去重。用 `getConversationSubmission` 核对原收件人的回执。`queued` 和 `placed` 都在途，前者还可撤回。`unanswered` 带 `unplaced: true` 表示输入从未进入会话历史。会话被删除、查不到回执、查询失败各有不同含义。

| 路径 | 去重和恢复依据 | 重启后的处理 |
| --- | --- | --- |
| [Swarm](swarm.md) | 黑板序号范围、续催任务序号、在途请求号 | 按回执推进相应水位。未答复时最多换后缀重试一次。被动留言与待命简报留到下次唤醒一起送达。 |
| [Workflow](../workflows/journaling-recovery.md) | 运行检查点和日志决定能否重放。`notifiedAt` 单独记录结算通知确认。 | 未确认的父会话汇报沿用运行请求号。独立运行按通知策略处理。补发通知无需重跑已完成步骤。 |
| [Consult](collaboration.md) | 来源会话、请求号、问题指纹和临时会话回执 | 只接续原提交。断开等待保留执行，保存终态后回收临时会话。 |
| [会话消息](collaboration.md) | 来源消息、回复引用、实际执行和投递回执 | 依据原始回执核对投递，停止等待保留执行。未知[外部操作](work-effects.md)只查原回执。 |

Swarm 主控汇总和 Workflow 父会话汇报在投递时核对 Work 归属。未绑定的执行可直接汇报。绑定后由唯一的工作服务决定直接汇报、静默投递或仅保留证据。服务停用或归属不明时不唤醒。插件各自持有在途请求集合，停用和重启不依赖共享队列。

### 安全与协作边界（内核执行层强制）

1. **全平权会话协作与 `*Guarded` 后台 GC 核验（`ownedBy: 'human' | 'helmx'`）**：
   - `helmx_conversations.owned_by` 缺省为 `'human'`，仅承担 Web 前后台降噪分类与内部后台 GC 核验，**不作为阻断插件或 Agent 操作 `human` 会话的权限墙**。
   - **常规 `ctx.host` 会话端口（内置与外部插件一致）**：
     - `createConversation` 未传 `ownedBy` 时默认 `'human'`；`forkConversation` 在来源根会话所属项目创建顶层会话，未传 `ownedBy` 时继承源会话 `ownedBy`，同步投影只读 `forkedFrom?: { conversationId, entryId? }` 血缘；
     - `updateConversation`、`setConversationRuntimeModel`、`deliverAgentReport` 与 `markConversationOwnership` 均对内置及外部插件开放。`deliverAgentReport` 锁定 `origin: 'agent'`，必填非空 `requestId` 与 `meta.renderer`，支持附件和引用。`whenBusy` 沿用普通输入的默认值 `steer`，也可显式指定 `followUp` 或 `reject`。新提交可通过 `whenPendingAsk: 'reject'`、`expectedStateSeq` 和同步 `assertBeforeCommit` 复核待答状态、水位及路由。
   - **后台 GC 守护端口（`*Guarded`）**：`submitInputGuarded`、`updateConversationGuarded`、`abortAgentSubmission`、`abortConversationGuarded`、`deleteConversationGuarded`、`resetConversationGuarded`、`compactConversationGuarded` 保留用于内部自动化回路（如 `triggers` `keepLast` 清理、`workflow` 恢复与级联中止、`swarm` 成员唤醒与清理、`spawn` 中止桥），在会话串行域内、于不可逆 SDK 调用前同步复核存在性、`expectedOwnership`（严禁误删 `'human'` 会话）与可选 `expectedStateSeq` CAS 水位；失配抛 `404` / `409 ownership_conflict` / `409 state_seq_conflict`，绝不执行副作用。
2. **第一方人类交互渠道（`ctx.humanChannel`）**：
   - 外部聊天终端（微信、飞书、Telegram、Discord 等）通过 `ctx.humanChannel(spec)` 获取 `HumanChannelHandle`，用于代表真实人类向对话投递消息。
   - 句柄面向 `ownedBy === 'human'` 会话（入口与提交前 `commitGuard` 复核，操作 `'helmx'` 会话报 `409 ownership_conflict`）；`submitInput` 由宿主盖章写入 `origin: 'human'` 与不可伪造的 `input.channel = { pluginId, externalMessageId?, externalThreadId?, senderName? }`（任何 `onInput` 钩子不得篡改 `input.channel`，违规报 `500 invalid_hook_result`）；启用即授权、停用或重载立即吊销（`409 plugin_context_expired`）。
3. **动作调用、`process` 令牌与防自毁自批守卫**
   - Web、AI 和自动化共用公开业务 Action。会话类操作用 `conversationId` 选择目标，省略时使用当前会话。显式选择其他会话不会改变宿主记录的调用来源。工作汇报等需要表明执行者的操作仍由宿主校验实际身份。
   - 内置与外部插件均可通过 `ctx.host.invokeAction` 调用 `core:*` 与其他插件动作；会话内 `run_action` 与携带 `(nodeId, conversationId)` 作用域的 HTTP `process` 凭证与人工享有同等跨会话及宿主治理能力（含 `conversations.*`、`plugins.*`、`models.*`、`profiles.*`、`nodes.*`、`skills.*`、`templates.*`、`asks.answer/cancel` 与 Hub 更新）。
   - 内核在 `run_action` 与 HTTP `process` 凭证双端统一实施三条硬护栏：① `conversations.send` 锁定诚实来源 `origin: 'agent'`；② 对当前自身会话发起破坏性操作（`continue` / `abort` / `reset` / `delete` / 含自身的 `bulk_delete`）或自批自身会话的 `AskDoc`（`asks.answer`）一律返回 **`409 self_mutation_forbidden`**；③ 当会话处于只读 Plan Mode 时，经 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 拦截非幂等写动作（`403 action_read_only_violation`）；此外 `credentials.*` 维持 `action: false` 以防明文密钥进入 LLM 工具上下文。
4. **`SecretStash` 如实边界**：
   - 顶层 `x-helmx.secret` 字段与 `ctx.host.secrets` 写入的值均加密存储于 `credentials.json`（POSIX 权限 `0600`）。配置读接口只返回掩码。通过 `SecretStash` 登记的值会在日志、SSE、动作输出、文本产物等宿主输出中脱敏。
5. **EnvFabric 目标与工作树纪律**：
   - `execEnv` / `runGate` 不得静默回退到本机；插件不应通过 `execEnv`/`executionEnv` 反向调用宿主机 `helmx` CLI 来绕过类型契约与生命周期追踪；受管 Git Worktree 清理由 `builtin:worktree` 的 `cleanup_worktree` 动作承担，不在 `ctx.host` 暴露。

## 配置、持久状态与只读契约自省

### 配置补丁与来源

固定对象按字段递归更新。用 `null` 重置字段或整个对象组，数组和标量字典整值替换。`helmx plugins config <id> --json` 返回 `schema`、嵌套生效值 `values` 和嵌套 `sources`。叶子来源为 `configured`、`default` 或 `unset`。Catalog 与 manifest 提供静态叶子路径，供搜索和契约自省使用。

```bash
helmx plugins config release-notifier --input '{"delivery":{"timeoutMs":8000}}'
helmx plugins config release-notifier --input '{"delivery":{"timeoutMs":null}}'
```

### 三种插件状态存储对比

| 存储接口 | 作用范围 | 底层载体 | 大小与条目限制 | SSE 与生命周期语义 |
| :--- | :--- | :--- | :--- | :--- |
| `ctx.doc` | 插件全局状态 | `state.sqlite`（`durable: false` 仅内存） | 单文档 JSON <= **2 MiB**（`413 plugin_doc_too_large`） | `public: true` 进全局首帧 `pluginDocs` 与全局 SSE；停用保留，卸载清除 |
| `ctx.sessionDoc` | 按 `conversationId` 分片 | `state.sqlite`（`durable: false` 仅内存） | 单文档 JSON <= **2 MiB**（`413 plugin_doc_too_large`） | 不进全局首帧；`public: true` 仅走专用 SSE；会话删除级联清理 |
| `ctx.kv<T>(namespace)` | 高频独立键值 / 索引 / 游标 | `state.sqlite` `helmx_plugin_kv` | 单条 JSON <= **256 KiB**（`413 plugin_kv_too_large`）；`list` 单页 <= 1000 | 不进 SSE；写入自动经 `SecretStash` 脱敏，免整命名空间序列化；停用保留，卸载清除 |

提示：`ctx.doc` 与 `ctx.sessionDoc` 共享同一插件文档名空间，不能声明同名文档；修改持久化文档或 KV 后若要对外宣称“已落盘”，应先 `await handle.flush()`。

### 只读契约自省（`PluginManifestProjection`）

宿主直接基于 `CapabilityRegistry`、`UiRegistry`、`PluginDocRegistry` 与 `PluginState` 按需投影单一插件的完整契约（`GET /api/plugins/:id/manifest`、`helmx plugins manifest <id>`，或在 `doctor` `register` dry-run 阶段随 `PluginDoctorReport.manifest` 返回）。输出按 UTF-16 code unit 与规范 Hook 序确定性排序，**绝不执行** Provider 或动作处理器，也**绝不暴露**运行期配置值或私有文档。

## 插件依赖、两段式停用守卫与故障隔离

### 插件间依赖

插件可在定义对象、`plugin.json` 或 `package.json` 的 `helmx` 字段中声明 `dependencies: string[]`（仅支持插件 ID，合并去重，不做版本解析）：

- **环路拒绝**：注册边界检测自依赖与传递环路，成环报 `409 plugin_dependency_cycle`。
- **启用门禁**：启用时依赖必须已注册且处于活跃状态，否则分别报 `409 plugin_dependency_missing` / `409 plugin_dependency_not_enabled`。
- **拓扑启停**：启动屏障按依赖拓扑序 `prepare` / `start`，关闭时按逆拓扑序 `stop`。
- **依赖者保护**：常规停用被依赖插件时，活跃依赖者（含传递依赖者）以 `plugin_dependency` 占用项触发 `409 plugin_in_use`；若传 `--force` 强制停用，宿主**不会**静默停用依赖者，而是将其显式标记为 `status: 'failed'`（诊断码 `plugin_dependency_not_enabled`）；卸载/移除（`unregister` / `plugins remove`）在存在活跃依赖者时直接拒绝，不可 `--force` 绕过。

### 两段式停用守卫

内建命名空间（`builtin:*` / `core:*`）禁止外部热重载与受管卸载（`403 plugin_locked`）。宿主拒绝停用、强制停用或卸载必需插件（`409 plugin_required`），正常关闭仍执行 `stop()`。可选插件停用时经过两道检查。

1. **在途任务硬阻断（不可 `--force`）**：汇总 `PluginTaskTracker` 活跃追踪任务、各服务 `liveTasks()` 返回标签与活跃模型供应商流；非空即拒 `409 plugin_has_live_tasks`。若 `liveTasks()` 抛错或返回非法格式，按 `500 plugin_live_tasks_check_failed` 拒绝，绝不默认放行。
2. **持久资源知情确认（可 `--force` 越过）**：聚合依赖者占用（`plugin_dependency`）、服务 `inUse()` 声明（如 `cron_job`、`webhook_endpoint`、`profile_runtime`）以及 Profile/会话对本插件所提供模型的引用（`profile_model` / `conversation_model`）；非空默认 `409 plugin_in_use` 并附带 `usages` 详情。显式 `--force` 可强制停用（磁盘配置与 KV/文档保留，重新启用后恢复）；`inUse()` 抛错或返回非法格式同样以 `500 plugin_in_use_check_failed` 拒绝。

停用成功后，该插件注册的 Hook、工具、动作、动态 CLI 命令、受管技能与 UI 贡献**即时从运行面消失，不留幻影提示词**。外部插件在扫描、加载、定义或启用阶段的异常只隔离自身（`PluginSummary.status = 'failed'`，附带 `{ code, message, stage: 'scan' | 'load' | 'define' | 'enable', details }`），不会拖垮内核或其他插件，修复源码后通过 `helmx plugins reload <id>` 或重启恢复。

## 源码与测试入口

| 内容 | 位置 |
| :--- | :--- |
| 内置插件实现与导出 | `packages/plugins/src/index.ts` 与各 `<name>.ts` / `<name>/` |
| 编排与协作共享契约 | `packages/plugins/src/contracts.ts`、`packages/plugins/src/contracts-types.ts` |
| 插件宿主、依赖、KV、doctor 与渠道实现 | `packages/kernel/src/plugins/` |
| 路由与响应脱敏实现 | `packages/hub-http/src/plugin-routes.ts` |
| 宿主能力切片、Hook 与 UI 契约 | `packages/protocol/src/plugin.ts`、`plugin-dto.ts`、`ui.ts`、`core-ops/plugins.ts` |
| 产品组合根与默认注册列表 | `packages/hub/src/app.ts` |
| 宿主与契约测试 | `packages/kernel/test/plugins-contract.test.ts`、`packages/kernel/test/plugins.test.ts`、`packages/kernel/test/plugin-*.test.ts`、`packages/plugins/test/contracts.test.ts` |

## 相关文档

- 各内置插件深度文档：[mentions](mentions.md) · [projects](projects.md) · [collaboration](collaboration.md) · [workflow](workflow.md) · [worktree](worktree.md) · [changes](changes.md) · [swarm](swarm.md) · [memory](memory.md) · [notes](notes.md) · [triggers](triggers.md) · [magpie](magpie.md) · [privacy](privacy.md) · [visual](visual.md) · [openui](openui.md) · [mermaid](mermaid.md) · [token-speed](token-speed.md) · [context-receipt](context-receipt.md) · [tiers](tiers.md) · [follow-up](follow-up.md) · [title](title.md) · [plan](plan.md) · [steps](steps.md) · [port-forward](port-forward.md)
- [插件与微应用开发实战](plugin-development.md)：脚手架、后端、`client.tsx`、8 大宿主插槽、`ctx.humanChannel` 与 DX 闭环
- [生命周期 Hook 与全界面扩展点](../architecture/extension-points.md)：4 个 Hook 与 10 个 UI surface 逐项契约
- [微内核架构总览](../architecture/overview.md)：微内核四块机制与单向依赖图
- [CLI 参考手册](../cli/reference.md)：静态与动态插件命令行用法
