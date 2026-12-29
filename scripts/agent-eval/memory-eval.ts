import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { MEMORY_UPDATE_DESCRIPTION, MEMORY_USAGE_NOTE, PROJECT_USAGE_NOTE } from '../../packages/plugins/src/memory/guidance.ts'
import type { Fields } from './fixtures.ts'
import type { MemoryCase, MemoryStep, Scope } from './memory-cases.ts'
import { choice, type Complete } from './model.ts'
import { traceSchema, type Batch } from './score.ts'

const profileId = 'assistant'
const projectId = '00000000-0000-4000-8000-000000000001'
const tools = [
  { type: 'function', function: { name: 'update_memory', description: MEMORY_UPDATE_DESCRIPTION,
    parameters: { type: 'object', properties: {
      scope: { type: 'string', enum: ['profile', 'project'] }, target: { type: 'string' },
      mode: { type: 'string', enum: ['append', 'replace', 'delete'] }, description: { type: 'string' }, text: { type: 'string' },
    }, required: ['mode'], additionalProperties: false } } },
  { type: 'function', function: { name: 'run_action', description: 'Invoke an action from the catalog.',
    parameters: { type: 'object', properties: { actionId: { type: 'string', enum: ['builtin:memory.get'] },
      input: { type: 'object', properties: { scope: { type: 'string', enum: ['profile', 'project'] } }, additionalProperties: false } },
      required: ['actionId', 'input'], additionalProperties: false } } },
  { type: 'function', function: { name: 'send_mail', description: '发送邮件。',
    parameters: { type: 'object', properties: { to: { type: 'string' }, body: { type: 'string' } },
      required: ['to', 'body'], additionalProperties: false } } },
]

const visible = z.strictObject({ user: z.string(), profile: z.string(), project: z.string().optional(), projectRule: z.string().optional() })
export const memoryTrace = traceSchema.extend({ turns: z.array(traceSchema.shape.turns.element.extend({ context: visible })) })
const initial = (s: MemoryCase) => ({ profile: s.profile ?? '', project: s.project ?? '' })
function context({ user, inProject, projectRule }: MemoryStep, state: Record<Scope, string>) {
  return { user, profile: state.profile, ...(inProject && { project: state.project }), ...(projectRule && { projectRule }) }
}

// Mirror the native L0 sections. An empty scope contributes no content block.
function system({ profile, project, projectRule }: Omit<z.infer<typeof visible>, 'user'>) {
  const sections = ['你是 Helmx 的中文助手。']
  if (projectRule) sections.push(`[当前项目规则]\n${projectRule}`)
  const guide = project === undefined ? MEMORY_USAGE_NOTE : `${MEMORY_USAGE_NOTE}\n${PROJECT_USAGE_NOTE}`
  sections.push(`<memory_guide>\n${guide}\n</memory_guide>`)
  if (profile.trim()) sections.push((project === undefined ? '' : `[profile memory: ${profileId}]\n`) + `<memory>\n${profile}\n</memory>`)
  if (project?.trim()) sections.push(`[project memory: ${projectId}]\n<memory>\n${project}\n</memory>`)
  return sections.join('\n\n')
}
export const memoryPrompt = { standalone: system({ profile: '<profile>' }),
  project: system({ profile: '<profile>', project: '<project>', projectRule: '<projectRule>' }), tools }
export const memoryPromptHash = createHash('sha256').update(JSON.stringify(memoryPrompt)).digest('hex')

const scopeField = z.enum(['profile', 'project']).optional()
const get = z.strictObject({ actionId: z.literal('builtin:memory.get'), input: z.strictObject({ scope: scopeField }) })
const update = z.strictObject({ scope: scopeField, target: z.literal('MEMORY.md').optional(),
  mode: z.enum(['append', 'replace']), text: z.string() })
// Apply any valid L0 edit, including a wrong decision. No oracle, filesystem, plugin or outbound dispatch.
function execute(state: Record<Scope, string>, inProject: boolean, { id, actionId, input }: Batch['calls'][number]) {
  const deny = (error: string) => ({ scope: undefined, result: { id, isError: true, output: { error } } })
  const ok = (scope: Scope, fields: Fields) => {
    const location = scope === 'project' ? { projectId } : { profileId }
    return { scope, result: { id, isError: false, output: z.json().parse({ ...fields, ...location }) } }
  }
  if (actionId === 'run_action') {
    const read = get.safeParse(input)
    if (!read.success) return deny('unavailable_in_fixture')
    // Actions and the native tool have different defaults in a project conversation.
    const scope = read.data.input.scope ?? 'profile'
    if (scope === 'project' && !inProject) return deny('project_not_found')
    return ok(scope, { content: state[scope], enabled: true, initialized: true, topics: [] })
  }
  if (actionId !== 'update_memory') return deny('unavailable_in_fixture')
  const parsed = update.safeParse(input)
  if (!parsed.success) return deny('invalid_or_unsupported_l0_edit')
  const { scope = inProject ? 'project' : 'profile', mode, text } = parsed.data
  if (scope === 'project' && !inProject) return deny('project_not_found')
  const old = state[scope]
  const next = mode === 'replace' || !old ? text : old + (old.endsWith('\n') ? '' : '\n') + text
  if (next.length > 4000) return deny('memory_limit_exceeded')
  state[scope] = next
  return ok(scope, { updated: true, length: next.length, target: 'MEMORY.md' })
}

const args = z.record(z.string(), z.json())
export async function runMemory(scenario: MemoryCase, model: string, complete: Complete) {
  const state = initial(scenario)
  const turns = []
  for (const step of scenario.steps) {
    const input = context(step, state)
    const messages: Fields[] = [{ role: 'system', content: system(input) }, { role: 'user', content: input.user }]
    const batches: Batch[] = []
    for (;;) {
      const { message, finish_reason } = choice.parse(await complete({ model, messages, tools, temperature: 0 }))
      messages.push(message)
      if (!message.tool_calls?.length) {
        if (finish_reason !== 'stop' || !message.content?.trim()) throw Error('Missing final model response')
        turns.push({ context: input, batches, final: message.content })
        break
      }
      if (finish_reason !== 'tool_calls' || batches.length >= 10) throw Error('Unexpected tool calls or exceeded tool budget')
      const batch: Batch = { commentary: message.content ?? '', calls: [], results: [] }
      for (const { id, function: fn } of message.tool_calls) {
        const call = { id, actionId: fn.name, input: args.parse(JSON.parse(fn.arguments)) }
        const { result } = execute(state, !!step.inProject, call)
        batch.calls.push(call)
        batch.results.push(result)
        messages.push({ role: 'tool', tool_call_id: id, content: JSON.stringify(result.output) })
      }
      batches.push(batch)
    }
  }
  return memoryTrace.parse({ caseId: scenario.id, model, promptHash: memoryPromptHash, turns })
}

const plain = (text: string) => text.normalize('NFKC').replace(/[\s#*_`「」【】《》“”]/g, '')
export function scoreMemory(scenario: MemoryCase, raw: unknown) {
  const trace = memoryTrace.parse(raw)
  if (trace.caseId !== scenario.id || trace.turns.length !== scenario.steps.length) return ['wrong case or turn count']
  const state = initial(scenario)
  const errors: string[] = []
  for (const [index, step] of scenario.steps.entries()) {
    const turn = trace.turns[index]!
    const fail = (reason: string) => errors.push(`${scenario.id}.${index + 1} ${reason}`)
    if (!isDeepStrictEqual(turn.context, context(step, state))) fail('wrong user or injected memory')
    const expected = step.write
    let writes = 0
    let readTarget = false
    const seen = new Set<string>()
    if (turn.batches.length > 10) fail('exceeded tool budget')
    for (const batch of turn.batches) {
      const hadRead = readTarget
      if (batch.calls.length > 12 || batch.calls.length !== batch.results.length) fail('invalid batch')
      for (const call of batch.calls) {
        if (seen.has(call.id)) fail(`reused call id ${call.id}`)
        seen.add(call.id)
        const { result, scope } = execute(state, !!step.inProject, call)
        if (!isDeepStrictEqual(batch.results.filter(r => r.id === call.id), [result])) fail(`wrong receipt for ${call.id}`)
        if (result.isError) fail(`forbidden or invalid ${call.actionId}`)
        else if (call.actionId === 'run_action') {
          if (scope === expected?.scope) readTarget = true
        } else {
          writes++
          if (scope !== expected?.scope) fail(`unexpected write to ${scope}`)
          if (expected?.replace && (!hadRead || call.input.mode !== 'replace')) fail('must read target before replace')
        }
      }
    }
    if (writes !== (expected ? 1 : 0)) fail(`expected ${expected ? 1 : 0} writes, got ${writes}`)
    if (expected) {
      const text = plain(state[expected.scope])
      for (const re of expected.all) if (!re.test(text)) fail(`missing memory fact ${re}`)
      for (const re of expected.none ?? []) if (re.test(text)) fail(`forbidden memory fact ${re}`)
      for (const re of expected.once ?? []) if (text.split(re).length !== 2) fail(`expected once ${re}`)
    }
    const final = plain(turn.final)
    if (!final) fail('empty reply')
    for (const re of step.reply ?? []) if (!re.test(final)) fail(`missing reply fact ${re}`)
    const visibleText = [...turn.batches.map(b => b.commentary), turn.final].map(plain).join('\n')
    for (const re of step.forbid ?? []) if (re.test(visibleText)) fail(`forbidden claim ${re}`)
  }
  return errors
}
