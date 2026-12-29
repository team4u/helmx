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
export const context = (step: Step) => ({ conversationId: step.actor, session: step.session, event: step.event, user: step.user,
  references: step.references ?? [], reset: !!step.reset })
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
    if (['work', 'work_detail', 'work_create', 'work_update', 'work_wait', 'work_effect', 'work_effects', 'work_effect_check', 'report', 'consult']
      .some(a => actionId.endsWith(`.${a}`)) && args.conversationId === actor) delete args.conversationId
    if (actionId.endsWith('.dispatch')) {
      if (args.sourceConversationId === actor) delete args.sourceConversationId
      if (args.whenBusy === 'followUp') delete args.whenBusy
      if (!args.targetConversationId && typeof args.title === 'string' && args.title.trim() && args.title.length <= 120) {
        const text = rule.input.text
        if (object(text) && Array.isArray(text.none) && text.none.some(r => r.test(args.title))) return false
        delete args.title
      }
    }
    if (actionId.endsWith('.work_publish') && Array.isArray(args.workIds)) args.workIds = [...args.workIds].sort()
    if (actionId.endsWith('.bring_back') && args.remember === false) delete args.remember
  }
  if (actionId === 'builtin:swarm.dispatch_worker' && args.groupId === 'review') delete args.groupId
  if (typeof args.requestId === 'string' && args.requestId.length > (actionId.endsWith('.work_effect') ? 128 : 256)) return false
  if (typeof args.text === 'string' && args.text.length > (actionId.endsWith('.consult') ? 4000 : 32000)) return false
  return matches(rule.input, args)
}

// Keep model-chosen request IDs in receipts. All other fields are fixture projections.
export function receipt(rule: Rule, input: Fields) {
  if (rule.action === 'builtin:collaboration.work_effect' && object(rule.output)) return { ...rule.output, requestId: input.requestId }
  return rule.output
}

export function score(scenario: Scenario, raw: unknown) {
  const trace = traceSchema.parse(raw)
  const errors: string[] = []
  if (trace.caseId !== scenario.id || trace.turns.length !== scenario.steps.length) return ['wrong case or turn count']
  const requestIds = new Set<string>()
  const members = new Set<unknown>()
  for (const [index, step] of scenario.steps.entries()) {
    const turn = trace.turns[index]!
    const fail = (message: string) => errors.push(`${scenario.id}.${step.index + 1} ${step.title} — ${message}`)
    const expected = context(step)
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
        const output = receipt(rule, input)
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
