# 旁路快问（`builtin:btw`）

`builtin:btw` 提供不污染主对话历史的临时分叉旁问能力：在不向主对话 `JSONL` 时间线写入任何消息、不中断主回合进行中的前提下，基于父会话最新干净锚点分叉出一条临时 `helmx` 侧边会话，直接复用右舞台原生 `ConversationPane` 进行流式查看与多轮追问；支持一键 `保存为对话`（0ms 原地转正为人类对话）或 `销毁`，并在闲置到期后自动回收。

## 适用场景

- **主任务执行中顺手查证**：主会话正在 `working` 或工具执行过程中，输入 `/btw <问题>` 立刻在右舞台原生面板发起临时分叉旁问而不打断或污染主上下文。
- **零上下文噪音的原生多轮交互**：发往 `#btw` 的用户消息为原汁原味的纯问题文本（零 XML 外壳污染）；支持在右舞台原生输入框内继续追问，默认复用父会话模型并冻结提示词前缀（`inheritPromptPrefix: true`），跨多轮持续命中父会话 `prefixSha256`。
- **注意力门控与按需留存**：主会话输入区仅在 `#btw` 需要关注（`working | blocked | error` 或 `unread === true`）时展示紧凑 `<DockTrayRow>`；在右舞台读完后 `unread` 清零，主输入区自动归零 `0px`；随时可一键转正为正式人类对话或立即销毁（不留历史与 FTS5 残余）。

## 使用方式

| 入口 | 行为说明 |
| :--- | :--- |
| `/btw <问题>` 回车 | 发起 `ask({ question, keepOpen: true, wait: false })` 并立即经 `ctx.openConversationDrawer(btwConversationId)` 在右舞台打开原生 `ConversationPane` |
| `Ctrl+Shift+/` · 空参数 `/btw` · `Mod+K` | 若当前会话已有存活的 `#btw`，直接重新唤出右舞台旁问；否则草稿为空时回填 `/btw ` 并聚焦，草稿已有其他内容时温和提示且绝不覆盖草稿 |
| 右舞台 `#btw` 顶部控制条（28px） | 显示 `临时旁问 · 不记入主对话`（只读态显示 `只读旁问 · 继承计划模式`）+ **`[保存为对话]`**（原地转正）+ **`[销毁]`**（立即删除并自动关闭右舞台标签） |
| 主对话输入区 `<DockTrayRow>` | 注意力门控：仅在 `#btw` 处于 `working | blocked | error` 或 `unread === true` 时显示；点击打开右舞台，右侧快捷按钮支持运行中中止（`stop`）或空闲/未读/报错销毁（`dismiss`） |
| CLI：`helmx btw ask <question> --current` | 默认 `keepOpen: false` 单轮答完即焚，确保命令行零孤儿会话；支持 `--keep-open`、`--model`、`--timeout-ms`、`--wait=false`，以及 `helmx btw stop`、`helmx btw keep`、`helmx btw dismiss` |

## 核心运行机制

### 1. 前缀冻结复用、防套娃分叉与替换策略

1. **防套娃分叉**：若 `ask` 收到的目标会话本身就是受管 `#btw`，自动解析到其原父会话 `#parent`，先中止并销毁旧 `#btw`，再从 `#parent` 最新干净锚点重新分叉，绝不产生 `#btw -> #btw` 链。
2. **多轮前缀冻结复用**：当源会话未处于只读 Plan Mode 且未指定不同模型时，`forkConversation` 传入 `inheritPromptPrefix: true`；内核 `HookBridge` 在第 1 轮及后续未切模型的追问轮次持续复用冻结前缀，对齐父会话精确的 `prefixSha256`。
3. **跨模型与空历史自动回退**：
   - 指定 `model` 或 `pluginEpoch` 变更时自动退回完整 `onBeforeTurn` 装配链；
   - 父会话无可见历史（如新建未发消息或 `/clear` 后 `fork_empty_history`）时，自动回退为 `createConversation` 继承 `(profileId, cwd, nodeId, model, thinkingLevel, ownedBy: 'helmx')`。

### 2. 全生命周期守卫（覆盖多轮追问）

`#btw` 存活期间持续登记在受管会话表与 `ctx.kv('btw')` 中，所有轮次均受三道守卫约束：

1. **`onAgentSpawn` 硬拦截（priority 400）**：只要发起方会话是受管 `#btw`，一律拒绝并抛出 `409 btw_spawn_forbidden`，禁止旁问套娃派生子代理或工作流。
2. **`onBeforeTurn` 工具裁切（priority -50）**：未命中 `frozenPrefixes` 快路径时，裁掉副作用与派生工具（`ask_user`、`update_steps`、`plan_save`、`plan_propose`、`subagent`、`SubagentWorkflow`、`swarm_create_group`、`swarm_dispatch_worker`）。
3. **Plan Mode 只读守卫延续**：继承父会话只读态（或在父会话动态切入 Plan Mode 时即时感知），在任意轮次将工具裁切为 `BTW_READ_ONLY_TOOLS`（`read`、`read_artifact`、`load_skill`、`bash`、`run_action`）、注入 `<btw_plan_mode>` 规则段，并通过 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 拦截非幂等 `run_action` / 插件动作（`403 action_read_only_violation`）。

### 3. 锁边界、原地转正、闲置回收与崩溃兜底

1. **`manageConversation` 与 `liveTasks()` 精确边界**：仅在 `#btw` 有活跃在途回合期间持有 `manageConversation(btwId)` 与计入 `liveTasks()`；回合进入空闲后立即释放保护锁，既允许人类直接在 `ConversationPane` 菜单删除会话，也不阻塞插件停用/重载。
2. **0ms 原地转正（`keep`）**：解除托管、移除 `'btw'` 标签与自动生成的 `'btw: '` 临时标题前缀（若用户已手动改名则尊重用户标题），调用 `ctx.host.markConversationOwnership(btwId, 'human')` 原地切换为正式人类会话，完整保留 `forkedFrom` 分叉血缘并解除所有 `#btw` 守卫。
3. **闲置自动回收（`idleTtlMs`）**：保留态 `#btw` 在创建、收到 `conversation.entry` 或 `turn_settled` 时刷新 `lastActivityAt` 并重设闲置定时器（默认 30 分钟）；到期且会话仍为受管空闲态时自动调用 `deleteConversationGuarded` 销毁并清空指针与 KV。
4. **崩溃恢复与停用清理**：`service.reconcile()` 清理异常中断残留的孤儿 `helmx` 会话；`service.stop()` 清理所有受管 `#btw` 会话。

## 配置、动作与接口

| 项目 | 标识 / 用法 | 说明 |
| :--- | :--- | :--- |
| 配置 `model` | `string` (`format: 'model'`, 默认 `""`) | 可选：覆盖 `/btw` 使用的模型 ID；留空复用父会话模型以命中前缀缓存 |
| 配置 `timeoutMs` | `number` (`5000..600000`, 默认 `120000`) | 单轮旁路提问超时毫秒数 |
| 配置 `idleTtlMs` | `number` (`60000..86400000`, 默认 `1800000`) | 保留态 `#btw` 闲置自动回收毫秒数（默认 30 分钟） |
| 动作 `ask` | `POST /api/actions/builtin:btw/ask` | 入参 `{ question, conversationId?, model?, timeoutMs?, wait?, keepOpen? }`（CLI: `helmx btw ask <question> --current [--keep-open]`） |
| 动作 `stop` | `POST /api/actions/builtin:btw/stop` | 入参 `{ conversationId? }`（支持 `#parent` 或 `#btw`），中止当前在途回合（CLI: `helmx btw stop --current`） |
| 动作 `dismiss` | `POST /api/actions/builtin:btw/dismiss` | 入参 `{ conversationId? }`（支持 `#parent` 或 `#btw`），中止并彻底销毁 `#btw` 与指针（CLI: `helmx btw dismiss --current`） |
| 动作 `keep` | `POST /api/actions/builtin:btw/keep` | 入参 `{ conversationId? }`（支持 `#parent` 或 `#btw`），0ms 原地转正为正式人类对话（CLI: `helmx btw keep --current`） |
| 会话文档 `btw` | `ctx.sessionDoc('btw', null, { public: true, durable: false })` | 轻量响应式指针 `{ id, parentConversationId, btwConversationId, question, readOnly, startedAt }` |
| 斜杠命令 | `/btw` (`commandId: 'btw'`, 快捷键 `Ctrl+Shift+/`) | 声明 `acceptsArgs: true`、`argField: 'question'`、`scope: {}` |
| UI 插槽 | `COMPOSER_DOCK_SLOT` (`id: 'btw-dock'`, `order: 25`) | 导出 React 组件 `BtwDockTray`（父会话注意力门控 `<DockTrayRow>` + `#btw` 内 28px 控制条） |

- **停用语义**：停用后 `/btw` 斜杠命令、`Ctrl+Shift+/` 快捷键、`helmx btw *` CLI 命令与 `BtwDockTray` 插槽即时消失；在途回合期间 `liveTasks()` 以 `409 plugin_has_live_tasks` 保护，空闲后可无阻停用并由 `stop()` 清理所有空闲受管 `#btw`。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（配置 / 钩子 / 动作 / 命令 / 插槽） | `packages/plugins/src/btw.ts` |
| 契约、Schema、标题转正与只读工具白名单 | `packages/plugins/src/btw/contracts.ts` |
| 副作用工具集与基线后条目抽取 | `packages/plugins/src/btw/prompt.ts` |
| 分叉执行、多轮守卫、转正/销毁、闲置 TTL 与崩溃恢复 | `packages/plugins/src/btw/runner.ts` |
| 前端原生托盘与控制条组件 / 模型 / 词条 / 样式 | `packages/plugins/src/btw/client/{BtwDockTray.tsx,models.ts,copy.ts,types.ts,styles.css,index.tsx}` |
| 单元测试、Hub 集成测试与前端交互测试 | `packages/plugins/test/btw-plugin.test.ts`、`packages/plugins/test/btw-plugin.integration.test.ts`、`packages/web/test/btw-client-interactions.test.tsx` |
