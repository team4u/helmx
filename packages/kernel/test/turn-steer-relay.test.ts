/**
 * Unit & integration tests for generic mid-turn steer relay on `TurnRequestContext`:
 * - `onSteerAvailable` firing on `send(whenBusy: 'steer')` and `promoteQueuedInput`, NOT `followUp`;
 * - `peekQueuedSteers` returning only `steer` items in arrival order (including multimodal content);
 * - `consumeQueuedSteers` atomic commit preserving `live.run`, leaving `followUp` queued, skipping withdrawn
 *   steers, supporting selective `submissionIds`, settling initial + steered `waitForInput` together,
 *   preserving `nextTurn` runtime model overrides across in-run steer, abort cleanup, and pre-queued microtask notify.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { Api, AssistantMessage, Model, Provider } from '@earendil-works/pi-ai'
import { createProvider } from '@earendil-works/pi-ai/models'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import type { ConsumedTurnSteer, ConversationEntry, QueuedTurnSteer, TurnRequestContext, TurnSettledPayload } from '@helmx/protocol'
import { deferred, type CleanupRegistrar } from './helpers.js'
import { makeAssistantReply, makeTestModel } from './helpers/conv-fixture.js'
import { openTestRuntimeCtx } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

const steerModel = (provider: string, id: string): Model<Api> =>
  makeTestModel(provider, id, { api: 'custom-steer-api' as Api, input: ['text', 'image'] })

const steerReply = (provider: string, model: string, text: string, stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage =>
  Object.assign(makeAssistantReply(provider, model, text, { stopReason, inputTokens: 40, outputTokens: 15 }), { api: 'custom-steer-api' as Api })

function finishStream(s: ReturnType<typeof createAssistantMessageEventStream>, provider: string, model: string, text: string) {
  const done = steerReply(provider, model, text)
  s.push({ type: 'done', reason: 'stop', message: done })
  s.end(done)
}

async function openSteerDriver(
  t: CleanupRegistrar,
  opts: {
    pluginId: string
    providerId: string
    modelIds?: string[]
    extraProvider?: Provider
    onTurn: (args: {
      model: Model<Api>
      stream: ReturnType<typeof createAssistantMessageEventStream>
      turnCtx: TurnRequestContext
      resolveTurn: (signal?: AbortSignal) => TurnRequestContext | undefined
      signal?: AbortSignal
      turnIndex: number
    }) => Promise<void>
  },
) {
  const { runtime: kernel, dir } = await openTestRuntimeCtx(t, { prefix: `helmx-${opts.providerId}-`, useFaux: false, autoResume: false })
  const settled: TurnSettledPayload[] = []
  const committedEntries: ConversationEntry[] = []
  let turnCount = 0

  if (opts.extraProvider) await kernel.models.registerRuntimeProvider(opts.extraProvider, 'test:extra-provider')
  await kernel.plugins.register(makeTestPlugin(opts.pluginId, (ctx) => {
    const resolveTurn = (signal?: AbortSignal) => ctx.host.resolveTurnRequest(signal)
    ctx.hook.onTurnSettled((p) => { settled.push(p) })
    ctx.host.onEvent('conversation.entry', (ev) => { committedEntries.push(ev.entry) })
    const provider: Provider = createProvider({
      id: opts.providerId,
      name: opts.providerId,
      baseUrl: 'http://localhost:0',
      auth: { apiKey: { name: 'local', resolve: async () => ({ auth: { apiKey: 'ok' }, source: 'test' }) } },
      models: (opts.modelIds ?? ['m1']).map((id) => steerModel(opts.providerId, id)),
      api: {
        stream: () => createAssistantMessageEventStream(),
        streamSimple: (model, _ctx, options) => {
          const turnIndex = ++turnCount
          const stream = createAssistantMessageEventStream()
          const turnCtx = resolveTurn(options?.signal)!
          void (async () => {
            stream.push({ type: 'start', partial: steerReply(model.provider, model.id, '') })
            await opts.onTurn({ model, stream, turnCtx, resolveTurn, signal: options?.signal, turnIndex })
          })()
          return stream
        },
      },
    })
    ctx.provider(provider, { executionMode: 'agent_turn', disableAutoCompaction: true })
  }))
  await kernel.start()
  return { kernel, dir, settled, committedEntries, getTurnCount: () => turnCount }
}

describe('TurnRequestContext mid-turn steer relay', () => {
  it('notifies onSteerAvailable on send(steer) and promote, ignores followUp, and atomically consumes steers inside live.run', async (t) => {
    const turn1Started = deferred<void>()
    const steer1Notified = deferred<void>()
    const steer1Consumed = deferred<void>()
    const promoteNotified = deferred<void>()
    const promoteConsumed = deferred<void>()
    const finishTurn1 = deferred<void>()
    const turn2Started = deferred<void>()

    let turn1Ctx: TurnRequestContext | undefined
    let steerNotifyCount = 0
    let batch1: readonly ConsumedTurnSteer[] = []
    let batch2: readonly ConsumedTurnSteer[] = []
    let peekBeforePromote: readonly QueuedTurnSteer[] = []
    let peekAfterConsume1: readonly QueuedTurnSteer[] = []
    let taskBefore = 0
    let taskAfter = 0

    const { kernel, dir, settled, committedEntries, getTurnCount } = await openSteerDriver(t, {
      pluginId: 'test:steer-relay',
      providerId: 'steer-drv',
      async onTurn({ model, stream, turnCtx, resolveTurn, signal, turnIndex }) {
        const partial = steerReply(model.provider, model.id, '')
        partial.content = [{ type: 'text', text: '' }]
        stream.push({ type: 'text_start', contentIndex: 0, partial })
        if (turnIndex === 1) {
          turn1Ctx = turnCtx
          assert.ok(turnCtx && typeof turnCtx.onSteerAvailable === 'function' && typeof turnCtx.peekQueuedSteers === 'function' && typeof turnCtx.consumeQueuedSteers === 'function')
          taskBefore = turnCtx.taskId
          // Faulty listener must not prevent healthy listener from running.
          const unsubFaulty = turnCtx.onSteerAvailable!(() => { throw new Error('intentional listener fault') })
          const unsub = turnCtx.onSteerAvailable!(() => {
            if (++steerNotifyCount === 1) steer1Notified.resolve()
            if (steerNotifyCount === 2) promoteNotified.resolve()
          })
          partial.content = [{ type: 'text', text: 'part1' }]
          stream.push({ type: 'text_delta', contentIndex: 0, delta: 'part1', partial })
          turn1Started.resolve()

          await steer1Notified.promise
          const p1 = turnCtx.peekQueuedSteers!()
          assert.ok(p1.length === 1 && p1[0]!.text === 'steer now' && p1[0]!.origin === 'human' && p1[0]!.content === 'steer now')
          batch1 = await turnCtx.consumeQueuedSteers!()
          peekAfterConsume1 = turnCtx.peekQueuedSteers!()
          taskAfter = resolveTurn(signal)?.taskId ?? 0
          steer1Consumed.resolve()

          await promoteNotified.promise
          peekBeforePromote = turnCtx.peekQueuedSteers!()
          batch2 = await turnCtx.consumeQueuedSteers!()
          promoteConsumed.resolve()

          unsubFaulty()
          unsub()
          unsub() // idempotent

          await finishTurn1.promise
          partial.content = [{ type: 'text', text: 'part1 + steered final' }]
          stream.push({ type: 'text_delta', contentIndex: 0, delta: ' + steered final', partial })
          stream.push({ type: 'text_end', contentIndex: 0, content: 'part1 + steered final', partial })
          finishStream(stream, model.provider, model.id, 'part1 + steered final')
          return
        }
        turn2Started.resolve()
        partial.content = [{ type: 'text', text: 'followup reply' }]
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'followup reply', partial })
        stream.push({ type: 'text_end', contentIndex: 0, content: 'followup reply', partial })
        finishStream(stream, model.provider, model.id, 'followup reply')
      },
    })

    const conv = await kernel.conversations.createConversation({ title: 'steer relay conv', model: 'steer-drv/m1', cwd: dir })
    let initialResolved = false
    let steer1Resolved = false
    let promotedResolved = false
    const initialSub = await kernel.conversations.submitInput(conv.id, 'initial task', { origin: 'human' })
    assert.equal(initialSub.status, 'accepted')
    const waitInitial = kernel.conversations.waitForInput(conv.id, initialSub.submissionId).then((r) => ((initialResolved = true), r))
    await turn1Started.promise

    const followUpKeep = await kernel.conversations.submitInput(conv.id, 'stay as followup', { whenBusy: 'followUp', origin: 'agent' })
    assert.equal(followUpKeep.status, 'accepted')
    const followUpPromote = await kernel.conversations.submitInput(conv.id, 'promote me later', { whenBusy: 'followUp', origin: 'trigger' })
    assert.equal(followUpPromote.status, 'accepted')
    assert.equal(steerNotifyCount, 0)
    assert.deepEqual(turn1Ctx!.peekQueuedSteers!(), [])

    const steer1Sub = await kernel.conversations.submitInput(conv.id, 'steer now', { whenBusy: 'steer', origin: 'human' })
    assert.equal(steer1Sub.status, 'accepted')
    const waitSteer1 = kernel.conversations.waitForInput(conv.id, steer1Sub.submissionId).then((r) => ((steer1Resolved = true), r))
    await steer1Consumed.promise
    assert.equal(steerNotifyCount, 1)
    assert.ok(batch1.length === 1 && batch1[0]!.submissionId === Number(steer1Sub.submissionId) && batch1[0]!.entryId > 0 && batch1[0]!.text === 'steer now')
    assert.deepEqual(peekAfterConsume1, [])
    assert.ok(taskAfter === taskBefore && !initialResolved && !steer1Resolved && settled.length === 0 && getTurnCount() === 1)

    const waitPromoted = kernel.conversations.waitForInput(conv.id, followUpPromote.submissionId).then((r) => ((promotedResolved = true), r))
    assert.equal((await kernel.conversations.promoteQueuedInput(conv.id, { submissionId: Number(followUpPromote.submissionId) })).status, 'promoted')
    await promoteConsumed.promise
    assert.equal(steerNotifyCount, 2)
    assert.ok(peekBeforePromote.length === 1 && peekBeforePromote[0]!.submissionId === Number(followUpPromote.submissionId) && peekBeforePromote[0]!.origin === 'trigger')
    assert.ok(batch2.length === 1 && batch2[0]!.submissionId === Number(followUpPromote.submissionId) && !promotedResolved)

    const running = await kernel.conversations.getConversationDetail(conv.id, { view: 'dialogue', turns: 1 })
    assert.equal(running.entries.filter(entry => entry.kind === 'helmx.input').length, 3)
    const waitFollowUp = kernel.conversations.waitForInput(conv.id, followUpKeep.submissionId)
    finishTurn1.resolve()
    const [rInit, rSteer, rProm, rFu] = await Promise.all([waitInitial, waitSteer1, waitPromoted, waitFollowUp])
    await turn2Started.promise
    await kernel.conversations.waitForIdle(conv.id)

    assert.ok(rInit.text === 'part1 + steered final' && rSteer.text === 'part1 + steered final' && rProm.text === 'part1 + steered final')
    assert.ok(rSteer.entryId === rInit.entryId && rProm.entryId === rInit.entryId)
    assert.ok(rFu.text === 'followup reply' && rFu.entryId !== rInit.entryId)
    assert.equal(settled.length, 2)
    assert.deepEqual(settled[0]!.inputs.map((i) => [i.text, i.origin]), [['initial task', 'human'], ['steer now', 'human'], ['promote me later', 'trigger']])
    assert.deepEqual(settled[1]!.inputs.map((i) => [i.text, i.origin]), [['stay as followup', 'agent']])
    assert.equal(committedEntries.find((e) => e.id === batch1[0]!.entryId)?.kind, 'helmx.input')
    const inputs = committedEntries.filter(entry => entry.kind === 'helmx.input')
    const first = inputs[0]!.id
    assert.deepEqual(inputs.map(entry => entry.readingTurnId), [first, first, first, inputs[3]!.id])
    const fork = await kernel.conversations.forkConversation(conv.id)
    for (const { id } of [conv, fork]) {
      const page = await kernel.conversations.getConversationDetail(id, { view: 'outline' })
      assert.deepEqual(page.outline?.map(item => [item.origin, item.question, item.answerEntryId]), [
        ['human', 'initial task', rInit.entryId], ['agent', 'stay as followup', rFu.entryId],
      ])
      const around = await kernel.conversations.getConversationDetail(id, { view: 'dialogue', turns: 1, aroundEntryId: batch2[0]!.entryId })
      assert.equal(around.entries.filter(entry => entry.kind === 'helmx.input').length, 3)
      assert.ok(around.entries.every(entry => entry.readingTurnId === page.outline![0]!.entryId))
      const steer = around.entries.find(entry => entry.id === batch2[0]!.entryId)
      assert.equal(steer?.createdAt, batch2[0]!.timestamp)
      assert.equal(steer?.model, undefined)
    }
    assert.deepEqual(turn1Ctx!.peekQueuedSteers!(), [])
    assert.deepEqual(await turn1Ctx!.consumeQueuedSteers!(), [])
  })

  it('keeps large consumed steers with the original input after a model error', async t => {
    const started = deferred<void>(), ready = deferred<void>()
    const { kernel, dir } = await openSteerDriver(t, {
      pluginId: 'test:failed-steer', providerId: 'failed-steer',
      async onTurn({ model, stream, turnCtx }) {
        started.resolve()
        await ready.promise
        await turnCtx.consumeQueuedSteers!()
        const error = { ...steerReply(model.provider, model.id, '', 'error'), errorMessage: 'failed after steer' }
        stream.push({ type: 'error', reason: 'error', error })
        stream.end(error)
      },
    })
    const { id } = await kernel.conversations.createConversation({ title: 'failed steer', model: 'failed-steer/m1', cwd: dir })
    const body = 'x'.repeat(720_000)
    await kernel.conversations.submitInput(id, 'original ' + body)
    await started.promise
    await kernel.conversations.submitInput(id, 'first ' + body, { whenBusy: 'steer' })
    await kernel.conversations.submitInput(id, 'second ' + body, { whenBusy: 'steer' })
    ready.resolve()
    await kernel.conversations.waitForIdle(id)
    const outline = await kernel.conversations.getConversationDetail(id, { view: 'outline' })
    assert.equal(outline.outline?.length, 1)
    const page = await kernel.conversations.getConversationDetail(id, { view: 'dialogue', turns: 1 })
    const inputs = page.entries.filter(e => e.kind === 'helmx.input')
    assert.equal(inputs.length, 3)
    assert.ok(inputs.every(e => e.readingTurnId === inputs[0]!.id && (e.data as { truncated?: boolean }).truncated))
    const lastSteer = inputs.at(-1)!
    assert.ok((lastSteer.createdAt ?? 0) > 0 && lastSteer.model === undefined)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 2 * 1024 * 1024)
    const original = await kernel.conversations.getConversationEntry(id, inputs[1]!.id)
    assert.equal((original.data as { text: string }).text.length, body.length + 6)
  })

  it('supports selective submissionIds filtering, skips withdrawn steers cleanly, and preserves multimodal content', async (t) => {
    const turnStarted = deferred<void>()
    const readyToConsume = deferred<void>()
    const readyForWithdraw = deferred<void>()
    const withdrawDone = deferred<void>()
    let targetIds: number[] = []
    let peekedAll: readonly QueuedTurnSteer[] = []
    let selFirst: readonly ConsumedTurnSteer[] = []
    let selSecond: readonly ConsumedTurnSteer[] = []
    let withdrawnResult: readonly ConsumedTurnSteer[] = []

    const { kernel, dir } = await openSteerDriver(t, {
      pluginId: 'test:steer-selective',
      providerId: 'steer-sel',
      async onTurn({ model, stream, turnCtx, turnIndex }) {
        if (turnIndex === 1) {
          turnStarted.resolve()
          await readyToConsume.promise
          peekedAll = turnCtx.peekQueuedSteers!()
          selFirst = await turnCtx.consumeQueuedSteers!(targetIds)
          selSecond = await turnCtx.consumeQueuedSteers!()
          readyForWithdraw.resolve()
          await withdrawDone.promise
          withdrawnResult = await turnCtx.consumeQueuedSteers!()
          finishStream(stream, model.provider, model.id, 'done selective')
          return
        }
        finishStream(stream, model.provider, model.id, 'followup selective')
      },
    })

    const conv = await kernel.conversations.createConversation({ title: 'selective steer', model: 'steer-sel/m1', cwd: dir })
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const img = await kernel.artifacts.writeUploaded(conv.id, { name: 'dot.png', mimeType: 'image/png', bytes: Buffer.from(pngBase64, 'base64') })

    await kernel.conversations.submitInput(conv.id, 'base turn')
    await turnStarted.promise
    const beforeSteer = kernel.conversations.getConversation(conv.id).touchedAt
    const s1 = await kernel.conversations.submitInput(conv.id, 'steer one with image', { whenBusy: 'steer', attachments: [img.id] })
    assert.equal(s1.status, 'accepted')
    const s2 = await kernel.conversations.submitInput(conv.id, 'steer two text', { whenBusy: 'steer' })
    assert.equal(s2.status, 'accepted')
    const f1 = await kernel.conversations.submitInput(conv.id, 'followup untouched', { whenBusy: 'followUp' })
    assert.equal(f1.status, 'accepted')

    assert.equal(kernel.conversations.getConversation(conv.id).touchedAt, beforeSteer)
    targetIds = [Number(s1.submissionId)]
    readyToConsume.resolve()
    await readyForWithdraw.promise
    const consumedAt = kernel.conversations.getConversation(conv.id).touchedAt
    assert.equal(consumedAt, selSecond[0]!.timestamp)
    const sWithdrawn = await kernel.conversations.submitInput(conv.id, 'to be withdrawn', { whenBusy: 'steer' })
    assert.equal(sWithdrawn.status, 'accepted')
    assert.equal((await kernel.conversations.withdrawQueuedInput(conv.id, { submissionId: Number(sWithdrawn.submissionId) })).status, 'withdrawn')
    assert.equal(kernel.conversations.getConversation(conv.id).touchedAt, consumedAt)
    withdrawDone.resolve()

    const followUpRes = await kernel.conversations.waitForInput(conv.id, f1.submissionId)
    await kernel.conversations.waitForIdle(conv.id)
    assert.deepEqual(peekedAll.map((p) => p.submissionId), [Number(s1.submissionId), Number(s2.submissionId)])
    assert.ok(Array.isArray(peekedAll[0]!.content) && (peekedAll[0]!.content as ReadonlyArray<{ type: string }>).some((b) => b.type === 'image'))
    assert.deepEqual(selFirst.map((c) => c.submissionId), [Number(s1.submissionId)])
    assert.deepEqual(selSecond.map((c) => c.submissionId), [Number(s2.submissionId)])
    assert.deepEqual(withdrawnResult, [])
    assert.equal(followUpRes.text, 'followup selective')
  })

  it('cleans up steer subscriptions on abort, keeps nextTurn override intact, and notifies pre-queued steers via microtask', async (t) => {
    const baseline = fauxProvider({ provider: 'base-llm', models: [{ id: 'default' }] })
    baseline.setResponses([fauxAssistantMessage('baseline followup reply')])

    const turnStarted = deferred<void>()
    const steerConsumed = deferred<void>()
    const finishTurn = deferred<void>()
    const abortStarted = deferred<void>()
    const preStarted = deferred<void>()
    const preEnqueued = deferred<void>()
    const preNotified = deferred<void>()
    let overrideDuringSteer: boolean | undefined
    let abortCalls = 0
    let abortCtx: TurnRequestContext | undefined
    let firedSync = false
    let preConsumed = 0

    const { kernel, dir } = await openSteerDriver(t, {
      pluginId: 'test:steer-override',
      providerId: 'override-drv',
      modelIds: ['m1', 'abort-m', 'pre-m'],
      extraProvider: baseline.provider,
      async onTurn({ model, stream, turnCtx, signal }) {
        if (model.id === 'abort-m') {
          abortCtx = turnCtx
          turnCtx.onSteerAvailable!(() => { abortCalls += 1 })
          abortStarted.resolve()
          signal?.addEventListener('abort', () => {
            const err = steerReply(model.provider, model.id, '', 'aborted')
            stream.push({ type: 'error', reason: 'aborted', error: err })
            stream.end(err)
          }, { once: true })
          return
        }
        if (model.id === 'pre-m') {
          preStarted.resolve()
          await preEnqueued.promise
          let syncDone = false
          const unsub = turnCtx.onSteerAvailable!(() => { if (!syncDone) firedSync = true; preNotified.resolve() })
          syncDone = true
          await preNotified.promise
          preConsumed = (await turnCtx.consumeQueuedSteers!()).length
          unsub()
          finishStream(stream, model.provider, model.id, 'pre-queued handled')
          return
        }
        const steerArrived = deferred<void>()
        const unsub = turnCtx.onSteerAvailable!(() => steerArrived.resolve())
        turnStarted.resolve()
        await steerArrived.promise
        assert.equal((await turnCtx.consumeQueuedSteers!()).length, 1)
        overrideDuringSteer = kernel.conversations.hasRuntimeModelOverride(turnCtx.conversationId)
        unsub()
        steerConsumed.resolve()
        await finishTurn.promise
        finishStream(stream, model.provider, model.id, 'override steered answer')
      },
    })

    // 1. nextTurn override stays active during in-run steer and resets on run end.
    const conv = await kernel.conversations.createConversation({ title: 'nextTurn steer', model: 'base-llm/default', cwd: dir })
    const s1 = await kernel.conversations.submitInput(conv.id, 'run on override', { model: 'override-drv/m1', modelScope: 'nextTurn' })
    assert.equal(s1.status, 'accepted')
    await turnStarted.promise
    const sSteer = await kernel.conversations.submitInput(conv.id, 'steer on override', { whenBusy: 'steer' })
    assert.equal(sSteer.status, 'accepted')
    const sFu = await kernel.conversations.submitInput(conv.id, 'followup on baseline', { whenBusy: 'followUp' })
    assert.equal(sFu.status, 'accepted')
    await steerConsumed.promise
    assert.equal(overrideDuringSteer, true)
    finishTurn.resolve()
    const [r1, rSteer, rFu] = await Promise.all([
      kernel.conversations.waitForInput(conv.id, s1.submissionId),
      kernel.conversations.waitForInput(conv.id, sSteer.submissionId),
      kernel.conversations.waitForInput(conv.id, sFu.submissionId),
    ])
    await kernel.conversations.waitForIdle(conv.id)
    assert.ok(r1.text === 'override steered answer' && rSteer.text === 'override steered answer' && rFu.text === 'baseline followup reply')
    assert.equal(kernel.conversations.hasRuntimeModelOverride(conv.id), false)

    // 2. Abort cleans up steer listeners and makes consume/peek inert.
    const abortConv = await kernel.conversations.createConversation({ title: 'abort cleanup', model: 'override-drv/abort-m', cwd: dir })
    await kernel.conversations.submitInput(abortConv.id, 'start abortable')
    await abortStarted.promise
    await kernel.conversations.abortConversation(abortConv.id)
    await kernel.conversations.waitForIdle(abortConv.id)
    assert.deepEqual(await abortCtx!.consumeQueuedSteers!(), [])
    assert.deepEqual(abortCtx!.peekQueuedSteers!(), [])
    assert.equal(abortCalls, 0)

    // 3. Pre-queued steer fires onSteerAvailable asynchronously via microtask (never synchronously).
    const preConv = await kernel.conversations.createConversation({ title: 'pre-queued', model: 'override-drv/pre-m', cwd: dir })
    const p1 = await kernel.conversations.submitInput(preConv.id, 'first')
    assert.equal(p1.status, 'accepted')
    await preStarted.promise
    const p2 = await kernel.conversations.submitInput(preConv.id, 'already queued steer', { whenBusy: 'steer' })
    assert.equal(p2.status, 'accepted')
    preEnqueued.resolve()
    const [pr1, pr2] = await Promise.all([
      kernel.conversations.waitForInput(preConv.id, p1.submissionId),
      kernel.conversations.waitForInput(preConv.id, p2.submissionId),
    ])
    await kernel.conversations.waitForIdle(preConv.id)
    assert.ok(!firedSync && preConsumed === 1 && pr1.text === 'pre-queued handled' && pr2.text === 'pre-queued handled')
  })
})
