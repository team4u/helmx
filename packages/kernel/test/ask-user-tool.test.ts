/**
 * Integration tests for kernel built-in `ask_user` tool: model schema (question-only, closed), field types, label-identified
 * options vs custom text, redaction, presentationMeta, scope isolation, human-input supersede, `whenPendingAsk=reject`,
 * CAS preservation, abort, and orphan sweep.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { compile } from '@earendil-works/pi-schema'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import {
  ASK_USER_TOOL_META_SCHEMA,
  HelmxError,
  assertBoundedPresentationMeta,
  type HelmxEvent,
} from '@helmx/protocol'
import { systemSectionsOf } from '../src/runtime/hook-projection.js'
import {
  ASK_USER_OWNER_ID,
  ASK_USER_PROMPT_SNIPPET,
  ASK_USER_TOOL_NAME,
  createAskUserTool,
} from '../src/runtime/tools.js'
import { SecretStash } from '../src/services/index.js'
import { assertRejectsCode, deferred, makeConversationSummary, sleep, useTempDir, waitFor } from './helpers.js'
import { extractContentText, recordUpserts } from './helpers/conv-fixture.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'
import { guardToolExecutionResult } from '../src/runtime/tools/tool-result-contract.js'

const askToolMsg = (args: Record<string, unknown>) =>
  fauxAssistantMessage([fauxToolCall(ASK_USER_TOOL_NAME, args as never)], { stopReason: 'toolUse' })
const resultText = (res: { output?: unknown }): string => (res.output as Array<{ text: string }> | undefined)?.[0]?.text ?? ''
const toolResultsOf = (messages: unknown): Array<{ text: string; isError: boolean }> =>
  (Array.isArray(messages) ? messages : [])
    .filter((m): m is { role: string; content: unknown; isError?: boolean } => typeof m === 'object' && m !== null && (m as { role?: string }).role === 'toolResult')
    .map((m) => ({ text: extractContentText(m.content), isError: m.isError === true }))

describe('ask_user kernel tool lifecycle and scoping', () => {
  it('supports single_select, multi_select, text, confirm, redaction, presentationMeta, and prompt', async (t) => {
    const runtime = await openTestRuntime(t, { prefix: 'helmx-ask-user-' })
    const disposeSecret = runtime.stash.addRedaction('MY_SECRET_TOKEN')
    const events: HelmxEvent[] = []
    const unsub = runtime.events.subscribe((frame) => { events.push(frame.event) })
    t.onTestFinished(() => { unsub(); disposeSecret() })

    const capturedSections: Array<{ id: string; text: string }> = []
    let secondTurnMessagesText = ''
    let secondTurnToolResults = ''
    runtime.__faux.setResponses([
      (context) => {
        capturedSections.push(...systemSectionsOf(context.messages))
        assert.ok(getCurrentTools(context.messages).some((tool) => tool.name === ASK_USER_TOOL_NAME))
        return askToolMsg({
          questions: [
            { question: 'Which framework?', options: [{ label: 'React', recommended: true }, { label: 'Vue', description: 'Progressive framework MY_SECRET_TOKEN' }] },
            { question: 'Which features?', type: 'multi_select', options: [{ label: 'Auth' }, { label: 'Database' }] },
            { question: 'Any extra context for MY_SECRET_TOKEN?' },
            { question: 'Continue now?', type: 'confirm' },
          ],
        })
      },
      (context) => {
        secondTurnMessagesText = JSON.stringify(context.messages)
        secondTurnToolResults = JSON.stringify(toolResultsOf(context.messages))
        return fauxAssistantMessage('Got all your answers!')
      },
    ])

    await runtime.conversations.submitInput(1, 'Help me set up a new project')
    await waitFor(() => events.some((event) => event.type === 'ask.upsert'))

    const ask = runtime.asks.listAsks('pending')[0]!
    assert.equal(ask.kind, 'question')
    assert.equal(ask.ownerPluginId, ASK_USER_OWNER_ID)
    // Identifiers are generated internally: `q1`…`q4` for fields and the label for each option.
    const fields = ask.inputSchema['properties'] as Record<string, Record<string, unknown>>
    assert.deepEqual(Object.entries(fields).map(([name, field]) => [name, field['type'], field['title']]), [
      ['q1', 'string', 'Which framework?'], ['q2', 'array', 'Which features?'],
      ['q3', 'string', 'Any extra context for [REDACTED]?'], ['q4', 'boolean', 'Continue now?'],
    ])
    assert.deepEqual(fields['q1']?.['anyOf'], [
      { const: 'React', title: 'React', 'x-helmx': { recommended: true } },
      { const: 'Vue', title: 'Vue', description: 'Progressive framework [REDACTED]' },
      { type: 'string', pattern: '\\S' },
    ])
    assert.equal(runtime.conversations.getConversation(1).status, 'blocked')
    assert.deepEqual(events.find((event) => event.type === 'ask.upsert'), { type: 'ask.upsert', ask })
    assert.deepEqual(runtime.events.currentSnapshot().pendingAsks, [ask])
    assert.ok(capturedSections.some((s) => s.id === 'prompt.tools.ask_user'))

    await assertRejectsCode(() => runtime.asks.answerAsk(ask.id, { answers: { q3: 'Use token MY_SECRET_TOKEN' } }), 'validation_error')
    await runtime.asks.answerAsk(ask.id, {
      answers: { q1: 'Svelte', q2: ['Auth', 'telemetry'], q3: 'Use safe settings', q4: true }, expectedStateSeq: ask.expectedStateSeq,
    })
    await runtime.conversations.waitForIdle(1)

    // The model sees question and option copy only; free text outside the options is marked `(custom)`.
    for (const expected of ['- Which framework?: Svelte (custom)', '- Which features?: Auth, telemetry (custom)', '- Any extra context for [REDACTED]?: Use safe settings', '- Continue now?: Yes']) {
      assert.ok(secondTurnMessagesText.includes(expected), expected)
    }
    assert.equal(secondTurnToolResults.includes('MY_SECRET_TOKEN'), false)

    const detail = await runtime.conversations.getConversationDetail(1, { limit: 50 })
    const toolResult = detail.entries.find((e) => e.kind === 'pi.tool-result')
    assert.ok(toolResult)
    const meta = assertBoundedPresentationMeta(
      (toolResult.model?.[0] as { details?: unknown } | undefined)?.details,
      { schema: ASK_USER_TOOL_META_SCHEMA },
    ) as { title: string; questionCount: number; outcome: string; items?: Array<{ id: string; question: string; answer: string }> }
    assert.deepEqual(
      { title: meta.title, questionCount: meta.questionCount, outcome: meta.outcome, items: meta.items?.map((i) => [i.id, i.question, i.answer]) },
      {
        title: 'Clarifying Questions',
        questionCount: 4,
        outcome: 'answered',
        items: [
          ['q1', 'Which framework?', 'Svelte (custom)'],
          ['q2', 'Which features?', 'Auth, telemetry (custom)'],
          ['q3', 'Any extra context for [REDACTED]?', 'Use safe settings'],
          ['q4', 'Continue now?', 'Yes'],
        ],
      },
    )

    const resolved = events.find(
      (ev): ev is Extract<HelmxEvent, { type: 'ask.resolved'; askId: string }> =>
        ev.type === 'ask.resolved' && 'askId' in ev && ev.askId === ask.id,
    )
    assert.ok(resolved)
    assert.equal(resolved.status, 'answered')
    assert.deepEqual(resolved.answers, {
      q1: 'Svelte',
      q2: ['Auth', 'telemetry'],
      q3: 'Use safe settings',
      q4: true,
    })
  })

  it('treats text equal to an option label as that choice and other text as custom; allowCustom=false rejects off-list answers', async (t) => {
    const runtime = await openTestRuntime(t, { prefix: 'helmx-ask-custom-' })
    const cacheQuestion = { question: 'Which cache?', options: [{ label: 'Redis' }, { label: 'Memory' }] }
    const results: string[] = []
    runtime.__faux.setResponses([
      () => askToolMsg({ questions: [cacheQuestion] }),
      (context) => { results.push(JSON.stringify(context.messages)); return fauxAssistantMessage('ok 1') },
      () => askToolMsg({ questions: [cacheQuestion, { question: 'Which extras?', type: 'multi_select', options: [{ label: 'AOF' }, { label: 'Cluster' }] }] }),
      (context) => { results.push(JSON.stringify(context.messages)); return fauxAssistantMessage('ok 2') },
      () => askToolMsg({ questions: [{ ...cacheQuestion, allowCustom: false }] }),
      (context) => { results.push(JSON.stringify(context.messages)); return fauxAssistantMessage('ok 3') },
    ])

    await runtime.conversations.submitInput(1, 'Pick cache')
    await waitFor(() => runtime.asks.listAsks('pending').length === 1)
    await runtime.asks.answerAsk(runtime.asks.listAsks('pending')[0]!.id, { answers: { q1: 'Redis' } })
    await runtime.conversations.waitForIdle(1)
    assert.ok(results[0]!.includes('User answers:\\n- Which cache?: Redis"'), results[0])
    assert.equal(results[0]!.includes('Redis (custom)'), false)

    await runtime.conversations.submitInput(1, 'Pick cache and extras')
    await waitFor(() => runtime.asks.listAsks('pending').length === 1)
    await runtime.asks.answerAsk(runtime.asks.listAsks('pending')[0]!.id, { answers: { q1: 'SQLite', q2: ['AOF', 'Replica'] } })
    await runtime.conversations.waitForIdle(1)
    assert.ok(results[1]!.includes('User answers:\\n- Which cache?: SQLite (custom)\\n- Which extras?: AOF, Replica (custom)"'), results[1])

    // Without allowCustom the AskService refuses answers that are not labels, so no opaque identifier can leak through.
    await runtime.conversations.submitInput(1, 'Pick cache strictly')
    await waitFor(() => runtime.asks.listAsks('pending').length === 1)
    const strictAsk = runtime.asks.listAsks('pending')[0]!
    assert.ok((strictAsk.inputSchema['properties'] as Record<string, Record<string, unknown>>)['q1']?.['oneOf'])
    await assertRejectsCode(() => runtime.asks.answerAsk(strictAsk.id, { answers: { q1: 'SQLite' } }), 'validation_error')
    assert.equal(runtime.asks.getAsk(strictAsk.id)?.status, 'pending')
    await runtime.asks.answerAsk(strictAsk.id, { answers: { q1: 'Memory' } })
    await runtime.conversations.waitForIdle(1)
    assert.ok(results[2]!.includes('User answers:\\n- Which cache?: Memory"'), results[2])
  })

  it('strips ask_user and its prompt section from subagents and helmx-owned conversations', async (t) => {
    const runtime = await openTestRuntime(t, { prefix: 'helmx-ask-scope-' })
    const child = await runtime.conversations.createConversation({ title: 'child', parentConversationId: 1 })
    const helmxConv = await runtime.conversations.createConversation({ title: 'automated', ownedBy: 'helmx' })

    for (const convId of [child.id, helmxConv.id]) {
      let seenTools: string[] = []
      let seenSections: Array<{ id: string; text: string }> = []
      runtime.__faux.setResponses([
        (context) => {
          seenTools = getCurrentTools(context.messages).map((tool) => tool.name)
          seenSections = systemSectionsOf(context.messages)
          return fauxAssistantMessage('done')
        },
      ])
      await runtime.conversations.submitInput(convId, 'check tools', { origin: 'agent' })
      await runtime.conversations.waitForIdle(convId)
      assert.ok(seenTools.includes('read'))
      assert.equal(seenTools.includes(ASK_USER_TOOL_NAME), false)
      assert.equal(seenSections.some((s) => s.id === 'prompt.tools.ask_user'), false)
    }

    let toolResultStr = ''
    runtime.__faux.setResponses([
      () => askToolMsg({ questions: [{ question: 'Should fail?', type: 'text' }] }),
      (context) => { toolResultStr = JSON.stringify(context.messages); return fauxAssistantMessage('handled rejection') },
    ])
    await runtime.conversations.submitInput(child.id, 'force call', { origin: 'agent' })
    await runtime.conversations.waitForIdle(child.id)
    assert.match(toolResultStr, /top-level human conversations/i)
    assert.equal(runtime.asks.listAsks('pending').length, 0)
  })

  it('direct human Composer message supersedes pending ask cleanly; cancelAsk reports cancellation', async (t) => {
    const runtime = await openTestRuntime(t, { prefix: 'helmx-ask-supersede-' })
    let resumedMessages = ''
    runtime.__faux.setResponses([
      () => askToolMsg({ questions: [{ question: 'Which cache?', options: [{ label: 'Redis' }, { label: 'Memory' }] }] }),
      (context) => { resumedMessages = JSON.stringify(context.messages); return fauxAssistantMessage('Understood, using SQLite directly.') },
    ])

    await runtime.conversations.submitInput(1, 'Pick cache layer')
    await waitFor(() => runtime.asks.listAsks('pending').length === 1)
    const pendingId = runtime.asks.listAsks('pending')[0]!.id

    await assertRejectsCode(
      () => runtime.conversations.submitInput(1, 'Should reject', { origin: 'human', whenBusy: 'reject' }),
      'conversation_busy',
    )
    assert.equal(runtime.asks.listAsks('pending').length, 1)

    await runtime.conversations.submitInput(1, 'Skip the options and use SQLite', { origin: 'human' })
    await runtime.conversations.waitForIdle(1)
    assert.equal(runtime.asks.getAsk(pendingId)?.status, 'superseded')
    assert.equal(runtime.asks.listAsks('pending').length, 0)
    assert.match(resumedMessages, /superseded/i)
    assert.match(resumedMessages, /do not treat this as confirmation/i)
    assert.match(resumedMessages, /Skip the options and use SQLite/)
    assert.match(ASK_USER_PROMPT_SNIPPET, /requirement ambiguity|high-impact irreversible/i)
    assert.match(ASK_USER_PROMPT_SNIPPET, /never for details inferable/i)

    let cancelledMessages = ''
    runtime.__faux.setResponses([
      () => askToolMsg({ questions: [{ question: 'Delete data?', type: 'confirm' }] }),
      (context) => { cancelledMessages = JSON.stringify(context.messages); return fauxAssistantMessage('Cancelled.') },
    ])
    await runtime.conversations.submitInput(1, 'Maybe delete data')
    await waitFor(() => runtime.asks.listAsks('pending').length === 1)
    await runtime.asks.cancelAsk(runtime.asks.listAsks('pending')[0]!.id, 'cancelled')
    await runtime.conversations.waitForIdle(1)
    assert.match(cancelledMessages, /skipped or cancelled/i)
    assert.match(cancelledMessages, /Do not treat this as approval or confirmation/i)
  })

  it('whenPendingAsk=reject atomically rejects with 409 ask_pending across pre-check/hook/rewind', async (t) => {
    const runtime = await openTestRuntime(t, { prefix: 'helmx-ask-reject-' })
    runtime.__faux.setResponses([
      () => fauxAssistantMessage('First turn done.'),
      () => askToolMsg({ questions: [{ question: 'Proceed?', type: 'confirm' }] }),
      () => fauxAssistantMessage('Second turn finished.'),
    ])
    await runtime.conversations.submitInput(1, 'Initial message', { whenPendingAsk: 'reject' })
    await runtime.conversations.waitForIdle(1)

    await runtime.conversations.submitInput(1, 'Trigger ask')
    await waitFor(() => runtime.asks.listAsks('pending').length === 1)
    const activeAskId = runtime.asks.listAsks('pending')[0]!.id

    const rejectedErr = (await assertRejectsCode(
      () => runtime.conversations.submitInput(1, 'Blocked while pending', { origin: 'human', whenPendingAsk: 'reject' }),
      'ask_pending',
      409,
    )) as HelmxError
    assert.deepEqual(rejectedErr.details, { conversationId: 1, pendingAskIds: [activeAskId] })
    assert.equal(runtime.asks.getAsk(activeAskId)?.status, 'pending')

    const firstInputEntry = (await runtime.conversations.getConversationDetail(1, { limit: 20 })).entries.find(
      (e) => e.kind === 'helmx.input',
    )!
    await assertRejectsCode(
      () => runtime.conversations.submitInput(1, 'Edited message', {
        origin: 'human', whenPendingAsk: 'reject', replaceFromEntryId: Number(firstInputEntry.id),
      }),
      'ask_pending',
      409,
    )
    assert.equal(runtime.asks.getAsk(activeAskId)?.status, 'pending')

    await runtime.asks.answerAsk(activeAskId, { answers: { q1: true } })
    await runtime.conversations.waitForIdle(1)

    // Commit-point TOCTOU race
    const raceConv = await runtime.conversations.createConversation({ title: '' })
    const hookEntered = deferred<void>()
    const hookGate = deferred<void>()
    await runtime.plugins.register({
      id: 'test:ask-pending-race',
      definePlugin: (ctx) => {
        ctx.hook.onInput(async (payload) => {
          if (payload.conversationId === raceConv.id) { hookEntered.resolve(); await hookGate.promise }
        })
      },
    })

    const seqBeforeRace = runtime.conversations.getConversation(raceConv.id).stateChangeSeq
    const raceInputP = runtime.conversations.submitInput(raceConv.id, 'Concurrent IM message', {
      origin: 'human', whenPendingAsk: 'reject',
    })
    await hookEntered.promise
    void runtime.asks.createAsk({
      id: 'race-ask-1', conversationId: raceConv.id, title: 'Concurrent Ask',
      kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', title: 'OK?' } } },
    }).catch(() => {})
    await waitFor(() => runtime.asks.listPendingByConversation(raceConv.id).length === 1)
    const seqAfterAskCreated = runtime.conversations.getConversation(raceConv.id).stateChangeSeq
    hookGate.resolve()

    await assertRejectsCode(() => raceInputP, 'ask_pending', 409)
    assert.equal(runtime.asks.getAsk('race-ask-1')?.status, 'pending')
    assert.equal(runtime.conversations.getConversation(raceConv.id).title, '')
    assert.equal(runtime.conversations.getConversation(raceConv.id).stateChangeSeq, seqAfterAskCreated)
    assert.ok(seqAfterAskCreated > seqBeforeRace)
    assert.equal((await runtime.conversations.getConversationDetail(raceConv.id)).entries.some((e) => e.kind === 'helmx.input'), false)
    await runtime.asks.cancelAsk('race-ask-1')
  })

  it('read/pin PATCH and sibling tool doing updates during blocked do not supersede pending AskDoc', async (t) => {
    const runtime = await openTestRuntime(t, { prefix: 'helmx-ask-cas-' })
    runtime.__faux.setResponses([
      () => fauxAssistantMessage('First done.'),
      () => fauxAssistantMessage(
        [
          fauxToolCall('read', { path: 'missing-or-noop' }),
          fauxToolCall(ASK_USER_TOOL_NAME, { questions: [{ question: 'Continue?', type: 'confirm' }] }),
        ],
        { stopReason: 'toolUse' },
      ),
      () => fauxAssistantMessage('All good after answer.'),
    ])
    await runtime.conversations.submitInput(1, 'Warm up')
    await runtime.conversations.waitForIdle(1)
    assert.equal(runtime.conversations.getConversation(1).unread, true)
    const seqDone = runtime.conversations.getConversation(1).stateChangeSeq
    await runtime.conversations.updateConversation(1, { unread: false })
    assert.ok(runtime.conversations.getConversation(1).stateChangeSeq > seqDone)

    await runtime.conversations.updateConversation(1, { unread: true })
    await runtime.conversations.submitInput(1, 'Ask alongside read')
    await waitFor(() => runtime.asks.listAsks('pending').length === 1)
    await sleep(150)

    const ask = runtime.asks.listAsks('pending')[0]!
    const seqWhileBlocked = runtime.conversations.getConversation(1).stateChangeSeq
    await runtime.conversations.updateConversation(1, { unread: false, pinned: true })
    assert.equal(runtime.conversations.getConversation(1).stateChangeSeq, seqWhileBlocked)
    assert.equal(runtime.conversations.getConversation(1).unread, false)
    assert.equal(runtime.conversations.getConversation(1).pinned, true)
    assert.equal((await runtime.asks.answerAsk(ask.id, { answers: { q1: true }, expectedStateSeq: ask.expectedStateSeq })).status, 'answered')
    await runtime.conversations.waitForIdle(1)

    // Mid-run doing transition while AskDoc pending refreshes doing without advancing stateChangeSeq.
    const secondTurnGate = deferred<void>()
    runtime.__faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 0.1 && echo ok' })], { stopReason: 'toolUse' }),
      async () => { await secondTurnGate.promise; return fauxAssistantMessage('Bash round completed.') },
    ])
    const upserts = recordUpserts(runtime, 1)
    t.onTestFinished(() => { upserts.stop(); secondTurnGate.resolve() })

    await runtime.conversations.submitInput(1, 'Run bash while ask pending')
    await waitFor(() => runtime.conversations.getConversation(1).doing?.startsWith('bash:') === true)
    const seqBeforeAsk = runtime.conversations.getConversation(1).stateChangeSeq
    const liveAskP = runtime.asks.createAsk({
      id: 'live-doing-ask', conversationId: 1, title: 'Live doing ask',
      expectedStateSeq: seqBeforeAsk, kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', title: 'OK?' } } },
    })
    await waitFor(() => runtime.conversations.getConversation(1).status === 'blocked')
    const seqAfterAskCreated = runtime.conversations.getConversation(1).stateChangeSeq
    await waitFor(() => upserts.frames.some((u) => u.status === 'blocked' && u.doing !== undefined && u.doing !== 'bash: running'))
    assert.equal(runtime.conversations.getConversation(1).stateChangeSeq, seqAfterAskCreated)
    assert.equal((await runtime.asks.answerAsk('live-doing-ask', { answers: { ok: true }, expectedStateSeq: seqBeforeAsk })).status, 'answered')
    assert.equal((await liveAskP).status, 'answered')
    secondTurnGate.resolve()
    await runtime.conversations.waitForIdle(1)
  })

  it('aborting conversation cancels pending ask_user; restart sweeps orphaned core:ask_user asks', async (t) => {
    const dir = useTempDir(t, 'helmx-ask-abort-')
    const r1 = await openRuntime(dir)
    try {
      r1.__faux.setResponses([() => askToolMsg({ questions: [{ question: 'Confirm?' }] })])
      await r1.conversations.submitInput(1, 'Ask me something')
      await waitFor(() => r1.asks.listAsks('pending').length === 1)
      const cancelledId = r1.asks.listAsks('pending')[0]!.id

      await r1.conversations.abortConversation(1)
      await r1.conversations.waitForIdle(1)
      assert.equal(r1.asks.getAsk(cancelledId)?.status, 'cancelled')
      assert.notEqual(r1.conversations.getConversation(1).status, 'blocked')

      void r1.asks.createAsk({
        id: 'orphan-ask-user-1', conversationId: 1, ownerPluginId: ASK_USER_OWNER_ID, cancelOnRestart: true,
        kind: 'question', title: 'Orphaned question', inputSchema: { type: 'object', additionalProperties: false, properties: { q: { type: 'string', title: 'Question' } } },
      }).catch(() => {})
      await waitFor(() => r1.asks.listAsks('pending').length === 1)
    } finally {
      await r1.close()
    }

    const r2 = await openTestRuntime(t, { dir })
    assert.equal(r2.asks.listAsks('pending').length, 0)
    assert.equal(r2.asks.getAsk('orphan-ask-user-1')?.status, 'superseded')
    assert.equal(r2.conversations.getConversation(1).pendingAskCount, 0)
    assert.notEqual(r2.conversations.getConversation(1).status, 'blocked')
  })

  it('model schema accepts both entry shapes and rejects unsupported question fields', async (t) => {
    const rootDir = useTempDir(t, 'helmx-ask-schema-')
    const tool = createAskUserTool({
      redact: (text) => text,
      getConversation: (id) => makeConversationSummary({ id, cwd: rootDir }),
      asks: { createAsk: async () => ({ id: 'x', status: 'cancelled', answers: {} }), cancelAsk: async () => ({} as never) },
    })
    const schema = compile(tool.parameters)
    for (const ok of [
      { questions: [{ question: 'Proceed?' }] },
      { questions: [{ question: 'Proceed?', type: 'confirm' }] },
      { title: 'Settings', inputSchema: { type: 'object' }, initialValues: {} },
      { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B', description: 'b', recommended: true }], allowCustom: false, required: false }] },
    ]) {
      assert.equal(schema.check(ok), true, JSON.stringify(ok))
    }
    for (const bad of [
      { questions: [{ id: 'q1', question: 'Proceed?' }] },
      { questions: [{ question: 'Which?', options: [{ value: 'a', label: 'A' }, { label: 'B' }] }] },
      { questions: [{ question: 'Proceed?', type: 'confirm', confirmLabel: 'Go', rejectLabel: 'Stop' }] },
      { questions: [{ question: 'Notes?', multiline: true, placeholder: 'Hint' }] },
      { questions: [{ question: 'Which?', options: [{ label: 'Only one' }] }] },
      { questions: [] },
    ]) {
      assert.equal(schema.check(bad), false, JSON.stringify(bad))
    }
  })

  it('semantic errors beyond JSON Schema point at the offending question and never submit an AskDoc', async (t) => {
    const rootDir = useTempDir(t, 'helmx-ask-semantics-')
    const stash = new SecretStash()
    for (const secret of ['sk_opt_a', 'sk_opt_b']) stash.addRedaction(secret)
    let createdSpecs = 0
    const tool = createAskUserTool({
      redact: (text) => stash.redact(text),
      getConversation: (id) => makeConversationSummary({ id, cwd: rootDir }),
      asks: {
        createAsk: async () => { createdSpecs += 1; return { id: 'x', status: 'cancelled', answers: {} } },
        cancelAsk: async () => ({} as never),
      },
    })
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ questions: [{ question: 'Proceed?' }], title: 'Settings', inputSchema: { type: 'object' } }, /Use either questions or inputSchema/],
      [{ questions: [{ question: '   ' }] }, /^Question 1 prompt must be 1-300 characters\.$/],
      [{ questions: [{ question: 'Which?', options: [{ label: 'Only one' }] }] }, /^Question 1 \("Which\?"\) \(single_select\) must provide 2-8 options\.$/],
      [{ questions: [{ question: 'Which?', options: [{ label: 'Same' }, { label: 'Same' }] }] }, /^Question 1 \("Which\?"\) has duplicate option label "Same"\.$/],
      [{ questions: [{ question: 'Which?', options: [{ label: 'sk_opt_a' }, { label: 'sk_opt_b' }] }] }, /^Question 1 \("Which\?"\) has duplicate option label "\[REDACTED\]"\.$/],
      [{ questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: '   ' }] }] }, /^Question 1 \("Which\?"\) option 2 label must be 1-120 characters\.$/],
      [{ questions: [{ question: 'Notes?', type: 'text', options: [{ label: 'A' }, { label: 'B' }] }] }, /^Question 1 \("Notes\?"\) \(text\) cannot specify options/],
      [{ questions: [{ question: 'Notes?', allowCustom: true }] }, /^Question 1 \("Notes\?"\) \(text\) cannot specify allowCustom/],
      [{ questions: [{ question: 'Proceed?', type: 'confirm', allowCustom: true }] }, /^Question 1 \("Proceed\?"\) \(confirm\) cannot specify options or allowCustom\.$/],
      [{ questions: [{ question: 'Twice?' }, { question: 'Twice?' }] }, /^Question 2 \("Twice\?"\) duplicates an earlier question\.$/],
      [{ questions: [{ question: 'x'.repeat(301) }] }, /^Question 1 prompt must be 1-300 characters\.$/],
      [{ questions: [{ question: 'q', options: [{ label: 'A', description: 'd'.repeat(201) }, { label: 'B' }] }] }, /^Question 1 \("q"\) option "A" description exceeds 200 characters\.$/],
      [{ questions: [{ question: 'Which?', options: [{ label: 'A', recommended: true }, { label: 'B', recommended: true }] }] }, /^Question 1 \("Which\?"\) allows at most one recommended option\.$/],
    ]
    for (const [args, expected] of cases) {
      const res = await tool.execute(args as never, { conversationId: 1 } as never, {} as never)
      if (res.kind !== undefined) assert.fail(`ask_user must return a result, not a park: ${JSON.stringify(args)}`)
      // The kernel tool chain guards every ask_user result against the real presentationMeta schema before the model sees it.
      const guarded = guardToolExecutionResult(res, (text) => stash.redact(text), { toolName: ASK_USER_TOOL_NAME, enforceSchemas: true, presentationMetaSchema: ASK_USER_TOOL_META_SCHEMA })
      assert.equal(guarded.isError, true, JSON.stringify(args))
      const text = resultText(guarded)
      assert.match(text, expected)
      assert.equal(text.includes('sk_opt_a') || text.includes('sk_opt_b'), false)
      assert.equal(guarded.details, undefined, JSON.stringify(args))
    }
    assert.equal(createdSpecs, 0)
  })

  it('invalid ask_user arguments reach the model as the original validation error through the real tool chain and never create an AskDoc', async (t) => {
    const runtime = await openTestRuntime(t, { prefix: 'helmx-ask-invalid-' })
    let toolResults: Array<{ text: string; isError: boolean }> = []
    runtime.__faux.setResponses([
      () => askToolMsg({ questions: [{ question: 'Which?', options: [{ label: 'A', recommended: true }, { label: 'B', recommended: true }] }] }),
      (context) => { toolResults = toolResultsOf(context.messages); return fauxAssistantMessage('Asking again with a single recommendation.') },
    ])
    await runtime.conversations.submitInput(1, 'Pick an option')
    await runtime.conversations.waitForIdle(1)
    assert.deepEqual(toolResults.map((r) => [r.isError, r.text]), [[true, 'Question 1 ("Which?") allows at most one recommended option.']])
    assert.equal(runtime.asks.listAsks().length, 0)
  })

  it('accepts a standalone schema question and returns native JSON through the real tool chain', async (t) => {
    const runtime = await openTestRuntime(t)
    let modelReply = ''
    runtime.__faux.setResponses([
      () => askToolMsg({ title: 'Deployment settings', inputSchema: {
        type: 'object', additionalProperties: false, required: ['count'],
        properties: { count: { type: 'integer' }, enabled: { type: 'boolean', default: false } },
      }, initialValues: {} }),
      (ctx) => { modelReply = JSON.stringify(ctx.messages); return fauxAssistantMessage('Received settings.') },
    ])
    await runtime.conversations.submitInput(1, 'Ask for settings')
    await waitFor(() => runtime.asks.listAsks('pending').length === 1)
    const [ask] = runtime.asks.listAsks('pending')
    assert.equal(ask?.kind, 'question')
    assert.equal(ask?.decisions, undefined)
    assert.deepEqual(ask?.initialValues, { enabled: false })
    await runtime.asks.answerAsk(ask!.id, { answers: { count: 3 }, expectedStateSeq: ask!.expectedStateSeq })
    await runtime.conversations.waitForIdle(1)
    assert.match(modelReply, /Deployment settings|User answers/)
    assert.ok(modelReply.includes(JSON.stringify(JSON.stringify({ count: 3, enabled: false })).slice(1, -1)))
    const tool = createAskUserTool({
      redact: (text) => text, getConversation: (id) => runtime.conversations.getConversation(id), asks: runtime.asks,
    })
    const pending = tool.execute({ title: 'Settings', inputSchema: { type: 'object' } }, { conversationId: 1 } as never, {} as never)
    await waitFor(() => runtime.asks.listAsks('pending').length === 1)
    await runtime.asks.answerAsk(runtime.asks.listAsks('pending')[0]!.id, { answers: { count: 4, enabled: false } })
    assert.deepEqual((await pending).structuredOutput, { outcome: 'answered', answers: { count: 4, enabled: false } })
  })

  it('reports optional blank answers as skipped and keeps long answers bounded in presentationMeta', async (t) => {
    const rootDir = useTempDir(t, 'helmx-ask-skip-')
    const longText = 'x'.repeat(1500)
    const tool = createAskUserTool({
      redact: (text) => text,
      getConversation: (id) => makeConversationSummary({ id, cwd: rootDir }),
      asks: {
        createAsk: async () => ({
          id: 'ask-skip', status: 'answered',
          answers: { q1: '', q2: [], q3: ['A', longText], q4: false },
        }),
        cancelAsk: async () => ({} as never),
      },
    })
    const res = await tool.execute(
      {
        questions: [
          { question: 'Notes?', required: false },
          { question: 'Extras?', type: 'multi_select', options: [{ label: 'A' }, { label: 'B' }], required: false },
          { question: 'Which?', type: 'multi_select', options: [{ label: 'A' }, { label: 'B' }] },
          { question: 'Proceed?', type: 'confirm', required: false },
        ],
      },
      { conversationId: 1 } as never,
      {} as never,
    )
    assert.equal(res.isError, undefined)
    assert.equal(
      resultText(res),
      ['User answers:', '- Notes?: (skipped)', '- Extras?: (skipped)', `- Which?: A, ${longText} (custom)`, '- Proceed?: No'].join('\n'),
    )
    const meta = res.details as { outcome: string; items: Array<{ id: string; answer: string }> }
    assert.equal(meta.outcome, 'answered')
    // Text output stays complete; only the presentationMeta item is clamped to 1000 chars with an ellipsis.
    assert.deepEqual(meta.items.map((i) => [i.id, i.answer]), [
      ['q1', '(skipped)'],
      ['q2', '(skipped)'],
      ['q3', `A, ${'x'.repeat(996)}…`],
      ['q4', 'No'],
    ])
    assertBoundedPresentationMeta(res.details, { schema: ASK_USER_TOOL_META_SCHEMA })
  })
})
