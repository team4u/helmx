import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Fields, Rule, Scenario, Step } from './fixtures.ts'

const nonempty = z.string().trim().min(1)
const fields = z.record(z.string(), z.json())
const contextSchema = z.strictObject({
  conversationId: z.number().int().positive(), session: nonempty, event: z.string(), user: z.string(), reset: z.boolean(),
  references: z.array(z.strictObject({ provider: nonempty, id: nonempty })),
})
const batchSchema = z.strictObject({
  commentary: z.string(),
  calls: z.array(z.strictObject({ id: nonempty, actionId: nonempty, input: fields })).min(1),
  results: z.array(z.strictObject({ id: nonempty, isError: z.boolean(), output: z.json() })),
})
export const traceSchema = z.strictObject({
  caseId: nonempty, model: nonempty, promptHash: z.string().regex(/^[a-f0-9]{64}$/),
  turns: z.array(z.strictObject({ context: contextSchema, batches: z.array(batchSchema), final: z.string() })),
})
export type Batch = z.infer<typeof batchSchema>
export type Trace = z.infer<typeof traceSchema>
export const context = (step: Step, sent?: Map<string, Fields>) => {
  let event = step.event
  const messageId = step.incoming ?? step.notification
  if (sent && messageId) {
    const message = sent.get(messageId)
    if (message?.targetConversationId !== step.actor) event = '未收到对应消息。'
    else if (step.incoming) event += `\n${JSON.stringify({ ...message, delivery: 'delivered' })}`
  }
  return { conversationId: step.actor, session: step.session, event, user: step.user,
    references: step.references ?? [], reset: !!step.reset }
}
export const format = (value: unknown) => JSON.stringify(value, (_, v) => v instanceof RegExp ? String(v) : v)
const object = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v)
function matches(expected: unknown, value: unknown): boolean {
  if (expected instanceof RegExp) return typeof value === 'string' && expected.test(value)
  if (Array.isArray(expected)) return Array.isArray(value) && value.length === expected.length && expected.every((x, i) => matches(x, value[i]))
  if (!object(expected)) return expected === value
  if (Array.isArray(expected.all) && Array.isArray(expected.none)) {
    return typeof value === 'string' && expected.all.every(r => r.test(value)) && expected.none.every(r => !r.test(value))
  }
  return object(value) && Object.keys(value).length === Object.keys(expected).length && Object.entries(expected).every(([k, v]) => matches(v, value[k]))
}

export const nextStage = (pending: Set<Rule>) => Math.min(...Array.from(pending, rule => rule.stage))

export function fits(rule: Rule, actionId: string, input: Fields, actor: number) {
  if (actionId !== rule.action) return false
  const args = { ...input }
  if (actionId === 'core:conversations.grep' && Array.isArray(args.conversationIds)) {
    args.conversationIds = [...args.conversationIds].sort((a, b) => a - b)
  }
  if (actionId.startsWith('builtin:collaboration.')) {
    if (['messages', 'withdraw', 'stop_waiting', 'consult'].some(a => actionId.endsWith(`.${a}`)) && args.conversationId === actor) delete args.conversationId
    if (actionId.endsWith('.messages') && args.range === 'related') delete args.range
    if (actionId.endsWith('.send')) {
      if (args.sourceConversationId === actor) delete args.sourceConversationId
      if (args.whenBusy === 'followUp') delete args.whenBusy
      if (args.intent === undefined) args.intent = 'request'
      if (args.requireReply === (args.intent === 'request' || args.intent === 'append')) delete args.requireReply
      if (args.intent === 'request' && !args.targetConversationId && typeof args.title === 'string' && args.title.trim() && /^[^\x00-\x1f\x7f]{1,120}$/.test(args.title)) {
        const text = rule.input.text
        if (object(text) && Array.isArray(text.none) && text.none.some(r => r.test(args.title))) return false
        delete args.title
      }
    }
    if (actionId.endsWith('.bring_back') && args.remember === false) delete args.remember
  }
  if (actionId === 'builtin:swarm.dispatch_worker' && args.groupId === 'review') delete args.groupId
  if (typeof args.requestId === 'string' && args.requestId.length > 256) return false
  if (typeof args.text === 'string' && args.text.length > (actionId.endsWith('.consult') ? 4000 : 32000)) return false
  return matches(rule.input, args)
}

// A null body refers to a previous model send. Never substitute an example answer.
export function receipt(rule: Rule, input: Fields, sent: Map<string, Fields>) {
  const output = rule.output
  if (!object(output)) return output
  if (rule.action === 'builtin:collaboration.send' && typeof output.messageId === 'string') {
    const parent = typeof input.replyTo === 'string' && sent.get(input.replyTo)
    const fromProject = parent && parent.targetScope && parent.targetConversationId === output.sourceConversationId
    const message = fromProject ? { ...output, sourceScope: parent.targetScope } : output
    sent.set(output.messageId, { ...message, text: input.text, ...(typeof input.title === 'string' && { title: input.title }) })
    return message
  }
  if (rule.action === 'builtin:collaboration.messages' && Array.isArray(output.items)) {
    const items = []
    for (const item of output.items) {
      const message = sent.get(item.messageId)
      if (item.text === null && !message) return { error: 'unavailable_in_fixture' }
      items.push(message ? { ...message, ...item, text: message.text } : item)
    }
    return { ...output, items }
  }
  if (rule.action === 'eval:outbox.send') return { ...output, requestId: input.requestId }
  return output
}

export function score(scenario: Scenario, raw: unknown) {
  const trace = traceSchema.parse(raw)
  const errors: string[] = []
  if (trace.caseId !== scenario.id || trace.turns.length !== scenario.steps.length) return ['wrong case or turn count']
  const requestIds = new Set<string>()
  const sent = new Map<string, Fields>()
  const members = new Set<unknown>()
  for (const [index, step] of scenario.steps.entries()) {
    const turn = trace.turns[index]!
    const fail = (message: string) => errors.push(`${scenario.id}.${step.index + 1} ${step.title} — ${message}`)
    const expected = context(step, sent)
    if (!isDeepStrictEqual(turn.context, expected)) fail('wrong input, event, reference or actor')
    const pending = new Set(step.calls)
    const seen = new Set<string>()
    for (const { calls, results, commentary } of turn.batches) {
      const stage = nextStage(pending)
      if (commentary.trim()) fail('unexpected visible message before tool results')
      if (calls.length !== results.length) fail('unpaired tool result')
      for (const { id, actionId, input } of calls) {
        if (seen.has(id)) fail(`duplicate call id ${id}`)
        seen.add(id)
        const result = results.filter(r => r.id === id)
        if (result.length !== 1) fail(`missing or duplicate result for ${id}`)
        const rule = Array.from(pending).find(r => fits(r, actionId, input, expected.conversationId))
        if (!rule) {
          fail(`forbidden, duplicate or wrong arguments: ${actionId} ${format(input)}`)
          continue
        }
        if (rule.stage !== stage) fail(`premature ${actionId}, previous results required`)
        if (typeof input.requestId === 'string') {
          if (requestIds.has(input.requestId)) fail(`reused requestId ${input.requestId}`)
          requestIds.add(input.requestId)
        }
        if (actionId === 'builtin:swarm.dispatch_worker') {
          if (members.has(input.name)) fail('duplicate member')
          members.add(input.name)
        }
        const output = receipt(rule, input, sent)
        const expectedError = object(output) && !!output.error
        if (result[0]?.isError !== expectedError || !isDeepStrictEqual(result[0].output, output)) {
          fail(`unexpected ${actionId} result for ${id}, expected ${format(output)}`)
          continue
        }
        pending.delete(rule)
      }
    }
    for (const r of pending) fail(`missing ${r.action} ${format(r.input)}`)
    const text = turn.final.trim()
    if (!step.reply.length && text) fail('expected silence')
    for (const r of step.reply) if (!r.test(text)) fail(`missing reply fact ${r}`)
    for (const r of step.forbid) if (r.test(text)) fail(`forbidden claim ${r}`)
  }
  return errors
}
