# 人机交互门控（AskDoc）与多渠道闭环

> **读者、解决的问题与核心速览**
> - **适用读者**：需要实现工具审批、结构化澄清提问或构建外部 IM/交互渠道的插件与前端开发者。
> - **解决的问题**：将"挂起等待人类决策"这一运行时状态机制与 Web 交互卡片、CLI、外部 IM 渠道的展现形式彻底解耦，并通过 CAS 序列号消除并发回复、插话覆盖与迟到审批的竞态错乱。
> - **核心速览**：
>   - **机制与策略分离**：内核定义 `AskDoc` 挂起对象、`whenPendingAsk` 并发门控与 `expectedStateSeq` CAS 校验；前端与插件负责卡片渲染或文本降级转化。
>   - **5 种字段 + `LocalizedText` 9 字段**：支持 `confirm`、`choice`（单选/多选）、`select`、`text`（单行/多行）与 `model` 控件，全部展现文案遵循双语协议且不改写执行提示词。
>   - **跨会话审批、防自批与 CAS 并发闭环**：人类、其他会话的 Agent（`run_action`）与 `process` Token 均可跨会话答复或取消 `AskDoc`，内核强制拦截自批自身会话（`409 self_mutation_forbidden`）与过期提交（`409 ask_state_conflict`）；外部人类聊天终端通过 `ctx.humanChannel` 受权接入并由宿主加盖不可伪造的 `input.channel`。

---

## 1. 核心理念：提问是机制，呈现是策略

Helmx 将人机交互拆分为两个独立正交层：

- **内核机制层（Pi Durable + AskService）**：负责挂起运行态（状态转入 `blocked`）、记录 `AskSpec` 与当前会话基准 `expectedStateSeq`、聚合活跃会话及其子孙会话的待决提问、执行 CAS 校验并在结算后继续或释放回合。
- **前端与渠道策略层**：
  - Web 前端通过 `AskDock` 在主视图底部聚合展示当前会话及其所有子孙会话的 pending `AskDoc`（实际回答与取消仍按各自的 `ask.conversationId` 携带 `expectedStateSeq` 调用）；
  - 通过 `ctx.humanChannel(spec)` 注册的交互渠道可将 `AskDoc` 转换为平台原生卡片按钮（如飞书/Slack/Telegram 交互消息），或在不具备交互组件能力时交由人类以文本消息配合 `whenPendingAsk` 接管。

### `ask_user` 原生工具作用域

内置工具 **`ask_user`** 的启用作用域严格锁定为 **`{ topLevelOnly: true, ownedBy: 'human' }`**，单次提问可包含 **1 至 4 个**结构化字段。自动化子会话或后台代理无法调用 `ask_user` 阻塞自身执行；子孙会话若需人工批准操作（如插件触发的高危工具审批），其待决 `AskDoc` 会沿父链聚合显示到人类顶层会话的 `AskDock` 中统一裁决。

---

## 2. 竞态安全时序与 `whenPendingAsk`

当某会话存在 pending `AskDoc` 时，真实用户既可能点击交互卡片完成审批，也可能直接在输入框继续发送新指令，甚至存在已经点击后才到达的过期请求。以下时序保障状态零冲突：

```mermaid
sequenceDiagram
  participant Agent as 智能体或插件工具
  participant Kernel as Pi Durable 与 AskService
  participant UI as Web 前端或 HumanChannel

  Agent->>Kernel: 挂起 AskDoc (锁定基准 stateChangeSeq = N)
  Kernel-->>UI: SSE 推送 blocked 状态与 AskSpec
  par 路径 A: 人类点击交互卡片
    UI->>Kernel: answerAsk(askId, answers, expectedStateSeq = N)
    Kernel->>Kernel: CAS 校验 stateChangeSeq == N (通过并递增至 N+1)
    Kernel-->>Agent: 写入 AskResult 并恢复 working 运行
  and 路径 B: 人类直接发送文本插话
    UI->>Kernel: submitInput(text, whenPendingAsk = "supersede" | "reject")
    alt whenPendingAsk == "reject"
      Kernel-->>UI: 拒绝投递 (409 ask_pending)
    else whenPendingAsk == "supersede"
      Kernel->>Kernel: 将原 AskDoc 置为 superseded 并递增 stateChangeSeq 至 N+1
      Kernel-->>Agent: 新用户输入入队并开启后续回合
    end
  end
  Note over UI,Kernel: 路径 B 后若再到达原卡片延迟提交 (expectedStateSeq = N)，因 N != N+1 被拒收 (409 ask_state_conflict)
```

- **`whenPendingAsk: 'reject'`**：要求在进入下一步之前必须显式完成或取消当前 `AskDoc`；例如原地续跑 `continueConversation` 在检测到 pending `AskDoc` 时固定拦截并返回 **`409 ask_pending`**。
- **`whenPendingAsk: 'supersede'`**：允许人类在对话流中直接用自然语言覆盖挂起中的提问；宿主原子将旧 `AskDoc` 转为 **`superseded`** 终态，推进 `stateChangeSeq`，确保过期按钮不会在事后二次篡改已前进的会话。

---

## 3. 协议规格与字段映射

### 3.1 `AskSpec` 的两种类型与 5 种字段

`AskKind` 分为 **`'approval'`**（高危动作/流程确认）与 **`'question'`**（信息澄清提问；字段数 >= 2 时 Web 渲染为分步 Question Stepper）。必填校验规则为：只有显式标记 **`required: true`** 的字段才会阻止提交，各控件的默认填写规则对齐下表：

| `AskFieldType` | 核心属性与扩展能力 | 回答值形态与 UI 控件 |
| :--- | :--- | :--- |
| **`'confirm'`** | 可自定义 `confirmLabel` / `rejectLabel` | 按钮确认字符串（二元审批） |
| **`'choice'`** | 选项列表 `options`；支持 `multiple: true` 多选与自定义输入项 | 单选为 `string`；多选为 `string[]` |
| **`'select'`** | 选项列表 `options` | 使用 `@helmx/ui` `<Select>` 下拉单选 `string` |
| **`'text'`** | 支持 `multiline: true` 与 `placeholder` | 单行 `<Input>` 或多行 `<Textarea>` 字符串 |
| **`'model'`** | 选择模型与关联思考等级（`thinkingLevel`） | 复用模型选择器输出目标模型标识 |

插件侧构建 `AskSpec` 的典型 TypeScript 映射示例：

```ts
import type { AskSpec } from '@helmx/protocol'

const spec: Omit<AskSpec, 'id' | 'conversationId' | 'expectedStateSeq' | 'status'> = {
  kind: 'question',
  title: { en: 'Select release scope', 'zh-CN': '选择发布范围' },
  description: { en: 'Choose target package and confirmation strategy.', 'zh-CN': '选择目标包与确认策略。' },
  fields: [
    {
      type: 'choice',
      name: 'packages',
      label: { en: 'Packages', 'zh-CN': '目标包' },
      multiple: true,
      required: true,
      options: [
        { value: 'kernel', label: '@helmx/kernel' },
        { value: 'web', label: '@helmx/web' },
      ],
    },
    {
      type: 'confirm',
      name: 'proceed',
      label: { en: 'Confirm execution', 'zh-CN': '确认继续' },
      required: true,
      confirmLabel: { en: 'Proceed', 'zh-CN': '确认执行' },
      rejectLabel: { en: 'Abort', 'zh-CN': '放弃' },
    },
  ],
}
```

### 3.2 `LocalizedText` 9 字段与语言解析契约

为保证展示文案双语友好且**不因界面语言差异改变智能体提示词行为**，协议严格区分两类文本（见 [locale.ts](../../packages/protocol/src/locale.ts)）：

- **`ExecutionText`**：面向大模型上下文、日志与工作流判定的纯字符串，永远不参与界面本地化翻译。
- **`LocalizedText`**：可传入纯 `string` 或 `{ en?, 'zh-CN'? }` 映射（入口边界经 `parseLocalizedText` / `parseNonEmptyLocalizedText` 拒绝未知语种键与空白值），前端与渠道使用 `resolveLocalizedText(text, locale)` 按 **`精确匹配当前语言 -> 回落 DEFAULT_HELMX_LOCALE ('en') -> 首个可用条目 -> ''`** 解析。

在 `AskDoc` 体系中，以下 **9 个展示字段**均支持 `LocalizedText`：

| 层级 | `LocalizedText` 字段 |
| :--- | :--- |
| **Ask 卡片级（3 项）** | `ask.title`、`ask.description`、`ask.hint` |
| **字段级（4 项）** | `field.label`、`field.placeholder`、`field.confirmLabel`、`field.rejectLabel` |
| **选项级（2 项）** | `option.label`、`option.description` |

---

## 4. 安全边界：防自批、CAS 并发与 `ctx.humanChannel`

### 4.1 跨会话审批、防自批与 CAS 并发守卫

1. **允许跨会话答复与取消，严格禁止自批（`409 self_mutation_forbidden`）**：`core:asks.answer`、`core:asks.cancel` 与 HTTP `POST /api/asks/:id/{answer,cancel}` 对人类用户、其他会话的 Agent（`run_action`）及 `process` Token 均开放，支持多智能体与自动化脚本跨会话协同决策；当调用方绑定的 `callerConversationId === ask.conversationId` 时（无论是会话内 `run_action` 还是该会话子进程携带的 `process` Token），内核一律拒绝替自身会话审批并返回 **`409 self_mutation_forbidden`**。
2. **Plan Mode 只读守卫**：若调用会话处于 `builtin:plan` 规划模式，非幂等审批写动作受 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 拦截并返回 **`403 action_read_only_violation`**。
3. **CAS 状态序列校验**：任意回答均须附带挂起时刻的 `expectedStateSeq`；若期间会话已重置、继续或被新消息推翻，原子校验失败并返回 **`409 ask_state_conflict`**（或原提问已转为 `superseded`）。

### 4.2 外部交互渠道接入规范（`ctx.humanChannel`）

外部 IM 机器人或独立人类聊天终端插件应通过 `ctx.humanChannel(spec)`（详情参见 [pi-durable.md](./pi-durable.md)）声明交互通道，以获得宿主盖章的真实人类来源身份：

| 职责 | 约束细则 |
| :--- | :--- |
| **归属权闭环** | 渠道句柄只能创建或向 **`ownedBy === 'human'`** 会话发起 `submitInput`、`continueConversation` 与 `abortConversation`；若目标会话已变为 `helmx` 归属，`assertBeforeCommit` 立即拦截。 |
| **不可伪造来源印记** | `submitInput` 投递的消息 `origin` 固定为 `'human'`，并由宿主按渠道绑定事实自动盖章 **`input.channel`**（`pluginId`、`externalMessageId?`、`externalThreadId?`、`senderName?`）。 |
| **渠道侧卡片与文本回退** | 支持交互卡片的 IM 渠道应订阅 `AskDoc` 事件并透传 `expectedStateSeq` 回传 `answerAsk`；纯文本渠道或用户直接打字回复时，可向 `submitInput` 传入 `whenPendingAsk: 'supersede'` 以自然消息推动对话流。 |
