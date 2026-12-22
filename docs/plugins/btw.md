# 旁路快问（`builtin:btw`）

`builtin:btw` 提供不污染主对话历史的临时分叉旁问、跨角色（`@<profileId>`）独立审视与按需选择性回灌能力：在不向主对话 `JSONL` 时间线写入任何消息、不中断主回合进行中的前提下，同角色旁问基于父会话最新干净锚点分叉并复用前缀缓存，跨角色旁问则以纯代码构造的反谄媚 `<upstream_context>` 包在目标 Profile 上启动独立侧边会话；直接复用右舞台原生 `ConversationPane` 进行流式查看与多轮追问，支持 **`[回灌主对话]`**（按要点勾选/附注回写主对话）、**`[保存为对话]`**（0ms 原地转正为人类对话）或 **`[销毁]`**，并在闲置到期后自动回收。

## 适用场景

- **主任务执行中顺手查证（同角色快路径）**：主会话正在 `working` 或工具执行过程中，输入 `/btw <问题>` 立刻在右舞台原生面板发起临时分叉旁问而不打断或污染主上下文；发往 `#btw` 的用户消息为原汁原味的纯问题文本（零 XML 外壳污染），默认冻结提示词前缀（`inheritPromptPrefix: true`），跨多轮持续命中父会话 `prefixSha256`。
- **跨角色第二意见（`/btw @<profileId> <问题>`）**：无需离开当前主对话，直接点名另一个 Profile（如 `/btw @reviewer 检查这版迁移计划的锁顺序`）在右舞台发起独立审视；目标 Profile 经 `ctx.host.resolveSpawnTarget` 解析 `(nodeId, sourceCwd)`（离线节点显式 `409 node_offline` 失败，绝不静默回落本机），父会话近期记录与当前 `builtin:plan` 计划草稿以纯代码（零额外 LLM 调用）序列化为中性 `<upstream_context>` 放在用户消息中，绝不将父助手回复伪装为目标角色的 `role: 'assistant'`。
- **选择性回灌主对话（`builtin:btw.join`）**：旁问结算空闲后，可在 `#btw` 顶部控制条点击 **`[回灌主对话]`** 勾选需要保留的要点并附加简短附注，以 `<peer_assist from="@<profileId>">` 经 `deliverAgentReport(..., { whenBusy: 'followUp' })` 投递回主对话，并在主对话时间线以紧凑可折叠 `<TimelineRow>` 卡片呈现；默认保留 `#btw` 供继续多轮追问（不使用 `AskDoc` 阻塞），亦可选回灌后一并销毁。
- **注意力门控与按需留存**：主会话输入区仅在 `#btw` 需要关注（`working | blocked | error` 或 `unread === true`）时展示紧凑 `<DockTrayRow>`（跨角色时展示 `@<profileId>` 徽标）；在右舞台读完后 `unread` 清零，主输入区自动归零 `0px`。

## 使用方式

| 入口 | 行为说明 |
| :--- | :--- |
| `/btw <问题>` 回车 | 发起同角色 `ask({ question, keepOpen: true, wait: false })` 并经 `ctx.openConversationInSplit(btwConversationId)` 在右舞台打开原生 `ConversationPane` |
| `/btw @<profileId> <问题>` 回车 | 解析目标 Profile ID 并发起跨角色 `ask({ question, profileId, keepOpen: true, wait: false })`，在右舞台以独立侧边会话打开 |
| `Ctrl+Shift+/` · 空参数 `/btw` · `Mod+K` | 若当前会话已有存活的 `#btw`，直接重新唤出右舞台旁问；否则草稿为空时回填 `/btw ` 并聚焦，草稿已有其他内容时温和提示且绝不覆盖草稿 |
| 右舞台 `#btw` 顶部控制条（28px） | 跨角色时显示 `@<profileId>` 徽标；显示状态提示（同角色 / 跨角色 / 只读计划模式）+ 空闲且已有完成回复时显示 **`[回灌主对话]`**（打开要点勾选与附注 Popover）+ **`[保存为对话]`**（原地转正）+ **`[销毁]`** |
| 主对话输入区 `<DockTrayRow>` | 注意力门控：仅在 `#btw` 处于 `working | blocked | error` 或 `unread === true` 时显示；跨角色时附带 `@<profileId>` 徽标；点击打开右舞台，右侧快捷按钮支持运行中中止（`stop`）或空闲/未读/报错销毁（`dismiss`） |
| 主对话时间线 `btw:join-report` 卡片 | 使用 `@helmx/ui` `<TimelineRow>` 渲染回灌报告，展示来源 `@<profileId>`、选中要点数与摘要，点击展开查看附注与正文；若源 `#btw` 仍存活提供快捷跳转 |
| CLI：`helmx btw ask <question> --current` | 默认 `keepOpen: false` 单轮答完即焚，确保命令行零孤儿会话；支持 `--profile-id <id>`（或问题前导 `@<profileId> <question>`）、`--keep-open`、`--model`、`--timeout-ms`、`--wait=false` |
| CLI：`helmx btw join --current` | 将 `#btw` 最近一条已完成回复（或 `--selected '<json>'` 精选条目 + `--note <text>`）以 `<peer_assist>` 投递回主对话；支持 `--dismiss` 回灌后立即销毁；另提供 `helmx btw stop`、`helmx btw keep`、`helmx btw dismiss` |

## 核心运行机制

### 1. 同角色前缀冻结 vs 跨角色反谄媚上下文包

1. **防套娃分叉**：若 `ask` 收到的目标会话本身就是受管 `#btw`，自动解析到其原父会话 `#parent`，校验新请求后中止并销毁旧 `#btw`，再从 `#parent` 发起新旁问，绝不产生 `#btw -> #btw` 链。
2. **同角色快路径（`profileId` 省略或等于父会话 `profileId`）**：
   - 当源会话未处于只读 Plan Mode 且未指定不同模型时，`forkConversation` 传入 `inheritPromptPrefix: true`；内核 `HookBridge` 在第 1 轮及后续未切模型的追问轮次持续复用冻结前缀，对齐父会话精确的 `prefixSha256`。
   - 指定 `model` 或 `pluginEpoch` 变更时自动退回完整 `onBeforeTurn` 装配链；父会话无可见历史（`fork_empty_history`）时回退为 `createConversation` 继承父会话配置。
3. **跨角色独立路径（`profileId !== parent.profileId`）**：
   - **前置强校验（先检后替）**：销毁旧 `#btw` 前先核验目标 Profile 存在（缺失报 `404 not_found`）、其 `managedByPlugin` 所属插件处于激活态（`isProfileOwnerActive`，停用报 `409 profile_owner_inactive`），并经 `ctx.host.resolveSpawnTarget({ parentConversationId, profileId, fork: false })` 解析 `(nodeId, sourceCwd)`（节点离线直接报 `409 node_offline`，绝不回落本机）。
   - **纯代码反谄媚 `<upstream_context>` 包（零额外 LLM 调用）**：不调用 `forkConversation`，而是在目标 Profile 上 `createConversation({ ownedBy: 'helmx', tags: ['btw'], ... })`，将父会话 ID / Profile ID、父会话活跃 `builtin:plan` 草稿/已批计划（经 `ctx.host.invokeAction('builtin:plan', 'get', ...)` 读取，插件停用时优雅跳过）及经 `ctx.host.redact` 脱敏且受长度/轮次上限约束的父会话近期对话序列化为中性 `<transcript>` 文本置于用户消息中，并提示可按需用只读工具查验父会话条目与产物。

### 2. 选择性回灌主对话（`join`）与防误触守卫

1. **严格状态守卫**：`join` 接受 `#parent` 或 `#btw` 任一会话 ID；若 `#btw` 正在 `working` 或 `blocked` 显式拒绝（`409 btw_in_flight`）；若 `#btw` 自基线条目之后尚无已完成（非 `error`/非 `aborted`）的助手回复则显式拒绝（`409 btw_no_reply`）。
2. **无阻塞多轮友好**：`join` 不向 `#btw` 写入 `AskDoc`，回灌后 `#btw` 保持正常空闲状态（刷新 `lastActivityAt` 续期 TTL），可随时继续追问；传入 `dismiss: true` 时在投递成功后立即销毁 `#btw`。
3. **结构化脱敏投递**：提取最新已完成回复或用户显式传入的 `selected` 要点与可选 `note`，全部经 `ctx.host.redact` 脱敏并包装为 `<peer_assist from="@<profileId>">`，经 `ctx.host.deliverAgentReport(parentId, payload, { whenBusy: 'followUp', requestId, meta: { renderer: 'btw:join-report', ... } })` 幂等投递至父会话。

### 3. 全生命周期守卫（覆盖同角色与跨角色多轮追问）

`#btw` 存活期间持续登记在受管会话表与 `ctx.kv('btw')` 中，所有轮次均受三道守卫约束：

1. **`onAgentSpawn` 硬拦截（priority 400）**：只要发起方会话是受管 `#btw`，一律拒绝并抛出 `409 btw_spawn_forbidden`，禁止旁问套娃派生子代理或工作流。
2. **`onBeforeTurn` 工具裁切（priority -50）**：未命中 `frozenPrefixes` 快路径时，裁掉副作用与派生工具（`ask_user`、`update_steps`、`plan_save`、`plan_propose`、`subagent`、`SubagentWorkflow`、`swarm_create_group`、`swarm_dispatch_worker`）。
3. **Plan Mode 只读守卫延续**：继承父会话只读态（或在父会话动态切入 Plan Mode 时即时感知），在任意轮次将工具裁切为 `BTW_READ_ONLY_TOOLS`（`read`、`read_artifact`、`load_skill`、`bash`、`run_action`）、注入 `<btw_plan_mode>` 规则段，并通过 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 拦截非幂等 `run_action` / 插件动作（`403 action_read_only_violation`）。

### 4. 锁边界、原地转正、闲置回收、重启生存与停用治理

1. **`manageConversation`、`liveTasks()` 与 `inUse()` 两段式边界**：
   - 在途回合期间持有 `manageConversation(btwId)` 并计入 `liveTasks()`，以 `409 plugin_has_live_tasks` 硬阻断插件停用/重载（不可 `--force`）。
   - 回合进入空闲后立即释放保护锁，允许人类直接在 `ConversationPane` 菜单删除会话；同时 `service.inUse()` 将仍存活的空闲受管 `#btw` 声明为 `{ kind: 'btw_session', id, label }`，使显式停用/重载先报 `409 plugin_in_use`（可 `--force` 强制停用）。
2. **0ms 原地转正（`keep`）**：解除托管、移除 `'btw'` 标签与自动生成的 `'btw: '` / `'btw(@<profileId>): '` 临时标题前缀（若用户已手动改名则尊重用户标题），调用 `ctx.host.markConversationOwnership(btwId, 'human')` 原地切换为正式人类会话，完整保留 `forkedFrom` 分叉血缘并解除所有 `#btw` 守卫。
3. **闲置自动回收（`idleTtlMs`）**：保留态 `#btw` 在创建、收到 `conversation.entry`、`turn_settled` 或 `join` 时刷新 `lastActivityAt` 并重设闲置定时器（默认 30 分钟）；到期且会话仍为受管空闲态时自动调用 `deleteConversationGuarded` 销毁并清空指针与 KV。
4. **Hub 重启生存与 `prepare()` 前置水合**：
   - 发起旁问时，经脱敏的 `question` 与读取到的分叉基线 `initialBaselineEntryId` 在提交首轮输入前即落盘并 `flush` 到 `ctx.kv('btw')`，后续每次活动刷新均完整保留，确保重启后 `btw.join` 与前端基线切片绝不误把父会话历史回复当作 `#btw` 回复。
   - **优雅停机（`ctx.host.isClosing === true`）**：`service.stop()` 仅释放定时器与内存句柄并刷盘 KV，保留 `#btw` 会话与 KV 原样不销毁、不中止在途回合。
   - **`service.prepare()` 前置水合（早于 `harness.resume()`）**：内核按 `pluginHost.start()`（`prepare -> start`）→ `harness.resume()` → `pluginHost.reconcile()` 严格启动。`prepare()` 扫描 `ctx.kv('btw')`，跳过并登记待回收的记录（`keepOpen !== true` 的 CLI 单轮、`orphaned === true`、缺省/空 `question`、父或 `#btw` 会话缺失、`ownedBy !== 'helmx'`、同父重复只留最新一条、非在途且剩余 TTL 已到期）；对存活记录重新装配受管映射与 `btwDoc` 指针（诚实标记 `prefixInherited: false`）：
     - 若 `#btw` 在重启时处于 `working | blocked`，立即持锁 `manageConversation` 并挂单轮兜底超时器（超时后调用 `abortConversationGuarded`），确保 `harness.resume()` 续跑的回合继续受 `onBeforeTurn` 工具裁切、Plan Mode 只读守卫与 `onAgentSpawn` `409 btw_spawn_forbidden` 约束，并在结算后自动释放保护锁与续期闲置定时器。
     - 若 `#btw` 处于空闲/报错态，按剩余 TTL `Math.max(1_000, idleTtlMs - Math.max(0, now - lastActivityAt))` 挂闲置定时器（不重置为完整 30 分钟）。
5. **显式停用 `orphaned` 标记与 `reconcile()` 物理回收**：
   - **显式停用/重载（`ctx.host.isClosing === false`）**：因 `deleteConversationGuarded` 不在 `STOP_WINDOW_HOST_CALLS` 内，`service.stop()` 在 `stopWindow` 内不调删会话，而是释放内存态与 `btwDoc`、将残留 KV 标记 `orphaned: true` 并刷盘。
   - **`service.reconcile()` 兜底清理**：统一回收 `prepare()` 入队的待清理目标及所有未水合 KV 记录；仅当目标 `#btw` 仍存在且 `ownedBy === 'helmx'` 时执行 `deleteConversationGuarded` 物理删除并清 KV，若会话已缺失或已被转为 `human` 则仅清 KV，绝不误删人类对话。

## 配置、动作与接口

| 项目 | 标识 / 用法 | 说明 |
| :--- | :--- | :--- |
| 配置 `model` | `string` (`format: 'model'`, 默认 `""`) | 可选：覆盖 `/btw` 使用的模型 ID；同角色留空复用父会话模型以命中前缀缓存，跨角色留空使用目标 Profile 默认模型 |
| 配置 `timeoutMs` | `number` (`5000..600000`, 默认 `120000`) | 单轮旁路提问超时毫秒数 |
| 配置 `idleTtlMs` | `number` (`60000..86400000`, 默认 `1800000`) | 保留态 `#btw` 闲置自动回收毫秒数（默认 30 分钟） |
| 动作 `ask` | `POST /api/actions/builtin:btw/ask` | 入参 `{ question, conversationId?, profileId?, model?, timeoutMs?, wait?, keepOpen? }`（CLI: `helmx btw ask <question> --current [--profile-id <id>] [--keep-open]`） |
| 动作 `join` | `POST /api/actions/builtin:btw/join` | 入参 `{ conversationId?, note?, selected?, dismiss? }`（支持 `#parent` 或 `#btw`），回灌已完成回复或精选要点至主对话（CLI: `helmx btw join --current [--note <text>] [--selected <json>] [--dismiss]`） |
| 动作 `stop` | `POST /api/actions/builtin:btw/stop` | 入参 `{ conversationId? }`（支持 `#parent` 或 `#btw`），中止当前在途回合（CLI: `helmx btw stop --current`） |
| 动作 `dismiss` | `POST /api/actions/builtin:btw/dismiss` | 入参 `{ conversationId? }`（支持 `#parent` 或 `#btw`），中止并彻底销毁 `#btw` 与指针（CLI: `helmx btw dismiss --current`） |
| 动作 `keep` | `POST /api/actions/builtin:btw/keep` | 入参 `{ conversationId? }`（支持 `#parent` 或 `#btw`），0ms 原地转正为正式人类对话（CLI: `helmx btw keep --current`） |
| 会话文档 `btw` | `ctx.sessionDoc('btw', null, { public: true, durable: false })` | 轻量响应式指针 `{ id, parentConversationId, btwConversationId, question, readOnly, startedAt, profileId?, parentProfileId?, baselineEntryId? }` |
| 斜杠命令 | `/btw` (`commandId: 'btw'`, 快捷键 `Ctrl+Shift+/`) | 声明 `acceptsArgs: true`、`argField: 'question'`、`scope: {}`，支持 `/btw @<profileId> <question>` |
| UI 插槽 | `COMPOSER_DOCK_SLOT` (`id: 'btw-dock'`, `order: 25`) | 导出 React 组件 `BtwDockTray`（父会话注意力门控 `<DockTrayRow>` + `#btw` 内 28px 控制条与回灌 Popover） |
| 时间线渲染器 | `timeline.renderer` (`id: 'btw-join-report'`, `kinds: ['helmx.input']`, `matchMeta: { renderer: 'btw:join-report' }`) | 导出 React 组件 `BtwJoinReportCard`（基于 `@helmx/ui` `<TimelineRow>`） |

- **停用语义**：停用后 `/btw` 斜杠命令、`Ctrl+Shift+/` 快捷键、`helmx btw *` CLI 命令、`BtwDockTray` 插槽与 `BtwJoinReportCard` 渲染器即时消失；在途回合期间 `liveTasks()` 以 `409 plugin_has_live_tasks` 硬阻断停用，空闲受管 `#btw` 由 `inUse()` 报 `409 plugin_in_use`（可 `--force` 强制停用并在 `stop()` 内标记 `orphaned: true`，待重新启用或下次启动由 `reconcile()` 安全回收）。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（配置 / 钩子 / 动作 / 命令 / 插槽 / 时间线渲染器） | `packages/plugins/src/btw.ts` |
| 契约、Schema、`@<profileId>` 解析、标题转正与只读工具白名单 | `packages/plugins/src/btw/contracts.ts` |
| 反谄媚 `<upstream_context>` 包、`<peer_assist>` 回灌格式化与基线后条目抽取 | `packages/plugins/src/btw/prompt.ts` |
| 分叉/跨角色执行、选择性回灌、多轮守卫、转正/销毁、闲置 TTL 与崩溃恢复 | `packages/plugins/src/btw/runner.ts` |
| 前端原生托盘、回灌 Popover 与 `<TimelineRow>` 卡片 / 模型 / 词条 / 样式 | `packages/plugins/src/btw/client/{BtwDockTray.tsx,BtwJoinReportCard.tsx,models.ts,copy.ts,types.ts,styles.css,index.tsx}` |
| 单元测试、Hub 集成测试与前端交互测试 | `packages/plugins/test/btw-plugin.test.ts`、`packages/plugins/test/btw-plugin.integration.test.ts`、`packages/web/test/btw-client-interactions.test.tsx` |
