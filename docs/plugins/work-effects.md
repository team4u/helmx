# 会话外部操作、审批与回执

`builtin:collaboration.effect` 让已接入的渠道在获得一次性批准后执行公开写操作。协作插件没有预装外发渠道。直接调用渠道、普通动作、Shell 或工作流脚本时，审批和去重由相应的执行方负责。

## 提交一次操作

先核实渠道、账户、收件人和内容。为这次请求指定唯一的 `requestId`。下面用示例渠道演示 `run_action` 的输入。

```json
{
  "actionId": "builtin:collaboration.effect",
  "input": {
    "conversationId": 42,
    "requestId": "quote-1",
    "pluginId": "example:outbox",
    "actionId": "send",
    "input": { "to": "lin@example.com", "body": "报价 8600 元，有效期 7 天" }
  }
}
```

`conversationId` 选择保存回执的顶层会话，省略时使用当前会话。没有当前会话时须指定它。从会话 18 为会话 42 发起请求时，审批出现在会话 18，渠道按会话 18 的权限执行，回执保存在会话 42。结果中的 `approvalConversationId` 和 `conversationId` 分别标识这两个会话。

`effect` 等待原生 AskDoc 的决定。审批卡展示回执所属会话、请求号、渠道动作、实际目标和完整参数。答复时须提交卡片上的 `expectedStateSeq`。会话状态变化可能使审批失效，过期的答复不能授权执行。只有原 `askId` 的 `approve` 决定能授权一次，答复不能替换参数。宿主禁止调用会话自批，其他会话可按宿主权限答复。`AskResult` 不提供答复人身份，要求指定自然人签署的渠道须自行核验。

## 断线、改稿与结果未知

断线后先调用 `builtin:collaboration.effects`，传入同一个 `conversationId`。只读结果 `items` 包含请求号、审批编号、渠道动作、目标和状态。查询历史不会调用渠道。

| `status` | 处理方式 |
| --- | --- |
| `pending` | 在原卡片处理。改稿前可调用 `effect_cancel({ conversationId, askId })` 撤销这一次审批。 |
| `declined` | 审批被拒，操作未执行。确需再提交时使用新请求号重新审批。 |
| `superseded` | 审批已取消、过期或提交前校验失败，操作未执行。原卡片不能复用。 |
| `uncertain` | 操作可能已发生。仅用 `effect_check({ conversationId, askId })` 让原渠道查证。禁止重发。 |
| `confirmed` | 渠道返回了匹配原审批的 `receiptId`。例如，发件回执仅证明发件，不能据此声称对方已收到或已读。 |

同一会话内，相同请求号和参数返回原记录，改变插件、动作或参数会报 `request_id_conflict`。请求已确认后，相同动作、目标和参数即使换号也会复用原回执。审批、执行或查证期间，以及结果未知时，该会话的新提交会报 `effect_pending`。`effect_cancel` 无法撤销已提交的操作或清除未知结果，强行取消会报 `effect_submitted`。

`effect_check` 只对 `uncertain` 查询渠道。查无记录、渠道异常或回执不匹配时仍为 `uncertain`。本次返回的 `issue` 可为 `provider_error` 或 `invalid_receipt`。渠道停用时恢复渠道后再查。没有手填回执、强制重发或后台重试入口。

## 渠道插件接入

在声明公开写动作的同一插件里，为该动作登记唯一的 `helmx.effect` 提供者。接口定义见 [EffectProvider](../../packages/plugins/src/collaboration/effects.ts)。示例中的 `outbox` 代表渠道已有的授权、执行和查证实现。

```ts
ctx.provide('helmx.effect', {
  actionId: 'send',
  target(input, context) {
    return outbox.authorizedTarget(input, context)
  },
  async execute(askId, input, context) {
    const record = await outbox.sendOnce(input, context, askId)
    if (record) return { askId: record.requestId, receiptId: record.id }
  },
  async lookup(askId, context) {
    const record = await outbox.findAuthorizedReceipt(askId, context)
    if (record) return { askId: record.requestId, receiptId: record.id }
  },
} satisfies EffectProvider)
```

- `target` 同步校验实际调用者，返回能确定账户与目标的非空文本。提交审批和执行前各检查一次，提供者、执行函数或目标改变会使批准失效。所有影响执行的参数都要固定，避免执行时引用可变草稿或默认收件人。
- `execute` 与原动作共用鉴权和执行逻辑，保留真实调用上下文。渠道应以 `askId` 为外部幂等键，控制超时并在自身的 `liveTasks` 跟踪回调。`lookup` 只按该键核验真实记录，证据不足时返回 `undefined`。回执必须包含原 `askId` 和非空、非机密、最多 256 字符的 `receiptId`。
- 协作插件校验能力所属插件、动作可见性、输入 Schema、会话范围和权限守卫，拒绝受限令牌、核心动作、内部或 UI 动作、只读动作、凭据类动作、声明为秘密的字段及已登记的机密。渠道仍须拒绝未登记的机密、未授权的目标和任意命令转发。

## 持久化边界

原 AskDoc 保存审批参数。会话私有的 `effects` sessionDoc 保存请求指纹、目标、审批编号和回执状态。插件在调用渠道前先持久写入 `uncertain`。若此后崩溃，即使渠道尚未收到请求，恢复后也只能查证原回执。重启时未完成的审批由 `cancelOnRestart` 作废，原请求标为 `superseded`。

删除保存回执的会话会级联清除本地记录，插件停用期间也一样。删除记录无法撤回外部操作。协作插件的去重范围限于该会话，跨会话去重由渠道负责。
