# 人机交互门控（AskDoc）与多渠道闭环

> **读者、解决的问题与核心速览**
> - **适用读者**：需要实现工具审批、结构化澄清提问或构建外部 IM/交互渠道的插件与前端开发者。
> - **解决的问题**：将"挂起等待人类决策"这一运行时状态机制与 Web 交互卡片、CLI、外部 IM 渠道的展现形式彻底解耦，并通过 CAS 序列号消除并发回复、插话覆盖与迟到审批的竞态错乱。
> - **核心速览**：
>   - **机制与策略分离**：内核定义 `AskDoc` 挂起对象、`whenPendingAsk` 并发门控与 `expectedStateSeq` CAS 校验；前端与插件负责卡片渲染或文本降级转化。
>   - **一份输入 Schema**约束原生 JSON 答案。客户端用同一 Schema 渲染问题或业务参数，通过独立的决定值提交批准、拒绝或修改请求。
>   - **跨会话审批、防自批与 CAS 并发闭环**：人类、其他会话的 Agent（`run_action`）与 `process` Token 均可跨会话答复或取消 `AskDoc`，内核强制拦截自批自身会话（`409 self_mutation_forbidden`）与过期提交（`409 ask_state_conflict`）；外部人类聊天终端通过 `ctx.humanChannel` 受权接入并由宿主加盖不可伪造的 `input.channel`。

---

## 1. 核心理念：提问是机制，呈现是策略

Helmx 将人机交互拆分为两个独立正交层：

- **内核机制层（Pi Durable + AskService）**：负责挂起运行态（状态转入 `blocked`）、记录 `AskSpec` 与当前会话基准 `expectedStateSeq`、聚合活跃会话及其子孙会话的待决提问、执行 CAS 校验并在结算后继续或释放回合。
- **前端与渠道策略层**：
  - Web 前端通过 `AskDock` 在主视图底部聚合展示当前会话及其所有子孙会话的 pending `AskDoc`（实际回答与取消仍按各自的 `ask.conversationId` 携带 `expectedStateSeq` 调用）；
  - 通过 `ctx.humanChannel(spec)` 注册的交互渠道可将 `AskDoc` 转换为平台原生卡片按钮（如飞书/Slack/Telegram 交互消息），或在不具备交互组件能力时交由人类以文本消息配合 `whenPendingAsk` 接管。

### `ask_user` 原生工具作用域

内置工具 **`ask_user`** 的启用作用域严格锁定为 **`{ topLevelOnly: true, ownedBy: 'human' }`**。工具接受 1 至 4 个便捷题目，也支持提交一份根类型为 `object` 的 JSON Schema。自动化子会话或后台代理无法调用 `ask_user` 阻塞自身执行；子孙会话若需人工批准操作（如插件触发的高危工具审批），其待决 `AskDoc` 会沿父链聚合显示到人类顶层会话的 `AskDock` 中统一裁决。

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
    UI->>Kernel: answerAsk(askId, { answers, decision, expectedStateSeq: N })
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
  Note over UI,Kernel: 原卡片延迟提交时，宿主以 409 拒绝过期或已结算请求
```

- **`whenPendingAsk: 'reject'`**：要求在进入下一步之前必须显式完成或取消当前 `AskDoc`；例如原地续跑 `continueConversation` 在检测到 pending `AskDoc` 时固定拦截并返回 **`409 ask_pending`**。
- **`whenPendingAsk: 'supersede'`**：允许人类在对话流中直接用自然语言覆盖挂起中的提问；宿主原子将旧 `AskDoc` 转为 **`superseded`** 终态，推进 `stateChangeSeq`，确保过期按钮不会在事后二次篡改已前进的会话。

---

## 3. 协议规格与字段映射

### 3.1 请求、答复与结算

| 字段 | 契约 |
| :--- | :--- |
| `kind` | `question` 用于澄清，`approval` 用于人工决策。 |
| `inputSchema` | 根节点必须声明 `type: 'object'`。无业务参数的请求可使用 `{ type: 'object', additionalProperties: false }`。 |
| `initialValues` | 可省略的预填 JSON 对象，允许缺少必填属性。宿主应用 Schema 默认值后发布完整 `AskSpec.initialValues`。 |
| `decisions` | 可省略的选项数组。每项有唯一 `value`、本地化 `label` 和布尔值 `validateAnswers`，也可提供 `description`、`recommended`。 |
| `cancelOnRestart` | 可选。设为 `true` 时，Hub 启动对账将仍挂起的请求置为 `superseded`。 |
| `answers` | 原生 JSON 对象，保留布尔、数字、数组、嵌套对象和 `null`。 |
| `decision` | `AskResponse` 和已答复的 `AskResult` 中的稳定选项值。请求声明 `decisions` 时必须匹配其中一项，其他请求直接提交 `answers`。 |

`validateAnswers: true` 使宿主填写缺省值、校验 Schema 与共享表单约束，再把同一份 `answers` 写入数据库、发布 `ask.resolved` 并返回给调用方。默认值支持文档内的 JSON Pointer `$ref`。含 `$ref` 的 Schema 使用单一文档作用域。宿主为已有对象、数组元素以及显式提供默认值的容器补全子属性。同一值上的引用循环和超过展开深度或节点上限的默认值会报告 `validation_error`。预填值仅用于展示，发送方应提交最终答案对象。`validateAnswers: false` 跳过业务 Schema 和默认值填充，可以携带可选反馈。所有决定仍执行 JSON 和机密检查。取消走 `/cancel`，终态为 `cancelled`，答案为 `{}`。

```ts
const result = await ctx.host.createAsk({
  conversationId,
  kind: 'approval',
  title: { en: 'Confirm job settings', 'zh-CN': '确认任务参数' },
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['count'],
    properties: { count: { type: 'integer', minimum: 1 }, dryRun: { type: 'boolean', default: true } },
  },
  decisions: [
    { value: 'confirm', label: { en: 'Confirm', 'zh-CN': '确认' }, validateAnswers: true },
    { value: 'decline', label: { en: 'Decline', 'zh-CN': '拒绝' }, validateAnswers: false },
  ],
})
```

`POST /api/asks/:askId/answer`、`core:asks.answer` 和 `channel.answerAsk(conversationId, askId, response)` 接收 `{ answers, decision?, expectedStateSeq? }`。Action 另传 `id`，CLI 用 `--answers`、`--decision` 和 `--expected-state-seq`。`ask.upsert` 携带完整请求，`ask.resolved` 携带 `askId`、`status`、`answers` 和适用的 `decision`。参数错误的 `details.errors` 包含 JSON Pointer 字段路径，修正后可重新提交同一请求。

### 3.2 表单与本地化

`title`、`description`、`hint` 和决定的 `label`、`description` 接受字符串或 `{ en?, 'zh-CN'? }`。JSON Schema 的 `title` 和 `description` 使用字符串。布局可以用 `x-helmx.title`、`description`、`placeholder` 提供本地化文案。这些文案允许展示 `[REDACTED]`。Schema 业务数据、初始值、决定值和答案禁止使用脱敏标记或当前登记的机密。若首次发布失败，宿主清理挂起卡并拒绝创建方的请求。Web 复用共享 SchemaForm。简单题支持逐题和数字键选择。复杂表单在移动端可从审批卡打开底部弹层，关闭弹层会保留草稿。无法完整投影的 Schema 以 JSON 编辑。可选 `x-helmx.widget: 'json'` 字段也能直接编辑任意 JSON 值。

`ask_user` 只创建 `question`。简便 `questions` 入口维持原有文本结果，Schema 入口使用 `inputSchema`、`title` 和可选 `initialValues`。两者都返回结构化的 `{ outcome, answers }`。调用方使用插件或宿主的审批能力请求批准。

## 4. 安全边界：防自批、CAS 并发与 `ctx.humanChannel`

### 4.1 跨会话审批、防自批与 CAS 并发守卫

1. **允许跨会话答复与取消，严格禁止自批（`409 self_mutation_forbidden`）**：`core:asks.answer`、`core:asks.cancel` 与 HTTP `POST /api/asks/:id/{answer,cancel}` 对人类用户、其他会话的 Agent（`run_action`）及 `process` Token 均开放，支持多智能体与自动化脚本跨会话协同决策；当调用方绑定的 `callerConversationId === ask.conversationId` 时（无论是会话内 `run_action` 还是该会话子进程携带的 `process` Token），内核一律拒绝替自身会话审批并返回 **`409 self_mutation_forbidden`**。
2. **Plan Mode 只读守卫**：若调用会话处于 `builtin:plan` 规划模式，非幂等审批写动作受 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 拦截并返回 **`403 action_read_only_violation`**。
3. **CAS 状态序列校验**：渠道应回传请求所带的 `expectedStateSeq`；答复发生 CAS 冲突时，HTTP、CLI、Action 与人类渠道均报告 **`409 ask_state_conflict`**。如果会话已推进到挂起卡的有效水位之后，宿主将卡结算为 `superseded`，答复方收到的错误带 `details.status: "superseded"`，原创建调用收到 `AskResult`，其中 `status` 为 `superseded` 且 `answers` 为空对象。
4. 挂起集合变化时，宿主在一个事务中推进会话序列和仍有效的挂起卡水位。卡片公开的 `expectedStateSeq` 保持创建时的值。会话真实变更留下的过期卡继续失效。


### HTTP 读取与实时交付

`GET /api/asks?conversationId=N` 在查询前校验目标会话的 `read` 权限，返回前复核结果中每张卡片的所属会话。未指定会话的列表与全局 `GET /api/events` 还要求本机 Hub（`core:hub`、`hub`、`local`）的 `read` 权限。只有单个会话授权的主体应使用带 `conversationId` 的查询。

全局 SSE 按订阅时的认证身份校验快照、分片、回放与实时更新。`pendingAsks` 与 `ask.upsert` 直接携带会话 ID。`ask.resolved` 通过 `askId` 回查归属，无法确认时阻断交付。HTTP 层在交付未读帧前再次校验当前权限。拒绝时整页失败或关闭整条流，避免跳过事件却继续推进全局序号。SessionDoc 多路订阅同样要求全部目标会话可读。

以上检查只覆盖可定位会话的内容。自定义事件和全局插件文档没有统一的会话归属字段，只受全局流的准入约束。策略文件变更不会主动推送撤权通知，后续检查会阻止新交付，已交给客户端或网络传输层的数据无法追回。

### 4.2 外部交互渠道接入规范（`ctx.humanChannel`）

外部 IM 机器人或独立人类聊天终端插件应通过 `ctx.humanChannel(spec)`（详情参见 [pi-durable.md](./pi-durable.md)）声明交互通道，以获得宿主盖章的真实人类来源身份：

| 职责 | 约束细则 |
| :--- | :--- |
| **归属权闭环** | 渠道句柄只能创建或向 **`ownedBy === 'human'`** 会话发起 `submitInput`、`continueConversation` 与 `abortConversation`；若目标会话已变为 `helmx` 归属，`assertBeforeCommit` 立即拦截。 |
| **不可伪造来源印记** | `submitInput` 投递的消息 `origin` 固定为 `'human'`，并由宿主按渠道绑定事实自动盖章 **`input.channel`**（`pluginId`、`externalMessageId?`、`externalThreadId?`、`senderName?`）。 |
| **渠道侧卡片与文本回退** | 支持交互卡片的 IM 渠道应订阅 `AskDoc` 事件并通过 `answerAsk` 回传 `answers`、适用的 `decision` 和 `expectedStateSeq`；纯文本渠道或用户直接打字回复时，可向 `submitInput` 传入 `whenPendingAsk: 'supersede'` 以自然消息推动对话流。 |

随 Hub 进程结束的请求可声明 `cancelOnRestart: true`，重启后以 `superseded` 结算。其余挂起请求在重启后仍可读取和答复，会话摘要恢复 `pendingAskCount` 和 `pendingAskSince`。插件如需按业务持久态对账，可调用 `ctx.host.invokeAction('core:asks', 'list', { status: 'pending' })`，按 `ownerPluginId` 筛选并核对插件持久态。确认孤立后调用 `ctx.host.cancelAsk(id, 'superseded')`。取消时如果请求已结算，应按幂等对账处理。
