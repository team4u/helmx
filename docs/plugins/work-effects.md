# 工作中的外部操作与回执

适用于显式走 `builtin:collaboration.work_effect` 的操作。渠道插件须主动接入。普通 action、shell、工作流脚本和渠道的直接调用仍由各自负责审批和去重。本模块没有预装外发渠道。

## 接入工作

在 `registerCoordination` 中调用一次 `registerWorkEffects(ctx, { check, changed })`。同步的 `check(workId, revision, conversationId)` 校验当前工作、准确版本、固定执行会话和可执行状态，失败抛错。登记时及批准落盘后、调用渠道前都会校验。`changed(workId)` 刷新工作投影。返回的 `uncertain(workId)` 为真时，应向用户显示结果未知，阻止按成功验收。允许停止跟进，保留原结果。核对历史回执无需重新开放旧版本的执行权限。

三个动作均在原执行会话调用。上下文缺会话时传 `conversationId`，两者必须一致。示例中的渠道只用于说明协议。

```json
{
  "actionId": "builtin:collaboration.work_effect",
  "input": {
    "workId": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "expectedRevision": 1,
    "requestId": "quote-1",
    "pluginId": "example:outbox",
    "actionId": "send",
    "input": { "to": "lin@example.com", "body": "报价 8600 元，有效期 7 天" }
  }
}
```

- `work_effect` 等待原生 AskDoc 一次性批准。卡片展示工作版本、动作、目标与完整参数，使用 `expectedStateSeq`。批准只认原 `askId` 的 `approve` 决定。答复不能替换参数。宿主禁止调用会话自批，但允许其他会话按宿主权限答复。AskResult 不提供答复人身份，要求仅指定自然人签署的渠道必须自行核验。
- `work_effects({ workId })` 仅读取本会话账本，返回 `items`，含 `requestId`、`askId`、目标、版本、状态和已核实的 `receiptId`。断线后先用它找原请求。`pending` 时在原 AskDoc 处理。改稿先拒绝或取消待批卡片，必要时修订工作，再换新请求号重批。`declined` 和 `superseded` 都未执行。相同请求号只重读原记录，修改版本、动作或参数会冲突。相同版本、动作、目标和参数已经确认过时，换号也会返回原凭据。
- `work_effect_check({ workId, askId })` 仅对 `uncertain` 调用原渠道的回执查询。查无记录、异常或回执不匹配都保持未知。本次返回的 `issue` 可提示 `provider_error` 或 `invalid_receipt`。没有填写回执或强制重发的入口。渠道不可用时恢复插件后再查。`confirmed` 只证明回执所指的动作，例如发件，不能据此声称送达或已读。

## 渠道插件

在声明公开写动作的同一插件中，用 `ctx.provide('helmx.work-effect', …)` 为每个动作登记一个 `WorkEffectProvider`。下面的 `outbox` 代表该插件已有的业务实现。`target` 同步校验原调用者，解析实际账户与目标。固定影响执行的全部参数，禁止在审批后用可变草稿或默认收件人替换它们。

```ts
ctx.provide('helmx.work-effect', {
  actionId: 'send',
  target(input, context) { return outbox.authorizedTarget(input, context) },
  async execute(askId, input, context) {
    const record = await outbox.sendOnce(input, context, askId)
    if (record) return { askId: record.requestId, receiptId: record.id }
  },
  async lookup(askId, context) {
    const record = await outbox.findAuthorizedReceipt(askId, context)
    if (record) return { askId: record.requestId, receiptId: record.id }
  },
} satisfies WorkEffectProvider)
```

- `execute` 与原动作共用鉴权和执行逻辑，保留原 `PluginActionContext`。`lookup` 只能查证，按原 `askId` 和真实外部记录返回非机密回执，证据不足返回 `undefined`。渠道负责记录外部请求键、校验回执真实性、控制超时及在自身 `liveTasks` 跟踪回调。接入类型定义见 [work-effect.ts](../../packages/plugins/src/collaboration/work-effect.ts)。
- 协作插件按能力所有者匹配公开动作，校验会话范围、目标 action 的输入 Schema 和 guard。拒绝带 `callerPrincipal` 的受限令牌、核心动作、UI、内部、凭据类动作、声明为秘密的字段与已登记的机密。只调用显式提供的回调，不以协作插件身份转调任意 action。可信插件仍需拒绝未登记的机密、未授权的目标和任意命令转发。
- 原 AskDoc 保存参数快照。执行会话的私有 `work-effects` sessionDoc 保存请求指纹、目标、原审批编号和结算状态。先持久写入 `uncertain` 再调用渠道。此后即使在调用前崩溃，也只能查证。该工作在结果未知期间换号、换版本均不能重发。没有后台重试或自动查询，停止跟进即可保留未知状态。
- 重启或重新启用时从 sessionDoc 重建未决索引，启动时丢弃未完成的审批，原卡片由 `cancelOnRestart` 失效。执行会话删除时宿主级联清理，包括插件停用期间。删除会丢失本地凭据，无法撤回已发生的外部操作。去重范围限于该工作，外部系统的幂等和跨工作去重仍由渠道负责。
