# 旁路快问（`builtin:btw`）

`builtin:btw` 提供类似 Claude Code `/btw` 的临时旁路提问体验：在不向主对话 `JSONL` 时间线写入任何消息、不中断主回合进行中的前提下，基于当前上下文发起一次带完整工具能力与父前缀缓存复用的单轮分叉提问，并在输入框上方浮层（`COMPOSER_DOCK_SLOT`）实时流式展示答案；回答结束后立即清理临时会话，不留历史与检索残余。

## 适用场景

- **主任务执行中顺手查证**：主会话正在 `working` 或工具执行过程中，输入 `/btw <问题>` 立刻在浮层提问而不打断或污染主上下文（输入框草稿与已挂载附件保留）。
- **零上下文噪音的旁路核实**：回答仅暂存于内存态 `ctx.sessionDoc('btw', null, { public: true, durable: false })`，不进入父会话时间线、`SQLite`、`FTS5` 全文检索或「会话总览」。
- **与父会话相同的工具能力与缓存命中**：默认复用父会话模型并冻结提示词前缀（`inheritPromptPrefix: true`），实现与父会话字节一致的 `prefixSha256` 缓存命中。

## 使用方式

| 入口 | 行为说明 |
| :--- | :--- |
| `/btw <问题>` 回车 | 直接以 `<问题>` 发起旁路提问；清空输入框命令文本但保留待发送附件，且可在父会话 `working` 期间直接发送 |
| 输入 `/` 选中 `/btw` | 将 `/btw ` 回填至草稿（`acceptsArgs: true`），继续补充问题后回车发送 |
| `Ctrl+Shift+/` · 空参数 `/btw` · `+` 菜单 · `Mod+K` | 在输入框上方打开浮层内联 `<Input />` 并聚焦，不覆盖主输入框既有草稿 |
| `Esc`（捕获阶段） | 优先关闭 `/btw` 浮层（运行中先中止并关闭），绝不误触发主会话的 `Esc` 中止提示 |
| CLI：`helmx btw ask <question> --current` | 同步等待并输出最终快照；支持 `--model`、`--timeout-ms`、`--wait=false`、`helmx btw stop`、`helmx btw dismiss` |

## 核心运行机制

### 1. 前缀冻结复用与安全分叉

1. 调用 `ctx.host.forkConversation(parentId, { ownedBy: 'helmx', title: 'btw: ...', inheritPromptPrefix })` 创建顶级（`parentConversationId: undefined`）临时会话，标记 `ownedBy: 'helmx'` 与标签 `'btw'`。
2. 当源会话未处于只读 Plan Mode 且未指定不同模型时，传入 `inheritPromptPrefix: true`：内核 `HookBridge` 将父会话最近一次收敛的系统分段顺序、内容与工具列表顺序冻结到 `#btw`，使同模型请求对齐父会话精确的 `prefixSha256`（同时保留 `pi-durable` 为 `#btw` 新生成独立 `ProviderDoc.sessionId`，避免与父会话共享供应商长连接会话 ID）。
3. **跨模型与历史退化自动回退**：
   - 若指定 `model`（动作入参或插件配置）或插件/Profile 发生变更导致 `pluginEpoch` 递增，内核自动退回完整 `onBeforeTurn` 装配链；
   - 若父会话尚未完成过任何可见消息（如 `/clear` 后首轮前 `fork_empty_history`），自动回退为 `createConversation` 继承 `(profileId, cwd, nodeId, model, thinkingLevel, ownedBy: 'helmx')`。

### 2. Plan Mode 只读守卫继承

发起旁路提问前，插件先经 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 探测父会话是否处于只读规划模式（`action_read_only_violation`）：

- 若命中只读守卫，强制关闭前缀继承（`inheritPromptPrefix: false`），并在 `#btw` 上下文中将可用工具裁切为只读集合（`read`、`read_artifact`、`load_skill`、`bash`、`run_action`），移除 `ask_user` / `update_steps` / `plan_save` / `plan_propose`，注入 `<btw_plan_mode>` 规则提示，同时通过 `builtin:btw` 自身提供的 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 拦截 `#btw` 内的非幂等 `run_action` / 插件动作。

### 3. 流式呈现、用完即焚与崩溃兜底

1. `#btw` 运行期间，`BtwOverlayTray` 仅通过 `useConversation(btwConversationId, { includeDetail: false, includeLive: true })` 订阅增量流与工具进展（零额外详情拉取），同时服务端经 `conversation.entry` 将工具结果实时映射至非持久化的 `btwDoc`。
2. 任一终态（`completed`、`aborted`、`error`、`timeout`）到达时，插件仅抽取 `baselineEntryId` 之后产生的新条目（文本回答、工具列表与 token 用量），全部经 `ctx.host.redact` 脱敏后写入 `btwDoc`，并**立即在 `finally` 中释放 `manageConversation` 保护锁、通过 `deleteConversationGuarded(..., { expectedOwnership: 'helmx' }, { allowActive: true })` 删除 `#btw` 会话及其 KV 登记**。
3. **防误报与崩溃恢复**：启动时在 `ctx.kv('btw')` 登记运行中 `#btw` ID；若进程曾异常中断，`service.reconcile()` 自动清理残留的孤儿 `helmx` 会话；前端 `useQuietNotifier` 记录 `rootOwnedByHelmx`，即使 `#btw` 在防抖窗口前已被删除也不会误弹完成通知。

## 配置、动作与接口

| 项目 | 标识 / 用法 | 说明 |
| :--- | :--- | :--- |
| 配置 `model` | `string` (`format: 'model'`, 默认 `""`) | 可选：覆盖 `/btw` 使用的模型 ID；留空复用父会话模型以命中前缀缓存 |
| 配置 `timeoutMs` | `number` (`5000..600000`, 默认 `120000`) | 单轮旁路提问超时毫秒数 |
| 动作 `ask` | `POST /api/actions/builtin:btw/ask` | 入参 `{ question, conversationId?, model?, timeoutMs?, wait? }`（CLI: `helmx btw ask <question> --current`） |
| 动作 `stop` | `POST /api/actions/builtin:btw/stop` | 中止在途 `/btw` 并立即回收临时会话（CLI: `helmx btw stop --current`） |
| 动作 `dismiss` | `POST /api/actions/builtin:btw/dismiss` | 清理当前已收敛的 `btwDoc` 浮层快照（CLI: `helmx btw dismiss --current`） |
| 斜杠命令 | `/btw` (`commandId: 'btw'`, 快捷键 `Ctrl+Shift+/`) | 声明 `acceptsArgs: true`、`argField: 'question'`、`scope: {}` |
| UI 插槽 | `COMPOSER_DOCK_SLOT` (`order: 25`) | 导出 React 组件 `BtwOverlayTray` |

- **停用语义**：停用后 `/btw` 斜杠命令、`Ctrl+Shift+/` 快捷键、`helmx btw *` CLI 命令与 `BtwOverlayTray` 插槽即时消失；若仍有在途 `#btw` 运行，`liveTasks()` 以 `409 plugin_has_live_tasks` 保护，`stop()` 会中止并回收所有在途临时会话后退出。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（配置 / 钩子 / 动作 / 命令 / 插槽） | `packages/plugins/src/btw.ts` |
| 契约、Schema 与只读工具白名单 | `packages/plugins/src/btw/contracts.ts` |
| 提示词构造与基线后条目抽取 | `packages/plugins/src/btw/prompt.ts` |
| 分叉执行、流式镜像、超时/清理与崩溃恢复 | `packages/plugins/src/btw/runner.ts` |
| 前端浮层组件与模型 / 样式 / 词条 | `packages/plugins/src/btw/client/{BtwOverlayTray.tsx,models.ts,copy.ts,types.ts,styles.css,index.tsx}` |
| 单元测试与 Hub 集成测试 | `packages/plugins/test/btw-plugin.test.ts`、`packages/plugins/test/btw-plugin.integration.test.ts` |
