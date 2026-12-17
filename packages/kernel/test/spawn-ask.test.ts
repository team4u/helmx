/**
 * Native spawn (`runNativeSpawn`) and `AskService` contract tests:
 * schema validation + self-healing, abort/signal, strict resume, profile/effort/runtime/isolation/gate,
 * Ask CAS/cancel/validation/i18n/orphans, `parentToolCallId`, and assistant text extraction.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { AskService } from '../src/runtime/asks.js'
import { assistantTextOfEntry, assistantTextOfModel } from '../src/runtime/entries.js'
import { MAX_NATIVE_SPAWN_ALIASES, NativeSpawnAliases } from '../src/runtime/runtime-agent-spawn.js'
import { resolveSpawnResumeId } from '../src/runtime/spawn.js'
import { readSubmissionAssistantText } from '../src/runtime/spawn-reattach.js'
import { openHelmxDatabase, type HelmxDatabase } from '../src/runtime/sqlite.js'
import { HelmxStore } from '../src/runtime/store.js'
import { cleanupDir, deferred, makeTempDir, waitFor } from './helpers.js'
import { rejectsCode } from './helpers/plugin-fixture.js'
import { useNativeSpawnEnv } from './helpers/spawn-fixture.js'

let rootDir: string
beforeAll(async () => { rootDir = await makeTempDir('helmx-spawn-ask-') })
afterAll(async () => { await cleanupDir(rootDir) })

const LEVEL_SCHEMA = {
  type: 'object',
  properties: { level: { type: 'string', enum: ['low', 'high'] } },
  required: ['level'],
  additionalProperties: false,
}

describe('spawn schema: full JSON Schema validation', () => {
  it('validates enum/nested/additionalProperties, null top-level, multiline extraction, $async rejection, and retry diagnostics', async (t) => {
    const th = await useNativeSpawnEnv(t)

    // 1. Enum / additionalProperties failure via text extraction -> schema_validation_failed.
    th.faux.setResponses([fauxAssistantMessage('invalid output first'), fauxAssistantMessage('ok')])
    await rejectsCode(th.run({ parentConversationId: 1, prompt: 'return enum', schema: LEVEL_SCHEMA }), 'schema_validation_failed')

    // 2. Null top-level allowed via StructuredOutput tool.
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('register_structured_output', { output: null })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('committed'),
    ])
    assert.equal(await th.run({ parentConversationId: 1, prompt: 'nullable', schema: { type: 'null' } }), null)

    // 3. Multiline object text extraction passes full schema validation.
    th.faux.setResponses([fauxAssistantMessage('result follows:\n{"answer":\n  42,\n "ok": true}'), fauxAssistantMessage('extra')])
    assert.deepEqual(
      await th.run({
        parentConversationId: 1,
        prompt: 'compute',
        schema: { type: 'object', properties: { answer: { type: 'number' }, ok: { type: 'boolean' } }, required: ['answer', 'ok'] },
      }),
      { answer: 42, ok: true },
    )

    // 4. $async schema rejected at declaration boundary (400, exact message, no details).
    const asyncErr = await rejectsCode(
      th.run({ parentConversationId: 1, prompt: 'x', schema: { $async: true, type: 'object' } }),
      'invalid_plugin_schema',
      400,
    )
    assert.equal(asyncErr.details, undefined)
    assert.equal(asyncErr.message, 'schema contains $async: native subagent synchronous validation boundary does not support async Schemas')

    // 5. Failing both attempts throws schema_validation_failed with conversationId diagnostic.
    th.faux.setResponses([fauxAssistantMessage('not JSON'), fauxAssistantMessage('still not JSON')])
    const failErr = await rejectsCode(
      th.run({ parentConversationId: 1, prompt: 'return JSON', schema: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] } }),
      'schema_validation_failed',
    )
    assert.ok((failErr.details as { conversationId?: number }).conversationId !== undefined)
  })

  it('StructuredOutput tool: self-heals invalid enum retry and parses stringified JSON cleanly', async (t) => {
    const th = await useNativeSpawnEnv(t)

    // 1. Invalid enum rejected by tool, retried with valid value in same turn.
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { level: 'bogus' } })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { level: 'high' } })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ])
    assert.deepEqual(await th.run({ parentConversationId: 1, prompt: 'evaluate', schema: LEVEL_SCHEMA }), { level: 'high' })

    // 2. Defensively parses stringified JSON payload.
    const payload = { difficulty: 'medium', intent: 'test intent', question: 'test question' }
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('register_structured_output', { output: JSON.stringify(payload) })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('generated question'),
    ])
    assert.deepEqual(
      await th.run({
        parentConversationId: 1,
        prompt: 'generate question',
        schema: {
          type: 'object',
          properties: { difficulty: { type: 'string', enum: ['easy', 'medium', 'hard'] }, intent: { type: 'string' }, question: { type: 'string' } },
          required: ['difficulty', 'intent', 'question'],
          additionalProperties: false,
        },
      }),
      payload,
    )
  })
})

describe('spawn abort: signal wired to SDK', () => {
  it('pre-aborted signal rejects without child creation; mid-run abort leaves zero live tasks', async (t) => {
    const th = await useNativeSpawnEnv(t)

    const pre = new AbortController()
    pre.abort()
    await rejectsCode(th.run({ parentConversationId: 1, prompt: 'x', signal: pre.signal }), 'aborted')
    assert.equal((th.deps.agentSessions as Map<string, number>).size, 0)

    const started = deferred<void>()
    const gate = deferred<void>()
    th.faux.setResponses([() => { started.resolve(); return gate.promise.then(() => fauxAssistantMessage('delayed')) as never }])
    const mid = new AbortController()
    const promise = th.run({ parentConversationId: 1, prompt: 'slow task', agentId: 'slow-1', signal: mid.signal })
    await started.promise
    mid.abort()
    gate.resolve()
    await rejectsCode(promise, 'aborted')

    const childId = (th.deps.agentSessions as Map<string, number>).get('slow-1')!
    const conv = await th.harness.conversation(childId as never, BACKGROUND_CONTEXT)
    assert.ok(conv)
    await conv.waitForIdle(BACKGROUND_CONTEXT)
    const inspect = await th.harness.inspect(BACKGROUND_CONTEXT)
    assert.equal(inspect.tasks.filter((tk) => tk.state.kind === 'running' || tk.state.kind === 'waiting').length, 0)
  })

  it('direct child conversation.abort settles with HelmxError aborted (499) instead of subagent_failed', async (t) => {
    const th = await useNativeSpawnEnv(t)
    let childId: number | undefined
    const started = deferred<void>()
    const gate = deferred<void>()
    th.faux.setResponses([() => { started.resolve(); return gate.promise.then(() => fauxAssistantMessage('delayed')) as never }])
    const promise = th.run({
      parentConversationId: 1,
      prompt: 'direct child abort task',
      agentId: 'direct-abort-1',
      onResolved: (info: { conversationId?: number }) => { childId = info.conversationId },
    })
    await started.promise
    assert.ok(childId !== undefined)
    const conv = await th.harness.conversation(childId as never, BACKGROUND_CONTEXT)
    assert.ok(conv)
    const abortPromise = conv.abort(BACKGROUND_CONTEXT)
    gate.resolve()
    await abortPromise
    await rejectsCode(promise, 'aborted', 499)
  })
})

describe('spawn resume: never creates new conversation on false resume', () => {
  it('scopes recent aliases to the parent, evicts older aliases, and resolves numeric IDs independently', () => {
    const aliases = new NativeSpawnAliases()
    const first = aliases.forParent(10)
    const second = aliases.forParent(11)
    first.set('shared', 20)
    second.set('shared', 21)
    assert.equal(first.get('shared'), 20)
    assert.equal(second.get('shared'), 21)
    for (let i = 0; i < MAX_NATIVE_SPAWN_ALIASES - 2; i++) first.set(`alias-${i}`, i + 100)
    assert.equal(second.get('shared'), 21)
    first.set('newest', 2000)
    assert.equal(first.get('shared'), undefined)
    assert.equal(resolveSpawnResumeId(first, '20'), 20)
    assert.equal(second.get('shared'), 21)
    aliases.deleteConversation(11)
    assert.equal(second.get('shared'), undefined)
    aliases.deleteConversation(2000)
    assert.equal(first.get('newest'), undefined)
  })

  it('rejects missing/malformed refs and wrong parent; reuses original id and dynamically attaches schema', async (t) => {
    const th = await useNativeSpawnEnv(t)

    // 1. Missing ref & mixed string reject without creating child conversation.
    for (const ref of ['no-such-agent', '12abc']) {
      await rejectsCode(th.run({ parentConversationId: 1, prompt: 'x', resume: ref }), 'not_found')
    }
    assert.equal((th.deps.agentSessions as Map<string, number>).size, 0)

    // 2. agentId mapping reuse + onResolved original id + cross-parent rejection.
    th.faux.setResponses([fauxAssistantMessage('round 1'), fauxAssistantMessage('resume result')])
    let createdId: number | undefined
    assert.equal(
      await th.run({ parentConversationId: 1, prompt: 'round 1', agentId: 'agent-a', onResolved: (i: { conversationId?: number }) => { createdId = i.conversationId } }),
      'round 1',
    )
    const resumeResolved: Array<number | undefined> = []
    assert.equal(
      await th.run({ parentConversationId: 1, prompt: 'continue', resume: 'agent-a', onResolved: (i: { conversationId?: number }) => resumeResolved.push(i.conversationId) }),
      'resume result',
    )
    assert.deepEqual(resumeResolved, [createdId])
    await rejectsCode(th.run({ parentConversationId: 999, prompt: 'hijack', resume: 'agent-a' }), 'not_found')

    // 3. Resume with schema dynamically attaches StructuredOutput tool.
    th.faux.setResponses([
      fauxAssistantMessage('round 1 plain text'),
      fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { n: 1 } })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ])
    assert.equal(await th.run({ parentConversationId: 1, prompt: 'round 1', agentId: 'agent-s' }), 'round 1 plain text')
    assert.deepEqual(
      await th.run({
        parentConversationId: 1,
        prompt: 'resume structured',
        resume: 'agent-s',
        schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false },
      }),
      { n: 1 },
    )
  })
})

describe('spawn profile, runtime declaration, and gate', () => {
  it('validates missing profile, unclaimed colon runtimes, effort enum, isolation, and tier/@ agentType hints', async (t) => {
    const th = await useNativeSpawnEnv(t)

    // Plain missing profiles -> not_found.
    for (const agentType of ['ghost-profile', 'no-such-profile']) {
      await rejectsCode(th.run({ parentConversationId: 1, prompt: 'x', agentType }), 'not_found')
    }
    // Unclaimed namespace:kind runtimes -> unsupported_runtime including agentType.
    for (const agentType of ['external:agent', 'docker:devbox', 'ssh:remote', 'claude:code']) {
      await rejectsCode(th.run({ parentConversationId: 1, prompt: 'x', agentType }), 'unsupported_runtime', undefined, agentType)
    }
    // Isolation -> unsupported_runtime.
    await rejectsCode(th.run({ parentConversationId: 1, prompt: 'x', isolation: 'worktree' }), 'unsupported_runtime')

    // Effort enum validation + valid value.
    await rejectsCode(th.run({ parentConversationId: 1, prompt: 'x', effort: 'ultra' }), 'validation_error')
    th.faux.setResponses([fauxAssistantMessage('answer with effort')])
    assert.equal(await th.run({ parentConversationId: 1, prompt: 'x', effort: 'high' }), 'answer with effort')

    // tier/<id> and @<profile> reject 400 with corrective hints.
    const tierErr = await rejectsCode(th.run({ parentConversationId: 1, prompt: 'x', agentType: 'tier/reviewer' }), 'validation_error', 400, 'tier/reviewer')
    assert.ok(tierErr.message.includes('model'))
    assert.ok(!tierErr.message.toLowerCase().includes('illegal profile id'))
    const atErr = await rejectsCode(th.run({ parentConversationId: 1, prompt: 'x', agentType: '@lx' }), 'validation_error', 400, '@')
    assert.ok(atErr.message.includes("'lx'"))
  })

  it('gate executes in request.cwd and preserves diagnostics on failure', async (t) => {
    const th = await useNativeSpawnEnv(t)
    th.faux.setResponses([fauxAssistantMessage('answer 1'), fauxAssistantMessage('answer 2')])
    const gate = `'${process.execPath}' -e 'process.stdout.write(process.cwd())' > gate-cwd.txt`
    assert.equal(await th.run({ parentConversationId: 1, prompt: 'x', cwd: rootDir, gate }), 'answer 1')
    assert.equal(readFileSync(join(rootDir, 'gate-cwd.txt'), 'utf8'), rootDir)

    await rejectsCode(
      th.run({ parentConversationId: 1, prompt: 'y', cwd: rootDir, gate: 'echo boom-diagnostic >&2; exit 7' }),
      'gate_failed',
      undefined,
      'boom-diagnostic',
    )
  })
})

describe('Ask CAS and honest settlement', () => {
  let service: AskService
  let store: HelmxStore
  let database: HelmxDatabase | undefined
  let events: Array<{ type: string; payload: unknown }>

  afterEach(async () => {
    if (!database) return
    const db = database
    database = undefined
    try { await store.close() } finally { await db.close() }
  })

  async function openAskService(validateConversation?: (id: number) => boolean): Promise<void> {
    database = await openHelmxDatabase(join(rootDir, `ask-${Math.random().toString(36).slice(2)}`))
    store = new HelmxStore(database)
    await store.load()
    events = []
    service = new AskService({
      store,
      onEvent: (type, payload) => events.push({ type, payload }),
      onConvPendingChanged: () => {},
      validateConversation,
    })
  }

  it('CAS seq mismatch rejects 409; cancel and superseded resolve cleanly with empty answers', async () => {
    await openAskService()
    void service.createAsk({
      conversationId: 1, title: 'terminal confirm', expectedStateSeq: 10,
      fields: [{ name: 'confirm', label: 'confirm', type: 'confirm' }],
    }).catch(() => {})
    const ask = service.listAsks('pending')[0]!
    await rejectsCode(() => service.answerAsk(ask.id, { confirm: 'true' }, 9), 'ask_state_conflict')
    assert.equal((await service.answerAsk(ask.id, { confirm: 'true' }, 10)).status, 'answered')

    for (const status of ['cancelled', 'superseded'] as const) {
      const p = service.createAsk({ conversationId: 1, title: status, fields: [{ name: 'x', label: 'X', type: 'text' }] })
      await waitFor(() => service.listAsks('pending').length > 0)
      const pending = service.listAsks('pending')[0]!
      await service.cancelAsk(pending.id, status === 'cancelled' ? undefined : status)
      const res = await p
      assert.equal(res.status, status)
      assert.deepEqual(res.answers, {})
    }
  })

  it('answer and createAsk boundary validation, missing conversation 404, orphan report, and LocalizedText', async () => {
    await openAskService((id) => id === 1)

    // 1. Answer validation matrix.
    void service.createAsk({
      conversationId: 1,
      title: 'form',
      fields: [
        { name: 'color', label: 'Color', type: 'select', options: [{ label: 'Red', value: 'red' }, { label: 'Blue', value: 'blue' }] },
        { name: 'agree', label: 'Agree', type: 'confirm', required: true },
        { name: 'note', label: 'Note', type: 'text' },
      ],
    }).catch(() => {})
    await waitFor(() => service.listAsks('pending').length > 0)
    const form = service.listAsks('pending')[0]!
    for (const bad of [
      { agree: 'true', rogue: 'x' },
      { agree: 1 },
      { agree: 'true', color: 'green' },
      { agree: 'yes' },
      { color: 'red' },
    ]) {
      await rejectsCode(service.answerAsk(form.id, bad as never), 'validation_error')
    }
    assert.equal((await service.answerAsk(form.id, { agree: 'true', color: 'red', note: '' })).status, 'answered')

    // 2. createAsk boundary matrix.
    const textField = [{ name: 'x', label: 'X', type: 'text' as const }]
    const badCreates = [
      { conversationId: 1, title: 'dup', fields: [{ name: 'x', label: '1', type: 'text' }, { name: 'x', label: '2', type: 'text' }] },
      { conversationId: 1, title: 'bad type', fields: [{ name: 'x', label: 'X', type: 'radio' }] },
      { conversationId: 1, title: '', fields: textField },
      { conversationId: 1, title: {}, fields: textField },
      { conversationId: 1, title: { fr: 'Oui' }, fields: textField },
      { conversationId: 1, title: { en: '   ' }, fields: textField },
      { conversationId: 1, title: 'empty opt', fields: [{ name: 'x', label: 'X', type: 'select', options: [{ label: '', value: 'v' }] }] },
      { conversationId: 1, title: 'missing opt', fields: [{ name: 'x', label: 'X', type: 'select', options: [{ value: 'v' }] }] },
    ]
    for (const spec of badCreates) {
      await rejectsCode(service.createAsk(spec as never), 'validation_error')
    }
    await rejectsCode(service.createAsk({ conversationId: 424242, title: 'missing conv', fields: textField }), 'not_found')

    // 3. Orphan notification after restart.
    void service.createAsk({ conversationId: 1, title: 'orphaned', fields: textField }).catch(() => {})
    await waitFor(() => service.listAsks('pending').length > 0)
    service.reportOrphans()
    const notice = events.find((e) => e.type === 'notification' && String((e.payload as { title?: string }).title).includes('Pending AskDoc remaining after restart'))
    assert.ok(notice)
    assert.ok(String((notice.payload as { body?: string }).body).includes('pending'))
    await service.cancelAsk(service.listAsks('pending')[0]!.id)

    // 4. LocalizedText bilingual round-trip.
    void service.createAsk({
      id: 'ask-i18n-1',
      conversationId: 1,
      title: { en: 'Plan Approval v1', 'zh-CN': '计划审批 v1' },
      description: { en: 'Review plan', 'zh-CN': '审阅方案' },
      fields: [
        {
          name: 'decision', label: { en: 'Decision', 'zh-CN': '审批决策' }, type: 'select', required: true,
          options: [{ value: 'approve', label: { en: 'Approve', 'zh-CN': '批准' } }, { value: 'revise', label: { en: 'Revise', 'zh-CN': '修订' } }],
        },
        { name: 'feedback', label: { en: 'Feedback', 'zh-CN': '意见' }, type: 'text' },
      ],
    }).catch(() => {})
    await waitFor(() => service.listAsks('pending').length > 0)
    const persisted = service.listAsks('pending')[0]!
    assert.deepEqual(persisted.title, { en: 'Plan Approval v1', 'zh-CN': '计划审批 v1' })
    assert.deepEqual(persisted.description, { en: 'Review plan', 'zh-CN': '审阅方案' })
    assert.deepEqual(persisted.fields[0]?.label, { en: 'Decision', 'zh-CN': '审批决策' })
    assert.deepEqual(persisted.fields[0]?.options?.[0]?.label, { en: 'Approve', 'zh-CN': '批准' })
    assert.deepEqual(persisted.fields[1]?.label, { en: 'Feedback', 'zh-CN': '意见' })
    const settled = await service.answerAsk('ask-i18n-1', { decision: 'approve', feedback: 'ok' })
    assert.equal(settled.status, 'answered')
    assert.deepEqual(settled.title, { en: 'Plan Approval v1', 'zh-CN': '计划审批 v1' })
  })
})

describe('spawn parentToolCallId & shared assistant answer extraction', () => {
  it('propagates parentToolCallId on fresh spawn, binds on resume only when provided', async (t) => {
    const th = await useNativeSpawnEnv(t)
    th.faux.setResponses([
      fauxAssistantMessage('done'),
      fauxAssistantMessage('round 1'),
      fauxAssistantMessage('resume done'),
      fauxAssistantMessage('round 1 nt'),
      fauxAssistantMessage('continue again'),
    ])
    let registeredChildId: number | undefined
    const origRegister = th.deps.registerChildConversation
    th.deps.registerChildConversation = async (opts) => { registeredChildId = opts.childId; return origRegister(opts) }
    const bound: Array<{ childId: number; parentToolCallId: string }> = []
    th.deps.bindChildToolCall = (childId, parentToolCallId) => bound.push({ childId, parentToolCallId })

    const req = { parentConversationId: 1, prompt: 'fix build', parentToolCallId: 'toolu_01ABC' }
    assert.equal(await th.run(req), 'done')
    assert.ok(registeredChildId !== undefined)
    assert.equal(req.parentToolCallId, 'toolu_01ABC')
    assert.equal(bound.length, 0)

    let createdId: number | undefined
    await th.run({ parentConversationId: 1, prompt: 'round 1', agentId: 'agent-tc', onResolved: (i: { conversationId?: number }) => { createdId = i.conversationId } })
    assert.equal(bound.length, 0)
    await th.run({ parentConversationId: 1, prompt: 'continue', resume: 'agent-tc', parentToolCallId: 'toolu_01RESUME' })
    assert.deepEqual(bound, [{ childId: createdId!, parentToolCallId: 'toolu_01RESUME' }])

    await th.run({ parentConversationId: 1, prompt: 'round 1', agentId: 'agent-nt' })
    await th.run({ parentConversationId: 1, prompt: 'continue', resume: 'agent-nt' })
    assert.equal(bound.length, 1)
  })

  it('assistant answer extraction handles multi-message model, range fallback, rewind/reset stop, and redaction', async () => {
    assert.equal(
      assistantTextOfModel([
        { role: 'assistant', content: [{ type: 'text', text: 'part-1' }, { type: 'toolCall', id: 'tc1' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'part-2' }] },
      ]),
      'part-1\npart-2',
    )
    assert.equal(assistantTextOfEntry({ kind: 'helmx.input', model: [{ content: [{ type: 'text', text: 'ignored' }] }] }), '')
    assert.equal(assistantTextOfEntry({ kind: 'pi.assistant', model: [{ content: [{ type: 'text', text: 'ok' }] }] }), 'ok')

    const fakeConv = (items: Array<{ id: number; kind: string; model: unknown[] }>) => ({
      entries: async (q: { minEntryId?: number; maxEntryId?: number; order?: 'ascending' | 'descending' }) => {
        const filtered = items.filter((e) => (q.minEntryId === undefined || e.id >= q.minEntryId) && (q.maxEntryId === undefined || e.id <= q.maxEntryId))
        if (q.order === 'descending') filtered.reverse()
        return { items: filtered as never, next: undefined }
      },
    })
    assert.equal(
      await readSubmissionAssistantText(
        fakeConv([
          { id: 10, kind: 'helmx.input', model: [{ role: 'user', content: 'task' }] },
          { id: 11, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'secret=TOP_SECRET' }] }] },
          { id: 12, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'tc1' }] }] },
        ]) as never,
        { type: 'input', status: 'done', entry: 10 as never, answer: 12 as never } as never,
        { redact: (s) => s.replaceAll('TOP_SECRET', '[REDACTED]') },
      ),
      'secret=[REDACTED]',
    )
    assert.equal(
      await readSubmissionAssistantText(
        fakeConv([
          { id: 10, kind: 'helmx.input', model: [] },
          { id: 11, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'stale' }] }] },
          { id: 12, kind: 'pi.reset', model: [] },
          { id: 13, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'tc2' }] }] },
        ]) as never,
        { type: 'input', status: 'done', entry: 10 as never, answer: 13 as never } as never,
      ),
      undefined,
    )
  })
})
