# 上下文回执（`builtin:context-receipt`）

`builtin:context-receipt` 为每次模型请求生成一张轻量「上下文结构、实测缓存命中与 Prompt Cache 稳定性回执」，在聊天输入区状态行展示紧凑药丸（结算前 `#序号 · ~估算Tokens`，拿到实测 usage 后升级为 `#序号 · 实测输入 · 缓存命中率%`），点击打开详情浮层即可对照「前缀为什么变（4 桶字符/Token 分布、分段与工具 diff）」与「缓存到底掉没掉（Provider 实测 `cacheRead` 命中率、相对基线的 `promptTokensDelta` / `estimatedTokensDelta` 与输出/耗时/重试结果）」。

## 为什么好用 / 适用场景

- **直观拆解每轮上下文组成与实测增量**：发送消息或工具多轮循环后，一键查看「基础系统词 / 提示分段 / 下发工具 / 历史消息」四桶估算占比，并结合结算后的 Provider 实测输入总量与相对上次请求的 Token 增量（`promptTokensDelta` / `estimatedTokensDelta`），迅速揪出某一步突然塞入大段内容的元凶；各分段按 `warn` 告警 → 发生变更的分段 → 字符长度倒序排列，快速发现缺失资产（`*.assets-missing` / `*-unavailable`）。
- **因果打通 Prompt Cache 失效根因与命中率**：请求发出前对比同 `(model, boundaryEpoch)` 下的 `prefixSha256` 给出精确漂移原因（`base_system`、`sections_changed`、`sections_added`、`sections_removed`、`sections_reordered`、`tools_changed`）及增删明细；请求结算后同步关联同一 `(conversationId, taskId)` 下 Provider 返回的实测 `cacheRead / cacheWrite / input` 与 `cacheHitRate`，区分“前缀漂移打穿缓存”与“网关过期/无缓存能力”。
- **绝不制造假警报与假 `0%`**：围绕 `(model, boundaryEpoch)` 锚点对比基线（切换模型、`pi.reset`、`pi.compaction`、`helmx.rewind` 重置基线且不计算虚假 `promptTokensDelta`/`estimatedTokensDelta`）；仅在请求正常结算且 `promptTokens > 0` 时展示 `measuredUsage` 与命中率——请求中（`pending`）、失败/中止/挂起（`error`/`aborted`/`deferred`）及未上报 `usage` 的兼容端点均诚实省略 `measuredUsage`，绝不伪造 `0%`。

## 核心机制与数据流

本插件严格遵循**机制与策略分离**：内核仅在 `HookBridge.transformBeforeTurn` 收敛最终发往模型的请求消息后，旁路派发一次无内容、经过 `SecretStash` 脱敏的进程内瞬态事件 `conversation.turn_context`（不落库、不进全局 `HelmxEvent` / SSE / replay ring）；`builtin:context-receipt` 同时监听持久化的 `conversation.entry`（`pi.assistant`），按 `(conversationId, taskId)` **FIFO 配对尚处于 `pending` 的最早一条回执**，原位回填 `outcome`、`durationMs`、`measuredUsage`、`promptTokensDelta` 与脱敏裁剪后的 `errorMessage`——保证同 `taskId` 多轮重试时每条尝试按顺序独立结算、互不覆盖，且延迟到达的回包不会在 `pi.reset` 之后复活旧胶囊。

```mermaid
flowchart LR
  Hook["内核 HookBridge.transformBeforeTurn 收敛终态消息"] --> Builder["buildTurnContextEvent (无内容 SHA-256 与尺寸计量)"]
  Builder --> Transient["EventHub.dispatchTransientTurnContext (conversation.turn_context)"]
  Transient --> Tracker["纯状态机 ContextReceiptTracker (tracker.ts)"]
  Entry["conversation.entry (pi.assistant)"] --> Fact["asAssistantEntryFact (usage/outcome/耗时 + redact)"]
  Fact -->|"(conversationId, taskId) FIFO 回填"| Tracker
  Tracker -->|"每会话最多保留 10 条环形历史"| Memory["进程内历史缓冲 (get / history)"]
  Tracker --> SessionDoc["瞬态公共 sessionDoc (receipt, durable: false)"]
  SessionDoc -->|"专用 SSE 订阅"| Pill["输入区状态胶囊与详情浮层 (ContextReceiptPill)"]
  Boundary["pi.reset / pi.compaction / helmx.rewind / 模型切换"] -->|"推进 boundaryEpoch 或重置基线"| Tracker
```

### 口径与防误报约束

- **仅计入真正发给模型的 SDK 工具**：工具字节数与 `toolsSha256` 严格取自收敛后 `finalMessages` 上通过 `getCurrentTools()` 解析出的 `{ name, description, parameters }`，与发送顺序一致，主动排除仅在内核内部校验使用的 `structuredOutputSchema` 与 `presentationMetaSchema`。
- **与内核估算完全同源**：系统折叠与字符/Token 估算直接复用 `context-usage.ts` 的 `getCurrentSystemMessage`、`estimateMessageChars` 与 `estimateTokens`（图片块按 `4800` 字符折算），不平行维护第二套口径。
- **实测命中率与未上报保护**：`promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens`、`cacheHitRate = clamp(cacheReadTokens / promptTokens, 0, 1)`；仅当 `outcome === 'ok'` 且 `promptTokens > 0` 时写入 `measuredUsage`，失败尝试（`error`/`aborted`/`deferred`）或未上报 `usage` 的后端永不伪造 `0%`；同基线 `promptTokensDelta` 自动跳过失败尝试，跨模型或边界重置时不跨基线作差。
- **相对顺序感知重排**：插入或删除部分 Prompt 分段不会把未改相对顺序的保留分段误判为 `sections_reordered`；仅当共同分段相对先后顺序真实改变时才标记重排。
- **零正文与先脱敏后哈希**：事件与回执只保留字符数、Token 估算值、分段/工具名称及 `SHA-256` 摘要，不携带任何提示词正文或 Tool JSON Schema 原文；计算摘要前及提取失败 `errorMessage` 时均经过 `SecretStash.redact`。

## 动作、工具与 CLI 速查

本插件不向模型注入全局提示词（全部动作为 `visibility: 'public'`、`exposeToPrompt: false`、`idempotent: true`），在只读 Plan Mode 下也可安全执行：

| Action | CLI 命令 | 说明 |
| :--- | :--- | :--- |
| `get` | `helmx context-receipt get [--conversation-id <n> \| --current]` | 读取指定或当前会话的最新请求上下文回执（含 `outcome`、`measuredUsage`、命中率与增量；未观测过返回 `latest: null`） |
| `history` | `helmx context-receipt history [--conversation-id <n> \| --current] [--limit <1-10>]` | 按时间倒序读取最近最多 10 次模型请求的上下文回执历史（含失败重试尝试与各自实测结果） |

## 界面贡献与交互

- **扩展插槽**：向 `COMPOSER_STATUS_SLOT` 注册 `ContextReceiptPill`（仅当存在有效回执时显示，无回执与新建待命态自动隐藏）。
- **状态语法**：正常态呈中性 `22px` `.helmx-toolbar-pill`（未结算时 `#seq · ~N`，已获实测 usage 时 `#seq · N · X%`）；当同基线出现前缀漂移（`prefixChanged: true`）、存在缺失/不可用告警分段（`warnCount > 0`）或当前请求处于 `error`/`aborted`/`deferred` 失败态时切换为 `.helmx-toolbar-pill--warn`（命中率本身保持中性展示，不把不支持缓存的网关误判为告警）。
- **详情浮层**：点击胶囊弹出 Radix `Popover`，在打开状态下若最新请求刚结算完成也会同步刷新 `history` 并叠加最新实测态；支持切换比对不同 `#seq` 历史回执（按钮附带命中率/失败与 `!` 漂移标记），查看「实测回执（缓存命中构成 + 输入/增量/输出）」、4 桶结构、排序分段与可折叠工具清单。

## 存储、隔离与停用语义

- **纯瞬态内存模式（`durable: false`）**：最近回执通过 `ctx.sessionDoc('receipt', null, { public: true, durable: false })` 经专用 SSE 推送，与 10 条历史环形缓冲一同**仅驻留进程内存，零 SQLite 持久化**。
- **边界清理**：收到 `pi.reset` 时清空 `receipt` 文档为 `null`；收到 `conversation.deleted` 时彻底释放对应会话内存；停用插件或 Hub 关闭时清空全量状态，UI 胶囊、动作与动态 CLI 入口即时消失，重启用后不残留旧周期历史。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 协议层瞬态事件契约 | `packages/protocol/src/events.ts`（`ConversationTurnContextEvent`、`HostEventMap`） |
| 内核校验、派发与 Hook 采集 | `packages/kernel/src/runtime/{turn-context-receipt,hook-bridge,event-validation,runtime-services}.ts`、`events/event-hub.ts` |
| 插件入口（事件监听、Action 与生命周期） | `packages/plugins/src/context-receipt.ts` |
| 契约、Schema 与边界守卫 | `packages/plugins/src/context-receipt/contracts.ts` |
| 纯状态机与防误报基线比对 | `packages/plugins/src/context-receipt/tracker.ts` |
| 前端药丸组件、模型与双语文案 | `packages/plugins/src/context-receipt/client/{index.tsx,models.ts,copy.ts,styles.css}` |
| 测试 | `packages/kernel/test/{event-validation,turn-context-receipt}.test.ts`、`packages/plugins/test/{context-receipt,context-receipt.integration}.test.ts`、`packages/web/test/context-receipt-client-interactions.test.tsx` |

## 相关文档

- [解码速率（`builtin:token-speed`）](token-speed.md)：同属 `COMPOSER_STATUS_SLOT` 的进程内瞬态遥测方案对照
- [插件系统设计与契约](overview.md)：`ctx.sessionDoc` 瞬态分片与 `exposeToPrompt: false` 契约
- [微内核架构总览](../architecture/overview.md)：机制与策略分离原则
