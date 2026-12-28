# 解码速率（`builtin:token-speed`）

`builtin:token-speed` 在聊天输入区状态行实时显示模型解码速率（`<N> t/s`）。回合成功结算后，状态行显示该回合的速率。悬停可查看耗时、计量口径和首字延迟（TTFT）。

## 为什么好用 / 适用场景

- **实时看清模型到底有多快**：生成过程中实时更新滑动窗口速率。工具执行期间暂停计时并保留最近有效速率。回合成功结算后显示对账后的读数。
- **短回复和工具调用同样可以计量**。短流达到结算条件时，结束后显示解码速率。整包和集中推送按端到端耗时计算，样本不足时显示 `— t/s`。
- **读数随回合更新**。回合失败、中止或上下文被重置、压缩、回退时，清除读数。

## 快速上手

1. 本插件默认启用，无需任何配置。打开任意会话并发送消息，每次模型请求开始时，输入区状态行显示 `— t/s`。样本足够后在原位显示实时读数（如 `68 t/s`）。回合成功结算后显示该回合的速率，样本不足则显示 `— t/s`。
2. 将鼠标悬停在该读数上，即可看到完整说明：当前阶段（实时解码 / 工具执行暂停计时 / 回合已结算）、参与测速的 token 数、用时、统计口径（`供应商 usage` / `中英字符估算` / `混合`）及首字延迟（TTFT）。
3. **调优慢速本地或远端服务**：如果模型吐字抖动大，可在「插件中心 -> 解码速率」中把 `slidingWindowMs`（默认 `1000` 毫秒）调大至 `3000–15000` 毫秒，保存后立即对当前与后续状态生效。

## 核心能力与工作机制

本插件遵循严格的**机制与策略分离**：内核仅在 `Models.streamSimple` 边界旁路透传无内容、零节流的 `conversation.stream` 原始流事实（请求起止、块起止、`text` / `thinking` / `toolCall` 的增量字符数与 CJK 字符数、`usage.output` 累计值及结算时可用的 `usage.reasoning`），不做任何速率计算或持久化；所有速率估算、分段归并、TTFT 与对账策略全部在本插件实现。

```mermaid
flowchart LR
  Stream["内核 Models.streamSimple 原始流 (conversation.stream)"] --> Tracker["纯状态机 (tracker.ts)"]
  Tracker -->|"120ms 节流 + 关键边界立即写"| SessionDoc["瞬态公共 sessionDoc (speed, durable: false)"]
  SessionDoc -->|"专用 SSE 订阅"| Badge["状态行徽标 (TokenSpeedStatusBadge)"]
  Reset["pi.reset / pi.compaction / helmx.rewind / failed / aborted"] -->|"立即清零删除"| SessionDoc
```

### 1. 零节流原始流观测与隔离

- 内核 `GenerationTask.beforeRequest` 按当前请求 `AbortSignal` 关联 `{ conversationId, taskId, attempt }`，仅包裹该生成任务的 `streamSimple` 异步迭代器；上下文压缩（`pi.compaction` 走 `completeSimple`）天然隔离，绝不污染会话解码速率。
- 正文、推理与工具参数的原始增量直接进入状态机。

### 2. 分段计量、失败清零与净解码耗时

- **分段与重试剔除**：以 `(taskId, attempt)` 标识一次模型请求（工具多轮调用由 `taskId` 区分，重试由 `attempt` 区分）。当流中出现 `response_end` 且 `stopReason` 为 `'error'`、`'aborted'` 或 `'deferred'` 时，当次失败尝试会被直接丢弃并恢复上一有效基线；若无前序有效段，则立即清空发布 `null`。
- **回合失败/中止全量清零**：`turn_settled` 收到 `outcome === 'failed'` 或 `'aborted'` 时，立即清空该会话状态机并删除 `speed` 文档，未完成或失败的回合绝不保留过期或虚假读数。
- **上下文失效即刻重置**：监听 `conversation.entry`，一旦出现 `pi.reset`、`pi.compaction` 或 `helmx.rewind`，立即彻底重置状态与文档；会话删除（`conversation.deleted`）同步清理内存与文档。
- **解码计时**。正常流式请求用首末内容增量计时。可计时的推理也参与统计，包括在输出前观测到明确推理起点的静默推理。若供应商报告推理 token，但流中没有可用的推理时间，则用正文和工具调用的输出与时间计算速率。工具执行时间和请求之间的等待不计入解码时间。
- **首字延迟（TTFT）**。按本回合第一段成功请求计算，用 `request_start` 到首个有效内容或可计时的推理起点的时间差。流中途接入时，该请求的 TTFT 与终态速率无法计量。

### 3. 实时速率与终态对账

- **实时速率**。在最近窗口内，用两次以上内容到达的时间和其间新增的 token 测量。从请求开始到样本足够前显示 `— t/s`。工具运行时显示触发该工具的请求速率，下一次模型请求开始时回到 `— t/s`。
- **Token 计量**。实时优先用供应商的 `usage.output` 增量，缺少用量增量时按 CJK 感知字符比例估算。请求结束时用最终 `usage.output` 对账。
- **终态速率**。可测段以参与测速的 token 总和除以这些段的解码时间总和。单块到达、明显集中推送或长时间等待后的短突发无法可靠计量解码，整个回合缺少可测解码段时，使用有效的整包请求按端到端时间结算。端到端至少需要 2 个 token 和 100 ms 请求耗时，样本不足时显示 `— t/s`。

### 4. 发布节流与状态行读数

- 写入 `speed` 文档采用 `120ms`（`DOC_WRITE_INTERVAL_MS`）节流与窗口尾部补写，但在**首次读数、阶段切换（`decoding` / `tools` / `settled`）、速率首现、失败清零及终态结算**时立即同步写入。
- 前端组件 `TokenSpeedStatusBadge` 在 `COMPOSER_STATUS_SLOT` 将有效速率四舍五入为整数 `<N> t/s`。`decoding`、`tools` 和 `settled` 阶段分别提供悬停说明。说明使用参与测速的 token 数、时间和计量来源。端到端速率标明含请求等待。结算样本与累计输出不同时，显示累计输出供对照。读数按 `8ch` 预留最小宽度，避免数字位数变化时挤动其他状态项。

## 动作、工具与 CLI 速查

本插件为纯只读实时状态展示，**不注册动作、工具、斜杠命令或 CLI 命令**。

## 配置、数据边界与停用语义

| 配置项 | 类型 | 缺省值 | 说明 |
| :--- | :--- | :--- | :--- |
| `slidingWindowMs` | `integer` (`100..30000`) | `1000` | 实时速率滑动窗口毫秒数；慢速上游建议设为 `3000–15000`；通过 `plugin.changed` 事件即时热更新并重算 |

- **瞬态内存存储（`durable: false`）**：状态通过 `ctx.sessionDoc('speed', null, { public: true, durable: false })` 发布，仅存在于进程内存并经专用 SSE 按需推送，**零 SQLite 持久化、零全局 `ctx.doc` 占用**。Hub 重启或重新启用插件时天然从空态开始，绝不会把旧周期的残留状态冒充当前进度。
- **零文本泄漏**：`conversation.stream` 只携带时间、请求与块标记、字符数和用量数值，不携带任何模型输出文本或提示词内容。
- **停用语义**：停用后状态栏徽标、事件监听与 `speed` 文档订阅即时消失，定时器全数清理，内核流边界零额外计算开销。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 内核原始流旁路观测（无内容事实） | `packages/kernel/src/runtime/stream-observer.ts` |
| 插件入口（事件监听、节流发布与生命周期） | `packages/plugins/src/token-speed.ts` |
| 契约、常量与事件边界校验 | `packages/plugins/src/token-speed/contracts.ts` |
| 纯状态机（可注入时钟） | `packages/plugins/src/token-speed/tracker.ts` |
| 前端徽标与多语言文案 | `packages/plugins/src/token-speed/client/index.tsx`、`packages/plugins/src/token-speed/client/label.ts` |
| 测试 | `packages/plugins/test/token-speed.test.ts`、`packages/plugins/test/token-speed-metering.test.ts`、`packages/plugins/test/token-speed.integration.test.ts`、`packages/web/test/token-speed-client-interactions.test.tsx`（实时与结算读数）；内核旁路测试 `packages/kernel/test/stream-observer.test.ts`、`packages/kernel/test/event-validation.test.ts` |

## 相关文档

- [日常对话与工作台指南](../guides/daily-conversation.md)：输入区状态栏与对话操作说明
- [插件系统设计与契约](overview.md)：`ctx.sessionDoc` 瞬态分片与专用 SSE 机制
- [微内核架构总览](../architecture/overview.md)：内核只透传无内容原始流事件的边界设计
