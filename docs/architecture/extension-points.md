# 扩展点机制、宿主插槽与能力契约

> **读者、解决的问题与核心速览**
> - **适用读者**：插件开发者（内置与第三方）、前端扩展开发者与宿主维护者。
> - **解决的问题**：定义微内核向插件开放的全部后端生命周期、动作、存储、安全边界与前端 UI 挂载契约，使功能可以热插拔且不向内核渗漏业务特判。
> - **核心速览**：
>   - **后端四 Hook + 三类核心存储**：`input`、`before_turn`、`agent_spawn`（around）、`turn_settled` 覆盖完整推理周期；状态与数据按高频会话（`ctx.sessionDoc`）、低频全局（`ctx.doc` <= 2 MiB）与键值对（`ctx.kv` <= 256 KiB）分层。
>   - **10 种 `ctx.ui` 表面 + 宿主保留插槽**：前端统一收口于 `client.tsx` 单轨 ESM 构建；待命态（Standby）与已落库会话共享斜杠命令、快捷键与输入区扩展插槽。
>   - **能力总线与出站护栏**：`ctx.provide` / `ctx.consume` 实现插件解耦协作；`ctx.humanChannel` 与 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 守住人类渠道来源诚实与只读规划边界；`ctx.host` 暴露跨节点受控文件/目录树/只读 Git 历史基座与无状态 `completeText` 单次模型补全；流式动态路由纳入 `liveTasks` 并全链路脱敏。

---

## 1. `PluginHost` 注册架构与三阶段生命周期

`PluginHost` 内部采用职责正交的子注册表（Entry、Action、Tool、Route、Doc/SessionDoc、Capability、KV、HumanChannel 与 UI Registry），所有分发路径严格依据声明式规格运行，**禁止任何基于插件 ID 的 `if/else` 特判**。

### 1.1 启动编排顺序

```mermaid
flowchart LR
  Topo["拓扑排序 (按硬依赖 dependencies)"]
  Prepare["阶段 1: 全体 prepare() (声明工具 / 动作 / 路由 / UI)"]
  Start["阶段 2: 全体 start() (启动监听 / 注册服务)"]
  Reconcile["阶段 3: 依 reconcileAfter 软序 reconcile() (恢复挂起任务与托管状态)"]

  Topo --> Prepare --> Start --> Reconcile
```

仅 Hub 可在注册内置插件时指定 `required`。当前仅 Projects 必需，停用（含强制停用）或卸载请求会被拒绝。正常关闭仍按统一生命周期释放资源。以下停用规则适用于可选插件。

1. **停用即净身**：一旦插件停用或卸载，内核同步注销其全部工具、Action、CLI 命令、受管技能、Hook 与前端 UI 贡献，绝不在模型系统提示词或菜单中保留残留条目。
2. **停用与热重载门控**：
   - 存在在途 `liveTasks`（后台执行中任务或未关闭的流式 HTTP 路由）时，硬阻断停用/重载并返回 **`409 plugin_has_live_tasks`**（不可 `--force`）；
   - 存在持久化托管会话或被其他激活插件硬依赖时，返回 **`409 plugin_in_use`**（显式携带 `--force` 可强制释放）。

---

## 2. 后端四大 Hook 契约

微内核只暴露 4 个高内聚生命周期 Hook，各自遵循明确的职责与可变范围（插件侧 DTO 校验复用 `CONVERSATION_DTO_SCHEMAS`）：

| Hook 名称 | 执行时机 | 核心能力与限制 |
| :--- | :--- | :--- |
| **`input`** | 新输入校验通过、入队前 | **唯一可返回 `{ action: 'block', reason }` 拦截投递的 Hook**；可查看宿主已核验并盖章的 `channel`、`origin` 与 `id`（三者均不可由 `transform` 篡改，擅改 `origin` / `id` 立即抛 `500 invalid_hook_result`），供提及路由与指令解析使用。 |
| **`before_turn`** | 每次推理回合构建上下文时 | 向本轮动态注入轻量 `systemBlocks` 或上下文提示（如当前记忆摘录、计划模式只读约束），不直接篡改已持久化历史。 |
| **`agent_spawn`** | **Around 环绕拦截器**，包裹每次 `spawn` 派生调用 | 传入上下文与 `next()` 续体；可在调用 `next()` 前后拦截预算/深度限制（如 `CONVERSATION_DEPTH_CAPABILITY_ID`、`CONVERSATION_SPAWN_GUARD_CAPABILITY_ID`）或挂载隔离工作目录，并已拿到宿主演算验证后的目标节点与存在性目录。 |
| **`turn_settled`** | 推理回合正常结束、失败或中止结算时 | 接收不可伪造的触发源 `origin`、最终状态与耗时统计；适用于自动标题总结、Token 速率打标、工作流下一步唤醒与结果汇报。 |

---

## 3. 插件动作（`ctx.action`）、发现与动作守卫

插件通过 `ctx.action({ id, inputSchema, outputSchema, idempotent?, ... })` 声明的动作自动同步映射到 HTTP、CLI、`run_action`、Workflow 与 Web 五端（拓扑图见 [overview.md](./overview.md)）。

- **模型侧动态发现与自省**：工具 `run_action` 支持 **`{ discover: true, pluginId?, query? }`** 列出当前可用动作，传入插件或关键词时还会返回参数摘要。支持 **`{ describe: true, actionId }`** 拉取精确参数 Schema，再通过默认调用形态执行业务操作。
- **会话工具策略**（`CONVERSATION_TOOL_POLICY_CAPABILITY_ID`）。策略提供方用 `appliesTo(id)` 同步判断成员身份，命中后由 `resolve(id)` 返回 `allowsTool` 与 `readOnlyActions`。成员判断也用于会话摘要，仅读取插件内的成员索引，避免回读会话引起递归。命中任意策略的会话带 `requiresHostTools: true`，只能选用宿主可以控制工具调用的模型。宿主在组装提示词、列出动作和执行前应用所有提供方的限制。动作提供方通过 `readOnly: true` 声明只读语义，工具提供方可用 `DISPATCH_TOOLS_CAPABILITY_ID` 和 `INTERACTION_TOOLS_CAPABILITY_ID` 声明派工与交互工具名。用法见[临时问](../plugins/btw.md)。
- **会话初始化**（`CONVERSATION_INITIALIZER_CAPABILITY_ID`，`helmx.conversation-initializer`）。顶层创建与分叉共用唯一提供方。Projects 声明 `defaultGroupId`，通过 `resolve({ init, sourceConversationId? })` 返回初始归属及可选的默认角色、节点和目录。宿主在登记前同步调用 `reserve(conversationId)` 复核并预留归属，在同一事务写入根会话与归属文档。宿主把提交结果传给返回的回调，成功和失败均释放预留，只有成功时更新投影。子会话直接继承根会话归属。
- **跨插件动作守卫（`CONVERSATION_ACTION_GUARD_CAPABILITY_ID`）**：能力 ID `helmx.conversation-action-guard` 允许策略插件（如 `builtin:plan` 只读规划模式）拦截会话内通过 `run_action`、委托 `invokeAction` 或该会话子进程携带 `process` Token 发起的非幂等写操作，违规时返回 **`403 action_read_only_violation`**。

---

## 4. 能力总线、`ctx.kv` 与 `ctx.humanChannel`

### 4.1 能力总线（`ctx.provide` / `ctx.consume`）

插件之间不通过直接包导入耦合运行态实例，而是经宿主能力总线通信：

- `ctx.provide(capabilityId, implementation)` 注册满足 `CAPABILITY_ID_PATTERN` 规范的命名能力；
- `ctx.consume(capabilityId)` 与 `ctx.onCapabilityChanged` 按需订阅并响应提供方启停变化（内置协作契约集中定义在 [contracts.ts](../../packages/plugins/src/contracts.ts)）。
- **上下文感知 Omnibox 搜索与推荐（`HELMX_SEARCH_CAPABILITY_ID = 'helmx.search'`）**：内核通过 `GET /api/omnibox/search` 与 `GET /api/omnibox/suggest` 聚合活跃 `PluginSearchProvider`（定义见 [search.ts](../../packages/protocol/src/search.ts)），严禁基于插件 ID 硬编码：
  - `meta?: { label?, icon?, surfaces?: ReadonlyArray<OmniboxSurfaceKind> }` 声明可选展示信息与领域界面亲和度；
  - `search(input, signal)` 接收 `query`、`limit`、`locale?`、`conversationId?` 与 `surface?: OmniboxSurfaceContext`（`kind` 枚举为 `OMNIBOX_SURFACE_KINDS`：`conversation | agent | overview | screen | profiles | models | skills | nodes | plugins`）；
  - `suggest?(input, signal)` 可选空态推荐，接收必填 `surface: OmniboxSurfaceContext`；内核仅对匹配当前界面亲和度（插件自身 `screen` / `plugins` 界面为 `'primary'`，`meta.surfaces` 命中为 `'domain'`）且实现 `suggest` 的活跃提供方调用，结果标注 `contextMatch` 并按 `primary > domain` 排序；
  - 执行期强制单提供方超时隔离（默认 `200ms`）、`SecretStash` 出站脱敏与诚实局部失败报告（`failedPlugins`），停用插件即时释放。

### 4.2 持久化键值与文档存储分层

| 存储原语 | 作用域与持久化载体 | 容量与使用原则 |
| :--- | :--- | :--- |
| **`ctx.sessionDoc`** | 会话级 JSON 文档（关联到具体 `conversationId`） | 适合计划清单、步骤状态、Diff 审阅游标等随对话高频变化的状态；支持 HTTP 读取与 SSE 同步。 |
| **`ctx.doc`** | 全局/插件级单文档 | 仅用于低频设置或全局索引；硬上限 **2 MiB**，超限报错 **`413`**，**禁止写入高频会话数据**。 |
| **`ctx.kv<T>(namespace)`** | 命名空间化 SQLite 键值表（`helmx_plugin_kv`） | 提供 `get` / `set` / `delete` / `list`（带前缀过滤与分页）；单条 JSON 序列化上限 **256 KiB（`256 * 1024` 字节）**，超限拒收 **`413 plugin_kv_too_large`**。 |

`ctx.sessionDoc` 可声明 `{ encrypted: true }` 来保存仅供插件后端读取的当前上下文数据。宿主要求文档私有且持久化，通过平台端口加密后写入 SQLite。密文绑定插件、文档名和会话。会话删除或重置时，宿主清理对应密文，停用期间也生效。加密文档可在提交重置前调用 `stageReset`，为经过保护的交接文本保存新上下文数据。宿主在 SDK 应用匹配的重置时启用该数据，并更新 `contextId`。插件可以用 `contextId` 检查缓存与授权是否仍属于当前上下文。启动时，宿主核对已提交的重置与待恢复工作，恢复已生效的交接数据并清理遗留密文。

### 4.3 交互渠道闭环（`ctx.humanChannel`）

外部聊天软件桥接器或自定义人类终端插件通过 `ctx.humanChannel(spec)` 注册受权 `HumanChannelHandle`（专用于代表真实人类投递消息；常规插件协作与自动化可直接经 `ctx.host` / `ctx.action` 操作 `human` 与 `helmx` 会话）：

- 创建与分叉出的会话锁定 `ownedBy: 'human'`，所有投递锁定 `origin: 'human'`；
- 宿主依据渠道定义与会话绑定关系同步核验 `ownedBy === 'human'` 并加盖不可伪造的 **`input.channel`** 元数据（详细规则见 [ask-doc-channels.md](./ask-doc-channels.md)）。

---

## 5. 工具结果三通道与流式路由护栏

### 5.1 工具返回信封（`PluginToolResultEnvelope`）

插件通过 `ctx.tool(...)` 注册的模型工具统一通过标准返回信封分离"模型输入"、"机器输出"、"UI 展示元数据"与"运行控制信号"：

| 信封字段 | 目标消费者 | 语义职责 |
| :--- | :--- | :--- |
| **`output`** | 大模型推理上下文（`string \| PluginToolTextBlock[]`） | 喂给大模型继续推理的自然语言文本或内容块。 |
| **`structuredOutput`** | 机器调用方与测试断言 | 保持原始结构化 JSON 语义；仅保留在执行边界，不混入前端轻展示字段。 |
| **`presentationMeta`** | Web UI 与 `tool.view` 组件 | 落入 `toolResult.details` 的有界展示元数据（硬上限 **64 KiB / 嵌套深度 12 / 2,000 个 JSON 节点**）；前端 `ToolViewProps` 通过 `input`、`status`、`result`、`presentationMeta`、`resultTruncation`、`artifactRef` 读取数据。 |
| **`isError` / `control`** | 运行时执行器（`PluginToolControl`） | 顶层 `isError` 标记失败状态；`control`（`{ handoff?, terminate? }`）传递执行交接或终止信号，不污染大模型自然语言输出。 |

动作工具在直接调用和经 `run_action` 调用时共用 `projectPresentationMeta` 和 `presentationMetaSchema`。`run_action` 保留原始动作 JSON 文本。工具别名的 `formatOutput` 只影响直接调用。宿主先按当前会话匹配 `toolView.scope`，再按优先级选取展示声明。

### 5.2 动态 HTTP 路由（`ctx.route`）：`liveTasks` 与出站脱敏

1. **流式响应生命周期绑定 `liveTasks`**：`dispatchPluginRoute` 不仅在路由处理函数运行期间占用 `liveTasks`，当响应包含非空 `ReadableStream` 时，会持续追踪到**流读完 EOF、出错或请求 `request.signal` 中止**才释放任务计数。从而保证 SSE/长下载流式接口不会被热重载或停用中途切断。
2. **全链路自动脱敏（`redactPluginRouteResponse`）**：插件自定义路由外发前强制经过 `SecretStash` 脱敏管线：
   - 对 `text/*` 与 NDJSON 执行流式实时脱敏；
   - 对 `application/json` 与 `*+json` 在 **4 MiB** 阈值内优先执行保持结构完整性的 JSON 语义脱敏，超过 4 MiB 时无缝回落为流式脱敏；
   - 对带 `gzip` / `x-gzip` / `deflate` / `br` 编码的响应先在解压缓冲上限 **16 MiB** 内解压脱敏，超限返回 **`502 plugin_response_too_large`**，未声明的压缩格式返回 **`502 unsupported_plugin_response_encoding`**。
3. **插件 401 响应标记（`X-Helmx-Plugin-Route: 1`）**：`dispatchPluginRoute` 对插件路由处理函数返回的响应统一附带响应头 **`X-Helmx-Plugin-Route: 1`**（并在 CORS `Access-Control-Expose-Headers` 中放行暴露），使 Web 客户端严格区分"插件自有业务鉴权/上游 401"与"Hub 会话 Token 失效"，避免误清全局登录态与未发送草稿。

---

## 6. 前端 `ctx.ui` 10 大表面与宿主插槽

插件前端遵循单轨 React 构建原则：唯一入口 `client.tsx` 经 `@helmx/plugin-build` 打包为 ESM，运行期通过 `UI_SHARED_EXPORTS`（`@helmx/ui`：React 原语、`Screen`、`ScreenToolbar`、`ScreenSection`、`ModalDialog`、`ZoomPanStage` 等；`ScreenFrame` 为宿主专用，不向插件导出）与 `PLUGIN_CLIENT_SHARED_EXPORTS`（`@helmx/plugin-client`：`usePluginContext`、`usePluginDoc`、`usePluginSessionDoc`、`useConversationWorkingSet`、`useTimelineToolCalls`、`ModelPickerControl`、`MarkdownView`、`PluginSlot` 等）共享宿主实例，与 `@helmx/web` 完全解耦。

### 6.1 全部 10 种 `ctx.ui` 注册表面（`UI_SURFACES`）

| `ctx.ui` 方法 | 协议表面标识 | 挂载位置与用途 |
| :--- | :--- | :--- |
| `sidebarItem` | `'sidebar.item'` | 左侧全局导航入口。指向 `screen` 的入口可以用 `conversationGroups: { doc, label, groupParam, homeParams?, links?, membershipDoc?, membershipField? }` 贡献可下钻的目录。`homeParams` 指定首页，`links` 为同一 Screen 的菜单项 `{ label, icon, params }`，宿主注入分组参数，禁止覆盖，公开目录包含 `revision` 与 `groups`。完整目录可发布 `byConversation`。会话文档模式声明 `membershipDoc` 和 `membershipField`，目录发布 `membership: "session"`，归属变化时递增 `revision`。宿主按需调用 `plugins.group_memberships` 查询范围。总览筛选、新话题归属与页面内的 `<GroupComposer groupId={id} />` 共用该目录。`<GroupActivity directoryDoc={doc} groupId={id}>` 通过子函数返回对应总览的 `needsAttention`、`unreadDone` 和 `running` 计数，目录或分组不可用时返回 `undefined`。 |
| `screen` | `'screen'` | 完整独立管理或工作区页面，使用 `@helmx/ui` 的 `<Screen>`、`<ScreenToolbar>` 和 `<ScreenSection>`。`workspaceTabs` 声明多文档平级标签。`workspaceTabs.itemStatus` 与 `activity: ScreenActivitySpec` 是两种互斥的活动来源，由 `validateScreenSpec` 校验。活动项用于桌面 Omnibox「活动」、移动端切换器「活动」和标签状态灯。`activity` 可通过 `quietNotify` 控制后台通知。 |
| `timelineRenderer` | `'timeline.renderer'` | 接管会话时间线中的特定协议消息。独立记录用 `<TimelineDetailRow>`，宿主按消息顺序提供连续浏览，插件提供摘要与详情正文。 |
| `markdownCodeBlock` | `'markdown.codeBlock'` | 自定义 fenced code block（如 Mermaid、视觉卡片、OpenUI）可视化渲染器。 |
| `toolView` | `'tool.view'` | 插件以 `toolNames` 和本插件的 `actionId` 匹配工具、`run_action` 和 MCP 调用。`placement` 决定展示位置，默认 `step`。普通步骤可用 `change` 声明文档创建或编辑，宿主按资源引用汇总本轮变更。`line` 按顺序指定公开摘要、模型与思考强度、决定的来源。宿主统一渲染行、动态预览和大纲，管理详情、连续浏览与原始诊断。`detailClient` 提供详情正文，`client` 提供自定义行或回答卡片。详见[时间线展示约定](../plugins/plugin-development.md)。 |
| `composerCompleter` | `'composer.completer'` | 声明 `@`、`#`、`:` 补全数据源。候选可回写文本，或附带结构化 `ContextReference`。宿主按数据源分组，在草稿中插入引用并保留其他正文。 |
| `workbenchPanel` | `'workbench.panel'` | 右侧统一舞台工作台标签页。`WorkbenchPanelProps.conversation` 是面板绑定的会话，`primaryConversationId` 是主栏正在显示的会话编号，主栏显示其他页面时省略。`visibleFor: { doc, byConversationField }` 按公开文档中的会话映射控制可见性。`visibleFor: { sessionDoc, membershipField }` 订阅当前会话的公开文档，指定字段含非空字符串时显示。支持 `layout: 'padded' \| 'full-bleed'`、`preferredWidth: 'compact' \| 'wide'` 自适应宿主容器、可选语义能力声明 `purpose: 'workspace-changes'` 供宿主零硬编码深链路由、右栏会话内联页签切换，以及通过 `WorkbenchPanelProps.onDirtyChange` 向右舞台页签与版本自动刷新门控上报未保存编辑态。 |
| `command` | `'commandPalette'` | 命令面板动作、斜杠命令、可选快捷键和移动端全局「新建」入口。`surfaces` / `screenIds` 声明 Omnibox 上下文亲和度。 |
| `settingsPanel` | `'settings.panel'` | 插件中心 / 设置页中的配置面板视图。 |
| `slot` | `'plugin.slot'` | 向宿主或插件预留的插槽贡献组件。 |

### 6.2 输入框资源引用

`CONVERSATION_SELECTION_SLOT` 将可编辑正文 `text` 与选区引用 `quotes` 分开传递。`surface: selection` 的划词操作留空正文。`surface: draft` 在输入框「＋」中展示插件登记的操作，传入已有的正文和原文引用。`retained` 标明仍留在来源中的附件、资源引用与模型设置。插件可用 `@helmx/plugin-client` 的 `selectionReference` 和 `selectionSizeIssue` 创建并检查引用。`core:selection` 随消息保存选中时的文本。来源地址只用于回看，模型直接收到原文，不重新读取整份资源。每段按 UTF-8 限 24 KiB，与其他引用共享 64 KiB 预算。提供方可设置 `requireFullContent`，剩余预算无法容纳必要的上下文时拒绝发送。

插件通过 `ctx.ui.composerCompleter` 声明补全分组，候选的 `reference` 字段携带 `ContextReference`。宿主随普通消息提交引用，通过 `helmx.context-resolver` 能力向相应提供方请求内容。`provider`、`kind`、`id` 构成 `ResourceRef`。提供方负责校验类型和规范 ID。消息另存 `label`、`hint`、`icon`、`target`、`range: { startLine, endLine? }` 和 `expectedRevision`。相同资源按行范围去重。冻结选区使用 `selectionReference`，保留原文、来源类型和回看地址，发送时无需读取来源。`PluginContextResolverInput.purpose` 区分随消息解析的 `input` 和按需查阅已保存指针的 `resource`。查阅资料时不得推断用户本轮点名或授权。解析器可以返回 `readMoreHint`，为超过 `maxBytes` 的内容提供按需读取入口。

```ts
ctx.ui.composerCompleter({
  id: 'document-picker',
  label: { en: 'Documents', 'zh-CN': '文档' },
  trigger: '@',
  source: { kind: 'action', actionId: 'find_documents' },
})
ctx.provide('helmx.context-resolver', { resolve: resolveDocumentReference })
```

原生工具、`run_action` 和绑定会话的进程令牌调用可在 `context.turnReferences` 读取当前回合人类输入中的结构化引用。插件按实际操作决定是否需要确认。人工调用和插件内部 Action 调用仍用各自的操作上下文。

### 6.3 宿主保留插槽全表（`HOST_SLOT_CATALOG`）

定义真源见 [ui.ts](../../packages/protocol/src/ui.ts)：

| 常量标识 | 插槽 ID | 传入 Props 类型 | 会话上下文要求 | 挂载位置说明 |
| :--- | :--- | :--- | :--- | :--- |
| `PROFILE_DETAIL_SECTION_SLOT` | `builtin:profile/detail-section` | `ProfileDetailSlotProps` (`profileId`, `isNew`, `disabled`, `registerEditSection?`) | `none` | Profile 详情弹窗扩展分区（如关联知识库/记忆配置） |
| `PROFILE_RESOURCE_PICKER_SLOT` | `builtin:profile/resource-picker` | `ResourcePickerSlotProps` | `none` | 角色资料引用选择，由当前可用的首个提供方挂载，保存前复核选项有效性。 |
| `MODEL_PROVIDER_DETAIL_SECTION_SLOT` | `builtin:model/provider-detail-section` | `ModelProviderDetailSlotProps` (`providerId`, `pluginId?`, `isDynamic`, `isNew`, `registerEditSection?`) | `none` | 模型中心 Provider 详情区扩展分区（如分层路由或自定义网关配置） |
| `NODE_DETAIL_SECTION_SLOT` | `builtin:node/detail-section` | `NodeDetailSlotProps` (`nodeId`, `isLocal`, `isOnline`, `isNew`) | `none` | 节点详情弹窗扩展分区（如端口转发列表、远端探测工具） |
| `SKILL_CATALOG_SLOT` | `builtin:skill/catalog` | `SkillCatalogSlotProps` | `none` | 技能中心按作用域挂载一次，提供目录级提示和文件分组。技能预览只传当前技能供文件分组。 |
| `SKILL_BADGE_SLOT` | `builtin:skill/badge` | `SkillBadgeSlotProps` | `none` | 技能卡片和详情标题的只读徽标。 |
| `SKILL_DETAIL_SECTION_SLOT` | `builtin:skill/detail-section` | `SkillDetailSlotProps` | `none` | 技能详情弹窗的补充信息和操作。 |
| `COMPOSER_STATUS_SLOT` | `builtin:composer/status` | `ComposerStatusSlotProps` (`conversation?`, `composer?`, `effectiveModel?`, `profileId?`) | `optional` | 输入框**下方**遥测状态行（如 `builtin:token-speed` 解码速率、`builtin:magpie` 配额指示、`builtin:context-receipt` 上下文回执药丸；支持待命态与已有会话） |
| `COMPOSER_SCOPE_SLOT` | `builtin:composer/scope` | `ComposerScopePickerSlotProps` | `none` | 新话题角色左侧的范围选择器（单项）。在可见且可操作时通过 `usePanelShortcut` 响应 `toggle-scope-picker`，内嵌输入框尚未聚焦时让宿主先聚焦 |
| `COMPOSER_TOOLBAR_SLOT` | `builtin:composer/toolbar` | `ComposerToolbarSlotProps` (扩展 `draftScope?`、`setDraftScope?`、`draftMeta?`, `setDraftMeta?`, `disabled?`) | `optional` | 输入框底部 `.composer-toolbar-left` 内紧邻 `ModelPicker` 的紧凑状态胶囊或工具条按钮（支持待命态草稿绑定） |
| `COMPOSER_MENU_SLOT` | `builtin:composer/menu` | `ComposerMenuSlotProps` (`onCloseMenu?` 等，继承 Toolbar Props) | `optional` | 输入框 `+` 统一菜单中的开关与动作项（支持待命态与已有会话） |
| `COMPOSER_ENV_SLOT` | `builtin:composer/environment` | `ComposerEnvSlotProps` (`conversationId`, `nodeId`, `cwd`, `offline`) | `required` | 会话执行环境锁定后，在输入框上方的目录旁显示只读徽标。有徽标时宿主同时显示路径。 |
| `COMPOSER_DOCK_SLOT` | `builtin:composer/dock` | `ComposerScopeProps` (`conversation`, `composer`) | `required` | 会话输入区上方（`AskDock` 之上）停靠托盘（如 `builtin:steps`、`builtin:plan`、`builtin:workflow` / `builtin:swarm`） |
| `CONVERSATION_HEADER_SLOT` | `builtin:conversation/header` | `ConversationHeaderSlotProps` (`conversation`, `isSplit`, `mobile`, `menuOpen`, `registerMenuItems`) | `required` | 会话标题前的快捷导航和「更多会话操作」菜单。菜单打开时注册操作，关闭和卸载时注销。组件声明 `supportsMenuOnly = true` 可在侧栏和总览复用。`menuOnly` 时只提供菜单，在布局效果中用 `retainMenu()` 保持弹窗和在途操作，返回释放函数。导航后调用 `onNavigate?.()` 关闭手机抽屉。 |
| `ASSISTANT_ANSWER_ACTIONS_SLOT` | `builtin:conversation/answer-actions` | `AssistantAnswerActionsSlotProps` (`conversationId`, `markdown`, `registerMenuItems`) | `required` | 对已完成的回答登记操作。消息工具栏与上下文菜单共用同一组操作，组件卸载时注销。 |
| `ASSISTANT_TURN_FOOTER_SLOT` | `builtin:conversation/answer-footer` | `AssistantTurnFooterSlotProps` (`answerKey`, `conversation`, `entryId`, `active`, `hasAnswerActions`, `draftAvailable`, `insertDraft`) | `required` | 最新完整回答下方的临时扩展区。`active` 表示当前会话窗格可用且无进行中的回合或待处理请求。`insertDraft` 在写入前重新核对回答和草稿，返回是否成功填入并聚焦该窗格的输入框 |
| `CONVERSATION_THREADS_SLOT` | `builtin:conversation/threads` | `ConversationThreadsSlotProps` (`header`, `changes`, `inline`) | `required` | 登记关联条目和调用，按位置展示讨论、进展及结论 |
| `CONVERSATION_SELECTION_SLOT` | `builtin:conversation/selection` | `ConversationSelectionSlotProps` (`surface`, `text`, `quotes`, `retained`, `entryId`, `registerActions`, `dismiss`) | `required` | 为选中文字及会话草稿登记可卸载的操作 |
| `OVERVIEW_CARD_META_SLOT` | `builtin:overview/card-meta` | `OverviewCardMetaSlotProps` (`rootConversation`, `memberIds`) | `required` | 总览卡片的扩展元信息条，显示只读徽章或跳转入口。 |
| `OVERVIEW_CARD_PROGRESS_SLOT` | `builtin:overview/card-progress` | `OverviewCardProgressSlotProps` (`conversation`) | `required` | 总览卡片上当前执行会话的一行只读进度。宿主选择首个启用且适用的贡献，有真实进度时才显示。 |
| `PREVIEW_TOOLBAR_SLOT` | `builtin:preview/toolbar` | `PreviewToolbarSlotProps` (`source`, `name`, `mime`, `markdown`, `loaded`, `textExceeded?`, `surface`, `onFeedback?`) | `optional` | 产物与工作区文件预览工具栏（弹窗与右侧舞台共享）的紧凑动作区（如 `builtin:notes` 转为笔记按钮） |
| `REFERENCE_PREVIEW_SLOT` | `builtin:preview/reference` | `ReferencePreviewSlotProps` (`reference`, `onClose`, `onOpenInWorkbench?`) | `optional` | 输入框和历史消息中的引用预览。只选择引用提供方的一个启用贡献。 |

### 6.4 插件快捷键校验与待命态（Standby）功能对等

1. **快捷键语法与冲突拦截**：
   - `command` 注册的可选 `shortcut` 由 [shortcut.ts](../../packages/protocol/src/shortcut.ts) 严格校验：最大长度 **32 字符**，必须为单一修饰键和弦（`<Mod|Ctrl>[+Alt][+Shift]+<A-Z|0-9|标点>`），并由 `normalizeCommandSpec` 归一化；
   - 碰撞系统保留快捷键集合 **`RESERVED_PLUGIN_COMMAND_SHORTCUTS`**（`Mod+K`、`Mod+/`、`Mod+J`、`Mod+I`、`Mod+B`、`Mod+G`、`Mod+Shift+O`、`Ctrl+;`、`Ctrl+Shift+;`、`Ctrl+L`、`Ctrl+O`）或跨插件占用同一冲突键（对比时不区分 `Mod` 与 `Ctrl`）时直接拒绝注册（`409 duplicate_command_shortcut`）；
   - 浏览器端执行自动拦截输入法组合输入状态（`event.isComposing`）并在非 ASCII 键位分布下回退核对 `event.code`。
2. **待命态与落库会话交互对等**：
   - [AgentStandbyPane.tsx](../../packages/web/src/conversation/AgentStandbyPane.tsx) 通过 `ComposerCommandContext`、`useStandbyPluginCommands` 与 `useStandbyCommandScope`（构建 `{ profileId, tags: [], ownedBy: 'human', model }` 待命范围上下文）完整接入插件命令、快捷键、`COMPOSER_SCOPE_SLOT`、`COMPOSER_STATUS_SLOT`、`COMPOSER_TOOLBAR_SLOT` 与 `COMPOSER_MENU_SLOT`；
   - 用户在尚未落库的新建对话待命页面即可直接切换计划/工作树等插件草稿选项或执行快捷命令，随首条消息发送一次性同步生效。
3. **命令面板上下文亲和（`CommandSpec.surfaces` / `screenIds`）**：
   - `ctx.ui.command` 支持声明可选 `surfaces?: OmniboxSurfaceKind[]`（非空去重、成员须在 `OMNIBOX_SURFACE_KINDS` 内）与 `screenIds?: string[]`（非空去重且经 trim 的 screen ID 列表），在注册期由 [ui-spec-validators.ts](../../packages/kernel/src/plugins/ui-spec-validators.ts) 强校验；
   - 命中当前激活界面或所属插件 Screen 时，命令在 `Mod+K` 提升至当前界面上下文分组；仅声明 `screenIds` / `surfaces` 的受限命令不会泄漏到无关界面的空态快捷操作中，但输入关键词时仍支持全局 0ms 检索。
4. **移动端全局新建（`CommandSpec.create`）**
   - 通过 `ctx.ui.command` 注册 `create: true`，将创建命令加入移动端底栏「新建」面板。`target` 须为有效的 `screen:` 目标，且省略 `scope`、`client` 和 `actionId`。目标页面负责打开创建流程。
   - 可用 `createLabel` 单独提供面板短标签。笔记命令用 `title`「新建笔记」和 `createLabel`「笔记」，目标为 `screen:builtin:notes/library?create=1`。省略 `createLabel` 时，面板显示 `title`。
   - 「会话」排在第一项，其余入口按本地化命令标题排序。贡献所属插件和目标页面均需处于活跃目录中。无插件入口时直接进入新会话待命页。
5. **客户端实现的命令（`CommandSpec.requiresClient`）**
   - `ctx.ui.command` 可声明 `requiresClient: true`（[ui.ts](../../packages/protocol/src/ui.ts) `CommandSpec`，内核 [ui-spec-validators.ts](../../packages/kernel/src/plugins/ui-spec-validators.ts) 只接受 `true`），表示该命令由插件客户端实现（如经 `useComposerCommand` / `usePluginCommand` 弹确认窗后再提交）。宿主照常列出与路由，但本地处理器未注册（客户端未加载、失败或无 client 资产）时**不回退到 `actionId`**，而是显式报「命令不可用、未执行任何操作」并保留输入草稿；全局快捷键与 Omnibox 对此类命令同样只经本地处理器分发，无参仍由宿主预填。用于客户端把关的写动作（如 `builtin:plan` 的 `/handoff`）应同时把 `actionId` 绑定到只读动作作为纵深防御。
