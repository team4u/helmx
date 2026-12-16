# 解码速率（`builtin:token-speed`）

`builtin:token-speed` 在回合流式输出期间于聊天输入区状态行实时显示当前对话的模型解码速率（`<N> t/s`），悬停提示展示净解码耗时、估算口径与精确首字延迟（TTFT），帮助你直观判断模型响应快慢与是否受工具阻塞；回合结算后读数自动退出状态行，不把上一回合的速率当常驻遥测。

## 为什么好用 / 适用场景

- **实时看清模型到底有多快**：生成过程中实时更新滑动窗口速率，工具执行期间自动暂停计时并保持最近有效速率，不会把跑 shell 或读文件的耗时算成模型变慢；回合结束即安静，状态行只在真正输出时出现读数。
- **非思考短回复与工具调用同样精准**：直接基于内核在模型流边界透传的原始无节流流事件测量，即使是不带思考链的极快短回复或快速 `toolCall` 参数流，也能以 0ms 延迟准确捕获。
- **诚实呈现，绝不残留假数字**：回合失败或被中途停止时立即清零，重置、压缩或回退上下文后即时抹除旧读数，只用单 token 瞬回时绝不编造虚假速率。

## 快速上手

1. 本插件默认启用，无需任何配置。打开任意会话并发送消息，模型开始输出后输入区状态行会自动出现紧凑的等宽读数（如 `68 t/s`）；回合结算后读数消失，下一回合首个有效速率帧出现时再回来。
2. 将鼠标悬停在该读数上，即可看到完整说明：当前阶段（实时解码 / 工具执行暂停计时）、累计输出 Token 数、净解码时长、统计口径（`供应商 usage` / `中英字符估算` / `混合`）及首字延迟（TTFT）。
3. **调优慢速本地或远端服务**：如果模型吐字抖动大，可在「插件中心 -> 解码速率」中把 `slidingWindowMs`（默认 `1000` 毫秒）调大至 `3000–15000` 毫秒，保存后立即对当前与后续状态生效。

## 核心能力与工作机制

本插件遵循严格的**机制与策略分离**：内核仅在 `Models.streamSimple` 边界旁路透传无内容、零节流的 `conversation.stream` 原始流事实（请求起止、块起止、`text` / `thinking` / `toolCall` 的增量字符数与 CJK 字符数、以及 `usage.output` 累计值），不做任何速率计算或持久化；所有速率估算、分段归并、TTFT 与对账策略全部在本插件实现。

```mermaid
flowchart LR
  Stream["内核 Models.streamSimple 原始流 (conversation.stream)"] --> Tracker["纯状态机 (tracker.ts)"]
  Tracker -->|"120ms 节流 + 关键边界立即写"| SessionDoc["瞬态公共 sessionDoc (speed, durable: false)"]
  SessionDoc -->|"专用 SSE 订阅"| Badge["状态行徽标 (TokenSpeedStatusBadge)"]
  Reset["pi.reset / pi.compaction / helmx.rewind / failed / aborted"] -->|"立即清零删除"| SessionDoc
```

### 1. 零节流原始流观测与隔离

- 内核 `GenerationTask.beforeRequest` 按当前请求 `AbortSignal` 关联 `{ conversationId, taskId, attempt }`，仅包裹该生成任务的 `streamSimple` 异步迭代器；上下文压缩（`pi.compaction` 走 `completeSimple`）天然隔离，绝不污染会话解码速率。
- 非思考短回复（如 `< 100ms` 的直出回答）与极快的 `toolCall` 原始参数流都能以 0ms 延迟直接进入状态机，不受历史事件节流影响。

### 2. 分段计量、失败清零与净解码耗时

- **分段与重试剔除**：以 `(taskId, attempt)` 标识一次模型请求（工具多轮调用由 `taskId` 区分，重试由 `attempt` 区分）。当流中出现 `response_end` 且 `stopReason` 为 `'error'`、`'aborted'` 或 `'deferred'` 时，当次失败尝试会被直接丢弃并恢复上一有效基线；若无前序有效段，则立即清空发布 `null`。
- **回合失败/中止全量清零**：`turn_settled` 收到 `outcome === 'failed'` 或 `'aborted'` 时，立即清空该会话状态机并删除 `speed` 文档，未完成或失败的回合绝不保留过期或虚假读数。
- **上下文失效即刻重置**：监听 `conversation.entry`，一旦出现 `pi.reset`、`pi.compaction` 或 `helmx.rewind`，立即彻底重置状态与文档；会话删除（`conversation.deleted`）同步清理内存与文档。
- **剔除工具执行与等待时间**：净解码时长仅统计每段「首次内容活动（包含静默/加密思考段 `thinking_start -> thinking_end`）到末次内容活动」的时间之和；工具执行期状态切为 `tools`，暂停计时并保留最近有效解码速率，不断流也不以 `0` 冒充。
- **首字延迟（TTFT）**：以本回合首段 `request_start` 至首个有效内容事件的毫秒差计算；若在流中途接入且缺少 `request_start` 起点，则诚实省略 TTFT。

### 3. 滑动窗口、CJK 估算与整包单块降级

- **Token 计量口径**：优先采信模型流增量中的 `usage.output`；缺少实时 usage 增量时使用 **CJK 感知轻量估算**（CJK/全角按 `0.7 tok/char`、ASCII/JSON 按 `0.25 tok/char`）；当 `response_end` 携带权威 `usage.output` 时立即对账覆盖，`source` 如实标为 `provider`、`estimate` 或 `mixed`。
- **终态对账与整包降级**：正常流式输出汇总解码跨度 `>= 20ms`（`MIN_SETTLED_DECODE_MS`）的成功段并标记 `basis: 'decode'`；若整回合均为上游缓冲后一次性整包返回（总解码跨度 `< 20ms`，且至少 `2` 个 Token、`requestMs >= 100ms`），则按端到端请求耗时计算并诚实标注 `basis: 'end_to_end'`；仅 `1` 个 Token 的瞬时响应不编造速率。终态值仍写入公共 `speed` 文档供其他消费者读取，只是不再回到输入区状态行。

### 4. 发布节流与仅在输出期间可见的徽标

- 写入 `speed` 文档采用 `120ms`（`DOC_WRITE_INTERVAL_MS`）节流与窗口尾部补写，但在**首次读数、阶段切换（`decoding` / `tools` / `settled`）、速率首现、失败清零及终态结算**时立即同步写入。
- 前端组件 `TokenSpeedStatusBadge` 注入 `COMPOSER_STATUS_SLOT`，仅在 `phase` 为 `decoding` / `tools` 且 `tps > 0` 时显示四舍五入整数 `<N> t/s`；`settled`（回合已结算）、`status` 为空或 `tps <= 0` 时返回 `null` 隐藏，让普通速率「安静按需可见」，状态行不残留上一回合的读数。显示时按 `8ch` 等宽预留最小宽度，避免数字位数跳动影响状态栏排版。

## 动作、工具与 CLI 速查

本插件为纯只读实时状态展示，**不注册动作、工具、斜杠命令或 CLI 命令**。

## 配置、数据边界与停用语义

| 配置项 | 类型 | 缺省值 | 说明 |
| :--- | :--- | :--- | :--- |
| `slidingWindowMs` | `integer` (`100..30000`) | `1000` | 实时速率滑动窗口毫秒数；慢速上游建议设为 `3000–15000`；通过 `plugin.changed` 事件即时热更新并重算 |

- **瞬态内存存储（`durable: false`）**：状态通过 `ctx.sessionDoc('speed', null, { public: true, durable: false })` 发布，仅存在于进程内存并经专用 SSE 按需推送，**零 SQLite 持久化、零全局 `ctx.doc` 占用**。Hub 重启或重新启用插件时天然从空态开始，绝不会把旧周期的残留状态冒充当前进度。
- **零文本泄漏**：`conversation.stream` 只携带字符计数与 `usage.output` 数值，不携带任何模型输出文本或提示词内容。
- **停用语义**：停用后状态栏徽标、事件监听与 `speed` 文档订阅即时消失，定时器全数清理，内核流边界零额外计算开销。

## 源码与测试入口

| 模块 | 路径 |
| :--- | :--- |
| 内核原始流旁路观测（无内容事实） | `packages/kernel/src/runtime/stream-observer.ts` |
| 插件入口（事件监听、节流发布与生命周期） | `packages/plugins/src/token-speed.ts` |
| 契约、常量与事件边界校验 | `packages/plugins/src/token-speed/contracts.ts` |
| 纯状态机（可注入时钟） | `packages/plugins/src/token-speed/tracker.ts` |
| 前端徽标与多语言文案 | `packages/plugins/src/token-speed/client/index.tsx`、`packages/plugins/src/token-speed/client/label.ts` |
| 测试 | `packages/plugins/test/token-speed.test.ts`、`packages/plugins/test/token-speed-metering.test.ts`、`packages/plugins/test/token-speed.integration.test.ts`、`packages/web/test/token-speed-client-interactions.test.tsx`（仅输出期间可见的徽标）；内核旁路测试 `packages/kernel/test/stream-observer.test.ts`、`packages/kernel/test/event-validation.test.ts` |

## 相关文档

- [日常对话与工作台指南](../guides/daily-conversation.md)：输入区状态栏与对话操作说明
- [插件系统设计与契约](overview.md)：`ctx.sessionDoc` 瞬态分片与专用 SSE 机制
- [微内核架构总览](../architecture/overview.md)：内核只透传无内容原始流事件的边界设计
