/**
 * ConversationTracker input tracking uniqueness, settlement precision, restart recovery,
 * instant-settle SDK ordering lock, settledRuns capacity eviction (64), and stopObserving cleanup.
 */
import assert from 'node:assert/strict'
import { describe, it, vi } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { ConversationEntry, ConversationInput, EncryptedPluginSessionDocHandle, TurnSettledPayload } from '@helmx/protocol'
import { requireSdkConversation } from '../src/runtime/sdk-ids.js'
import { withResource, assertRejectsCode, fauxToolMsg, createBarrier, deferred, sleep, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { collectSettled, harnessOf, holdNextTurn, openTrackerHarness, trackerOf } from './helpers/conv-fixture.js'
import { submitAndWait, openRuntime, openTestRuntime, waitForPendingAsk, type TestRuntime } from './helpers/runtime-fixture.js'

const openNoResume = (t: CleanupRegistrar, prefix = 'helmx-tracker-') => openTestRuntime(t, { prefix, autoResume: false })

const openRawHarness = (dir: string, settled: TurnSettledPayload[] = []) =>
  openTrackerHarness(dir, { autoResume: false, settings: { followUpMode: 'all' } }, {
    onTurnSettled: (p) => { settled.push(p) },
  })

it('returns a committed fork while draining shutdown and preserves its history anchor', async (t) => {
  const dir = useTempDir(t, 'helmx-tracker-closing-fork-')
  const k = await openTestRuntime(t, { dir })
  k.__faux.setResponses([fauxAssistantMessage('fork source')])
  await submitAndWait(k.conversations, 1, 'fork source input')
  const anchor = k.conversations.getConversation(1).lastEntryId
  const harness = harnessOf(k)
  const observe = harness.observeConversation.bind(harness)
  const barrier = createBarrier(t)
  const intercepted = vi.spyOn(harness, 'observeConversation').mockImplementation(async (...args) => {
    const observation = await observe(...args)
    await barrier.wait()
    return observation
  })
  t.onTestFinished(() => { intercepted.mockRestore() })
  const pending = k.conversations.forkConversation(1, { title: 'committed fork' })
  await barrier.entered
  const closing = k.close()
  try {
    await assertRejectsCode(() => k.conversations.createConversation(), 'runtime_closed', 503)
  } finally { barrier.release() }
  const fork = await pending
  await closing
  assert.equal(fork.lastEntryId, anchor)
  assert.equal(trackerOf(k).mirrors.size, 0)
  const recovered = await openTestRuntime(t, { dir })
  assert.equal(recovered.conversations.getConversation(fork.id).lastEntryId, anchor)
  assert.equal(trackerOf(recovered).mirrors.has(fork.id), false)
})

it('leaves cold conversations unobserved at restart and observes before their first mutation', async (t) => {
  const dir = useTempDir(t, 'helmx-tracker-cold-')
  const anchors = new Map<number, number>()
  const installSessionDoc = async (k: TestRuntime) => {
    let state: EncryptedPluginSessionDocHandle<string | null> | undefined
    await k.plugins.register({
      id: 'test:cold-context',
      definePlugin(ctx) { state = ctx.sessionDoc<string | null>('context', null, { encrypted: true }) },
    })
    assert.ok(state)
    return state
  }
  const resetId = await withResource(openRuntime(dir), async (k) => {
    k.__faux.setResponses([fauxAssistantMessage('coldhistoricanswer')])
    await submitAndWait(k.conversations, 1, 'history before restart')
    // One cold conversation receives input, the other is reset. Separate tests exercise the LRU limit.
    const ids = [1, (await k.conversations.createConversation()).id]
    for (const id of ids) {
      const sdk = await requireSdkConversation(harnessOf(k), id)
      const anchor = await sdk.commit(async tx => {
        const entry = await tx.appendEntry(sdk.id, { kind: 'helmx.note', data: { archived: true } })
        await tx.appendEntry(sdk.id, { kind: 'pi.system', model: [{ role: 'system', content: 'hidden tail', timestamp: 1 }] })
        return Number(entry.id)
      }, BACKGROUND_CONTEXT)
      anchors.set(id, anchor)
    }
    const mirrors = trackerOf(k).mirrors
    assert.equal(mirrors.size, ids.length)
    assert.ok(ids.every(id => mirrors.get(id)?.detach))
    const target = ids.at(-1)!
    const state = await installSessionDoc(k)
    state.set(target, 'prior private context')
    await state.flush()
    return target
  })

  const k = await openTestRuntime(t, { dir })
  const tracker = trackerOf(k)
  assert.equal([...tracker.mirrors.values()].filter(m => m.detach !== undefined).length, 0)
  assert.equal(tracker.mirrors.size, 0)
  for (const [id, anchor] of anchors) assert.equal(k.conversations.getConversation(id).lastEntryId, anchor)
  await k.conversations.getConversationDetail(1)
  assert.ok((await k.conversations.search('coldhistoricanswer')).hits.some(hit => hit.conversationId === 1))
  assert.equal(tracker.mirrors.size, 0)

  const settled: TurnSettledPayload[] = []
  const entries: ConversationEntry[] = []
  const settlement = createBarrier(t)
  await k.plugins.register({
    id: 'test:cold-settlement',
    definePlugin(ctx) {
      ctx.hook.onTurnSettled(async payload => {
        settled.push(payload)
        await settlement.wait()
      })
    },
  })
  t.onTestFinished(k.events.subscribe(({ event }) => {
    if (event.type === 'conversation.entry' && 'entry' in event && event.conversationId === 1) entries.push(event.entry)
  }))
  k.__faux.setResponses([fauxAssistantMessage('coldstartanswer')])
  const opts = { requestId: 'first-after-restart' }
  const [first, duplicate] = await Promise.all([
    k.conversations.submitInput(1, 'coldstartquestion', opts),
    k.conversations.submitInput(1, 'coldstartquestion', opts),
  ])
  assert.deepEqual(first, duplicate)
  assert.equal(first.status, 'accepted')
  await settlement.entered
  const mirror = tracker.mirrors.get(1)!
  assert.ok(mirror.detach !== undefined)
  assert.equal(mirror.settledInflight, 1)
  const idle = k.conversations.waitForIdle(1)
  try {
    await waitFor(() => mirror.settledWaiters.length === 1)
  } finally {
    settlement.release()
    await idle
  }
  assert.deepEqual(settled.map(turn => [turn.outcome, turn.inputs.map(input => input.id), turn.assistantText]), [
    ['completed', ['first-after-restart'], 'coldstartanswer'],
  ])
  assert.deepEqual(entries.filter(e => e.kind === 'helmx.input' || e.kind === 'pi.assistant').map(e => e.kind), ['helmx.input', 'pi.assistant'])
  assert.ok(entries.every(e => e.id > anchors.get(1)!))
  assert.equal(k.conversations.getConversation(1).lastEntryId, entries.at(-1)?.id)
  for (const query of ['coldstartquestion', 'coldstartanswer']) {
    assert.ok((await k.conversations.search(query)).hits.some(hit => hit.conversationId === 1))
  }
  assert.deepEqual([...tracker.mirrors.keys()], [1])

  const state = await installSessionDoc(k)
  assert.equal(state.get(resetId), 'prior private context')
  const handoff = 'first write to cold history'
  state.stageReset(resetId, handoff, 'next private context')
  const reset = await k.conversations.resetConversation(resetId, { handoff })
  const resetEntry = await k.conversations.getConversationEntry(resetId, reset.lastEntryId!)
  assert.equal(resetEntry.kind, 'pi.reset')
  assert.equal(state.contextId(resetId), reset.lastEntryId)
  assert.equal(state.get(resetId), 'next private context')
  assert.deepEqual([...tracker.mirrors.keys()], [1, resetId])
})

describe('in-process idle observation reclamation', () => {
  it('releases SDK mounts and resumes entry delivery with the same history, usage and quiet summaries', async (t) => {
    const k = await openTestRuntime(t)
    const tracker = trackerOf(k)
    const harness = harnessOf(k)
    const observe = harness.observeConversation.bind(harness)
    const released: number[] = []
    const observations = vi.spyOn(harness, 'observeConversation').mockImplementation(async (id, ...args) => {
      const { value, detach } = await observe(id, ...args)
      return { value, detach: () => { released.push(Number(id)); detach() } }
    })
    t.onTestFinished(() => observations.mockRestore())

    const publicId = (await k.conversations.createConversation()).id
    const quietId = (await k.conversations.createConversation()).id
    const failedId = (await k.conversations.createConversation()).id
    const entries: ConversationEntry[] = []
    const publicQuietEntries: ConversationEntry[] = []
    t.onTestFinished(k.events.subscribe(({ event }) => {
      if (event.type !== 'conversation.entry' || !('entry' in event)) return
      if (event.conversationId === publicId) entries.push(event.entry)
      if (event.conversationId === quietId) publicQuietEntries.push(event.entry)
    }))
    const settled = await collectSettled(k)
    k.__faux.setResponses([
      fauxAssistantMessage('public answer'),
      fauxAssistantMessage('private answer'),
      fauxAssistantMessage('failed', { stopReason: 'error', errorMessage: 'failed before reclaim' }),
    ])
    const first = await k.conversations.submitInput(publicId, 'first input')
    assert.equal(first.status, 'accepted')
    await k.conversations.waitForIdle(publicId)
    await k.conversations.deliverAgentReport(quietId, 'internal input', { requestId: 'quiet', quiet: true, meta: { renderer: 'test:quiet' } })
    await k.conversations.waitForIdle(quietId)
    await submitAndWait(k.conversations, failedId, 'failed input')
    for (const id of [publicId, quietId, failedId]) await tracker.ensureContextUsage(id)

    const anchor = entries.find(entry => entry.kind === 'helmx.input')!.id
    const before = k.conversations.getConversation(publicId)
    const quietBefore = k.conversations.getConversation(quietId)
    const failedBefore = k.conversations.getConversation(failedId)
    assert.ok(before.contextUsage && quietBefore.quiet && failedBefore.failureTaskId)
    const previousEvents = entries.length
    assert.deepEqual(publicQuietEntries, [])

    const resetId = (await k.conversations.createConversation()).id
    for (let i = 0; i < 144; i += 1) await k.conversations.createConversation()
    assert.equal(tracker.mirrors.size, 129)
    assert.ok(released.includes(publicId) && released.includes(quietId) && !released.includes(failedId))
    assert.ok(!tracker.mirrors.has(publicId) && !tracker.mirrors.has(quietId))
    assert.deepEqual(k.conversations.getConversation(publicId), before)
    assert.deepEqual(k.conversations.getConversation(quietId), quietBefore)
    assert.deepEqual(k.conversations.getConversation(failedId), failedBefore)
    assert.deepEqual(await k.conversations.waitForInput(publicId, first.submissionId), {
      status: 'completed', conversationId: publicId, submissionId: first.submissionId,
      entryId: before.lastEntryId, text: 'public answer',
    })
    assert.equal(tracker.mirrors.has(publicId), false)

    const sdk = await requireSdkConversation(harness, publicId)
    await tracker.withObservation(publicId, () => sdk.commit(tx => tx.appendEntry(sdk.id, { kind: 'helmx.note', data: { resumed: true } }), BACKGROUND_CONTEXT))
    assert.equal(entries.length, previousEvents + 1)
    const note = entries.at(-1)!
    assert.equal(note.readingTurnId, anchor)
    assert.ok(note.id > before.lastEntryId!)
    assert.equal(k.conversations.getConversation(publicId).lastEntryId, note.id)
    k.__faux.setResponses([fauxAssistantMessage('second answer')])
    await submitAndWait(k.conversations, publicId, 'second input')
    assert.deepEqual(settled.filter(turn => turn.conversation.id === publicId).map(turn => turn.assistantText), ['public answer', 'second answer'])

    assert.equal(tracker.mirrors.has(resetId), false)
    const reset = await k.conversations.resetConversation(resetId, { handoff: 'rehydrated reset' })
    assert.equal((await k.conversations.getConversationEntry(resetId, reset.lastEntryId!)).kind, 'pi.reset')

    const attachCount = observations.mock.calls.length
    await k.conversations.deleteConversation(quietId)
    assert.equal(observations.mock.calls.length, attachCount)
    assert.equal(tracker.mirrors.has(quietId), false)
    await k.close()
    assert.equal(tracker.mirrors.size, 0)
  })

  it('keeps observations during admission, tasks, approvals, steer subscriptions and settlement waits under pressure', async (t) => {
    const k = await openTestRuntime(t)
    const harness = harnessOf(k)
    const tracker = trackerOf(k)
    const settling = 1
    const working = (await k.conversations.createConversation()).id
    const admitting = (await k.conversations.createConversation()).id
    const blocked = (await k.conversations.createConversation()).id
    const subscribed = (await k.conversations.createConversation()).id
    const unsubscribe = tracker.onSteerAvailable(subscribed, () => {})
    t.onTestFinished(unsubscribe)
    const finishing = createBarrier(t)
    await k.plugins.register({
      id: 'test:hold-settlement',
      definePlugin(ctx) { ctx.hook.onTurnSettled(async ({ conversation }) => { if (conversation.id === settling) await finishing.wait() }) },
    })
    k.__faux.setResponses([fauxAssistantMessage('settling answer')])
    await k.conversations.submitInput(settling, 'hold settlement')
    await finishing.entered
    const waiting = k.conversations.waitForIdle(settling)
    await waitFor(() => tracker.mirrors.get(settling)?.settledWaiters.length === 1)

    const turn = holdNextTurn(k, t)
    await k.conversations.submitInput(working, 'keep running')
    await turn.started
    const ask = k.asks.createAsk({ conversationId: blocked, title: 'Keep approval', kind: 'approval', inputSchema: { type: 'object' } })
    const pending = await waitForPendingAsk(k, blocked)

    const admission = createBarrier(t)
    const conversation = harness.conversation.bind(harness)
    const intercepted = vi.spyOn(harness, 'conversation').mockImplementation(async (id, ctx) => {
      const sdk = await conversation(id, ctx)
      if (sdk && Number(id) === admitting) {
        const commit = sdk.commit.bind(sdk)
        sdk.commit = async (fn, context) => { await admission.wait(); return commit(fn, context) }
      }
      return sdk
    })
    t.onTestFinished(() => intercepted.mockRestore())
    const sending = k.conversations.submitInput(admitting, 'paused before SDK commit')
    void sending.catch(() => {})
    await admission.entered
    const pinned = [settling, working, admitting, blocked, subscribed]
    const generations = pinned.map(id => tracker.mirrors.get(id)?.observeGeneration)
    assert.ok(generations.every(Boolean))

    for (let i = 0; i < 144; i += 1) await k.conversations.createConversation()
    assert.equal(tracker.mirrors.size, 128 + pinned.length)
    assert.deepEqual(pinned.map(id => tracker.mirrors.get(id)?.observeGeneration), generations)
    assert.equal(k.conversations.getConversation(working).status, 'working')
    assert.equal(k.conversations.getConversation(blocked).status, 'blocked')
    assert.equal(tracker.activitySnapshot().settlingConversations, 1)
    unsubscribe()
    finishing.release()
    await waiting
    await k.asks.answerAsk(pending.id, { answers: {} })
    assert.equal((await ask).status, 'answered')
    turn.resolve('working answer')
    await k.conversations.waitForIdle(working)
    k.__faux.setResponses([fauxAssistantMessage('admitted answer')])
    admission.release()
    const sent = await sending
    assert.equal(sent.status, 'accepted')
    assert.equal((await k.conversations.waitForInput(admitting, sent.submissionId)).text, 'admitted answer')
    await k.conversations.waitForIdle(admitting)
    await waitFor(() => tracker.mirrors.size === 128)
  })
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
    const firstTurn = createBarrier(t)
    k.__faux.setResponses([
      async () => { await firstTurn.wait(); return fauxToolMsg('bash', { command: 'true' }) },
      fauxAssistantMessage('tool round answer'),
      fauxAssistantMessage('queued input answer'),
    ])
    await k.conversations.submitInput(1, 'first input', { origin: 'human' })
    await firstTurn.entered
    await k.conversations.submitInput(1, 'queued second', { origin: 'agent', whenBusy: 'followUp' })
    firstTurn.release()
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
      await withResource(openRawHarness(dir, settled), async (p2) => {
        p2.harness.resume()
        const conv = await p2.harness.conversation(cid as never, BACKGROUND_CONTEXT)
        assert.ok(conv)
        const { tracker } = p2
        await tracker.observe(cid)

        const mirror = tracker.mirrors.get(cid)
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
      })
    }
  })

  it('instant completion/failure binds later than run-start snapshot yet settles input once with zero leftovers', async (t) => {
    const dir = useTempDir(t, 'helmx-tracker-instant-')
    for (const [label, response, expectedOutcome] of [
      ['ok', fauxAssistantMessage('instant answer'), 'completed'],
      ['fail', fauxAssistantMessage('x', { errorMessage: 'boom', stopReason: 'error' }), 'failed'],
    ] as const) {
      const settled: TurnSettledPayload[] = []
      await withResource(openRawHarness(dir, settled), async (raw) => {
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
        const mirror = tracker.mirrors.get(id)
        assert.ok((mirror?.trackedInputs.size ?? 0) === 0 && (mirror?.submissionIndex.size ?? 0) === 0 && mirror?.consumedInputs === undefined)
      })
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
    const orig = tracker['o'].events.onTurnSettled
    tracker['o'].events.onTurnSettled = () => pending
    try {
      tracker['emitSettled'](lateConv.id, 'completed', [], undefined)
      assert.ok((tracker.mirrors.get(lateConv.id)?.settledInflight ?? 0) > 0)
      tracker.stopObserving(lateConv.id)
      fail(new Error('late callback failure'))
      await pending.catch(() => {})
      await Promise.resolve()
      assert.equal(tracker.mirrors.has(lateConv.id), false)
    } finally {
      tracker['o'].events.onTurnSettled = orig
    }
    await k.conversations.deleteConversation(lateConv.id)

    // 2. Capacity eviction at 64.
    const capConv = await k.conversations.createConversation({})
    const mirror = tracker.mirrors.get(capConv.id)!
    for (let taskId = 1; taskId <= 70; taskId += 1) tracker['noteSettledRun'](mirror, taskId)
    const order = [...mirror.settledRuns!]
    assert.ok(order.length === 64 && order[0] === 7 && order.at(-1) === 70)
    for (let taskId = 1; taskId <= 6; taskId += 1) assert.equal(mirror.settledRuns!.has(taskId), false)
    assert.equal(mirror.settledRuns!.has(7), true)
    await k.conversations.deleteConversation(capConv.id)

    // 3. Completed turn + deleteConversation cleans settledRuns & mirror.
    const conv = await k.conversations.createConversation({})
    k.__faux.setResponses([fauxAssistantMessage('answer text')])
    await submitAndWait(k.conversations, conv.id, 'question')
    const settledCount = () => [...tracker.mirrors.values()].reduce((sum, m) => sum + (m.settledRuns?.size ?? 0), 0)
    assert.ok(settledCount() >= 1 && tracker.mirrors.get(conv.id)?.lastSettledRun !== undefined)
    await k.conversations.deleteConversation(conv.id)
    assert.ok(settledCount() === 0 && !tracker.mirrors.has(conv.id))

    // 4. 50 create/delete cycles leave zero residual keys.
    for (let i = 0; i < 50; i += 1) {
      const c = await k.conversations.createConversation({})
      tracker['noteSettledRun'](tracker.mirrors.get(c.id)!, 1)
      await k.conversations.deleteConversation(c.id)
    }
    assert.equal(settledCount(), 0)
    assert.deepEqual([...tracker.mirrors.keys()], [1])
  })
})
