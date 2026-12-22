# 实时步骤清单插件（`builtin:steps`）

`builtin:steps` 为顶层会话（`parentConversationId === undefined`，涵盖 `human` 与 `helmx` 会话）提供由 `update_steps` 工具驱动的实时步骤进度条，在输入框上方展示可折叠清单，并将时间线里的步骤更新收敛为紧凑单行轨迹。

## 为什么好用 / 适用场景

- **执行进度一目了然，不用向上翻长日志**：多步骤改代码、跑验证、逐项修问题时，输入框正上方的步骤清单实时亮出当前正在做的步骤和完成比例（如 `2/5`），随时知道任务卡在哪一步。
- **做完自动收起不占地，出错则留现场**：所有步骤顺利完成后，托盘在总结阶段自动折叠并在本轮结束时自动关闭；一旦出现 `failed` 步骤或被中断，清单会留下来提示失败项，不会悄悄消失让你漏看错误。
- **不膨胀上下文、不切碎对话流**：工具返回值只向模型回传一行简洁英文摘要，时间线里每个调用收口为 `26px` 可折叠轨迹行。

## 快速上手

### 对话与界面行为

- **自动点亮**：当你在顶层会话中提出包含 3 步以上的多阶段任务时，模型在执行第一步的同时会并发调用 `update_steps` 点亮输入框上方的实时步骤托盘（1~2 步小改、纯问答或开放式探索不开启清单）。
- **折叠与关闭**：
  - 桌面端（`innerWidth > 680`）进行中默认展开展示各步明细，全部到达终态时自动折叠为 `32px` 单行摘要栏；移动端默认折叠，点击可随时展开；
  - 点击托盘右上角 `×` 可关闭当前版本的托盘（调用 `dismiss`），直到模型下次调用 `update_steps` 递增 `version` 时重新浮现。

### CLI 速用示例

```bash
# 查看当前会话的活动步骤清单与状态
helmx steps get --current --json

# 手动清空当前会话残留的步骤清单
helmx steps clear --current
```

## 核心能力与工作机制

### 1. `update_steps` 工具契约与双通道返回

- **严格会话作用域**：仅在顶层会话（`scope: { topLevelOnly: true }`，`replay: 'safe'`，涵盖 `human` 与 `helmx` 顶层会话）注入与执行；子代理会话调用 `clear` / `dismiss` 报 `403 steps_unsupported_conversation`。
- **全量覆盖与字段校验**：每次传入有序列表 `{ steps: Array<{ title, status }> }`（`0..12` 项，`STEPS_MAX_ITEMS = 12`；传入空数组 `[]` 立即清空清单）：
  - `title`：经 `ctx.host.redact` 脱敏并修剪，限制为 `1..120` 字符的单行文本（拒绝换行与控制字符）；
  - `status`：`pending` | `in_progress` | `done` | `skipped` | `failed`。
- **双通道返回**：
  - 返回给模型的 `output` 只包含一行英文摘要（如 `Updated steps: 2/5 done, current: Run verification.` 或 `Cleared steps.`），避免 JSON 回显重复占用上下文窗口；
  - 结构化进度快照写入 `presentationMeta`（`STEPS_PRESENTATION_META_SCHEMA`），持久保存在 `pi.tool-result.model[0].details` 供前端回放渲染。
- **与 `builtin:plan` 协同**：实时步骤清单面向执行期；处于只读 `/plan` 模式时，[`builtin:plan`](plan.md) 的 `PLAN_MODE_TOOL_WHITELIST` 会剥离 `update_steps`，计划批准切回 `normal` 执行期后自动恢复。

### 2. 输入框上方托盘与生命周期收敛

```mermaid
flowchart TD
    Update["模型调用 update_steps (递增 version)"] --> Check{"所有步骤均为 done / skipped？"}
    Check -->|"是 (零 pending/in_progress/failed)"| Fold["桌面端自动折叠为 32px 单行摘要"]
    Fold --> SettleOk["turn_settled 结算：立即清空 KV 与 sessionDoc 并关闭托盘"]
    Check -->|"否：含 failed 终态"| KeepFail["回合结束后仍保留并高亮失败项 (直到点击 × 或下次人类输入清空)"]
    Check -->|"否：仍有 pending / in_progress"| Pause["回合结束后保留清单；非 working 时 in_progress 显示为已暂停/已中断"]
    Pause --> NextHuman["下次人类输入：若未终态则清 settledOutcome 跨轮续跑；若已全终态则清空"]
```

各生命周期事件处理规则由 `steps/state.ts` 统一收敛：

- **全部完成即自动折叠并关闭**：当清单全部为 `done` 或 `skipped`（零 `failed` / `pending` / `in_progress`）时，托盘先自动折叠为单行完成摘要；随后在该回合结算（`turn_settled`）时立即删除 KV 与 `steps` 会话文档，托盘自动关闭。
- **含失败项时保留现场**：只要存在 `failed` 步骤，即使全部步骤都已到达终态，`turn_settled` 也不会清除清单，方便用户确认失败原因；直到用户点击右上角 `×`（`dismiss`）或发送下一轮人类消息时才自动清空。
- **中途中断或跨轮续跑**：若回合因异常中止或部分完成而结算（`settledOutcome: 'completed' | 'failed' | 'aborted'`），插件保留清单并记录 `settledOutcome`；当会话不再处于 `working` 时，原 `in_progress` 步骤派生展示为「已暂停 / 已中断」灯色，不再持续转圈；下一轮人类输入到来时若旧清单未终态则保留并清除 `settledOutcome` 继续推进。
- **重置、删除与历史回滚**：`/clear`（`pi.reset`）与 `conversation.deleted` 立即清空清单；编辑历史重发（`helmx.rewind`）逆向扫描最近历史条目（至多 5 页 × 500 条），仅在遇到回滚点前的未完结 `update_steps` 时恢复清单（遇 `pi.reset` 或已全部终态清单则清空，绝不复活已完成旧清单）。

### 3. 时间线紧凑轨迹（`StepsToolRow`）

`StepsToolRow` 注册在 `toolView`（`replaceRow: true, foldable: true`），只消费 `props.presentationMeta` 渲染公共 `<TimelineRow>`（图标、当前步骤或完成摘要、`done/total` Badge 与状态灯；通过 `props.detail` 打开宿主详情，`StepsToolDetail` 展示该次调用记录的步骤快照，原始输入输出由宿主提供；工具名、进度徽标与耗时永不截断，仅步骤摘要可省略）；因声明 `foldable: true`，过程更新会自动归入 `<StepGroup>` 折叠组内，不切碎思考/工具流，也不会挤占右侧会话大纲条目。

**状态灯与进度徽标各表其意**：状态灯只表示这次 `update_steps` 调用正在运行或已完成；调用自身失败时不出失败灯与失败徽标，只在行左侧显示红叉（悬停 / 读屏可知名「失败」），摘要保留错误首行且不着色；清单里出现 `failed` 步骤不会把成功的调用标成失败；`done/total` 徽标只表达进度（清单进行中为强调色，全部完成为成功色，全部到终态但含失败为中性色）。哪一步失败由托盘的条目标签与摘要文字提示。

## 动作、工具与 CLI 速查

| 名称 | 类型 | 可见性 / CLI | 说明 |
| :--- | :--- | :--- | :--- |
| `update_steps` | 模型工具 | 顶层会话可用（`replay: 'safe'`） | 全量替换 0..12 项步骤清单并驱动实时托盘与轨迹行 |
| `get` | 插件动作 | `public`（`idempotent: true`） / `helmx steps get --current` | 读取当前会话的 `StepsSessionView`（非顶层子会话返回空视图） |
| `clear` | 插件动作 | `public` / `helmx steps clear --current` | 清空当前会话的活动步骤清单 |
| `dismiss` | 插件动作 | `ui`（无 CLI） | 按当前 `version` 收起关闭托盘，直至模型再次更新递增 `version` |

## 配置、数据边界与停用语义

- **配置与存储**：无插件配置项；按会话 ID 存入 `ctx.kv('steps')`（每项变更加键级串行队列并发前先 `await kv.flush()`，失败回滚内存保证与 SQLite 一致），启动时 `hydrate()` 自动过滤无效或非顶层会话记录；前端通过非持久公开会话文档 `ctx.sessionDoc('steps', null, { public: true, durable: false })` 按需订阅推送。
- **停用语义**：停用插件后，`update_steps` 工具、Prompt 指南、`helmx steps` CLI、输入框上方托盘与时间线轨迹渲染即时消失，不留幻影提示词；重新启用从 `ctx.kv('steps')` 恢复未结单清单。

## 源码与测试入口 + 相关文档

| 内容 | 位置 |
| :--- | :--- |
| 插件入口、工具与动作注册 | [`packages/plugins/src/steps.ts`](../../packages/plugins/src/steps.ts) |
| 契约、Schema 与边界校验 | [`packages/plugins/src/steps/contracts.ts`](../../packages/plugins/src/steps/contracts.ts) |
| 状态持久化与生命周期收敛 | [`packages/plugins/src/steps/state.ts`](../../packages/plugins/src/steps/state.ts) |
| 前端组件与视图模型 | `packages/plugins/src/steps/client/`（`index.tsx`、`StepsActiveTray.tsx`、`StepsToolRow.tsx`、`StepsToolDetail.tsx`、`models.ts`、`copy.ts`、`types.ts`、`styles.css`） |
| 单测、集成与前端测试 | [`packages/plugins/test/steps-plugin.test.ts`](../../packages/plugins/test/steps-plugin.test.ts)、[`packages/plugins/test/steps-plugin.integration.test.ts`](../../packages/plugins/test/steps-plugin.integration.test.ts)、[`packages/web/test/steps-client-interactions.test.tsx`](../../packages/web/test/steps-client-interactions.test.tsx) |

相关文档：
- [插件系统设计与契约](overview.md)
- [计划模式插件（`builtin:plan`）](plan.md)
- [日常对话使用指南](../guides/daily-conversation.md)
- [CLI 命令参考](../cli/reference.md)
