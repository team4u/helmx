# Token 速率插件

`builtin:token-speed` 解决「直观看到当前会话解码有多快」的问题：在宿主输入区状态行显示实时解码速率（tok/s）、精确首字延迟与终态对账值。适合关心模型响应速度的使用者。它是机制与策略分离的典型案例——内核只在 `Models.streamSimple` 边界旁路透传无内容、零节流的 `conversation.stream` 原始流事实（请求起止、内容块起止、`text` / `thinking` / `toolCall` 原始增量字符与 CJK 计数、`usage.output` 累计值），零速率计算、零持久化、零文本泄漏；滑动窗口、CJK 感知估算、TTFT、burst/stall 平滑、按 `(taskId, attempt)` 对账、工具执行时间剔除、静默思考跨度与整包单块降级等全部策略在本插件。

## 当前状态

默认启用、可按需停用。纯只读展示：无动作、无工具、无 CLI 命令（不触发五端映射义务）。

## 能力和入口

### 展示与数据流

经 `ctx.ui.slot` 注入 `COMPOSER_STATUS_SLOT`（宿主输入区状态行），组件 `TokenSpeedStatusBadge` 经专用 SSE 订阅公共会话文档 `speed`（`ctx.sessionDoc`，写入按 120ms 节流并在窗口尾部延迟补写末帧；首测 / 阶段变化 / 速率首现 / 失败清零 / 终态立即写）。外层徽标以紧凑的四舍五入整数 `<N> t/s` 呈现（无 `≈` 前缀、无小数）并按等宽 `8ch` 预留最小宽度，避免流式速率位数变化导致布局抖动或将后续状态项挤换行；tooltip 内展示完整 `tok/s` 口径说明。

```
内核 Models.streamSimple 旁路（conversation.stream 无内容原始流事实）→ 状态机（tracker.ts）
conversation.entry：pi.reset / pi.compaction / helmx.rewind → 彻底清空该会话状态
turn_settled：failed/aborted → 清空当前测量；completed 链终点 → 终态写入 sessionDoc
conversation.deleted → 状态机与会话文档彻底清理
```

### 算法口径（诚实性）

- **零节流原始流观测**：内核通过 `GenerationTask.beforeRequest` 按当次请求的 `AbortSignal` 关联 `{ conversationId, taskId, attempt }`，仅包裹该生成请求的 `streamSimple` 异步迭代器（`pi.compaction` 走 `completeSimple` 天然隔离，绝不污染会话速率）。因此非思考短回复（< 100ms）与快速 `toolCall` 原始参数流均可 0ms 延迟进入状态机，不再受 `pi.live` 100ms+75ms 节流丢尾帧影响；
- **段（segment）**：以 `(taskId, attempt)` 标识一次模型请求；工具轮切换由任务身份区分、重试由 attempt 区分；失败/中止/deferred 尝试直接剔除，多轮中第 2 轮失败会恢复第 1 轮有效基线；已完成段超缓存上限折叠为累计值，长回合不丢计数；
- **解码净耗时**：各段「首次内容活动（含静默/加密 `thinking_start -> thinking_end`）→ 末次内容活动」之和，工具执行与请求等待不计入；工具执行期保持最近有效速率显示并明示暂停计时，不断流、不以 0.0 冒充；
- **TTFT**：起点为 `request_start`（真实请求发起时刻），终点为本回合首个有效内容事件（中途接入拿不到起点时省略）；
- **速率与整包单块降级**：时间滑动窗口内新增生成量 / 实际跨度（跨度下限 100ms 防尖峰，跨段绝不延伸）。终态优先汇总解码跨度 `>= 20ms` 且计数与时长可配对的成功响应（`basis: 'decode'`）；若全回合均为整包单块一次性返回（`decodeSpan < 20ms` 且 `tokens >= 2`、`requestMs >= 100ms`），回退按端到端请求耗时计算并诚实标注 `basis: 'end_to_end'`；仅 1 个 token 的瞬回不编造速率；
- **token 口径**：优先 `usage.output` 供应商增量（避免前置或停滞 usage 与字符估算双倍叠加），无增量时使用 **CJK 感知轻量估算**（CJK/全角 `0.7 tok/char`、ASCII/JSON `0.25 tok/char`），`response_end` 携带权威 `usage.output` 时立即对账覆盖，`mixed` 如实标注。

## 配置与数据边界

| 配置 | 类型 | 缺省 | 说明 |
| :--- | :--- | :--- | :--- |
| `slidingWindowMs` | integer | 1000 | 时间滑动窗口（100..30000 毫秒）；慢服务器建议 3000–15000；从下一回合生效 |

会话速率状态只进 public `sessionDoc`（专用 SSE 按需订阅），绝不进全局 `ctx.doc` 或 conversation summary；`conversation.stream` 为纯进程内无内容瞬态事件，零 SQLite 持久化与零 SSE 广播开销。

## 停用与失败语义

本插件数据全部是**派生测量**（可由新流量重建，无迁移、无回退）：

- **启用周期开始**（`prepare` 屏障，先于任何服务 start 与输入恢复）：清空上一周期遗留的全部 `speed` 会话文档——重启或中途启用拿不到完整测量，宁可显示空，绝不把上周期 decoding/tools 态冒充当前；
- **上下文失效**：`pi.reset` / `pi.compaction` / `helmx.rewind` 落库即彻底清空该会话状态，不回读旧上下文、不回退旧 TPS；
- **失败/中止回合**：直接清空当前测量，未完成回答绝不冒充正常终态；completed 终态保留显示到下一回合首测覆盖；
- **停用**：UI 贡献、事件监听与文档订阅即时消失，无幻影残留；内核零额外计算。

## 源码与测试入口

| 内容 | 位置 |
| :--- | :--- |
| 内核原始流旁路观测（无内容事实） | `packages/kernel/src/runtime/stream-observer.ts` |
| 插件入口（事件接线 + 节流发布 + 生命周期） | `packages/plugins/src/token-speed.ts` |
| 契约与常量 | `packages/plugins/src/token-speed/contracts.ts` |
| 纯状态机（时间注入可测） | `packages/plugins/src/token-speed/tracker.ts` |
| 前端徽标 | `packages/plugins/src/token-speed/client/index.tsx` |
| 测试 | `packages/plugins/test/token-speed.test.ts`、`token-speed-metering.test.ts`（重试、瞬时工具轮、CJK 估算、长回合计量）、`token-speed.integration.test.ts`（真实组合层 + 极快非思考短回复/短工具调用）；内核流旁路 `packages/kernel/test/stream-observer.test.ts`、`event-validation.test.ts` |

## 相关文档

- [插件系统设计与契约](overview.md)：`ctx.sessionDoc` 分片与专用 SSE 机制
- [微内核架构总览](../architecture/overview.md)：内核只透传通用流式事实的边界
