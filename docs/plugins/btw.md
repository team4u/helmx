# 临时问（`builtin:btw`）

在主会话输入框发起临时问时，临时会话在工作台打开。在会话预览中发起或恢复临时问时，临时会话在同一弹窗内打开，点「返回上一层」可回到原对话。临时会话支持多轮追问。临时问不会中断主回合，也不会自动把消息写入主对话历史。同角色临时问从父会话最近的干净锚点分叉，独立装配工具与提示词。指定其他角色时，目标 Profile 在临时会话中读取 `<upstream_context>` 上下文包。

用户可以按回合选择要带回的问答并附注、将临时问保存为正式对话，或直接销毁。闲置到期的临时问由系统自动回收。

## 适用场景

- **主任务执行中顺手查证**。在主会话工作时输入 `/btw <问题>`，即可在右舞台发起同角色临时问。临时问保留原始问题文本，主会话继续执行。
- **跨角色第二意见（`/btw @<profileId> <问题>`）**：无需离开当前主对话，直接点名另一个 Profile（如 `/btw @reviewer 检查这版迁移计划的锁顺序`）在右舞台发起独立审视；目标 Profile 经 `ctx.host.resolveSpawnTarget` 解析 `(nodeId, sourceCwd)`（离线节点显式 `409 node_offline` 失败，绝不静默回落本机），父会话近期记录与当前 `builtin:plan` 计划草稿以纯代码（零额外 LLM 调用）序列化为中性 `<upstream_context>` 放在用户消息中，绝不将父助手回复伪装为目标角色的 `role: 'assistant'`。
- **带回**。临时问结束后，点「带回」可勾选一轮或多轮问答。默认选中最近完成的一轮。列表从新到旧排列，长答复可展开。执行中插话的文字与原问题合并在同一轮。发送时按原对话顺序合成一条报告，可加附注，默认保留临时问。
- **执行与停止**。Web 临时问默认没有执行时限，可随时停止。超时或中止后，主对话托盘和临时问控制条显示原因。点击托盘行就地预览临时问。在临时问输入框继续发消息即可开启下一轮。正常完成的临时问在读完后从主对话托盘收起。

## 会话授权

六个动作按[资源授权](../guides/resource-access.md)检查实际会话。指定父会话或临时问 ID 都要核对关联的另一端。公开 `btw` 指针只对能读取两端的调用者返回，任一端不可见时返回 `null`。委托仅保存在插件私有记录中。

| 动作 | 权限与复核时机 |
| --- | --- |
| `ask` | 读父会话和草稿来源。创建或分叉沿用宿主的项目权限。配置角色、标签和模型时检查临时会话的 `write`，首轮投递检查其 `send` 和 `run`。替换前先核对旧临时会话的销毁权限。 |
| `turns` | 读父会话和临时会话，翻页后复核归属。 |
| `join` | 读临时会话，向父会话投递时复核 `send` 和 `run`。指定 `dismiss` 时在投递前检查临时会话的 `manage`。 |
| `stop` | 读父会话，检查临时会话的 `control`。 |
| `keep`、`dismiss` | 读父会话，检查临时会话的 `manage`。中止在途工作还检查 `control`。 |

后台任务按发起 `ask` 时的委托复核当前策略。结算时失去读取权，等待者无法取得答复。超时中止需要 `control`，单轮结束、闲置到期、父会话删除和重启对账时的销毁都需要 `manage`。回收被拒会报告错误并保留记录，恢复授权后可重新启用插件触发对账。已被保留为正式对话的会话仍受所有权检查保护。

## 使用方式

直接提问会检查原会话归属和附件上传状态。请求失败时可在原稿上重试。受理后仅清理本次提交的内容，等待期间另写的正文保留。临时模型只用于首轮，会话级设置只用于临时会话。原会话模型和角色不变。每个来源同时保留一个临时问。发起新问题会替换旧的临时会话，如需继续同一个问题，先恢复再追问。

| 入口 | 行为说明 |
| :--- | :--- |
| 输入框「＋」→「临时问」 | 有正文时直接发起，携带附件、资源引用、选中原文及草稿的模型和思考档位。普通正文开头的 `@名字` 保持原义。只有显式输入 `/btw @角色 问题` 才切换角色。空输入与空参数 `/btw` 一样恢复或预填。 |
| 选中文字 →「临时问」 | 所选文字作为可移除的原文引用，正文留给问题。可选择角色、模型和思考档位，添加引用和附件，点「提问」发起。 |
| `/btw <问题>` 回车 | 发起同角色 `ask({ question, keepOpen: true, wait: false })` 并经 `ctx.openConversationInSplit(btwConversationId)` 在右舞台打开原生 `ConversationPane` |
| `/btw @<profileId> <问题>` 回车 | 解析目标 Profile ID 并发起跨角色 `ask({ question, profileId, keepOpen: true, wait: false })`，在右舞台以独立侧边会话打开 |
| `Ctrl+Shift+/` · 空参数 `/btw` · `Mod+K` | 若当前会话已有存活的 `#btw`，直接重新唤出右舞台临时问；否则草稿为空时回填 `/btw ` 并聚焦，草稿已有其他内容时温和提示且绝不覆盖草稿 |
| 右舞台 `#btw` 顶部控制条（28px） | 跨角色时显示 `@<profileId>` 徽标；显示状态提示（同角色 / 跨角色 / 只读计划模式）+ 空闲且已有完成回复时显示 **`[带回]`**（打开回合选择弹窗）+ **`[保存为对话]`**（原地转正）+ **`[销毁]`** |
| 主对话输入区 `<DockTrayRow>` | 临时问运行、等待处理、出错、停止、超时或有未读答复时显示。点击打开临时问，右侧按钮可停止正在运行的临时问或销毁已结束的临时问。 |
| 主对话时间线 `btw:join-report` | 「带回的临时问」单行显示来源角色和简短问题，多轮时在行尾显示轮数。点击整行可查看和复制附注及完整问答。来源会话仍存在时，点「打开临时问会话」会关闭详情并打开临时问。 |
| CLI：`helmx btw ask <question> --current` | 默认 `keepOpen: false` 单轮答完后按权限回收；支持 `--profile-id <id>`（或问题前导 `@<profileId> <question>`）、`--keep-open`、`--model`、`--timeout-ms`、`--wait=false` |
| `helmx btw turns --current` | 按时间顺序列出已完成回合，每项包含 `id`、`question` 和 `answer`。 |
| `helmx btw join --current` | 默认发送最近完成的一轮。用 `--turn-ids '[123,156]'` 指定 `turns` 返回的回合 ID，可加 `--note <text>`。传 `--dismiss` 在带回成功后销毁临时问。 |

## 核心运行机制

### 1. 同角色历史分叉与跨角色上下文包

1. **防套娃分叉**：若 `ask` 收到的目标会话本身就是受管 `#btw`，自动解析到其原父会话 `#parent`，校验新请求后中止并销毁旧 `#btw`，再从 `#parent` 发起新临时问，绝不产生 `#btw -> #btw` 链。
2. **同角色分叉**。省略 `profileId` 或指定父会话的角色时，`forkConversation` 继承历史。若父会话没有可见历史（`fork_empty_history`），则用 `createConversation` 继承父会话配置。临时问每轮独立装配系统段、工具和动作目录。完整复用父会话的冻结前缀会带入派工指引和不可用的工具声明，因此临时问只继承历史。
3. **跨角色独立路径（`profileId !== parent.profileId`）**：
   - **前置强校验（先检后替）**：销毁旧 `#btw` 前先核验目标 Profile 存在（缺失报 `404 not_found`）、其 `managedByPlugin` 所属插件处于激活态（`isProfileOwnerActive`，停用报 `409 profile_owner_inactive`），并经 `ctx.host.resolveSpawnTarget({ parentConversationId, profileId, fork: false })` 解析 `(nodeId, sourceCwd)`（节点离线直接报 `409 node_offline`，绝不回落本机）。
   - **纯代码反谄媚 `<upstream_context>` 包（零额外 LLM 调用）**：不调用 `forkConversation`，而是在目标 Profile 上 `createConversation({ ownedBy: 'helmx', tags: ['btw'], ... })`，将父会话 ID / Profile ID、父会话活跃 `builtin:plan` 草稿/已批计划（经 `ctx.host.invokeAction('builtin:plan', 'get', ...)` 读取，插件停用时优雅跳过）及经 `ctx.host.redact` 脱敏且受长度/轮次上限约束的父会话近期对话序列化为中性 `<transcript>` 文本置于用户消息中，并提示可按需用只读工具查验父会话条目与产物。

### 2. 选择问答带回主对话（`join`）与防误触守卫

1. `turns` 与 `join` 共用会话历史，接受父会话或临时问 ID。临时问仍在运行或等待处理时返回 `409 btw_in_flight`。只纳入本次临时问及后续追问的文字与最终答复。排除分叉前的主对话、跨角色上下文包、工具调用和中间回复。重置后仅使用重置后的记录。
2. 选择使用最终答复的条目 ID。提交时重新核对所选回合，失效时返回 `409 btw_turns_changed`。没有已完成回合时返回 `409 btw_no_reply`。同一次最多选 50 轮。整条报告超过 32,000 字符时返回 `413 btw_report_too_large`，不截断发送。
3. 服务端脱敏并按时间顺序组装 `<peer_assist>`，附注放在问答之前。通过 `deliverAgentReport` 一次投递，父会话的普通回合忙时默认插话。来源临时问销毁后，已带回的问答和附注仍可查看。

### 3. 全生命周期守卫（覆盖同角色与跨角色多轮追问）

BTW 按受管会话 ID 提供 `helmx.conversation-tool-policy`。内核在构建模型请求和执行调用时分别解析当前策略。多个提供方的限制同时生效。`keep` 转正后，原会话解除临时问限制。

| 入口 | 受管临时问的行为 |
| --- | --- |
| 模型选择 | 首问及后续每轮均使用宿主管理工具的模型。会话和临时选择器隐藏 `agent_turn` 模型及其档位。会话配置、临时切换和实际请求均检查执行模式，转正后恢复正常选择。 |
| 笔记引用 | 用 `builtin:notes.read_text` 续读正文，用 `builtin:notes.grep` 定位行。两者均不刷新反向链接索引。 |
| 普通工具 | 保留会话作用域内的文件工具、记忆工具和其他普通 `ctx.tool`。内核提问工具沿用其顶层人类会话作用域。 |
| 派工、编排和交互工具 | 提供方通过 `helmx.dispatch-tools`、`helmx.planning-orchestration-tools` 或 `helmx.interaction-tools` 声明 `toolNames`。临时问排除这些名称。作用域与策略先于 `before_turn` 生效，工具指引、协作提示和角色目录按可用工具生成。显式角色引用保留角色资料。 |
| `run_action` 与动作工具 | 只允许声明 `readOnly: true` 的动作。若动作还映射为工具，其别名也须符合工具策略。规则覆盖动作目录、`discover`、`describe`、按 ID 执行和直接调用工具。单独声明 `idempotent: true` 仍可能写入状态。带临时问调用上下文的插件调用和进程令牌也受检查。 |
| 协作工作 | 可以查询 `messages`、`effects`，禁止发送消息、持久等待、发布和请求执行。模型也不能借用其他会话 ID 发送消息、交接、派工或自行转正。 |
| 派生前置检查 | `helmx.conversation-spawn-guard` 拦截以临时问为来源的协作派工与工作流启动。`onAgentSpawn` 继续阻断宿主派生，返回 `409 btw_spawn_forbidden`。 |
| 只读 Plan Mode | 创建时继承父会话的只读约束。父会话或临时问随后进入计划模式时也动态检查。仅保留 `read`、`read_artifact`、`load_skill`、`bash`、`run_action`，注入 `<btw_plan_mode>`，同时执行既有动作守卫。 |

**接入新工具**。用注册工具时的同一名称声明能力。例如交互式审批工具可调用 `ctx.provide<ToolNamesCapability>(INTERACTION_TOOLS_CAPABILITY_ID, { toolNames: [approvalTool] })`。动作工具填写实际 `exposeAsTool` 别名。纯查询动作应同时声明 `readOnly: true` 与 `idempotent: true`。未声明只读的动作会被拒绝，含未标注的查询。直接工具依赖提供方如实声明能力。

**验证边界**。受限工具或别名在插件执行入口返回 `403 conversation_scope_violation`，未声明只读的动作返回 `403 action_read_only_violation`。模型工具调用会收到错误结果。授权的人类仍可从 Web 选择带回、转正和销毁。普通临时问允许文件与记忆写入。Plan Mode 下 `bash` 只用于观察，这一要求依靠提示词。这里的工具与动作检查无法隔离任意 Shell 命令、外部系统或进程内可信插件。

### 4. 锁边界、原地转正、闲置回收、重启生存与停用治理

1. **`manageConversation`、`liveTasks()` 与 `inUse()` 两段式边界**：
   - 在途回合期间持有 `manageConversation(btwId)` 并计入 `liveTasks()`，以 `409 plugin_has_live_tasks` 硬阻断插件停用/重载（不可 `--force`）。
   - 回合进入空闲后立即释放保护锁，允许人类直接在 `ConversationPane` 菜单删除会话；同时 `service.inUse()` 将仍存活的空闲受管 `#btw` 声明为 `{ kind: 'btw_session', id, label }`，使显式停用/重载先报 `409 plugin_in_use`（可 `--force` 强制停用）。
2. **0ms 原地转正（`keep`）**：解除托管、移除 `'btw'` 标签与自动生成的 `'btw: '` / `'btw(@<profileId>): '` 临时标题前缀（若用户已手动改名则尊重用户标题），调用 `ctx.host.markConversationOwnership(btwId, 'human')` 原地切换为正式人类会话，完整保留 `forkedFrom` 分叉血缘并解除所有 `#btw` 守卫。
3. **闲置自动回收（`idleTtlMs`）**：保留态 `#btw` 在创建、收到 `conversation.entry`、`turn_settled` 或 `join` 时刷新 `lastActivityAt` 并重设闲置定时器（默认 30 分钟）；到期且会话仍为受管空闲态时自动调用 `deleteConversationGuarded` 销毁并清空指针与 KV。
4. **Hub 重启生存与 `prepare()` 前置水合**：
   - 发起临时问时，经脱敏的 `question` 与读取到的分叉基线 `initialBaselineEntryId` 在提交首轮输入前即落盘并 `flush` 到 `ctx.kv('btw')`，后续每次活动刷新均完整保留，确保重启后 `btw.join` 与前端基线切片绝不误把父会话历史回复当作 `#btw` 回复。
   - **优雅停机（`ctx.host.isClosing === true`）**：`service.stop()` 仅释放定时器与内存句柄并刷盘 KV，保留 `#btw` 会话与 KV 原样不销毁、不中止在途回合。
   - **`service.prepare()` 前置水合（早于 `harness.resume()`）**：内核按 `pluginHost.start()`（`prepare -> start`）→ `harness.resume()` → `pluginHost.reconcile()` 严格启动。`prepare()` 扫描 `ctx.kv('btw')`，跳过并登记待回收的记录（`keepOpen !== true` 的 CLI 单轮、`orphaned === true`、缺省/空 `question`、父或 `#btw` 会话缺失、`ownedBy !== 'helmx'`、同父重复只留最新一条、非在途且剩余 TTL 已到期）；对存活记录重新装配受管映射与 `btwDoc` 指针：
     - 待回收且仍由系统托管的临时问从 `prepare()` 起禁用全部模型工具和派生操作，直到删除完成。由用户保留的会话不受这项限制。
     - 处于 `working | blocked` 的保留态临时问恢复保护锁和守卫。交互式临时问继续不限时。若首轮显式指定了 `timeoutMs`，按原截止时间恢复剩余时限，仅对该轮生效。
     - 若 `#btw` 处于空闲/报错态，按剩余 TTL `Math.max(1_000, idleTtlMs - Math.max(0, now - lastActivityAt))` 挂闲置定时器（不重置为完整 30 分钟）。
5. **显式停用 `orphaned` 标记与 `reconcile()` 物理回收**：
   - **显式停用/重载（`ctx.host.isClosing === false`）**：因 `deleteConversationGuarded` 不在 `STOP_WINDOW_HOST_CALLS` 内，`service.stop()` 在 `stopWindow` 内不调删会话，而是释放内存态与 `btwDoc`、将残留 KV 标记 `orphaned: true` 并刷盘。
   - **`service.reconcile()` 兜底清理**：统一回收 `prepare()` 入队的待清理目标及所有未水合 KV 记录；仅当目标 `#btw` 仍存在且 `ownedBy === 'helmx'` 时执行 `deleteConversationGuarded` 物理删除并清 KV，若会话已缺失或已被转为 `human` 则仅清 KV，绝不误删人类对话。

## 配置、动作与接口

| 项目 | 标识 / 用法 | 说明 |
| :--- | :--- | :--- |
| 配置 `model` | `string` (`format: 'model'`, 默认 `""`) | 可覆盖 `/btw` 使用的模型 ID。留空时，同角色复用父会话模型，跨角色使用目标 Profile 默认模型 |
| 配置 `timeoutMs` | `number` (`5000..600000`, 默认 `120000`) | 仅用于一次性临时问（`keepOpen: false`）。Web 和 `--keep-open` 默认不限时。单次 `ask` 显式指定的 `timeoutMs` 仅约束首轮，`wait` 只控制是否等待返回。 |
| 配置 `idleTtlMs` | `number` (`60000..86400000`, 默认 `1800000`) | 保留态 `#btw` 闲置自动回收毫秒数（默认 30 分钟） |
| 动作 `ask` | `POST /api/actions/builtin:btw/ask` | 入参 `{ question, conversationId?, profileId?, model?, timeoutMs?, wait?, keepOpen? }`（CLI: `helmx btw ask <question> --current [--profile-id <id>] [--keep-open]`） |
| 动作 `turns` | `POST /api/actions/builtin:btw/turns` | 入参 `{ conversationId? }`，返回 `{ btwConversationId, turns }`。 |
| 动作 `join` | `POST /api/actions/builtin:btw/join` | 入参 `{ conversationId?, note?, turnIds?, dismiss? }`，返回 `turnCount` 等投递信息。 |
| 动作 `stop` | `POST /api/actions/builtin:btw/stop` | 入参 `{ conversationId? }`（支持 `#parent` 或 `#btw`），中止当前在途回合（CLI: `helmx btw stop --current`） |
| 动作 `dismiss` | `POST /api/actions/builtin:btw/dismiss` | 入参 `{ conversationId? }`（支持 `#parent` 或 `#btw`），中止并彻底销毁 `#btw` 与指针（CLI: `helmx btw dismiss --current`） |
| 动作 `keep` | `POST /api/actions/builtin:btw/keep` | 入参 `{ conversationId? }`（支持 `#parent` 或 `#btw`），0ms 原地转正为正式人类对话（CLI: `helmx btw keep --current`） |
| 会话文档 `btw` | `ctx.sessionDoc('btw', null, { public: true, durable: false })` | 轻量响应式指针 `{ id, parentConversationId, btwConversationId, question, readOnly, startedAt, profileId?, parentProfileId?, baselineEntryId?, interruption? }` |
| 斜杠命令 | `/btw` (`commandId: 'btw'`, 快捷键 `Ctrl+Shift+/`) | 声明 `acceptsArgs: true`、`argField: 'question'`、`composerDraft: true`、`requiresClient: true`、`scope: {}`，支持 `/btw @<profileId> <question>` |
| UI 插槽 | `COMPOSER_DOCK_SLOT` (`id: 'btw-dock'`, `order: 25`) | 导出 React 组件 `BtwDockTray`（父会话注意力门控 `<DockTrayRow>` + `#btw` 内 28px 控制条与带回弹窗） |
| 时间线渲染器 | `timeline.renderer` (`id: 'btw-join-report'`, `kinds: ['helmx.input']`, `matchMeta: { renderer: 'btw:join-report' }`) | 导出 React 组件 `BtwJoinReportCard`（基于 `@helmx/ui` `<TimelineDetailRow>`） |

- **停用语义**：停用后 `/btw` 斜杠命令、`Ctrl+Shift+/` 快捷键、`helmx btw *` CLI 命令、`BtwDockTray` 插槽与 `BtwJoinReportCard` 渲染器即时消失；在途回合期间 `liveTasks()` 以 `409 plugin_has_live_tasks` 硬阻断停用，空闲受管 `#btw` 由 `inUse()` 报 `409 plugin_in_use`（可 `--force` 强制停用并在 `stop()` 内标记 `orphaned: true`，待重新启用或下次启动由 `reconcile()` 安全回收）。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（配置 / 钩子 / 动作 / 命令 / 插槽 / 时间线渲染器） | `packages/plugins/src/btw.ts` |
| 契约、Schema、`@<profileId>` 解析、标题转正与只读工具白名单 | `packages/plugins/src/btw/contracts.ts` |
| 反谄媚 `<upstream_context>` 包、`<peer_assist>` 带回格式化与基线后条目抽取 | `packages/plugins/src/btw/prompt.ts` |
| 分叉/跨角色执行、选择性带回、多轮守卫、转正/销毁、闲置 TTL 与崩溃恢复 | `packages/plugins/src/btw/runner.ts` |
| 前端原生托盘、带回弹窗与 `<TimelineDetailRow>` 消息行 / 模型 / 词条 / 样式 | `packages/plugins/src/btw/client/{BtwDockTray.tsx,BtwJoinReportCard.tsx,models.ts,copy.ts,types.ts,styles.css,index.tsx}` |
| 单元测试、Hub 集成测试与前端交互测试 | `packages/plugins/test/btw-plugin.test.ts`、`packages/plugins/test/btw-plugin.integration.test.ts`、`packages/web/test/btw-client-interactions.test.tsx` |
