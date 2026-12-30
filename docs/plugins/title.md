# 会话标题（`builtin:title`）

`builtin:title` 在顶层人工会话首轮结束后静默总结出简洁准确的会话标题，替代默认的“首句硬截断前 36 字”占位标题，并提供 `/title` 快捷命令让你在话题深入后随时按当前内容重新整理标题。

## 为什么好用 / 适用场景

- **侧栏会话列表一眼看清主题**：首句提问往往只是铺垫或带大段代码粘贴，静默提炼后的短标题（中文约 6–18 字、英文约 3–8 词）能让历史对话在侧栏和 `Mod+K` 搜索结果里清晰可辨。
- **零打扰、零上下文污染**：整个过程通过旁路单次补全完成，不往聊天时间线写入任何消息，也不会消耗主对话上下文；如果整理期间你已经手工重命名了标题，或正在处理待审批卡片，自动写回会主动放弃，绝不覆盖人工操作。
- **按最近的对话更新标题**。话题变化后，可以从会话右上角的「···」选择「整理会话标题」。

## 快速上手

### 1. 自动命名（默认开启）

无需任何操作：当你在任意角色下新建会话并完成首轮对话后，后台会自动提炼标题并静默更新到侧栏。

### 2. 手动按当前对话整理标题

- 在已有会话右上角的「···」选择「整理会话标题」。处理期间该菜单项显示「正在整理会话标题…」并禁用。完成后通知会显示更新后的标题、标题未变或失败原因。
- 也可以在输入框输入 `/title` 并回车，或按 `Mod+K` 搜索「整理会话标题」。命令只在已有会话中可用，执行时不会向时间线添加消息。
- **CLI 命令行**：

```bash
# 按当前上下文会话整理并更新标题
helmx title generate --current --json

# 指定会话 ID 整理标题
helmx title generate --conversation-id 42 --json
```

## 核心能力与工作机制

自动命名和手动整理都按目标会话及其所属项目检查 `read`、`run`、`write` 和会话配置所需的 `control`。自动命名保留来源会话 Agent 和上游委托限制。手动请求在中止自动任务或复用在途任务之前先检查权限，每位调用者在接收结果前再次检查。模型执行期间撤权或会话移出再移回，插件会放弃旧结果。自动任务静默结束，手动请求返回权限或归属冲突错误。

### 1. 首轮静默自动命名与严格写回守卫

插件监听 `turn_settled` Hook，仅当同时满足全部条件时才在后台非阻塞触发一次 `ctx.host.completeText` 旁路补全：

1. 配置项 `autoTitle !== false`；
2. 回合终态 `outcome === 'completed'`；
3. 会话为顶层会话（`parentConversationId === undefined`）且归属人类（`(ownedBy ?? 'human') === 'human'`）；
4. 本轮包含非空 `origin === 'human'` 输入，且当前标题为空或仍等于内核首句截断产物 `deriveConversationTitle(firstHumanInput)`（保证绝不覆盖显式命名、Fork 继承标题或用户手工改名）；
5. 抽取摘要时再次确认人类输入轮次未超出首轮计数。

**写回前 4 重并发守卫**：模型返回单行标题并完成清洗后，会重新读取最新会话摘要，仅当以下条件全部成立时才调用 `ctx.host.updateConversation(id, { title })`：

- 标题仍等于触发时的快照标题（期间未被人工修改）；
- `pendingAskCount === 0`（无待处理的 `AskDoc` 交互审批，避免推进 `stateChangeSeq` 引起审批冲突）；
- `status` 不是 `working` 或 `blocked`；
- `completionSeq` 与 `lastEntryId` 均未推进（期间没有新一轮对话、重放或重置；允许 Web 标记已读把 `done` 变为 `idle`）。

自动命名过程中的超时、模型失败或脏输出只静默放弃，绝不弹窗打扰当前聊天。

### 2. 摘要抽取与输出清洗

- **仅取有效正文（`extractTitleTranscript`）**：严格从最后一条 `pi.reset` 之后截取，自动忽略 `pi.tool-result`、`pi.system`、`pi.compaction` 与 `helmx.rewind` 条目；对每条消息先过 `ctx.host.redact` 脱敏，将围栏代码块折叠为 `[code]`，单条限制 `600` 字符、最多取最近 `8` 条、总预算 `2,400` 字符。手动触发时若抽取不到任何有效内容，显式返回 `400 title_empty_conversation`。
- **兼容推理模型与严格单行清洗（`parseGeneratedTitle`）**：为避免思维链耗尽小额 Token 预算，补全使用 `maxTokens = 2048` 配合默认 `15s` 超时；返回后自动剥离 `<think>...</think>`、代码块围栏、`Title:/标题:/主题:` 前缀、成对引号/书名号及末尾标点，短于 `2` 字符或超过 `100` 字符直接拒绝（`502 title_output_invalid`），合法结果截断至最多 `60` 字符。

### 3. 手动触发调度与冲突收敛

- 触发手动整理时，会立刻中止同一会话上仍在跑的后台自动整理任务（`autoTasks`）；
- 对同一会话并发触发的多次手动整理请求会自动复用同一 Promise 去重；
- 监听 `conversation.deleted` 事件，删除会话时立即中止在途标题生成任务。

## 动作、工具与 CLI 速查

本插件不注册模型工具，注册 1 个旁路动作 `generate`（`exposeToPrompt: false`，不进入系统提示词）与 1 条斜杠命令 `/title`：

| 入口 | 用法 | 说明 |
| :--- | :--- | :--- |
| 会话右上角「···」 | 整理会话标题 | 通过 `CONVERSATION_HEADER_SLOT` 注册，调用当前会话的 `generate` 动作 |
| 斜杠命令 / 命令面板 | `/title`（ID：`generate-title`） | 仅在真实已持久化会话中可用（`scope: {}`），在后台调用 `generate` 动作 |
| 动作 `generate` | `POST /api/actions/builtin:title/generate` | 入参 `{ conversationId?: number }`（省略时使用当前会话，显式指定目标仍保留原调用者身份）；返回 `{ conversationId, previousTitle, title, changed }` |
| CLI | `helmx title generate --current` 或 `--conversation-id <id>` | 对空会话报 `400 title_empty_conversation`，模型失败报 `502 title_generation_failed`，中止报 `409 title_aborted` |

## 配置、数据边界与停用语义

| 配置项 | 类型 | 缺省值 | 说明 |
| :--- | :--- | :--- | :--- |
| `autoTitle` | `boolean` | `true` | 是否在人类顶层会话首轮完成后后台静默整理标题 |
| `model` | `string` (`format: 'model'`) | `""` | 可选专用模型或模型档位（如 `tier/fast`）；留空则沿用会话当前生效模型 |

- **无持久状态**：本插件不声明 `ctx.doc` 或 `ctx.kv`，标题直接写回内核会话元数据，生成过程中全链经 `ctx.host.redact` 脱敏。
- **停用语义**：停用后「整理会话标题」菜单项、`/title` 命令、`helmx title` CLI 命令与 `generate` 动作即时消失，不再监听 `turn_settled`；通过 `ctx.service('title-generator')` 暴露 `liveTasks`（`title:auto:<id>`、`title:manual:<id>`），在途任务期间停用会被 `409 plugin_has_live_tasks` 保护，`stop()` 会中止并等待全部在途任务收敛后退出。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 插件入口（配置/钩子/动作/命令/生命周期） | `packages/plugins/src/title.ts` |
| 契约与常量定义 | `packages/plugins/src/title/contracts.ts`、`packages/plugins/src/title/command.ts` |
| 会话菜单 | `packages/plugins/src/title/client/client.tsx` |
| 摘要抽取、Prompt 与输出清洗 | `packages/plugins/src/title/generator.ts` |
| 共享首句兜底标题原语 | `packages/protocol/src/conversation.ts`（`deriveConversationTitle`） |
| 单元测试与集成测试 | `packages/plugins/test/title-plugin.test.ts`、`packages/plugins/test/title-plugin.integration.test.ts` |

## 相关文档

- [日常对话与工作台指南](../guides/daily-conversation.md)：侧栏会话管理与快捷操作
- [插件系统设计与契约](overview.md)：`ctx.ui.command` 作用域与服务生命周期
- [CLI 命令参考](../cli/reference.md)：`helmx title` 命令说明
