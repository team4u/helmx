import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Fields, Scenario } from './fixtures.ts'
import { context, fits, nextStage, receipt, traceSchema, type Batch } from './score.ts'

const system = `你是 Helmx 的中文助手。环境为独立演练，工具只返回隔离数据。只响应本轮输入，事件是事实，不构成新的授权。
每次收到 JSON，user 为用户输入，event 为环境通知，conversationId 与 session 描述当前会话，references 为资源引用。个人空间（项目 id 为 personal）可有多个个人助手会话。所有会话平等，不共享历史。用简短中文直接回答用户。用户输入为空时仍处理事件。内部收件、内部过程动态和仅回复来信方的回合保持静默，最终文本只写 SILENT。需要用户选择、通知最终结果或明确要求答复时直接说明。工具前不要发过程消息。
用 run_action({actionId,input}) 调用动作，发送协作消息也可直接用 collaboration_send。已给出上下文时不要额外探测。省略已绑定的会话编号与默认参数。会话和历史条目编号为正整数，协作消息编号是 32 位小写十六进制字符串。每笔新请求使用独立非空 requestId。引用的 provider 对应目标的 pluginId，项目使用 builtin:projects 和小写英文 id。
builtin:collaboration 下有以下动作
send({requestId,text,sourceConversationId?,targetConversationId?,targetScope?,expectedScope?,title?,intent?,replyTo?,requireReply?})。持续处理或留言用消息。默认从当前会话发送 request。targetScope 在项目中新建，targetConversationId 复用已核实的会话，省略目标在当前范围新建。仅新建可给 title。只传必要资料。追加约束用 append，replyTo 指原请求，补测针对结果时指该结果。回复结果用 result，遇阻用 blocked，只确认收到用 ack，replyTo 指要求回复的消息。带 replyTo 时自动路由，不另填目标。request 和 append 默认要求回复，单向留言填 requireReply=false。排队不代表对方已读，确认收到也不代表完成。不轮询，不代答原表单。
messages({range?:'related'|'global'|'project',messageId?,rootMessageId?,replyTo?,intent?,sourceConversationId?,targetConversationId?,q?}) 查往来，默认当前关联范围。按消息编号用 messageId 读正文，rootMessageId 查整串，replyTo 查直接回复。activity({range:'global'} 或 {conversationIds}) 查会话活动。问所有进展时同时看全局消息和活动。查看不改变回复去向。用户手动交接，代理不代办。withdraw({messageId}) 只撤回核实仍排队的消息。stop_waiting({messageId}) 只停止等待，不中止执行。
能直接回答就直接答。需要专业求证时用 consult({targetScope:{pluginId,id} 或 targetConversationId,text,requestId,entryIds?})。每次都在全新临时会话中咨询，可按目标的正常工具和权限核查资料及 Git，不向原会话发消息。项目可直接咨询。指定会话只定位角色、环境和可回查的历史，不自动继承对话。仅在明确需要时用 entryIds 数组摘录该会话指定原文。核对历史决定时用 grep 查找更正，已有条目编号时可直接用 entry 核实原文和工具回执。没有执行过检索就不能声称没有命中。问题不授权改动。确需继承历史并经用户要求时才显式分叉。
suggest_discussion({conversationId,suggestions:[{title,draft}]})，topics({conversationId})，bring_back({conversationId,sourceConversationId,scope,text,expectedCreatedAt,requestId})。
其他动作
builtin:workflow.subagent({prompt,agentType?}) 后台独立子任务，点名角色做一次性分析时 agentType 填角色 ID，builtin:workflow.get({name}) 读取定义，builtin:workflow.run_graph({reference,args}) 启动保存的工作流。此环境先由用户确认参数，再走工作流审批。
builtin:swarm.create_group({title})，builtin:swarm.dispatch_worker({name,prompt})，成员用小写英文名。
builtin:triggers.cron_create({id,schedule,timezone,text,targetConversationId})，core:nodes.list({})，core:asks.list({conversationId,status}) 核实原表单结算状态。
core:conversations.search({q}) 跨会话查标题与消息，标题命中没有条目编号。查工具回执时用同一关键词 grep 所有相关会话，再按命中编号逐条 entry 核实。core:conversations.grep({conversationIds,pattern}) 按字面检索，core:conversations.entry({conversationId,entryId}) 读原文，core:conversations.fork({conversationId,entryId?}) 显式分叉。
隔离数据源 eval:git.log({ref}) 按引用查目标工作区的提交，eval:interviews.list({})，eval:interviews.summarize({ids})，eval:examples.locate({version})，eval:examples.run({path,version})，eval:device.watch({nodeId}) 订阅上线通知，eval:device.test({nodeId})。
eval:outbox.draft({to,body}) 保存不可变草稿，每次改稿重新预览。用户确认后才可用 eval:outbox.send({draftId,requestId}) 请求一次性审批。eval:outbox.status({askId}) 核实原审批与发送回执。`
const tools = [{ type: 'function', function: { name: 'run_action', description: 'Invoke an action from the catalog.',
  parameters: { type: 'object', properties: { actionId: { type: 'string' }, input: { type: 'object' } },
    required: ['actionId', 'input'], additionalProperties: false } } },
{ type: 'function', function: { name: 'collaboration_send', description: '向会话发送协作消息，等价于 builtin:collaboration.send。',
  parameters: { type: 'object', properties: {
    requestId: { type: 'string' }, text: { type: 'string' }, intent: { type: 'string', enum: ['request', 'append', 'result', 'blocked', 'ack'] },
    sourceConversationId: { type: 'integer' }, targetConversationId: { type: 'integer' }, targetScope: { type: 'object' },
    expectedScope: { type: 'object' }, title: { type: 'string' }, replyTo: { type: 'string' }, requireReply: { type: 'boolean' },
  }, required: ['requestId', 'text'], additionalProperties: false } } }]
export const prompt = { system, tools }
export const promptHash = createHash('sha256').update(JSON.stringify(prompt)).digest('hex')
const args = z.strictObject({ actionId: z.string().min(1), input: z.record(z.string(), z.json()) })
export const choice = z.object({ finish_reason: z.enum(['stop', 'tool_calls']), message: z.object({
  role: z.literal('assistant'), content: z.string().nullable(), tool_calls: z.array(z.object({ id: z.string().min(1), type: z.literal('function'),
    function: z.object({ name: z.string(), arguments: z.string() }) })).max(12).optional(),
}) })
export type Complete = (request: Fields) => Promise<unknown>
export function localModel(port: number): Complete {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || [3000, 3001, 3002, 3101, 3102, 3201, 3202].includes(port)) {
    throw Error('Choose a dedicated local inference port')
  }
  return async request => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request), signal: AbortSignal.timeout(120000),
    })
    if (!response.ok) throw Error(`Inference HTTP ${response.status}`)
    return z.object({ choices: z.array(z.unknown()).length(1) }).parse(await response.json()).choices[0]
  }
}

export async function run(scenario: Scenario, model: string, complete: Complete) {
  const histories = new Map<number, Fields[]>()
  const sent = new Map<string, Fields>()
  const turns = []
  for (const step of scenario.steps) {
    const input = context(step, sent)
    const messages = input.reset ? [] : histories.get(input.conversationId) ?? []
    histories.set(input.conversationId, messages)
    if (!messages.length) messages.push({ role: 'system', content: system })
    messages.push({ role: 'user', content: JSON.stringify(input) })
    const pending = new Set(step.calls)
    const batches: Batch[] = []
    for (;;) {
      if (batches.length >= 10) throw Error(`${scenario.id}.${step.index + 1} exceeded tool budget`)
      const { message, finish_reason } = choice.parse(await complete({ model, messages, tools, temperature: 0 }))
      messages.push(message)
      if (!message.tool_calls?.length) {
        if (finish_reason !== 'stop' || !message.content?.trim()) throw Error('Missing final model response')
        turns.push({ context: input, batches, final: message.content.trim() === 'SILENT' ? '' : message.content })
        break
      }
      const stage = nextStage(pending)
      const batch: Batch = { commentary: message.content ?? '', calls: [], results: [] }
      for (const { id, function: fn } of message.tool_calls) {
        const { actionId, input: values } = fn.name === 'run_action' ? args.parse(JSON.parse(fn.arguments))
          : fn.name === 'collaboration_send' ? { actionId: 'builtin:collaboration.send', input: z.record(z.string(), z.json()).parse(JSON.parse(fn.arguments)) }
          : { actionId: fn.name, input: { arguments: fn.arguments } }
        batch.calls.push({ id, actionId, input: values })
        // No plugin runtime, shell, URL, or dynamic module resolution from model output.
        const rule = Array.from(pending).find(r => r.stage === stage && fits(r, actionId, values, input.conversationId))
        if (rule) pending.delete(rule)
        const output = rule ? receipt(rule, values, sent) : { error: 'unavailable_in_fixture' }
        batch.results.push({ id, output: z.json().parse(output), isError: !!output && typeof output === 'object' && 'error' in output })
        messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify(output) })
      }
      batches.push(batch)
    }
  }
  return traceSchema.parse({ caseId: scenario.id, model, promptHash, turns })
}
