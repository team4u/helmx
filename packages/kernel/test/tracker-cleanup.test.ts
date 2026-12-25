/**
 * ConversationTracker input tracking uniqueness, settlement precision, restart recovery,
 * instant-settle SDK ordering lock, settledRuns capacity eviction (64), and stopObserving cleanup.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { ConversationInput, TurnSettledPayload } from '@helmx/protocol'
import type { KernelRuntime } from '../src/runtime/index.js'
import { ConversationTracker } from '../src/runtime/conversations.js'
import { fauxToolMsg, deferred, sleep, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { collectSettled, holdNextTurn, openTrackerHarness } from './helpers/conv-fixture.js'
import { submitAndWait, openTestRuntime } from './helpers/runtime-fixture.js'

function trackerOf(kernel: KernelRuntime) {
  const t = (kernel as unknown as { tracker: ConversationTracker }).tracker
  return {
    mirrors: t.core.mirrors,
    settledRuns: t.settlement.settledRuns,
    events: t.core.events,
    emitSettled: (id: number, outcome: 'completed' | 'aborted' | 'failed', inputs: ConversationInput[], error?: string) =>
      t.settlement.emitSettled(id, outcome, inputs, error),
    stopObserving: (id: number) => t.stopObserving(id),
    noteSettledRun: (cid: number, runKey: string) => t.settlement.noteSettledRun(cid, runKey),
  }
}

const openNoResume = (t: CleanupRegistrar, prefix = 'helmx-tracker-') => openTestRuntime(t, { prefix, autoResume: false })

const openRawHarness = (dir: string, settled: TurnSettledPayload[] = []) =>
  openTrackerHarness(dir, { autoResume: false, settings: { followUpMode: 'all' } }, {
    onTurnSettled: (p) => { settled.push(p) },
  })

describe('input uniqueness and no resurrection of history', () => {
  it('abort after completed turns includes only current run input; history never resurrects', async (t) => {
    const k = await openNoResume(t, 'helmx-tracker-abort-')
    const settled = await collectSettled(k)
    k.__faux.setResponses([fauxAssistantMessage('r1'), fauxAssistantMessage('r2'), fauxAssistantMessage('r3')])
    await submitAndWait(k.conversations, 1, 'round 1 task', { origin: 'trigger' })
    await submitAndWait(k.conversations, 1, 'round 2 task', { origin: 'human' })
    await submitAndWait(k.conversations, 1, 'round 3 task', { origin: 'human' })

    assert.equal(settled.length, 3)
    assert.ok(settled[0]!.outcome === 'completed' && settled[0]!.inputs.length === 1 && settled[0]!.inputs[0]!.origin === 'trigger')
    assert.ok(settled[1]!.inputs.length === 1 && settled[1]!.inputs[0]!.origin === 'human')
    assert.equal(trackerOf(k).mirrors.get(1)?.trackedInputs.size ?? 0, 0)
    await sleep(30)
    assert.equal(trackerOf(k).mirrors.get(1)?.trackedInputs.size ?? 0, 0)

    const turn = holdNextTurn(k, t)
    void k.conversations.submitInput(1, 'current question to abort', { origin: 'human' }).catch(() => {})
    await turn.started
    await waitFor(() => k.conversations.getConversation(1).status === 'working')
    await k.conversations.abortConversation(1)
    await k.conversations.waitForIdle(1).catch(() => {})

    assert.equal(settled.length, 4)
    const aborted = settled[3]!
    assert.ok(aborted.outcome === 'aborted' && aborted.inputs.length === 1 && aborted.inputs[0]!.text === 'current question to abort' && aborted.inputs[0]!.origin === 'human')
  })

  it('followUp queued while busy: every input settles exactly once, never duplicated or dropped', async (t) => {
    const k = await openNoResume(t, 'helmx-tracker-fu-')
    const settled = await collectSettled(k)
    const firstInFlight = deferred<void>()
    const releaseFirst = deferred<void>()
    t.onTestFinished(() => releaseFirst.resolve())
    k.__faux.setResponses([
      async () => { firstInFlight.resolve(); await releaseFirst.promise; return fauxToolMsg('bash', { command: 'true' }) },
      fauxAssistantMessage('tool round answer'),
      fauxAssistantMessage('queued input answer'),
    ])
    await k.conversations.submitInput(1, 'first input', { origin: 'human' })
    await firstInFlight.promise
    await k.conversations.submitInput(1, 'queued second', { origin: 'agent', whenBusy: 'followUp' })
    releaseFirst.resolve()
    await k.conversations.waitForIdle(1)

    const texts = settled.flatMap((s) => s.inputs).map((i) => i.text)
    assert.ok(texts.length === 2 && texts.filter((x) => x === 'first input').length === 1 && texts.filter((x) => x === 'queued second').length === 1)
  })
})

describe('duplicate requestId, restart recovery, and instant-settle SDK ordering', () => {
  it('trackedInputs keys stay requestId strings with unique ids; restart mid-run reconciles origin/meta & submissionIndex', async (t) => {
    const k = await openNoResume(t, 'helmx-tracker-dup-')
    k.__faux.setResponses([fauxAssistantMessage('a1'), fauxAssistantMessage('a2')])
    for (const text of ['a', 'second']) {
      await submitAndWait(k.conversations, 1, text)
    }
    const map = trackerOf(k).mirrors.get(1)?.trackedInputs
    for (const key of map?.keys() ?? []) assert.equal(typeof key, 'string')
    const ids = [...(map?.values() ?? [])].map((x) => x.id)
    assert.equal(new Set(ids).size, ids.length)

    // Mid-run crash recovery via raw Harness.
    const dir = useTempDir(t, 'helmx-tracker-restart-')
    let cid = 0
    {
      const p1 = await openRawHarness(dir)
      p1.harness.resume()
      const { conv } = await p1.createConv({ cwd: dir })
      cid = conv.id as number
      await p1.tracker.observe(cid)
      const entered = deferred<void>()
      p1.faux.setResponses([async () => { entered.resolve(); await sleep(150); return fauxAssistantMessage('post-restart') }])
      await conv.submit(
        {
          type: 'input',
          content: 'in-flight question before restart',
          entry: { kind: 'helmx.input', data: { id: 'restart-1', text: 'in-flight question before restart', origin: 'agent', createdAt: 5, meta: { from: 'test', seq: 7 } } },
          requestId: 'restart-1',
        },
        BACKGROUND_CONTEXT,
      )
      await entered.promise
      await p1.database.close()
    }
    {
      const settled: TurnSettledPayload[] = []
      const p2 = await openRawHarness(dir, settled)
      p2.harness.resume()
      try {
        const conv = await p2.harness.conversation(cid as never, BACKGROUND_CONTEXT)
        assert.ok(conv)
        const { tracker } = p2
        await tracker.observe(cid)

        const mirror = tracker.core.mirrors.get(cid)
        assert.ok(mirror && mirror.trackedInputs.size >= 1 && mirror.submissionIndex.size >= 1)
        const tracked = [...mirror.trackedInputs.values()][0]!
        assert.ok(tracked.text === 'in-flight question before restart' && tracked.origin === 'agent')
        assert.deepEqual(tracked.meta, { from: 'test', seq: 7 })

        p2.faux.setResponses([fauxAssistantMessage('post-recovery answer')])
        await conv.waitForIdle(BACKGROUND_CONTEXT).catch(() => {})
        await tracker.waitTurnSettled(cid)
        await waitFor(() => settled.some((s) => s.conversation.id === cid))
        const payload = settled.find((s) => s.conversation.id === cid)!
        assert.ok(payload.inputs.length === 1 && payload.inputs[0]!.origin === 'agent')
        assert.deepEqual(payload.inputs[0]!.meta, { from: 'test', seq: 7 })
      } finally {
        await p2.close()
      }
    }
  })

  it('instant completion/failure binds later than run-start snapshot yet settles input once with zero leftovers', async (t) => {
    const dir = useTempDir(t, 'helmx-tracker-instant-')
    for (const [label, response, expectedOutcome] of [
      ['ok', fauxAssistantMessage('instant answer'), 'completed'],
      ['fail', fauxAssistantMessage('x', { errorMessage: 'boom', stopReason: 'error' }), 'failed'],
    ] as const) {
      const settled: TurnSettledPayload[] = []
      const raw = await openRawHarness(dir, settled)
      try {
        raw.harness.resume()
        const { conv, id } = await raw.createConv({ cwd: dir })
        const { tracker } = raw
        await tracker.observe(id)

        const input: ConversationInput = { id: `instant-${label}`, text: 'instant turn question', origin: 'human', createdAt: 1 }
        raw.faux.setResponses([response])
        tracker.registerInput(id, input)
        const submitted = conv.submit(
          { type: 'input', content: input.text, entry: { kind: 'helmx.input', data: { id: input.id, text: input.text, origin: 'human', createdAt: 1 } }, requestId: input.id },
          BACKGROUND_CONTEXT,
        )
        await Promise.all([submitted.catch(() => {}), submitted.then((sub) => tracker.bindSubmission(id, input.id, sub.id as number))])
        await conv.waitForIdle(BACKGROUND_CONTEXT).catch(() => {})
        await tracker.waitTurnSettled(id)

        const outcomes = settled.filter((s) => s.conversation.id === id)
        assert.ok(outcomes.length === 1 && outcomes[0]!.outcome === expectedOutcome)
        assert.deepEqual(outcomes[0]!.inputs.map((i) => i.id), [input.id])
        const mirror = tracker.core.mirrors.get(id)
        assert.ok((mirror?.trackedInputs.size ?? 0) === 0 && (mirror?.submissionIndex.size ?? 0) === 0 && mirror?.consumedInputs === undefined)
      } finally {
        await raw.close()
      }
    }
  })

  it('in-flight async adoptInitial never repopulates maps after stopObserving; abort preserves observeGeneration', async (t) => {
    const k = await openNoResume(t, 'helmx-tracker-noghost-')
    const turn = holdNextTurn(k, t)
    void k.conversations.submitInput(1, 'in-flight question before stopObserving').catch(() => {})
    await turn.started
    await waitFor(() => k.conversations.getConversation(1).status === 'working')

    const conv = await k.conversations.createConversation({})
    await k.conversations.deleteConversation(conv.id)
    const tracker = trackerOf(k)
    assert.ok(!tracker.mirrors.has(conv.id) && tracker.mirrors.get(conv.id)?.runFirstEntry === undefined)

    const genBefore = tracker.mirrors.get(1)?.observeGeneration
    await k.conversations.abortConversation(1)
    await k.conversations.waitForIdle(1).catch(() => {})
    assert.equal(tracker.mirrors.get(1)?.observeGeneration, genBefore)
  })
})

describe('settledRuns capacity eviction and stopObserving cleanup', () => {
  it('late settlement failure after stopObserving never resurrects mirror; capacity 64 eviction & 50x delete leave zero leakage', async (t) => {
    const k = await openNoResume(t, 'helmx-tracker-cleanup-')
    const tracker = trackerOf(k)

    // 1. Late settlement rejection after stopObserving.
    const lateConv = await k.conversations.createConversation({})
    let fail!: (err: Error) => void
    const pending = new Promise<void>((_res, rej) => { fail = rej })
    const orig = tracker.events.onTurnSettled
    tracker.events.onTurnSettled = () => pending
    try {
      tracker.emitSettled(lateConv.id, 'completed', [], undefined)
      assert.ok((tracker.mirrors.get(lateConv.id)?.settledInflight ?? 0) > 0)
      tracker.stopObserving(lateConv.id)
      fail(new Error('late callback failure'))
      await pending.catch(() => {})
      await Promise.resolve()
      assert.equal(tracker.mirrors.has(lateConv.id), false)
    } finally {
      tracker.events.onTurnSettled = orig
    }
    await k.conversations.deleteConversation(lateConv.id)

    // 2. Capacity eviction at 64.
    const capConv = await k.conversations.createConversation({})
    for (let taskId = 1; taskId <= 70; taskId += 1) tracker.noteSettledRun(capConv.id, `${capConv.id}:${taskId}`)
    const order = tracker.mirrors.get(capConv.id)?.settledRunOrder
    assert.ok(order && order.length === 64 && order[0] === `${capConv.id}:7` && order.at(-1) === `${capConv.id}:70`)
    for (let taskId = 1; taskId <= 6; taskId += 1) assert.equal(tracker.settledRuns.has(`${capConv.id}:${taskId}`), false)
    assert.equal(tracker.settledRuns.has(`${capConv.id}:7`), true)
    await k.conversations.deleteConversation(capConv.id)

    // 3. Completed turn + deleteConversation cleans settledRuns & mirror.
    const conv = await k.conversations.createConversation({})
    k.__faux.setResponses([fauxAssistantMessage('answer text')])
    await submitAndWait(k.conversations, conv.id, 'question')
    assert.ok(tracker.settledRuns.size >= 1 && tracker.mirrors.get(conv.id)?.lastSettledRun !== undefined)
    await k.conversations.deleteConversation(conv.id)
    assert.ok(tracker.settledRuns.size === 0 && !tracker.mirrors.has(conv.id))

    // 4. 50 create/delete cycles leave zero residual keys.
    for (let i = 0; i < 50; i += 1) {
      const c = await k.conversations.createConversation({})
      tracker.noteSettledRun(c.id, `${c.id}:1`)
      await k.conversations.deleteConversation(c.id)
    }
    assert.equal(tracker.settledRuns.size, 0)
    assert.deepEqual([...tracker.mirrors.keys()], [1])
  })
})
