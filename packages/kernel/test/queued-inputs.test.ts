/**
 * End-to-end tests for `queuedInputs` (steer / followUp pending-input pills).
 *
 * Covers:
 * 1. Pure function layer: `deriveConversationLive` derives `queuedInputs` from `pi.inbox` queued items
 *    (steer sorted first, invalid entries skipped, `origin`/`createdAt`/`attachments` edge cases).
 * 2. Real SDK layer: submitting steer and followUp while conversation runs causes `conversation.live`
 *    events to carry `queuedInputs` (steer before followUp), and removes them once consumed.
 */
import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { Harness } from '@earendil-works/pi-durable'
import { createRegistry } from '@earendil-works/pi-durable'
import type { ConversationLive } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import { ConversationTracker, type TrackerEvents } from '../src/runtime/conversations.js'
import { deriveConversationLive, type InboxItemLike } from '../src/runtime/entries.js'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { HelmxStore, type ConvMeta } from '../src/runtime/store.js'
import { KernelRuntime } from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import { cleanupDir, makeFauxModels, makeTempDir, waitFor } from './helpers.js'
import { createEnvFabric } from '@helmx/envfabric'

/** Returns the live state view for the target conversation from snapshot (`queuedInputs` truth source). */
function findLive(kernel: KernelRuntime, conversationId: number): ConversationLive | undefined {
  return (kernel.events.currentSnapshot().conversationLives ?? []).find(
    (l) => l.conversationId === conversationId,
  )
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

// ---------------------------------------------------------------------------
// 1. Pure function: deriveConversationLive queuedInputs projection
// ---------------------------------------------------------------------------

describe('deriveConversationLive queuedInputs', { timeout: 60_000 }, () => {
  it('places steer ahead of followUp while preserving within-mode order and field mappings', { timeout: 60_000 }, () => {
    const inbox: InboxItemLike[] = [
      { id: 11, mode: 'followUp', entry: { kind: 'helmx.input', data: { id: 'fu-1', text: 'queued follow-up', origin: 'human', createdAt: 200 } } },
      { id: 12, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'st-1', text: 'steer instruction', origin: 'agent', createdAt: 100 } } },
      { id: 13, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'st-2', text: 'second steer', origin: 'trigger', createdAt: 150 } } },
    ]
    const live = deriveConversationLive(7, undefined, 999, inbox)
    assert.deepEqual(live.queuedInputs?.map((q) => q.id), ['st-1', 'st-2', 'fu-1'])
    const [first, second, third] = live.queuedInputs!.map((q) => q)
    assert.ok(first && second && third)
    assert.equal(first!.submissionId, '12')
    assert.equal(first!.mode, 'steer')
    assert.equal(first!.origin, 'agent')
    assert.equal(first!.createdAt, 100)
    assert.equal(second!.origin, 'trigger')
    assert.equal(third!.mode, 'followUp')
    assert.equal(third!.createdAt, 200)
  })

  it('skips invalid items: write mode, non-helmx.input, or missing id/text produce no queuedInput', { timeout: 60_000 }, () => {
    const inbox: InboxItemLike[] = [
      { id: 1, mode: 'write', entry: { kind: 'helmx.note', data: { id: 'w', text: 'write' } } },
      { id: 2, mode: 'steer', entry: { kind: 'pi.user', data: { id: 'x', text: 'non-helmx.input' } } },
      { id: 3, mode: 'followUp', entry: { kind: 'helmx.input', data: { text: 'missing id' } } },
      { id: 4, mode: 'followUp', entry: { kind: 'helmx.input', data: { id: 'no-text' } } },
      { id: 5, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'ok-1', text: 'valid item' } } },
    ]
    const live = deriveConversationLive(1, undefined, 50, inbox)
    assert.deepEqual(live.queuedInputs?.map((q) => q.id), ['ok-1'])
    // Invalid origin falls back to human; invalid createdAt falls back to updatedAt.
    const q = live.queuedInputs![0]!
    assert.equal(q.origin, 'human')
    assert.equal(q.createdAt, 50)
  })

  it('keeps non-empty attachments, omits empty attachments, and omits queuedInputs when empty', { timeout: 60_000 }, () => {
    const withAttachments = deriveConversationLive(1, undefined, 10, [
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
    assert.equal(withAttachments.queuedInputs?.[0]?.attachments?.length, 1)
    const emptyAttachments = deriveConversationLive(1, undefined, 10, [
      { id: 9, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'q-2', text: 'empty attachment', attachments: [] } } },
    ])
    assert.equal(emptyAttachments.queuedInputs?.[0]?.attachments, undefined)
    const none = deriveConversationLive(1, undefined, 10, [])
    assert.equal(none.queuedInputs, undefined)
  })

  it('preserves plain-object meta on queued inputs and drops non-plain meta shapes', { timeout: 60_000 }, () => {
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
          data: {
            id: 'q-meta-arr',
            text: 'bad meta array',
            origin: 'agent',
            createdAt: 101,
            meta: ['not', 'plain'],
          },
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

// ---------------------------------------------------------------------------
// 2. Real SDK: queuing and consuming steer / followUp during a live run
// ---------------------------------------------------------------------------

describe('ConversationTracker queuedInputs real-time events', { timeout: 60_000 }, () => {
  let root = ''

  before(async () => {
    root = await makeTempDir('helmx-queued-')
  }, { timeout: 60_000 })

  after(async () => {
    await cleanupDir(root)
  }, { timeout: 60_000 })

  type FauxHandle = ReturnType<typeof makeFauxModels>['faux']
  async function openTracker(): Promise<{
    tracker: ConversationTracker
    harness: Harness
    store: HelmxStore
    lives: ConversationLive[]
    faux: FauxHandle
    close: () => Promise<void>
  }> {
    const dir = join(root, `t-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    const database = await openHelmxDatabase(dir)
    const store = new HelmxStore(database)
    await store.load()
    const { models, faux } = makeFauxModels()
    const registry = createRegistry()
    const harness = await Harness.open(
      database.storage,
      { models: () => models, registry, settings: { followUpMode: 'all', steeringMode: 'all' } },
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
    return {
      tracker,
      harness,
      store,
      lives,
      faux,
      close: async () => {
        // Stop observers first (canceling live stream timers) before closing SDK and database to avoid timer leaks.
        for (const id of [...trackedIds]) tracker.stopObserving(id)
        await harness.close(BACKGROUND_CONTEXT)
        const err = await store.close()
        await database.close()
        if (err !== undefined) throw new HelmxError('store_flush_failed', String(err), 500)
      },
    }
  }
  const trackedIds = new Set<number>()

  it('queued steer and followUp while running appear in live (steer first) and disappear once consumed', { timeout: 60_000 }, async () => {
    const { tracker, harness, store, lives, faux, close } = await openTracker()
    try {
      const conv = await harness.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
        BACKGROUND_CONTEXT,
      )
      const id = conv.id as number
      trackedIds.add(id)
      // Tracker relies on store meta for summaries (emitRunSummary/summaryOf):
      // upsert conversation metadata before observe so getConv does not miss and skip summaries.
      store.upsertConv(convMeta(id))
      await tracker.observe(id)

      // Turn 1 runs while queued inputs are submitted (ensures the run stays active during submissions).
      faux.setResponses([fauxAssistantMessage('first turn answer')])
      await conv.submit(
        {
          type: 'input',
          content: 'first turn question',
          entry: { kind: 'helmx.input', data: { id: 'base-1', text: 'first turn question', origin: 'human', createdAt: 1 } },
          requestId: 'base-1',
        },
        BACKGROUND_CONTEXT,
      )

      // Wait for run start (initial live frame arrives; observe notification arrives async via microtask/timer).
      await waitFor(() => lives.length >= 1 || tracker.hasLiveWork(id), 5_000)

      // Submit followUp first and steer second while active (steer still sorts ahead).
      await conv.submit(
        {
          type: 'input',
          content: 'queued follow-up input',
          whenBusy: 'followUp',
          entry: { kind: 'helmx.input', data: { id: 'q-fu', text: 'queued follow-up input', origin: 'human', createdAt: 2 } },
          requestId: 'q-fu',
        },
        BACKGROUND_CONTEXT,
      )
      await conv.submit(
        {
          type: 'input',
          content: 'steer supplement input',
          whenBusy: 'steer',
          entry: { kind: 'helmx.input', data: { id: 'q-st', text: 'steer supplement input', origin: 'human', createdAt: 3 } },
          requestId: 'q-st',
        },
        BACKGROUND_CONTEXT,
      )

      // queuedInputs arrive with steer first and followUp second (covers 0ms inbox coalesced refresh).
      await waitFor(() => lives.some((l) => (l.queuedInputs?.length ?? 0) >= 2), 5_000)
      const queuedFrame = lives.findLast((l) => (l.queuedInputs?.length ?? 0) >= 2)!
      assert.deepEqual(queuedFrame.queuedInputs!.map((q) => q.id), ['q-st', 'q-fu'])
      assert.deepEqual(queuedFrame.queuedInputs!.map((q) => q.mode), ['steer', 'followUp'])

      // After turn 1 finishes and followUp drains: new run writes helmx.input entry and removes both items from queuedInputs.
      faux.appendResponses([fauxAssistantMessage('second turn answer')])
      await conv.waitForIdle(BACKGROUND_CONTEXT)
      await waitFor(
        () => {
          const tail = lives[lives.length - 1]
          return tail === undefined || (tail.queuedInputs ?? []).every((q) => q.id !== 'q-st' && q.id !== 'q-fu')
        },
        5_000,
      )
      const tail = lives[lives.length - 1]!
      assert.equal((tail.queuedInputs ?? []).some((q) => q.id === 'q-st'), false, 'steer must be removed from queuedInputs once consumed')
      assert.equal((tail.queuedInputs ?? []).some((q) => q.id === 'q-fu'), false, 'followUp must be removed from queuedInputs once consumed')
    } finally {
      await close()
    }
  })
})

// ---------------------------------------------------------------------------
// 3. Real KernelRuntime: SSE snapshot recovery of queuedInputs (faux Promise gate)
// ---------------------------------------------------------------------------

describe('KernelRuntime snapshot conversationLives', { timeout: 60_000 }, () => {
  let root = ''

  before(async () => {
    root = await makeTempDir('helmx-queued-snap-')
  }, { timeout: 60_000 })

  after(async () => {
    await cleanupDir(root)
  }, { timeout: 60_000 })

  it('queues followUp/steer mid-run so reconnect snapshots preserve queuedInputs without waiting for tokens', { timeout: 60_000 }, async () => {
    const dir = join(root, 'snap1')
    const { models, faux } = makeFauxModels()
    let entered!: () => void
    let answer!: (message: ReturnType<typeof fauxAssistantMessage>) => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const held = new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => { answer = resolve })
    faux.setResponses([async () => { entered(); return held }])
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
    })
    try {
      const conv = await kernel.conversations.createConversation({ title: 'snapshot restore' })
      const submit1 = kernel.conversations.submitInput(conv.id, 'first turn question')
      await started
      // Run is in-flight (model request paused on gate): enqueue both steer and followUp.
      await Promise.all([
        kernel.conversations.submitInput(conv.id, 'queued follow-up input', { whenBusy: 'followUp' }),
        kernel.conversations.submitInput(conv.id, 'steer supplement input', { whenBusy: 'steer' }),
      ])
      // Once persisted, snapshot immediately exposes queued facts so reconnecting clients restore pills without waiting for new tokens.
      await waitFor(() => {
        const snap = kernel.events.currentSnapshot()
        const live = (snap.conversationLives ?? []).find((l) => l.conversationId === conv.id)
        return live !== undefined && (live.queuedInputs?.length ?? 0) >= 2
      }, 5_000)
      const snap = kernel.events.currentSnapshot()
      const live = (snap.conversationLives ?? []).find((l) => l.conversationId === conv.id)
      assert.ok(live, 'snapshot must include live view for the conversation')
      // requestId is randomly generated by kernel, so assert queued inputs by text + mode.
      const queued = live!.queuedInputs!
      assert.equal(queued.length, 2)
      const byText = new Map(queued.map((q) => [q.text, q]))
      assert.equal(byText.get('steer supplement input')?.mode, 'steer')
      assert.equal(byText.get('queued follow-up input')?.mode, 'followUp')
      for (const q of queued) {
        assert.equal(typeof q.id === 'string' && q.id !== '', true, 'queued id must be non-empty')
        assert.equal(typeof q.submissionId === 'string' && q.submissionId !== '', true, 'queued submissionId must be non-empty')
        assert.equal(q.origin, 'human')
      }
      // Release gate: run completes, followUp drains, and queued list empties.
      answer(fauxAssistantMessage('first turn answer'))
      await submit1
      faux.appendResponses([fauxAssistantMessage('second turn answer')])
      await kernel.conversations.waitForIdle(conv.id)
      await waitFor(() => {
        const tail = (kernel.events.currentSnapshot().conversationLives ?? []).find((l) => l.conversationId === conv.id)
        return tail === undefined || (tail.queuedInputs?.length ?? 0) === 0
      }, 5_000)
    } finally {
      await kernel.close()
    }
  })

  it('omitted whenBusy defaults to steer while busy; explicit followUp queues and reject returns 409 conversation_busy', { timeout: 60_000 }, async () => {
    const dir = join(root, 'default-steer')
    const { models, faux } = makeFauxModels()
    let entered!: () => void
    let answer!: (message: ReturnType<typeof fauxAssistantMessage>) => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const held = new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => { answer = resolve })
    faux.setResponses([async () => { entered(); return held }])
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
    })
    try {
      const conv = await kernel.conversations.createConversation({ title: 'default steer' })
      const submit1 = kernel.conversations.submitInput(conv.id, 'first turn question')
      await started
      // Run in-flight (model paused on gate): submit without whenBusy — assert directly via pi.inbox live state (not final answer guess).
      await kernel.conversations.submitInput(conv.id, 'omitted whenBusy supplement')
      await waitFor(() => {
        const live = findLive(kernel, conv.id)
        return live !== undefined && (live.queuedInputs?.length ?? 0) >= 1
      }, 5_000)
      const omitQueued = findLive(kernel, conv.id)!.queuedInputs!
      assert.equal(omitQueued.length, 1)
      assert.equal(omitQueued[0]!.mode, 'steer', 'omitted whenBusy must queue as default steer')
      assert.equal(omitQueued[0]!.text, 'omitted whenBusy supplement')
      // Explicit followUp still queues (default policy change must not disable explicit modes).
      await kernel.conversations.submitInput(conv.id, 'explicit queued follow-up', { whenBusy: 'followUp' })
      await waitFor(() => {
        const live = findLive(kernel, conv.id)
        return live !== undefined && (live.queuedInputs?.length ?? 0) >= 2
      }, 5_000)
      const twoQueued = findLive(kernel, conv.id)!.queuedInputs!
      const byText = new Map(twoQueued.map((q) => [q.text, q]))
      assert.equal(byText.get('omitted whenBusy supplement')?.mode, 'steer')
      assert.equal(byText.get('explicit queued follow-up')?.mode, 'followUp')
      // Explicit reject fails 409 instead of silently queuing.
      await assert.rejects(
        () => kernel.conversations.submitInput(conv.id, 'input to be rejected', { whenBusy: 'reject' }),
        (err: unknown) => {
          const helmxErr = err as { name?: string; code?: string; status?: number }
          return helmxErr?.name === 'HelmxError' && helmxErr?.code === 'conversation_busy' && helmxErr?.status === 409
        },
      )
      // Release gate: run completes and queued items drain.
      answer(fauxAssistantMessage('first turn answer'))
      faux.appendResponses([fauxAssistantMessage('follow-up answer')])
      await submit1
      await kernel.conversations.waitForIdle(conv.id)
      await waitFor(() => {
        const live = findLive(kernel, conv.id)
        return live === undefined || (live.queuedInputs?.length ?? 0) === 0
      }, 5_000)
      // Persisted helmx.input entry carries effective whenBusy ('steer' when omitted).
      const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
      const stored = detail.entries
        .filter((e) => e.kind === 'helmx.input')
        .map((e) => (e.data ?? {}) as { text?: string; whenBusy?: string })
        .find((d) => d.text === 'omitted whenBusy supplement')
      assert.equal(stored?.whenBusy, 'steer', 'persisted helmx.input entry must record effective default steer')
    } finally {
      await kernel.close()
    }
  })

  it('idle conversations omit empty live states from snapshot conversationLives', { timeout: 60_000 }, async () => {
    const dir = join(root, 'snap2')
    const { models, faux } = makeFauxModels()
    faux.setResponses([fauxAssistantMessage('single turn')])
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
    })
    try {
      const conv = await kernel.conversations.createConversation({ title: 'idle' })
      await kernel.conversations.submitInput(conv.id, 'question')
      await kernel.conversations.waitForIdle(conv.id)
      const snap = kernel.events.currentSnapshot()
      assert.equal(
        (snap.conversationLives ?? []).some((l) => l.conversationId === conv.id),
        false,
        'idle conversation must not appear in snapshot conversationLives',
      )
    } finally {
      await kernel.close()
    }
  })
})

// ---------------------------------------------------------------------------
// 4. onAbort: 'keep' preservation across abortConversation
// ---------------------------------------------------------------------------

describe('onAbort: keep preservation across abortConversation', { timeout: 60_000 }, () => {
  let root = ''

  before(async () => {
    root = await makeTempDir('helmx-queued-keep-')
  }, { timeout: 60_000 })

  after(async () => {
    await cleanupDir(root)
  }, { timeout: 60_000 })

  it('human, deliverAgentReport, and trigger queued inputs survive abortConversation and drain on continueConversation or next submit', { timeout: 60_000 }, async () => {
    const dir = join(root, 'keep-all')
    const { models, faux } = makeFauxModels()
    let entered!: () => void
    let release = () => {}
    const started = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    faux.setResponses([
      async (_ctx, opts) => {
        entered()
        opts?.signal?.addEventListener('abort', () => release(), { once: true })
        if (!opts?.signal?.aborted) await gate
        return fauxAssistantMessage('unused aborted reply')
      },
    ])
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
    })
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
    try {
      const conv = await kernel.conversations.createConversation({ title: 'keep-on-abort' })
      const submit1 = kernel.conversations.submitInput(conv.id, 'first turn question').catch(() => {})
      await started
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
      await kernel.conversations.submitInput(conv.id, 'trigger followup kept', { origin: 'trigger', whenBusy: 'followUp' })

      await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) === 3, 5_000)

      await kernel.conversations.abortConversation(conv.id)
      await kernel.conversations.waitForIdle(conv.id)
      await submit1

      const convAfterAbort = kernel.conversations.getConversation(conv.id)
      assert.equal(convAfterAbort.status, 'idle')

      const abortedSettle = settledEvents.find((e) => e.conversationId === conv.id && e.outcome === 'aborted')
      assert.ok(abortedSettle, 'aborted turn must emit turn.settled')
      assert.deepEqual(abortedSettle!.texts, ['first turn question'], 'aborted turn_settled must NOT include kept queued inputs')

      const kept = findLive(kernel, conv.id)?.queuedInputs ?? []
      assert.equal(kept.length, 3, 'all 3 queued inputs must remain in live.queuedInputs after abort')
      assert.deepEqual(
        kept.map((q) => [q.origin, q.text]),
        [
          ['human', 'human steer kept'],
          ['agent', 'subagent report kept'],
          ['trigger', 'trigger followup kept'],
        ],
      )

      const activity = kernel.activitySnapshot()
      assert.deepEqual(activity, {
        activeConversations: 0,
        activeCompactions: 0,
        queuedConversations: 0,
        settlingConversations: 0,
      })
      const tracker = (kernel as unknown as { tracker: ConversationTracker }).tracker
      assert.equal(tracker.isConversationBusy(conv.id), false)
      assert.equal(tracker.hasRunnableWork(conv.id), false)
      const mirror = tracker.core.mirrors.get(conv.id)
      assert.equal(mirror?.trackedInputs.size, 3)
      assert.equal(mirror?.submissionIndex.size, 3)

      // Draining via continueConversation commits all 3 kept inputs in order and cleans tracking.
      faux.setResponses([fauxAssistantMessage('continued answer')])
      await kernel.conversations.continueConversation(conv.id)
      await kernel.conversations.waitForIdle(conv.id)
      await waitFor(() => {
        const live = findLive(kernel, conv.id)
        return live === undefined || (live.queuedInputs?.length ?? 0) === 0
      }, 5_000)

      const detail1 = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
      const inputs1 = detail1.entries
        .filter((e) => e.kind === 'helmx.input')
        .map((e) => e.data as { text?: string; origin?: string })
      assert.deepEqual(
        inputs1.map((d) => [d.origin, d.text]),
        [
          ['human', 'first turn question'],
          ['human', 'human steer kept'],
          ['agent', 'subagent report kept'],
          ['trigger', 'trigger followup kept'],
        ],
      )
      assert.equal(
        mirror?.trackedInputs.size ?? 0,
        0,
        `expected trackedInputs empty, got: ${JSON.stringify([...(mirror?.trackedInputs.entries() ?? [])])}, index: ${JSON.stringify([...(mirror?.submissionIndex.entries() ?? [])])}`,
      )
      assert.equal(mirror?.submissionIndex.size ?? 0, 0)

      // Also verify submitting a new input while a kept item is dormant drains the kept item alongside it.
      let entered2!: () => void
      let release2 = () => {}
      const started2 = new Promise<void>((resolve) => { entered2 = resolve })
      const gate2 = new Promise<void>((resolve) => { release2 = resolve })
      faux.setResponses([
        async (_ctx, opts) => {
          entered2()
          opts?.signal?.addEventListener('abort', () => release2(), { once: true })
          if (!opts?.signal?.aborted) await gate2
          return fauxAssistantMessage('unused')
        },
      ])
      const submit2 = kernel.conversations.submitInput(conv.id, 'turn before second abort').catch(() => {})
      await started2
      await kernel.conversations.submitInput(conv.id, 'kept before new submit', { origin: 'human', whenBusy: 'followUp' })
      await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) === 1, 5_000)
      await kernel.conversations.abortConversation(conv.id)
      await kernel.conversations.waitForIdle(conv.id)
      await submit2

      faux.setResponses([fauxAssistantMessage('drained with new submit')])
      await kernel.conversations.submitInput(conv.id, 'fresh message after abort')
      await kernel.conversations.waitForIdle(conv.id)
      await waitFor(() => {
        const live = findLive(kernel, conv.id)
        return live === undefined || (live.queuedInputs?.length ?? 0) === 0
      }, 5_000)
      const detail2 = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
      const texts2 = detail2.entries
        .filter((e) => e.kind === 'helmx.input')
        .map((e) => (e.data as { text?: string }).text)
      assert.ok(texts2.includes('kept before new submit'))
      assert.ok(texts2.includes('fresh message after abort'))
      assert.equal(
        mirror?.trackedInputs.size ?? 0,
        0,
        `expected trackedInputs empty, got: ${JSON.stringify([...(mirror?.trackedInputs.entries() ?? [])])}, index: ${JSON.stringify([...(mirror?.submissionIndex.entries() ?? [])])}`,
      )
      assert.equal(mirror?.submissionIndex.size ?? 0, 0)
    } finally {
      unsub()
      release()
      await kernel.close()
    }
  })

  it('explicit withdrawQueuedInput discards kept items one by one while idle after abort', { timeout: 60_000 }, async () => {
    const dir = join(root, 'discard-kept')
    const { models, faux } = makeFauxModels()
    let entered!: () => void
    let release = () => {}
    const started = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    faux.setResponses([
      async (_ctx, opts) => {
        entered()
        opts?.signal?.addEventListener('abort', () => release(), { once: true })
        if (!opts?.signal?.aborted) await gate
        return fauxAssistantMessage('unused')
      },
    ])
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
    })
    try {
      const conv = await kernel.conversations.createConversation({ title: 'discard-kept' })
      const submit1 = kernel.conversations.submitInput(conv.id, 'initial turn').catch(() => {})
      await started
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

      const tracker = (kernel as unknown as { tracker: ConversationTracker }).tracker
      const mirror = tracker.core.mirrors.get(conv.id)
      assert.equal(mirror?.trackedInputs.size, 1)
      assert.equal(mirror?.submissionIndex.size, 1)

      const w2 = await kernel.conversations.withdrawQueuedInput(conv.id, { submissionId: Number(q2.submissionId) })
      assert.equal(w2.status, 'withdrawn')
      await waitFor(() => {
        const live = findLive(kernel, conv.id)
        return live === undefined || (live.queuedInputs?.length ?? 0) === 0
      }, 5_000)
      assert.equal(
        mirror?.trackedInputs.size ?? 0,
        0,
        `expected trackedInputs empty, got: ${JSON.stringify([...(mirror?.trackedInputs.entries() ?? [])])}, index: ${JSON.stringify([...(mirror?.submissionIndex.entries() ?? [])])}`,
      )
      assert.equal(mirror?.submissionIndex.size ?? 0, 0)
    } finally {
      release()
      await kernel.close()
    }
  })

  it('whenIdle=reject live-only steer still withdraws on abortConversationGuarded', { timeout: 60_000 }, async () => {
    const dir = join(root, 'when-idle-reject')
    const { models, faux } = makeFauxModels()
    let entered!: () => void
    let release = () => {}
    const started = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    faux.setResponses([
      async (_ctx, opts) => {
        entered()
        opts?.signal?.addEventListener('abort', () => release(), { once: true })
        if (!opts?.signal?.aborted) await gate
        return fauxAssistantMessage('unused')
      },
    ])
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
    })
    try {
      const conv = await kernel.conversations.createConversation({ title: 'helmx-steer' })
      kernel.ownership.markOwnership(conv.id, 'helmx')
      const submit1 = kernel.conversations.submitInputGuarded(
        conv.id,
        'initial automated turn',
        { origin: 'agent' },
        { expectedOwnership: 'helmx' },
      ).catch(() => {})
      await started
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
      await waitFor(() => {
        const live = findLive(kernel, conv.id)
        return live === undefined || (live.queuedInputs?.length ?? 0) === 0
      }, 5_000)
      const tracker = (kernel as unknown as { tracker: ConversationTracker }).tracker
      const mirror = tracker.core.mirrors.get(conv.id)
      assert.equal(
        mirror?.trackedInputs.size ?? 0,
        0,
        `expected trackedInputs empty, got: ${JSON.stringify([...(mirror?.trackedInputs.entries() ?? [])])}, index: ${JSON.stringify([...(mirror?.submissionIndex.entries() ?? [])])}`,
      )
      assert.equal(mirror?.submissionIndex.size ?? 0, 0)
    } finally {
      release()
      await kernel.close()
    }
  })

  it('promoteQueuedInput flips followUp -> steer in place, injects at postTools boundary, and reports already_steer / settled', { timeout: 60_000 }, async () => {
    const dir = join(root, 'promote-queued')
    const { models, faux } = makeFauxModels()
    let releaseStep1!: () => void
    let enteredStep1!: () => void
    const step1Started = new Promise<void>((resolve) => { enteredStep1 = resolve })
    const step1Gate = new Promise<void>((resolve) => { releaseStep1 = resolve })

    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
    })
    try {
      await kernel.plugins.register({
        id: 'ext:hold-step',
        definePlugin(ctx) {
          ctx.tool({
            name: 'hold_step',
            description: 'waits until gate opens',
            inputSchema: { type: 'object', additionalProperties: false },
            execute: async () => {
              enteredStep1()
              await step1Gate
              return 'step-ok'
            },
          })
        },
      })
      kernel.refreshPluginTools()

      faux.setResponses([
        () => fauxAssistantMessage([fauxToolCall('hold_step', {})], { stopReason: 'toolUse' }),
        () => fauxAssistantMessage('after steer postTools boundary'),
      ])

      const conv = await kernel.conversations.createConversation({ title: 'promote-test' })
      const otherConv = await kernel.conversations.createConversation({ title: 'other-conv' })

      await kernel.conversations.submitInput(conv.id, 'start multi-step turn')
      await step1Started

      const qFollow = await kernel.conversations.submitInput(conv.id, 'agent progress report', {
        origin: 'agent',
        whenBusy: 'followUp',
        meta: { renderer: 'ext:custom-report', seq: 7 },
      })
      await waitFor(() => findLive(kernel, conv.id)?.queuedInputs?.[0]?.mode === 'followUp', 5_000)

      // Wrong conversation rejects 404.
      await assert.rejects(
        () => kernel.conversations.promoteQueuedInput(otherConv.id, { submissionId: Number(qFollow.submissionId) }),
        (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
      )

      // Promote followUp -> steer in-place without changing text/origin/meta.
      const res1 = await kernel.conversations.promoteQueuedInput(conv.id, { submissionId: Number(qFollow.submissionId) })
      assert.deepEqual(res1, { status: 'promoted' })
      await waitFor(() => findLive(kernel, conv.id)?.queuedInputs?.[0]?.mode === 'steer', 5_000)

      const liveAfter = findLive(kernel, conv.id)!.queuedInputs![0]!
      assert.equal(liveAfter.mode, 'steer')
      assert.equal(liveAfter.origin, 'agent')
      assert.equal(liveAfter.text, 'agent progress report')
      assert.deepEqual(liveAfter.meta, { renderer: 'ext:custom-report', seq: 7 })

      // Idempotent repeat promote reports already_steer.
      const res2 = await kernel.conversations.promoteQueuedInput(conv.id, { submissionId: Number(qFollow.submissionId) })
      assert.deepEqual(res2, { status: 'already_steer' })

      // Release tool -> postTools boundary immediately injects promoted steer entry BEFORE the final assistant reply.
      releaseStep1()
      await kernel.conversations.waitForIdle(conv.id)

      const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 30 })
      const agentIdx = detail.entries.findIndex(
        (e) => e.kind === 'helmx.input' && (e.data as { text?: string } | undefined)?.text === 'agent progress report',
      )
      const secondAssistantIdx = detail.entries.findIndex(
        (e) =>
          e.kind === 'pi.assistant' &&
          JSON.stringify(e.model ?? []).includes('after steer postTools boundary'),
      )
      assert.ok(agentIdx >= 0 && secondAssistantIdx > agentIdx, 'promoted item must be placed at postTools boundary before assistant reply')
      const agentData = detail.entries[agentIdx]!.data as Record<string, unknown>
      assert.equal(agentData.origin, 'agent')
      assert.deepEqual(agentData.meta, { renderer: 'ext:custom-report', seq: 7 })

      // Promoting after placement/settlement honestly returns already_placed / settled with entryId.
      const res3 = await kernel.conversations.promoteQueuedInput(conv.id, { submissionId: Number(qFollow.submissionId) })
      assert.ok(res3.status === 'already_placed' || res3.status === 'settled')
      assert.equal(typeof res3.entryId, 'number')
    } finally {
      releaseStep1()
      await kernel.close()
    }
  })

  it('deliverAgentReport while busy preserves meta.renderer and meta.report in live.queuedInputs and reconnect snapshot', { timeout: 60_000 }, async () => {
    const dir = await makeTempDir('helmx-queued-report-meta-')
    const { models, faux } = makeFauxModels()
    let releaseTurn1!: () => void
    const turn1Started = new Promise<void>((resolve) => {
      releaseTurn1 = resolve
    })
    let releaseStep1!: () => void
    const step1Gate = new Promise<void>((resolve) => {
      releaseStep1 = resolve
    })

    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
    })
    try {
      await kernel.plugins.register({
        id: 'ext:hold-report-gate',
        definePlugin(ctx) {
          ctx.tool({
            name: 'hold_report_gate',
            description: 'Hold turn 1 open',
            inputSchema: { type: 'object', additionalProperties: false },
            execute: async () => {
              releaseTurn1()
              await step1Gate
              return 'step1 done'
            },
          })
        },
      })
      kernel.refreshPluginTools()

      faux.setResponses([
        () => fauxAssistantMessage([fauxToolCall('hold_report_gate', {})], { stopReason: 'toolUse' }),
        () => fauxAssistantMessage('after steered report'),
      ])
      const conv = await kernel.conversations.createConversation({ title: 'report-meta-queued' })
      await kernel.conversations.submitInput(conv.id, 'run tool')
      await turn1Started

      const reportPayload = { runId: 'wf_queued_1', status: 'completed', result: 'all checks passed', otherRunningTasks: [] }
      await kernel.conversations.deliverAgentReport(conv.id, '后台子代理任务已结算', {
        whenBusy: 'steer',
        requestId: 'helmx:subagent-report:wf_queued_1',
        meta: {
          renderer: 'workflow:background-report',
          backgroundRunId: 'wf_queued_1',
          kind: 'subagent_report',
          report: reportPayload,
        },
      })

      await waitFor(() => (findLive(kernel, conv.id)?.queuedInputs?.length ?? 0) >= 1, 5_000)
      const queuedLive = findLive(kernel, conv.id)!.queuedInputs![0]!
      assert.equal(queuedLive.id, 'helmx:subagent-report:wf_queued_1')
      assert.equal(queuedLive.mode, 'steer')
      assert.equal(queuedLive.origin, 'agent')
      assert.deepEqual(queuedLive.meta, {
        renderer: 'workflow:background-report',
        backgroundRunId: 'wf_queued_1',
        kind: 'subagent_report',
        report: reportPayload,
      })

      // Snapshot also carries queuedInputs[].meta for SSE reconnects.
      const snap = kernel.events.currentSnapshot()
      const snapLive = snap.conversationLives?.find((l) => l.conversationId === conv.id)
      assert.deepEqual(snapLive?.queuedInputs?.[0]?.meta, queuedLive.meta)

      releaseStep1()
      await kernel.conversations.waitForIdle(conv.id)
    } finally {
      releaseTurn1()
      releaseStep1()
      await kernel.close()
      await cleanupDir(dir)
    }
  })
})
