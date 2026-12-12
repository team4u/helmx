/**
 * End-to-end tests for `queuedInputs` (steer / followUp pending-input pills):
 * 1. Pure `deriveConversationLive` projection from `pi.inbox`;
 * 2. Real SDK `ConversationTracker` queuing & draining;
 * 3. `KernelRuntime` SSE snapshot recovery, default `whenBusy`, `onAbort: 'keep'`, withdraw, promote, and report meta.
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { HelmxError, type ConversationLive } from '@helmx/protocol'
import { ConversationTracker, type TrackerEvents } from '../src/runtime/conversations.js'
import { deriveConversationLive, type InboxItemLike } from '../src/runtime/entries.js'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { HelmxStore, type ConvMeta } from '../src/runtime/store.js'
import type { KernelRuntime } from '../src/runtime/index.js'
import { assertRejectsCode, deferred, makeFauxModels, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'

function findLive(kernel: KernelRuntime, conversationId: number): ConversationLive | undefined {
  return (kernel.events.currentSnapshot().conversationLives ?? []).find((l) => l.conversationId === conversationId)
}

function convMeta(id: number): ConvMeta {
  return {
    id,
    title: `conversation ${id}`,
    profileId: 'assistant',
    nodeId: 'local',
    tags: [],
    cwd: '/tmp',
    model: 'faux/faux-1',
    thinkingLevel: '',
    unread: false,
    pinned: false,
    stateChangeSeq: 1,
    completionSeq: 0,
    runDurationMs: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

/** Sets a faux response that signals `started` and waits on `gate` (or abort signal). */
function holdNextTurn(kernel: TestRuntime, t: CleanupRegistrar, replyText = 'unused') {
  const started = deferred<void>()
  const gate = deferred<ReturnType<typeof fauxAssistantMessage>>()
  t.onTestFinished(() => gate.resolve(fauxAssistantMessage(replyText)))
  kernel.__faux.setResponses([
    async (_ctx, opts) => {
      started.resolve()
      opts?.signal?.addEventListener('abort', () => gate.resolve(fauxAssistantMessage(replyText)), { once: true })
      if (!opts?.signal?.aborted) return gate.promise
      return fauxAssistantMessage(replyText)
    },
  ])
  return { started: started.promise, resolve: (text = 'done') => gate.resolve(fauxAssistantMessage(text)) }
}

/** Registers a tool that holds turn 1 open until `release()` is called. */
async function registerHoldTool(kernel: TestRuntime, t: CleanupRegistrar, pluginId: string, toolName: string) {
  const started = deferred<void>()
  const gate = deferred<void>()
  t.onTestFinished(() => {
    started.resolve()
    gate.resolve()
  })
  await kernel.plugins.register({
    id: pluginId,
    definePlugin(ctx) {
      ctx.tool({
        name: toolName,
        description: 'holds turn open until gate opens',
        inputSchema: { type: 'object', additionalProperties: false },
        execute: async () => {
          started.resolve()
          await gate.promise
          return 'step-ok'
        },
      })
    },
  })
  kernel.refreshPluginTools()
  return { started: started.promise, release: () => gate.resolve() }
}

function mirrorOf(kernel: KernelRuntime, conversationId: number) {
  const tracker = (kernel as unknown as { tracker: ConversationTracker }).tracker
  return { tracker, mirror: tracker.core.mirrors.get(conversationId) }
}

async function waitQueuedEmpty(kernel: KernelRuntime, conversationId: number): Promise<void> {
  await waitFor(() => (findLive(kernel, conversationId)?.queuedInputs?.length ?? 0) === 0, 5_000)
}

describe('deriveConversationLive queuedInputs', () => {
  it('places steer ahead of followUp while preserving within-mode order and field mappings', () => {
    const inbox: InboxItemLike[] = [
      { id: 11, mode: 'followUp', entry: { kind: 'helmx.input', data: { id: 'fu-1', text: 'queued follow-up', origin: 'human', createdAt: 200 } } },
      { id: 12, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'st-1', text: 'steer instruction', origin: 'agent', createdAt: 100 } } },
      { id: 13, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'st-2', text: 'second steer', origin: 'trigger', createdAt: 150 } } },
    ]
    const live = deriveConversationLive(7, undefined, 999, inbox)
    assert.deepEqual(live.queuedInputs?.map((q) => q.id), ['st-1', 'st-2', 'fu-1'])
    const [first, second, third] = live.queuedInputs!
    assert.ok(first && second && third)
    assert.equal(first.submissionId, '12')
    assert.equal(first.mode, 'steer')
    assert.equal(first.origin, 'agent')
    assert.equal(first.createdAt, 100)
    assert.equal(second.origin, 'trigger')
    assert.equal(third.mode, 'followUp')
    assert.equal(third.createdAt, 200)
  })

  it('skips invalid items: write mode, non-helmx.input, or missing id/text produce no queuedInput', () => {
    const inbox: InboxItemLike[] = [
      { id: 1, mode: 'write', entry: { kind: 'helmx.note', data: { id: 'w', text: 'write' } } },
      { id: 2, mode: 'steer', entry: { kind: 'pi.user', data: { id: 'x', text: 'non-helmx.input' } } },
      { id: 3, mode: 'followUp', entry: { kind: 'helmx.input', data: { text: 'missing id' } } },
      { id: 4, mode: 'followUp', entry: { kind: 'helmx.input', data: { id: 'no-text' } } },
      { id: 5, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'ok-1', text: 'valid item' } } },
    ]
    const live = deriveConversationLive(1, undefined, 50, inbox)
    assert.deepEqual(live.queuedInputs?.map((q) => q.id), ['ok-1'])
    assert.equal(live.queuedInputs![0]!.origin, 'human')
    assert.equal(live.queuedInputs![0]!.createdAt, 50)
  })

  it('keeps non-empty attachments, omits empty attachments, and omits queuedInputs when empty', () => {
    const withAtt = deriveConversationLive(1, undefined, 10, [
      {
        id: 9,
        mode: 'steer',
        entry: {
          kind: 'helmx.input',
          data: {
            id: 'q-1',
            text: 'with attachment',
            attachments: [{ id: 'art_1', name: 'a.png', mimeType: 'image/png', size: 5 }],
          },
        },
      },
    ])
    assert.equal(withAtt.queuedInputs?.[0]?.attachments?.length, 1)
    const emptyAtt = deriveConversationLive(1, undefined, 10, [
      { id: 9, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'q-2', text: 'empty attachment', attachments: [] } } },
    ])
    assert.equal(emptyAtt.queuedInputs?.[0]?.attachments, undefined)
    assert.equal(deriveConversationLive(1, undefined, 10, []).queuedInputs, undefined)
  })

  it('preserves plain-object meta on queued inputs and drops non-plain meta shapes', () => {
    const inbox: InboxItemLike[] = [
      {
        id: 21,
        mode: 'steer',
        entry: {
          kind: 'helmx.input',
          data: {
            id: 'q-meta-ok',
            text: 'report body',
            origin: 'agent',
            createdAt: 100,
            meta: { renderer: 'workflow:background-report', backgroundRunId: 'wf_9', report: { runId: 'wf_9', status: 'completed' } },
          },
        },
      },
      {
        id: 22,
        mode: 'followUp',
        entry: {
          kind: 'helmx.input',
          data: { id: 'q-meta-arr', text: 'bad meta array', origin: 'agent', createdAt: 101, meta: ['not', 'plain'] },
        },
      },
    ]
    const live = deriveConversationLive(1, undefined, 200, inbox)
    assert.deepEqual(live.queuedInputs?.[0]?.meta, {
      renderer: 'workflow:background-report',
      backgroundRunId: 'wf_9',
      report: { runId: 'wf_9', status: 'completed' },
    })
    assert.equal(live.queuedInputs?.[1]?.meta, undefined)
  })
})

describe('ConversationTracker queuedInputs real-time events', () => {
  it('queued steer and followUp while running appear in live (steer first) and disappear once consumed', async (t) => {
    const dir = useTempDir(t, 'helmx-queued-')
    const database = await openHelmxDatabase(dir)
    const store = new HelmxStore(database)
    await store.load()
    const { models, faux } = makeFauxModels()
    const harness = await Harness.open(
      database.storage,
      { models: () => models, registry: createRegistry(), settings: { followUpMode: 'all', steeringMode: 'all' } },
      BACKGROUND_CONTEXT,
    )
    harness.resume()
    const lives: ConversationLive[] = []
    const events: TrackerEvents = {
      onSummaryChanged: () => {},
      onInputCommitted: () => {},
      onAssistantText: () => {},
      onTurnSettled: () => {},
      onLiveChanged: (live) => lives.push(live),
    }
    const tracker = new ConversationTracker({ harness, store, events })
    const trackedIds = new Set<number>()
    t.onTestFinished(async () => {
      for (const id of trackedIds) tracker.stopObserving(id)
      await harness.close(BACKGROUND_CONTEXT)
      const err = await store.close()
      await database.close()
      if (err !== undefined) throw new HelmxError('store_flush_failed', String(err), 500)
    })

    const conv = await harness.createConversation(
      { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
      BACKGROUND_CONTEXT,
    )
    const id = conv.id as number
    trackedIds.add(id)
    store.upsertConv(convMeta(id))
    await tracker.observe(id)

    faux.setResponses([fauxAssistantMessage('first turn answer')])
    await conv.submit(
      {
        type: 'input',
        content: 'first turn question',
        entry: {
          kind: 'helmx.input',
          data: { id: 'base-1', text: 'first turn question', origin: 'human', createdAt: 1 },
        },
        requestId: 'base-1',
      },
      BACKGROUND_CONTEXT,
    )
    await waitFor(() => lives.length >= 1 || tracker.hasLiveWork(id), 5_000)

    await conv.submit(
      {
        type: 'input',
        content: 'queued follow-up input',
        whenBusy: 'followUp',
        entry: {
          kind: 'helmx.input',
          data: { id: 'q-fu', text: 'queued follow-up input', origin: 'human', createdAt: 2 },
        },
        requestId: 'q-fu',
      },
      BACKGROUND_CONTEXT,
    )
    await conv.submit(
      {
        type: 'input',
        content: 'steer supplement input',
        whenBusy: 'steer',
        entry: {
          kind: 'helmx.input',
          data: { id: 'q-st', text: 'steer supplement input', origin: 'human', createdAt: 3 },
        },
        requestId: 'q-st',
      },
      BACKGROUND_CONTEXT,
    )

    await waitFor(() => lives.some((l) => (l.queuedInputs?.length ?? 0) >= 2), 5_000)
    const queuedFrame = lives.findLast((l) => (l.queuedInputs?.length ?? 0) >= 2)!
    assert.deepEqual(queuedFrame.queuedInputs!.map((q) => q.id), ['q-st', 'q-fu'])
    assert.deepEqual(queuedFrame.queuedInputs!.map((q) => q.mode), ['steer', 'followUp'])

    faux.appendResponses([fauxAssistantMessage('second turn answer')])
    await conv.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => {
      const tail = lives.at(-1)
      return tail === undefined || (tail.queuedInputs ?? []).every((q) => q.id !== 'q-st' && q.id !== 'q-fu')
    }, 5_000)
    const tail = lives.at(-1)!
    assert.equal((tail.queuedInputs ?? []).some((q) => q.id === 'q-st'), false)
    assert.equal((tail.queuedInputs ?? []).some((q) => q.id === 'q-fu'), false)
  })
})

describe('KernelRuntime snapshot conversationLives', () => {
  it('queues followUp/steer mid-run so reconnect snapshots preserve queuedInputs immediately', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-queued-snap-' })
    const turn = holdNextTurn(kernel, t)
    const conv = await kernel.conversations.createConversation({ title: 'snapshot restore' })
    const submit1 = kernel.conversations.submitInput(conv.id, 'first turn question')
    await turn.started

    await Promise.all([
      kernel.conversations.submitInput(conv.id, 'queued follow-up input', { whenBusy: 'followUp' }),
      kernel.conversations.submitInput(conv.id, 'steer supplement input', { whenBusy: 'steer' }),
    ])
    await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) >= 2, 5_000)
    const queued = findLive(kernel, conv.id)!.queuedInputs!
    assert.equal(queued.length, 2)
    const byText = new Map(queued.map((q) => [q.text, q]))
    assert.equal(byText.get('steer supplement input')?.mode, 'steer')
    assert.equal(byText.get('queued follow-up input')?.mode, 'followUp')
    for (const q of queued) {
      assert.ok(typeof q.id === 'string' && q.id !== '')
      assert.ok(typeof q.submissionId === 'string' && q.submissionId !== '')
      assert.equal(q.origin, 'human')
    }

    turn.resolve('first turn answer')
    await submit1
    kernel.__faux.appendResponses([fauxAssistantMessage('second turn answer')])
    await kernel.conversations.waitForIdle(conv.id)
    await waitQueuedEmpty(kernel, conv.id)
  })

  it('omitted whenBusy defaults to steer; explicit followUp queues and reject returns 409', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-queued-steer-' })
    const turn = holdNextTurn(kernel, t)
    const conv = await kernel.conversations.createConversation({ title: 'default steer' })
    const submit1 = kernel.conversations.submitInput(conv.id, 'first turn question')
    await turn.started

    await kernel.conversations.submitInput(conv.id, 'omitted whenBusy supplement')
    await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) >= 1, 5_000)
    const omitQueued = findLive(kernel, conv.id)!.queuedInputs!
    assert.equal(omitQueued.length, 1)
    assert.equal(omitQueued[0]!.mode, 'steer')
    assert.equal(omitQueued[0]!.text, 'omitted whenBusy supplement')

    await kernel.conversations.submitInput(conv.id, 'explicit queued follow-up', { whenBusy: 'followUp' })
    await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) >= 2, 5_000)
    const byText = new Map(findLive(kernel, conv.id)!.queuedInputs!.map((q) => [q.text, q]))
    assert.equal(byText.get('omitted whenBusy supplement')?.mode, 'steer')
    assert.equal(byText.get('explicit queued follow-up')?.mode, 'followUp')

    await assertRejectsCode(
      () => kernel.conversations.submitInput(conv.id, 'input to be rejected', { whenBusy: 'reject' }),
      'conversation_busy',
      409,
    )

    turn.resolve('first turn answer')
    kernel.__faux.appendResponses([fauxAssistantMessage('follow-up answer')])
    await submit1
    await kernel.conversations.waitForIdle(conv.id)
    await waitQueuedEmpty(kernel, conv.id)

    const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
    const stored = detail.entries
      .filter((e) => e.kind === 'helmx.input')
      .map((e) => (e.data ?? {}) as { text?: string; whenBusy?: string })
      .find((d) => d.text === 'omitted whenBusy supplement')
    assert.equal(stored?.whenBusy, 'steer')
  })

  it('idle conversations omit empty live states from snapshot conversationLives', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-queued-idle-' })
    kernel.__faux.setResponses([fauxAssistantMessage('single turn')])
    const conv = await kernel.conversations.createConversation({ title: 'idle' })
    await kernel.conversations.submitInput(conv.id, 'question')
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(findLive(kernel, conv.id), undefined)
  })
})

describe('onAbort: keep preservation across abortConversation', () => {
  it('human, deliverAgentReport, and trigger queued inputs survive abort and drain on continue/submit', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-queued-keep-' })
    const turn1 = holdNextTurn(kernel, t, 'unused aborted reply')
    const settledEvents: Array<{ conversationId: number; outcome: string; texts: string[] }> = []
    const unsub = kernel.events.subscribe((frame) => {
      if (frame.event.type !== 'turn.settled') return
      const p = frame.event.payload as { conversation?: { id?: number }; outcome?: string; inputs?: Array<{ text?: string }> }
      if (typeof p.conversation?.id === 'number') {
        settledEvents.push({
          conversationId: p.conversation.id,
          outcome: String(p.outcome ?? ''),
          texts: (p.inputs ?? []).map((i) => i.text ?? ''),
        })
      }
    })
    t.onTestFinished(unsub)

    const conv = await kernel.conversations.createConversation({ title: 'keep-on-abort' })
    const submit1 = kernel.conversations.submitInput(conv.id, 'first turn question').catch(() => {})
    await turn1.started
    await waitFor(() => kernel.conversations.getConversation(conv.id).status === 'working', 5_000)

    await kernel.conversations.submitInput(conv.id, 'human steer kept', { origin: 'human', whenBusy: 'steer' })
    await kernel.conversations.deliverAgentReport(conv.id, 'subagent report kept', {
      requestId: 'rep-keep-1',
      whenBusy: 'steer',
      meta: {
        renderer: 'workflow:background-report',
        kind: 'subagent_report',
        report: { runId: 'wf_1', name: 'worker', status: 'completed', otherRunningTasks: [] },
      },
    })
    await kernel.conversations.submitInput(conv.id, 'trigger followup kept', {
      origin: 'trigger',
      whenBusy: 'followUp',
    })
    await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) === 3, 5_000)

    await kernel.conversations.abortConversation(conv.id)
    await kernel.conversations.waitForIdle(conv.id)
    await submit1
    assert.equal(kernel.conversations.getConversation(conv.id).status, 'idle')

    const abortedSettle = settledEvents.find((e) => e.conversationId === conv.id && e.outcome === 'aborted')
    assert.ok(abortedSettle)
    assert.deepEqual(abortedSettle.texts, ['first turn question'])

    const kept = findLive(kernel, conv.id)?.queuedInputs ?? []
    assert.deepEqual(
      kept.map((q) => [q.origin, q.text]),
      [
        ['human', 'human steer kept'],
        ['agent', 'subagent report kept'],
        ['trigger', 'trigger followup kept'],
      ],
    )
    assert.deepEqual(kernel.activitySnapshot(), {
      activeConversations: 0,
      activeCompactions: 0,
      queuedConversations: 0,
      settlingConversations: 0,
    })
    const { tracker, mirror } = mirrorOf(kernel, conv.id)
    assert.equal(tracker.isConversationBusy(conv.id), false)
    assert.equal(tracker.hasRunnableWork(conv.id), false)
    assert.equal(mirror?.trackedInputs.size, 3)
    assert.equal(mirror?.submissionIndex.size, 3)

    // Draining via continueConversation commits all 3 kept inputs in order and cleans tracking.
    kernel.__faux.setResponses([fauxAssistantMessage('continued answer')])
    await kernel.conversations.continueConversation(conv.id)
    await kernel.conversations.waitForIdle(conv.id)
    await waitQueuedEmpty(kernel, conv.id)

    const detail1 = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
    assert.deepEqual(
      detail1.entries
        .filter((e) => e.kind === 'helmx.input')
        .map((e) => [(e.data as { origin?: string }).origin, (e.data as { text?: string }).text]),
      [
        ['human', 'first turn question'],
        ['human', 'human steer kept'],
        ['agent', 'subagent report kept'],
        ['trigger', 'trigger followup kept'],
      ],
    )
    assert.equal(mirror?.trackedInputs.size ?? 0, 0)
    assert.equal(mirror?.submissionIndex.size ?? 0, 0)

    // Submitting a new input while a kept item is dormant drains the kept item alongside it.
    const turn2 = holdNextTurn(kernel, t)
    const submit2 = kernel.conversations.submitInput(conv.id, 'turn before second abort').catch(() => {})
    await turn2.started
    await kernel.conversations.submitInput(conv.id, 'kept before new submit', { origin: 'human', whenBusy: 'followUp' })
    await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) === 1, 5_000)
    await kernel.conversations.abortConversation(conv.id)
    await kernel.conversations.waitForIdle(conv.id)
    await submit2

    kernel.__faux.setResponses([fauxAssistantMessage('drained with new submit')])
    await kernel.conversations.submitInput(conv.id, 'fresh message after abort')
    await kernel.conversations.waitForIdle(conv.id)
    await waitQueuedEmpty(kernel, conv.id)
    const detail2 = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
    const texts2 = detail2.entries
      .filter((e) => e.kind === 'helmx.input')
      .map((e) => (e.data as { text?: string }).text)
    assert.ok(texts2.includes('kept before new submit') && texts2.includes('fresh message after abort'))
    assert.equal(mirror?.trackedInputs.size ?? 0, 0)
    assert.equal(mirror?.submissionIndex.size ?? 0, 0)
  })

  it('explicit withdrawQueuedInput discards kept items one by one while idle after abort', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-queued-discard-' })
    const turn = holdNextTurn(kernel, t)
    const conv = await kernel.conversations.createConversation({ title: 'discard-kept' })
    const submit1 = kernel.conversations.submitInput(conv.id, 'initial turn').catch(() => {})
    await turn.started
    const q1 = await kernel.conversations.submitInput(conv.id, 'kept one', { whenBusy: 'steer' })
    const q2 = await kernel.conversations.submitInput(conv.id, 'kept two', { whenBusy: 'followUp' })
    await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) === 2, 5_000)

    await kernel.conversations.abortConversation(conv.id)
    await kernel.conversations.waitForIdle(conv.id)
    await submit1

    const w1 = await kernel.conversations.withdrawQueuedInput(conv.id, { submissionId: Number(q1.submissionId) })
    assert.equal(w1.status, 'withdrawn')
    await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) === 1, 5_000)
    assert.equal(findLive(kernel, conv.id)!.queuedInputs![0]!.text, 'kept two')

    const { mirror } = mirrorOf(kernel, conv.id)
    assert.equal(mirror?.trackedInputs.size, 1)
    assert.equal(mirror?.submissionIndex.size, 1)

    const w2 = await kernel.conversations.withdrawQueuedInput(conv.id, { submissionId: Number(q2.submissionId) })
    assert.equal(w2.status, 'withdrawn')
    await waitQueuedEmpty(kernel, conv.id)
    assert.equal(mirror?.trackedInputs.size ?? 0, 0)
    assert.equal(mirror?.submissionIndex.size ?? 0, 0)
  })

  it('whenIdle=reject live-only steer still withdraws on abortConversationGuarded', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-queued-reject-' })
    const turn = holdNextTurn(kernel, t)
    const conv = await kernel.conversations.createConversation({ title: 'helmx-steer' })
    kernel.ownership.markOwnership(conv.id, 'helmx')
    const submit1 = kernel.conversations
      .submitInputGuarded(conv.id, 'initial automated turn', { origin: 'agent' }, { expectedOwnership: 'helmx' })
      .catch(() => {})
    await turn.started
    await kernel.conversations.submitInputGuarded(
      conv.id,
      'live-only steer',
      { origin: 'agent', whenBusy: 'steer', whenIdle: 'reject' },
      { expectedOwnership: 'helmx' },
    )
    await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) === 1, 5_000)

    await kernel.conversations.abortConversationGuarded(conv.id, { expectedOwnership: 'helmx' })
    await kernel.conversations.waitForIdle(conv.id)
    await submit1
    await waitQueuedEmpty(kernel, conv.id)
    const { mirror } = mirrorOf(kernel, conv.id)
    assert.equal(mirror?.trackedInputs.size ?? 0, 0)
    assert.equal(mirror?.submissionIndex.size ?? 0, 0)
  })

  it('promoteQueuedInput flips followUp -> steer in place and injects at postTools boundary', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-queued-promote-' })
    const hold = await registerHoldTool(kernel, t, 'ext:hold-step', 'hold_step')
    kernel.__faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall('hold_step', {})], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('after steer postTools boundary'),
    ])
    const conv = await kernel.conversations.createConversation({ title: 'promote-test' })
    const otherConv = await kernel.conversations.createConversation({ title: 'other-conv' })

    await kernel.conversations.submitInput(conv.id, 'start multi-step turn')
    await hold.started

    const qFollow = await kernel.conversations.submitInput(conv.id, 'agent progress report', {
      origin: 'agent',
      whenBusy: 'followUp',
      meta: { renderer: 'ext:custom-report', seq: 7 },
    })
    await waitFor(() => findLive(kernel, conv.id)?.queuedInputs?.[0]?.mode === 'followUp', 5_000)

    await assertRejectsCode(
      () => kernel.conversations.promoteQueuedInput(otherConv.id, { submissionId: Number(qFollow.submissionId) }),
      'not_found',
      404,
    )

    assert.deepEqual(
      await kernel.conversations.promoteQueuedInput(conv.id, { submissionId: Number(qFollow.submissionId) }),
      { status: 'promoted' },
    )
    await waitFor(() => findLive(kernel, conv.id)?.queuedInputs?.[0]?.mode === 'steer', 5_000)
    const liveAfter = findLive(kernel, conv.id)!.queuedInputs![0]!
    assert.equal(liveAfter.mode, 'steer')
    assert.equal(liveAfter.origin, 'agent')
    assert.equal(liveAfter.text, 'agent progress report')
    assert.deepEqual(liveAfter.meta, { renderer: 'ext:custom-report', seq: 7 })

    assert.deepEqual(
      await kernel.conversations.promoteQueuedInput(conv.id, { submissionId: Number(qFollow.submissionId) }),
      { status: 'already_steer' },
    )

    hold.release()
    await kernel.conversations.waitForIdle(conv.id)

    const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 30 })
    const agentIdx = detail.entries.findIndex(
      (e) => e.kind === 'helmx.input' && (e.data as { text?: string } | undefined)?.text === 'agent progress report',
    )
    const secondAssistantIdx = detail.entries.findIndex(
      (e) => e.kind === 'pi.assistant' && JSON.stringify(e.model ?? []).includes('after steer postTools boundary'),
    )
    assert.ok(agentIdx >= 0 && secondAssistantIdx > agentIdx)
    const agentData = detail.entries[agentIdx]!.data as Record<string, unknown>
    assert.equal(agentData.origin, 'agent')
    assert.deepEqual(agentData.meta, { renderer: 'ext:custom-report', seq: 7 })

    const res3 = await kernel.conversations.promoteQueuedInput(conv.id, { submissionId: Number(qFollow.submissionId) })
    assert.ok(res3.status === 'already_placed' || res3.status === 'settled')
    assert.equal(typeof res3.entryId, 'number')
  })

  it('deliverAgentReport while busy preserves meta.renderer and meta.report in live and snapshot', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-queued-report-meta-' })
    const hold = await registerHoldTool(kernel, t, 'ext:hold-report-gate', 'hold_report_gate')
    kernel.__faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall('hold_report_gate', {})], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('after steered report'),
    ])
    const conv = await kernel.conversations.createConversation({ title: 'report-meta-queued' })
    await kernel.conversations.submitInput(conv.id, 'run tool')
    await hold.started

    const reportPayload = {
      runId: 'wf_queued_1',
      status: 'completed',
      result: 'all checks passed',
      otherRunningTasks: [],
    }
    const expectedMeta = {
      renderer: 'workflow:background-report',
      backgroundRunId: 'wf_queued_1',
      kind: 'subagent_report',
      report: reportPayload,
    }
    await kernel.conversations.deliverAgentReport(conv.id, '后台子代理任务已结算', {
      whenBusy: 'steer',
      requestId: 'helmx:subagent-report:wf_queued_1',
      meta: expectedMeta,
    })

    await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) >= 1, 5_000)
    const queuedLive = findLive(kernel, conv.id)!.queuedInputs![0]!
    assert.equal(queuedLive.id, 'helmx:subagent-report:wf_queued_1')
    assert.equal(queuedLive.mode, 'steer')
    assert.equal(queuedLive.origin, 'agent')
    assert.deepEqual(queuedLive.meta, expectedMeta)
    assert.deepEqual(findLive(kernel, conv.id)?.queuedInputs?.[0]?.meta, queuedLive.meta)

    hold.release()
    await kernel.conversations.waitForIdle(conv.id)
  })
})
