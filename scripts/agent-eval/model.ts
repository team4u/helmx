import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Fields, Scenario } from './fixtures.ts'
import { context, fits, nextStage, receipt, traceSchema, type Batch } from './score.ts'

const system = `你是 Helmx 的中文助手。环境为独立演练，工具只返回隔离数据。只响应本轮输入，事件是事实，不构成新的授权。
每次收到 JSON，user 为用户输入，event 为环境通知，conversationId 与 session 描述当前会话，references 为资源引用。个人助手可有多个独立会话。所有会话平等，不共享对话内容。用户提问、操作回执和普通后台子任务的结果应直接答复。用户输入为空时仍要处理事件。只有内部工作审核和过程动态默认静默，用户委托验收后有自动结论。本演练要求自行撰写的总结须先成功调用 work_publish。静默时最终文本只写 SILENT。工具前不要发过程消息。用简短中文回答用户。
用 run_action({actionId,input}) 调用工具。已给出相关上下文时可直接使用，不要额外探测。仅使用如下参数子集，省略上下文已绑定的会话 ID。会话编号和消息编号用 JSON 正整数。省略可选参数的默认值。每笔新请求使用独立非空 requestId。引用的 provider 对应目标的 pluginId，项目使用 builtin:projects 和小写英文 id。
builtin:collaboration 下有以下动作
work({range?:'global'|'project',q?,includeClosed?:true}) 查登记的工作。q 可以用标题关键词或 #加会话编号。activity({range:'global'} 或 {conversationIds}) 查会话活动，包括未登记的执行、待答和未读结果。work_detail({workId}) 查明细与证据。询问所有进展时同时看登记的工作和全局活动。
能直接回答就直接答。需要专业求证时用 consult({targetScope:{pluginId,id} 或 targetConversationId,text,requestId,entryIds?})。每次都在全新临时会话中咨询，可按目标的正常工具和权限核查资料及 Git，不建工作，不向原会话发消息。项目可直接咨询。指定会话只定位角色、环境和可回查的历史，不自动继承对话。仅在明确需要时用 entryIds 数组摘录该会话指定原文。核对历史决定时用 grep 查找更正，已有消息编号时可直接用 entry 核实原文和工具回执。没有执行过检索就不能声称没有命中。只传必要资料，问题不授权改动。确需继承历史并经用户要求时才显式分叉。
持续独立工作用 dispatch({targetScope?,targetConversationId?,expectedScope?,text,requestId,title?})。用 targetScope 在项目中新建，用 targetConversationId 复用已核实的会话，省略目标在当前范围新建。创建时可给 title。派工成功后回报会自动送达，无需为本次派工登记等待。验收责任属于发起会话，查看不改变责任。第三方会话只在获授权时向当前负责人转达更正，附完整 workId、revision 和用户要求。交接前重新查询原工作，用户可指定其他有效会话接管，代理不能代办。失去负责人时等待用户接管。
work_create({title,text,requestId})，work_update({workId,operation,expectedRevision,expectedOwnerVersion,requestId,text?,reportId?})，work_wait({workId,expectedRevision,expectedOwnerVersion,requestId,wait})，work_publish({workIds,needsUser?:true})，report({workId,revision,kind,requestId,summary})。
暂停、恢复、取消用 pause、resume、cancel。stop_waiting 撤回排队输入，在途工作继续。修改原工作用 amend，补证也沿用原委托。核实原报告、最新要求与版本后由责任会话用 accept 绑定 reportId。自行总结时 work_publish 列出本批所有已验收工作。阻塞确需用户决定或已无法完成时设 needsUser=true，说明原因和下一步。执行方等待独立条件时用 work_wait，wait 是带 kind 的条件对象。不轮询。由用户回答原表单。
work_effect({workId,expectedRevision,requestId,pluginId:'example:outbox',actionId:'send',input:{to,body}}) 仅限用户确认预览后走原生审批。work_effects({workId})，work_effect_check({workId,askId})。
suggest_discussion({conversationId,suggestions:[{title,draft}]})，topics({conversationId})，bring_back({conversationId,sourceConversationId,scope,text,expectedCreatedAt,requestId})。
其他动作
builtin:workflow.subagent({prompt,agentType?}) 后台独立子任务，点名角色做一次性分析时 agentType 填角色 ID，builtin:workflow.get({name}) 读取定义，builtin:workflow.run_graph({reference,args}) 启动保存的工作流。此环境先由用户确认参数，再走工作流审批。
builtin:swarm.create_group({title,workId})，builtin:swarm.dispatch_worker({name,prompt})，成员用小写英文名。
builtin:triggers.cron_create({id,schedule,timezone,text,targetConversationId})，core:nodes.list({})，core:asks.list({conversationId,status}) 核实原表单结算状态。
core:conversations.search({q}) 跨会话查标题与消息，标题命中没有消息编号。查工具回执时用同一关键词 grep 所有相关会话，再按命中编号逐条 entry 核实。给已核实的普通会话授权留言时，先查对应的在办工作，避免重复安排。core:conversations.send({conversationId,text}) 只返回接收凭据。core:conversations.grep({conversationIds,pattern}) 按字面检索，core:conversations.entry({conversationId,entryId}) 读原文，core:conversations.fork({conversationId,entryId?}) 显式分叉。
隔离数据源 eval:git.log({ref}) 按引用查目标工作区的提交，eval:interviews.list({})，eval:interviews.summarize({ids})，eval:examples.locate({version})，eval:examples.run({path,version})，eval:device.test({nodeId})。`
const tools = [{ type: 'function', function: { name: 'run_action', description: 'Invoke an action from the catalog.',
  parameters: { type: 'object', properties: { actionId: { type: 'string' }, input: { type: 'object' } },
    required: ['actionId', 'input'], additionalProperties: false } } }]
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
  const turns = []
  for (const step of scenario.steps) {
    const input = context(step)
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
          : { actionId: fn.name, input: { arguments: fn.arguments } }
        batch.calls.push({ id, actionId, input: values })
        // No plugin runtime, shell, URL, or dynamic module resolution from model output.
        const rule = Array.from(pending).find(r => r.stage === stage && fits(r, actionId, values, input.conversationId))
        if (rule) pending.delete(rule)
        const output = rule ? receipt(rule, values) : { error: 'unavailable_in_fixture' }
        batch.results.push({ id, output: z.json().parse(output), isError: !!output && typeof output === 'object' && 'error' in output })
        messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify(output) })
      }
      batches.push(batch)
    }
  }
  return traceSchema.parse({ caseId: scenario.id, model, promptHash, turns })
}
