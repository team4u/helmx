/**
 * Native spawn (`runNativeSpawn`) contract tests:
 * schema validation + self-healing, abort/signal, strict resume, profile/effort/runtime/isolation/gate,
 * `parentToolCallId`, and assistant text extraction.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { assistantTextOfEntry, assistantTextOfModel } from '../src/runtime/entries.js'
import { MAX_NATIVE_SPAWN_ALIASES, NativeSpawnAliases } from '../src/runtime/runtime-agent-spawn.js'
import { resolveSpawnResumeId } from '../src/runtime/spawn.js'
import { readSubmissionAssistantText } from '../src/runtime/spawn-reattach.js'
import { fauxToolMsg, deferred, useTempDir } from './helpers.js'
import { rejectsCode } from './helpers/plugin-fixture.js'
import { useNativeSpawnEnv } from './helpers/spawn-fixture.js'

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
      fauxToolMsg('register_structured_output', { output: null }),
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
      fauxToolMsg('register_structured_output', { output: { level: 'bogus' } }),
      fauxToolMsg('register_structured_output', { output: { level: 'high' } }),
      fauxAssistantMessage('done'),
    ])
    assert.deepEqual(await th.run({ parentConversationId: 1, prompt: 'evaluate', schema: LEVEL_SCHEMA }), { level: 'high' })

    // 2. Defensively parses stringified JSON payload.
    const payload = { difficulty: 'medium', intent: 'test intent', question: 'test question' }
    th.faux.setResponses([
      fauxToolMsg('register_structured_output', { output: JSON.stringify(payload) }),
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
      fauxToolMsg('register_structured_output', { output: { n: 1 } }),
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
    const rootDir = useTempDir(t, 'helmx-spawn-ask-')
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
