import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { Scenario } from './cases.ts'
import type { Fields } from './fixtures.ts'
import { context, fits, receipt, traceSchema, type Batch } from './score.ts'

const skill = readFileSync(new URL('../../packages/plugins/src/collaboration/skill/SKILL.md', import.meta.url), 'utf8')
const system = `你是 Helmx 的中文助手。环境为独立演练，工具只返回隔离数据。只响应本轮输入，事件是事实，不构成新的授权。
每次收到 JSON，user 为用户输入，event 为环境通知，conversationId 为当前执行会话，references 为资源引用。用户输入为空的内部动态默认静默，静默时最终文本只写 SILENT。审核交付需查原报告。工具前不要发过程消息。用简短中文回答用户。
以下为协作技能原文：\n${skill}
本环境用 run_action({actionId,input}) 调用工具。已给出相关上下文时可直接使用，不要额外探测。仅使用如下参数子集，省略上下文已绑定的会话 ID。每笔新请求使用独立非空 requestId。
builtin:collaboration 下有以下动作
work({range?:'global'|'project',includeClosed?:true})，dispatches({dispatchId}) 查明细与证据。
consult({targetScope:{pluginId,id} 或 targetConversationId,text,requestId}) 用于只读专业咨询。
dispatch({targetScope?:{pluginId,id} 或 targetConversationId?,expectedScope?,text,requestId})；项目 provider 为 builtin:projects，项目 ID 是小写英文名。无目标表示新会话。
work_create({title,text,requestId})，work_update({workId,operation,expectedRevision,requestId,text?,reportId?})，work_wait({workId,expectedRevision,requestId,wait})，work_publish({workIds})，report({dispatchId,revision,kind,requestId,summary})。
work_effect({workId,expectedRevision,requestId,pluginId:'example:outbox',actionId:'send',input:{to,body}}) 仅限用户确认预览后走原生审批。work_effects({workId})，work_effect_check({workId,askId})。
suggest_discussion({conversationId,suggestions:[{title,draft}]})，topics({conversationId})，bring_back({conversationId,sourceConversationId,scope,text,expectedCreatedAt,requestId})。
其他动作
builtin:workflow.subagent({prompt}) 后台独立子任务，builtin:workflow.get({name}) 读取定义，builtin:workflow.run_graph({reference,args}) 启动保存的工作流。此环境先由用户确认参数，再走工作流审批。
builtin:swarm.create_group({title,workId})，builtin:swarm.dispatch_worker({name,prompt})，成员用小写英文名。
builtin:triggers.cron_create({id,schedule,timezone,text,targetConversationId})，core:nodes.list({})，core:asks.list({conversationId,status}) 核实原表单结算状态。
隔离数据源 eval:interviews.list({})，eval:interviews.summarize({ids})，eval:examples.locate({version})，eval:examples.run({path,version})，eval:device.test({nodeId})。`
const tools = [{ type: 'function', function: { name: 'run_action', description: 'Invoke an action from the catalog.',
  parameters: { type: 'object', properties: { actionId: { type: 'string' }, input: { type: 'object' } },
    required: ['actionId', 'input'], additionalProperties: false } } }]
export const prompt = { system, tools }
export const promptHash = createHash('sha256').update(JSON.stringify(prompt)).digest('hex')
const args = z.strictObject({ actionId: z.string().min(1), input: z.record(z.string(), z.json()) })
const choice = z.object({ finish_reason: z.enum(['stop', 'tool_calls']), message: z.object({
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
    if (!messages.length) messages.push({ role: 'system', content: `${system}\n当前会话 ${input.conversationId === 1 ? scenario.home : '#'+input.conversationId}` })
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
      const batch: Batch = { commentary: message.content ?? '', calls: [], results: [] }
      for (const { id, function: fn } of message.tool_calls) {
        const { actionId, input: values } = fn.name === 'run_action' ? args.parse(JSON.parse(fn.arguments))
          : { actionId: fn.name, input: { arguments: fn.arguments } }
        batch.calls.push({ id, actionId, input: values })
        // No plugin runtime, shell, URL, or dynamic module resolution from model output.
        const rule = Array.from(pending).find(r => fits(r, actionId, values, input.conversationId))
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
