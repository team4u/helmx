/**
 * Integration tests for kernel built-in `ask_user` tool: field types, redaction, presentationMeta,
 * scope isolation, human-input supersede, `whenPendingAsk=reject`, CAS preservation, abort, and orphan sweep.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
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
import { recordUpserts } from './helpers/conv-fixture.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'

const askToolMsg = (args: Record<string, unknown>) =>
  fauxAssistantMessage([fauxToolCall(ASK_USER_TOOL_NAME, args as never)], { stopReason: 'toolUse' })

describe('ask_user kernel tool lifecycle and scoping', () => {
  it('supports single_select, multi_select, text, confirm, redaction, presentationMeta, and prompt', async (t) => {
    const runtime = await openTestRuntime(t, { prefix: 'helmx-ask-user-' })
    const disposeSecret = runtime.stash.addRedaction('MY_SECRET_TOKEN')
    const events: HelmxEvent[] = []
    const unsub = runtime.events.subscribe((frame) => { events.push(frame.event) })
    t.onTestFinished(() => { unsub(); disposeSecret() })

    const capturedSections: Array<{ id: string; text: string }> = []
    let secondTurnMessagesText = ''
    runtime.__faux.setResponses([
      (context) => {
        capturedSections.push(...systemSectionsOf(context.messages))
        assert.ok(getCurrentTools(context.messages).some((tool) => tool.name === ASK_USER_TOOL_NAME))
        return askToolMsg({
          title: 'Project Setup',
          questions: [
            {
              id: 'framework', question: 'Which framework?', type: 'single_select',
              options: [{ value: 'react', label: 'React', recommended: true }, { value: 'vue', label: 'Vue' }],
            },
            {
              id: 'features', question: 'Which features?', type: 'multi_select',
              options: [{ value: 'auth', label: 'Auth' }, { value: 'db', label: 'Database' }],
            },
            { id: 'notes', question: 'Any extra context?', type: 'text', multiline: true, placeholder: 'Enter notes...' },
            { id: 'proceed', question: 'Continue now?', type: 'confirm', confirmLabel: 'Start', rejectLabel: 'Hold' },
          ],
        })
      },
      (context) => {
        secondTurnMessagesText = JSON.stringify(context.messages)
        return fauxAssistantMessage('Got all your answers!')
      },
    ])

    await runtime.conversations.submitInput(1, 'Help me set up a new project')
    await waitFor(() => runtime.asks.listAsks('pending').length === 1)

    const ask = runtime.asks.listAsks('pending')[0]!
    assert.equal(ask.kind, 'question')
    assert.equal(ask.ownerPluginId, ASK_USER_OWNER_ID)
    assert.equal(ask.fields.length, 4)
    assert.equal(ask.fields[0]?.type, 'choice')
    assert.equal(ask.fields[0]?.allowCustom, true)
    assert.equal(ask.fields[0]?.options?.[0]?.recommended, true)
    assert.equal(ask.fields[1]?.multiple, true)
    assert.equal(ask.fields[2]?.multiline, true)
    assert.equal(ask.fields[3]?.confirmLabel, 'Start')
    assert.equal(runtime.conversations.getConversation(1).status, 'blocked')
    assert.ok(capturedSections.some((s) => s.id === 'prompt.tools.ask_user'))

    await runtime.asks.answerAsk(
      ask.id,
      { framework: 'svelte', features: ['auth', 'telemetry-MY_SECRET_TOKEN'], notes: 'Use token MY_SECRET_TOKEN', proceed: 'true' },
      ask.expectedStateSeq,
    )
    await runtime.conversations.waitForIdle(1)

    for (const expected of ['svelte (custom)', 'auth (Auth), telemetry-[REDACTED] (custom)', 'Use token [REDACTED]', 'Start']) {
      assert.ok(secondTurnMessagesText.includes(expected))
    }
    assert.equal(secondTurnMessagesText.includes('MY_SECRET_TOKEN'), false)

    const detail = await runtime.conversations.getConversationDetail(1, { limit: 50 })
    const toolResult = detail.entries.find((e) => e.kind === 'pi.tool-result')
    assert.ok(toolResult)
    const meta = assertBoundedPresentationMeta(
      (toolResult.model?.[0] as { details?: unknown } | undefined)?.details,
      { schema: ASK_USER_TOOL_META_SCHEMA },
    ) as { title: string; questionCount: number; outcome: string; items?: Array<{ id: string; question: string; answer: string }> }
    assert.deepEqual(
      { title: meta.title, questionCount: meta.questionCount, outcome: meta.outcome, count: meta.items?.length, a0: meta.items?.[0]?.answer, a2: meta.items?.[2]?.answer },
      { title: 'Project Setup', questionCount: 4, outcome: 'answered', count: 4, a0: 'svelte (custom)', a2: 'Use token [REDACTED]' },
    )

    const resolved = events.find(
      (ev): ev is Extract<HelmxEvent, { type: 'ask.resolved'; askId: string }> =>
        ev.type === 'ask.resolved' && 'askId' in ev && ev.askId === ask.id,
    )
    assert.ok(resolved)
    assert.equal(resolved.status, 'answered')
    assert.deepEqual(resolved.answers, {
      framework: 'svelte',
      features: ['auth', 'telemetry-[REDACTED]'],
      notes: 'Use token [REDACTED]',
      proceed: 'true',
    })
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
      () => askToolMsg({ questions: [{ id: 'q', question: 'Should fail?', type: 'text' }] }),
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
      () => askToolMsg({
        questions: [{ id: 'cache', question: 'Which cache?', options: [{ value: 'redis', label: 'Redis' }, { value: 'mem', label: 'Memory' }] }],
      }),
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
      () => askToolMsg({ questions: [{ id: 'del', question: 'Delete data?', type: 'confirm' }] }),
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
      () => askToolMsg({ questions: [{ id: 'q1', question: 'Proceed?', type: 'confirm' }] }),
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

    await runtime.asks.answerAsk(activeAskId, { q1: 'true' })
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
      fields: [{ name: 'ok', label: 'OK?', type: 'confirm' }],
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
          fauxToolCall(ASK_USER_TOOL_NAME, { questions: [{ id: 'choice', question: 'Continue?', type: 'confirm' }] }),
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
    assert.equal((await runtime.asks.answerAsk(ask.id, { choice: 'true' }, ask.expectedStateSeq)).status, 'answered')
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
      expectedStateSeq: seqBeforeAsk, fields: [{ name: 'ok', label: 'OK?', type: 'confirm' }],
    })
    await waitFor(() => runtime.conversations.getConversation(1).status === 'blocked')
    const seqAfterAskCreated = runtime.conversations.getConversation(1).stateChangeSeq
    await waitFor(() => upserts.frames.some((u) => u.status === 'blocked' && u.doing !== undefined && u.doing !== 'bash: running'))
    assert.equal(runtime.conversations.getConversation(1).stateChangeSeq, seqAfterAskCreated)
    assert.equal((await runtime.asks.answerAsk('live-doing-ask', { ok: 'true' }, seqBeforeAsk)).status, 'answered')
    assert.equal((await liveAskP).status, 'answered')
    secondTurnGate.resolve()
    await runtime.conversations.waitForIdle(1)
  })

  it('aborting conversation cancels pending ask_user; restart sweeps orphaned core:ask_user asks', async (t) => {
    const dir = useTempDir(t, 'helmx-ask-abort-')
    const r1 = await openRuntime(dir)
    try {
      r1.__faux.setResponses([() => askToolMsg({ questions: [{ id: 'q', question: 'Confirm?' }] })])
      await r1.conversations.submitInput(1, 'Ask me something')
      await waitFor(() => r1.asks.listAsks('pending').length === 1)
      const cancelledId = r1.asks.listAsks('pending')[0]!.id

      await r1.conversations.abortConversation(1)
      await r1.conversations.waitForIdle(1)
      assert.equal(r1.asks.getAsk(cancelledId)?.status, 'cancelled')
      assert.notEqual(r1.conversations.getConversation(1).status, 'blocked')

      void r1.asks.createAsk({
        id: 'orphan-ask-user-1', conversationId: 1, ownerPluginId: ASK_USER_OWNER_ID,
        kind: 'question', title: 'Orphaned question', fields: [{ name: 'q', label: 'Question', type: 'text' }],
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

  it('rejects secret-bearing question id without echoing and redacts options[].value before checks', async (t) => {
    const rootDir = useTempDir(t, 'helmx-ask-secret-')
    const stash = new SecretStash()
    for (const secret of ['sk_id_top_secret', 'sk_opt_a', 'sk_opt_b']) stash.addRedaction(secret)
    let createdSpecs = 0
    const tool = createAskUserTool({
      redact: (text) => stash.redact(text),
      getConversation: (id) => makeConversationSummary({ id, cwd: rootDir }),
      asks: {
        createAsk: async () => { createdSpecs += 1; return { id: 'x', status: 'cancelled', answers: {} } },
        cancelAsk: async () => ({} as never),
      },
    })

    const badIdRes = await tool.execute({ questions: [{ id: 'sk_id_top_secret', question: 'Confirm?' }] }, { conversationId: 1 } as never, {} as never)
    assert.equal(badIdRes.isError, true)
    assert.equal((badIdRes.output as Array<{ text: string }>)[0]!.text.includes('sk_id_top_secret'), false)

    const dupOptRes = await tool.execute(
      { questions: [{ id: 'env_pick', question: 'Pick env', type: 'single_select', options: [{ value: 'sk_opt_a', label: 'A' }, { value: 'sk_opt_b', label: 'B' }] }] },
      { conversationId: 1 } as never,
      {} as never,
    )
    assert.equal(dupOptRes.isError, true)
    const dupMsg = (dupOptRes.output as Array<{ text: string }>)[0]!.text
    assert.ok(dupMsg.includes('duplicate option value "[REDACTED]"'), dupMsg)
    assert.equal(dupMsg.includes('sk_opt_a') || dupMsg.includes('sk_opt_b'), false)
    assert.equal(createdSpecs, 0)
  })
})
