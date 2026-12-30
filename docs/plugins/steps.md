# 实时步骤清单插件（`builtin:steps`）

`builtin:steps` 为顶层会话（`parentConversationId === undefined`，涵盖 `human` 与 `helmx` 会话）提供由 `update_steps` 工具驱动的实时步骤进度条，在输入框上方展示可折叠清单，并将时间线里的步骤更新收敛为紧凑单行轨迹。

## 为什么好用 / 适用场景

- **执行进度一目了然，不用向上翻长日志**：多步骤改代码、跑验证、逐项修问题时，输入框正上方的步骤清单实时亮出当前正在做的步骤和完成比例（如 `2/5`），随时知道任务卡在哪一步。
- **做完自动收起不占地，出错则留现场**：所有步骤顺利完成后，托盘在总结阶段自动折叠并在本轮结束时自动关闭；一旦出现 `failed` 步骤或被中断，清单会留下来提示失败项，不会悄悄消失让你漏看错误。
- **不膨胀上下文、不切碎对话流**：工具返回值只向模型回传一行简洁英文摘要，调用记录随执行过程折叠。

## 快速上手

### 对话与界面行为

- **自动点亮**：当你在顶层会话中提出包含 3 步以上的多阶段任务时，模型在执行第一步的同时会并发调用 `update_steps` 点亮输入框上方的实时步骤托盘（1~2 步小改、纯问答或开放式探索不开启清单）。
- **会话总览**：进行中的卡片显示当前步骤、已完成步数，以及其余并行步骤的数量。失败和跳过的步骤各自计数。卡片与输入框上方的清单读取同一份会话文档。
- **折叠与关闭**：
  - 桌面端（`innerWidth > 680`）进行中默认展开展示各步明细，全部到达终态时自动折叠为 `32px` 单行摘要栏；移动端默认折叠，点击可随时展开；
  - 点击托盘右上角 `×` 可关闭当前版本的托盘（调用 `dismiss`），直到模型下次调用 `update_steps` 递增 `version` 时重新浮现。

### CLI 速用示例

```bash
# 查看当前会话的活动步骤清单与状态
helmx steps get --current --json

# 手动清空当前会话残留的步骤清单
helmx steps clear --current

# 仅隐藏指定会话的当前版本，保留步骤内容
helmx steps dismiss --conversation-id 1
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
    Fold --> SettleOk["turn_settled 结算时清空持久记录和公开视图并关闭托盘"]
    Check -->|"否：含 failed 终态"| KeepFail["回合结束后仍保留并高亮失败项 (直到点击 × 或下次人类输入清空)"]
    Check -->|"否：仍有 pending / in_progress"| Pause["回合结束后保留清单；非 working 时 in_progress 显示为已暂停/已中断"]
    Pause --> NextHuman["下次人类输入：若未终态则清 settledOutcome 跨轮续跑；若已全终态则清空"]
```

各生命周期事件处理规则由 `steps/state.ts` 统一收敛：

- **全部完成即自动折叠并关闭**：当清单全部为 `done` 或 `skipped`（零 `failed` / `pending` / `in_progress`）时，托盘先自动折叠为单行完成摘要；随后在该回合结算（`turn_settled`）时立即删除 `steps-record` 和 `steps` 会话文档，托盘自动关闭。
- **含失败项时保留现场**：只要存在 `failed` 步骤，即使全部步骤都已到达终态，`turn_settled` 也不会清除清单，方便用户确认失败原因；直到用户点击右上角 `×`（`dismiss`）或发送下一轮人类消息时才自动清空。
- **中途中断或跨轮续跑**：若回合因异常中止或部分完成而结算（`settledOutcome: 'completed' | 'failed' | 'aborted'`），插件保留清单并记录 `settledOutcome`；当会话不再处于 `working` 时，原 `in_progress` 步骤派生展示为「已暂停 / 已中断」灯色，不再持续转圈；下一轮人类输入到来时若旧清单未终态则保留并清除 `settledOutcome` 继续推进。
- **重置、删除与历史回滚**：`/clear`（`pi.reset`）与 `conversation.deleted` 立即清空清单；编辑历史重发（`helmx.rewind`）逆向扫描最近历史条目（每页最多 500 条），仅在遇到回滚点前的未完结 `update_steps` 时恢复清单（遇 `pi.reset` 或已全部终态清单则清空，绝不复活已完成旧清单）。

### 3. 执行过程中的步骤更新

`update_steps` 使用可折叠的普通工具行「更新步骤」。`presentationMeta.summary` 显示已完成的步数和总数，例如「已完成 2/5」。清空时显示「已清空清单」。在会话内，当前步骤由输入框上方的清单展示。展开执行过程可以逐次查看更新记录，失败的更新也会进入动态预览。

点击工具行打开 `StepsToolDetail`，可查看本次调用保存的版本、完成比例及每一步当时的状态。清单后来发生的变化不会改写历史快照。某一步标记为 `failed` 时，成功保存清单的调用仍显示成功。

## 动作、工具与 CLI 速查

| 名称 | 类型 | 可见性 / CLI | 说明 |
| :--- | :--- | :--- | :--- |
| `update_steps` | 模型工具 | 顶层会话可用（`replay: 'safe'`） | 全量替换 0..12 项步骤清单并驱动实时托盘与轨迹行 |
| `get` | 插件动作 | `public`（`idempotent: true`） / `helmx steps get --current` | 读取当前会话的 `StepsSessionView`（非顶层子会话返回空视图） |
| `clear` | 插件动作 | `public` / `helmx steps clear --current` | 清空当前会话的活动步骤清单 |
| `dismiss` | 插件动作 | `public` / `helmx steps dismiss --current` | 按当前 `version` 收起关闭托盘，直至模型再次更新递增 `version` |

## 配置、数据边界与停用语义

`get` 支持 `intent: query`，需要目标会话的 `read` 权限。`update_steps`、`dismiss` 和 `clear` 需要 `read` 和 `write`。显式选择其他会话保留原调用者身份。输入、结算、重置、回退和启动恢复也受来源会话及所属项目的授权限制。后台更新被拒时会跳过该清单，不阻断用户输入，也不会把无权访问的记录当作损坏数据删除。

清单在排队后、读取回退历史后、提交和发布前复核权限与项目归属。若撤权发生在持久化成功之后，已提交的版本会保留，旧请求不再发布新视图。重新授权后可用 `get` 查看最新版本。

- **配置与存储**。插件无配置项。清单保存在私有持久会话文档 `steps-record`，按会话串行更新。`flush()` 成功后才发布到前端订阅的瞬态公开会话文档 `steps`，失败则恢复原记录。删除会话时宿主一并清理两份文档。
- **停用语义**：停用插件后，工具、提示词、CLI、输入框上方的托盘、总览进度行和时间线渲染即时消失。重新启用后从持久会话文档恢复未结清单。

## 源码与测试入口 + 相关文档

| 内容 | 位置 |
| :--- | :--- |
| 插件入口、工具与动作注册 | [`packages/plugins/src/steps.ts`](../../packages/plugins/src/steps.ts) |
| 契约、Schema 与边界校验 | [`packages/plugins/src/steps/contracts.ts`](../../packages/plugins/src/steps/contracts.ts) |
| 状态持久化与生命周期收敛 | [`packages/plugins/src/steps/state.ts`](../../packages/plugins/src/steps/state.ts) |
| 前端组件与视图模型 | `packages/plugins/src/steps/client/`（`index.tsx`、`StepsActiveTray.tsx`、`StepsToolDetail.tsx`、`models.ts`、`copy.ts`、`types.ts`、`styles.css`） |
| 单测、集成与前端测试 | [`packages/plugins/test/steps-plugin.test.ts`](../../packages/plugins/test/steps-plugin.test.ts)、[`packages/plugins/test/steps-plugin.integration.test.ts`](../../packages/plugins/test/steps-plugin.integration.test.ts)、[`packages/web/test/steps-client-interactions.test.tsx`](../../packages/web/test/steps-client-interactions.test.tsx) |

相关文档：
- [插件系统设计与契约](overview.md)
- [计划模式插件（`builtin:plan`）](plan.md)
- [日常对话使用指南](../guides/daily-conversation.md)
- [CLI 命令参考](../cli/reference.md)
