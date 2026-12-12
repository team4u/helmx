/**
 * Unit & integration tests for generic mid-turn steer relay on `TurnRequestContext`:
 * - `onSteerAvailable` firing on both `send(whenBusy: 'steer')` and `promoteQueuedInput`, NOT firing on `followUp`;
 * - `peekQueuedSteers` returning only `steer` items in arrival order (excluding `followUp` and `write`), including multimodal content;
 * - `consumeQueuedSteers` atomic `harness.commit` preserving `live.run`, leaving `followUp` queued until final run end,
 *   skipping withdrawn steers cleanly, supporting selective `submissionIds`, settling both initial and steered `waitForInput`
 *   together on the final answer, emitting a single `turn_settled` with all absorbed inputs, and preserving `nextTurn`
 *   transient runtime model overrides across in-run steer consumption.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import type { Api, AssistantMessage, Model, Provider } from '@earendil-works/pi-ai'
import { createProvider } from '@earendil-works/pi-ai/models'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import type {
  ConsumedTurnSteer,
  ConversationEntry,
  QueuedTurnSteer,
  TurnRequestContext,
  TurnSettledPayload,
} from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import { createPlatform } from '@helmx/platform'
import { KernelRuntime } from '../src/runtime/index.js'
import { cleanupDir, makeTempDir } from './helpers.js'

let root = ''

beforeAll(async () => {
  root = await makeTempDir('helmx-turn-steer-relay-')
})

afterAll(async () => {
  await cleanupDir(root)
})

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeModel(providerId: string, modelId: string): Model<Api> {
  return {
    id: modelId,
    name: modelId,
    api: 'custom-steer-api' as Api,
    provider: providerId,
    baseUrl: 'http://localhost:0',
    reasoning: false,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  } as Model<Api>
}

function makeAssistantMessage(provider: string, model: string, text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'custom-steer-api' as Api,
    provider,
    model,
    usage: {
      input: 40,
      output: 15,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 55,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  }
}

describe('TurnRequestContext mid-turn steer relay', () => {
  it('notifies onSteerAvailable on send(steer) and promote, ignores followUp, and atomically consumes steers inside live.run', async () => {
    const dir = join(root, 'full-relay')
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      autoResume: false,
    })

    const settledPayloads: TurnSettledPayload[] = []
    const committedEntries: ConversationEntry[] = []

    const turn1Started = deferred<void>()
    const steer1Notified = deferred<void>()
    const steer1ConsumedGate = deferred<void>()
    const promoteNotified = deferred<void>()
    const promoteConsumedGate = deferred<void>()
    const finishTurn1 = deferred<void>()
    const turn2Started = deferred<void>()

    let capturedResolve: ((signal?: AbortSignal) => TurnRequestContext | undefined) | undefined
    let turn1Ctx: TurnRequestContext | undefined
    let steerNotifyCount = 0
    let turnCount = 0
    let consumedBatch1: readonly ConsumedTurnSteer[] = []
    let consumedBatch2: readonly ConsumedTurnSteer[] = []
    let peekBeforePromote: readonly QueuedTurnSteer[] = []
    let peekAfterConsume1: readonly QueuedTurnSteer[] = []
    let taskIdBeforeConsume = 0
    let taskIdAfterConsume = 0

    try {
      await kernel.plugins.register({
        id: 'test:steer-relay',
        definePlugin(ctx) {
          capturedResolve = (signal) => ctx.host.resolveTurnRequest(signal)
          ctx.hook.onTurnSettled((payload) => {
            settledPayloads.push(payload)
          })
          ctx.host.onEvent('conversation.entry', (event) => {
            committedEntries.push(event.entry)
          })

          const provider: Provider = createProvider({
            id: 'steer-drv',
            name: 'Steer Relay Driver',
            baseUrl: 'http://localhost:0',
            auth: { apiKey: { name: 'local', resolve: async () => ({ auth: { apiKey: 'ok' }, source: 'test' }) } },
            models: [makeModel('steer-drv', 'm1')],
            api: {
              stream: () => createAssistantMessageEventStream(),
              streamSimple: (model, _context, options) => {
                turnCount += 1
                const thisTurn = turnCount
                const stream = createAssistantMessageEventStream()
                const turnCtx = capturedResolve!(options?.signal)

                void (async () => {
                  const partial = makeAssistantMessage(model.provider, model.id, '')
                  stream.push({ type: 'start', partial })
                  partial.content = [{ type: 'text', text: '' }]
                  stream.push({ type: 'text_start', contentIndex: 0, partial })

                  if (thisTurn === 1) {
                    turn1Ctx = turnCtx
                    assert.ok(turnCtx !== undefined)
                    assert.equal(typeof turnCtx.onSteerAvailable, 'function')
                    assert.equal(typeof turnCtx.peekQueuedSteers, 'function')
                    assert.equal(typeof turnCtx.consumeQueuedSteers, 'function')
                    taskIdBeforeConsume = turnCtx.taskId

                    // Faulty listener must not prevent healthy listener from running.
                    const unsubFaulty = turnCtx.onSteerAvailable!(() => {
                      throw new Error('intentional listener fault')
                    })
                    const unsub = turnCtx.onSteerAvailable!(() => {
                      steerNotifyCount += 1
                      if (steerNotifyCount === 1) steer1Notified.resolve()
                      if (steerNotifyCount === 2) promoteNotified.resolve()
                    })

                    partial.content = [{ type: 'text', text: 'part1' }]
                    stream.push({ type: 'text_delta', contentIndex: 0, delta: 'part1', partial })
                    turn1Started.resolve()

                    await steer1Notified.promise
                    const peeked1 = turnCtx.peekQueuedSteers!()
                    assert.equal(peeked1.length, 1)
                    assert.equal(peeked1[0]!.text, 'steer now')
                    assert.equal(peeked1[0]!.origin, 'human')
                    assert.equal(peeked1[0]!.content, 'steer now')

                    consumedBatch1 = await turnCtx.consumeQueuedSteers!()
                    peekAfterConsume1 = turnCtx.peekQueuedSteers!()
                    taskIdAfterConsume = capturedResolve!(options?.signal)?.taskId ?? 0
                    steer1ConsumedGate.resolve()

                    // Wait for a followUp to be promoted to steer.
                    await promoteNotified.promise
                    peekBeforePromote = turnCtx.peekQueuedSteers!()
                    consumedBatch2 = await turnCtx.consumeQueuedSteers!()
                    promoteConsumedGate.resolve()

                    unsubFaulty()
                    unsub()
                    unsub() // idempotent

                    await finishTurn1.promise
                    partial.content = [{ type: 'text', text: 'part1 + steered final' }]
                    stream.push({ type: 'text_delta', contentIndex: 0, delta: ' + steered final', partial })
                    stream.push({ type: 'text_end', contentIndex: 0, content: 'part1 + steered final', partial })
                    const doneMsg = makeAssistantMessage(model.provider, model.id, 'part1 + steered final')
                    stream.push({ type: 'done', reason: 'stop', message: doneMsg })
                    stream.end(doneMsg)
                    return
                  }

                  // Turn 2: runs ONLY after Turn 1 finishes (for remaining followUp).
                  turn2Started.resolve()
                  partial.content = [{ type: 'text', text: 'followup reply' }]
                  stream.push({ type: 'text_delta', contentIndex: 0, delta: 'followup reply', partial })
                  stream.push({ type: 'text_end', contentIndex: 0, content: 'followup reply', partial })
                  const doneMsg = makeAssistantMessage(model.provider, model.id, 'followup reply')
                  stream.push({ type: 'done', reason: 'stop', message: doneMsg })
                  stream.end(doneMsg)
                })()

                return stream
              },
            },
          })

          ctx.provider(provider, { executionMode: 'agent_turn', disableAutoCompaction: true })
        },
      })
      await kernel.start()

      const conv = await kernel.conversations.createConversation({
        title: 'steer relay conv',
        model: 'steer-drv/m1',
        cwd: dir,
      })

      const initialSub = await kernel.conversations.submitInput(conv.id, 'initial task', { origin: 'human' })
      let initialResolved = false
      let steer1Resolved = false
      let promotedResolved = false
      const waitInitial = kernel.conversations.waitForInput(conv.id, initialSub.submissionId).then((r) => {
        initialResolved = true
        return r
      })

      await turn1Started.promise

      // Queue a followUp first: MUST NOT fire onSteerAvailable and MUST NOT appear in peekQueuedSteers.
      const followUpKeep = await kernel.conversations.submitInput(conv.id, 'stay as followup', {
        whenBusy: 'followUp',
        origin: 'agent',
      })
      const followUpToPromote = await kernel.conversations.submitInput(conv.id, 'promote me later', {
        whenBusy: 'followUp',
        origin: 'trigger',
      })
      assert.equal(steerNotifyCount, 0, 'followUp must not trigger onSteerAvailable')
      assert.deepEqual(turn1Ctx!.peekQueuedSteers!(), [], 'peekQueuedSteers must exclude followUp items')

      // Submit a steer: MUST fire onSteerAvailable and be consumed inside the active run.
      const steer1Sub = await kernel.conversations.submitInput(conv.id, 'steer now', {
        whenBusy: 'steer',
        origin: 'human',
      })
      const waitSteer1 = kernel.conversations.waitForInput(conv.id, steer1Sub.submissionId).then((r) => {
        steer1Resolved = true
        return r
      })

      await steer1ConsumedGate.promise
      assert.equal(steerNotifyCount, 1)
      assert.equal(consumedBatch1.length, 1)
      assert.equal(consumedBatch1[0]!.submissionId, Number(steer1Sub.submissionId))
      assert.ok(consumedBatch1[0]!.entryId > 0)
      assert.equal(consumedBatch1[0]!.text, 'steer now')
      assert.deepEqual(peekAfterConsume1, [], 'consumed steer must immediately leave peekQueuedSteers')
      assert.equal(taskIdAfterConsume, taskIdBeforeConsume, 'live.run taskId must stay unchanged')
      assert.equal(initialResolved, false, 'initial waitForInput must stay pending while steered run is active')
      assert.equal(steer1Resolved, false, 'steer waitForInput must stay pending until run finishes')
      assert.equal(settledPayloads.length, 0, 'turn_settled must not fire mid-run')
      assert.equal(turnCount, 1, 'followUp must not start a second turn while run 1 is alive')

      // Promote followUpToPromote -> steer: MUST fire onSteerAvailable again.
      const waitPromoted = kernel.conversations.waitForInput(conv.id, followUpToPromote.submissionId).then((r) => {
        promotedResolved = true
        return r
      })
      const promoteRes = await kernel.conversations.promoteQueuedInput(conv.id, {
        submissionId: Number(followUpToPromote.submissionId),
      })
      assert.equal(promoteRes.status, 'promoted')

      await promoteConsumedGate.promise
      assert.equal(steerNotifyCount, 2)
      assert.equal(peekBeforePromote.length, 1)
      assert.equal(peekBeforePromote[0]!.submissionId, Number(followUpToPromote.submissionId))
      assert.equal(peekBeforePromote[0]!.origin, 'trigger')
      assert.equal(consumedBatch2.length, 1)
      assert.equal(consumedBatch2[0]!.submissionId, Number(followUpToPromote.submissionId))
      assert.equal(promotedResolved, false, 'promoted steer waitForInput must wait for final answer')

      // Finish Turn 1; Turn 2 should then pick up followUpKeep.
      const waitFollowUpKeep = kernel.conversations.waitForInput(conv.id, followUpKeep.submissionId)
      finishTurn1.resolve()

      const [resInitial, resSteer1, resPromoted, resFollowUp] = await Promise.all([
        waitInitial,
        waitSteer1,
        waitPromoted,
        waitFollowUpKeep,
      ])
      await turn2Started.promise
      await kernel.conversations.waitForIdle(conv.id)

      // Both initial and steered submissions must settle together with the exact same final answer entry.
      assert.equal(resInitial.text, 'part1 + steered final')
      assert.equal(resSteer1.text, 'part1 + steered final')
      assert.equal(resPromoted.text, 'part1 + steered final')
      assert.equal(resSteer1.entry.id, resInitial.entry.id)
      assert.equal(resPromoted.entry.id, resInitial.entry.id)

      // Remaining followUp must settle separately in Turn 2.
      assert.equal(resFollowUp.text, 'followup reply')
      assert.notEqual(resFollowUp.entry.id, resInitial.entry.id)

      // turn_settled fired once for Run 1 (with all 3 inputs) and once for Run 2 (with followUpKeep only).
      assert.equal(settledPayloads.length, 2)
      assert.deepEqual(
        settledPayloads[0]!.inputs.map((i) => ({ text: i.text, origin: i.origin })),
        [
          { text: 'initial task', origin: 'human' },
          { text: 'steer now', origin: 'human' },
          { text: 'promote me later', origin: 'trigger' },
        ],
      )
      assert.deepEqual(
        settledPayloads[1]!.inputs.map((i) => ({ text: i.text, origin: i.origin })),
        [{ text: 'stay as followup', origin: 'agent' }],
      )

      // Consumed steer entries were durably emitted as helmx.input timeline entries.
      const steer1Entry = committedEntries.find((e) => e.id === String(consumedBatch1[0]!.entryId))
      assert.ok(steer1Entry !== undefined)
      assert.equal(steer1Entry.kind, 'helmx.input')

      // Stale TurnRequestContext after run end is safely inert.
      assert.deepEqual(turn1Ctx!.peekQueuedSteers!(), [])
      assert.deepEqual(await turn1Ctx!.consumeQueuedSteers!(), [])
    } finally {
      await kernel.close()
    }
  })

  it('supports selective submissionIds filtering, skips withdrawn steers cleanly, and preserves multimodal content', async () => {
    const dir = join(root, 'selective-and-withdraw')
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      autoResume: false,
    })

    const turnStarted = deferred<void>()
    const readyToConsume = deferred<void>()
    let capturedResolve: ((signal?: AbortSignal) => TurnRequestContext | undefined) | undefined
    let turnCount = 0
    let selectiveFirst: readonly ConsumedTurnSteer[] = []
    let selectiveSecond: readonly ConsumedTurnSteer[] = []
    let peekedAll: readonly QueuedTurnSteer[] = []
    let targetIdsToConsumeFirst: number[] = []
    let withdrawnConsumeResult: readonly ConsumedTurnSteer[] = []
    let readyForWithdrawCheck = deferred<void>()
    let withdrawDone = deferred<void>()

    try {
      await kernel.plugins.register({
        id: 'test:steer-selective',
        definePlugin(ctx) {
          capturedResolve = (signal) => ctx.host.resolveTurnRequest(signal)
          const provider: Provider = createProvider({
            id: 'steer-sel',
            name: 'Steer Selective Driver',
            baseUrl: 'http://localhost:0',
            auth: { apiKey: { name: 'local', resolve: async () => ({ auth: { apiKey: 'ok' }, source: 'test' }) } },
            models: [makeModel('steer-sel', 'm1')],
            api: {
              stream: () => createAssistantMessageEventStream(),
              streamSimple: (model, _context, options) => {
                turnCount += 1
                const thisTurn = turnCount
                const stream = createAssistantMessageEventStream()
                const turnCtx = capturedResolve!(options?.signal)!
                void (async () => {
                  const partial = makeAssistantMessage(model.provider, model.id, '')
                  stream.push({ type: 'start', partial })
                  if (thisTurn === 1) {
                    turnStarted.resolve()

                    await readyToConsume.promise
                    peekedAll = turnCtx.peekQueuedSteers!()
                    // Consume only the first target steer by submissionId.
                    selectiveFirst = await turnCtx.consumeQueuedSteers!(targetIdsToConsumeFirst)
                    // Consume remaining queued steer(s) with no filter.
                    selectiveSecond = await turnCtx.consumeQueuedSteers!()

                    readyForWithdrawCheck.resolve()
                    await withdrawDone.promise
                    // Withdrawn steer must be skipped cleanly and return [].
                    withdrawnConsumeResult = await turnCtx.consumeQueuedSteers!()

                    const doneMsg = makeAssistantMessage(model.provider, model.id, 'done selective')
                    stream.push({ type: 'done', reason: 'stop', message: doneMsg })
                    stream.end(doneMsg)
                    return
                  }
                  const doneMsg = makeAssistantMessage(model.provider, model.id, 'followup selective')
                  stream.push({ type: 'done', reason: 'stop', message: doneMsg })
                  stream.end(doneMsg)
                })()
                return stream
              },
            },
          })
          ctx.provider(provider, { executionMode: 'agent_turn', disableAutoCompaction: true })
        },
      })
      await kernel.start()

      const conv = await kernel.conversations.createConversation({
        title: 'selective steer',
        model: 'steer-sel/m1',
        cwd: dir,
      })

      // Upload a small PNG artifact to verify multimodal steer content preservation.
      const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      const imgArtifact = await kernel.artifacts.writeUploaded(conv.id, {
        name: 'dot.png',
        mimeType: 'image/png',
        bytes: Buffer.from(pngBase64, 'base64'),
      })

      await kernel.conversations.submitInput(conv.id, 'base turn')
      await turnStarted.promise

      const s1 = await kernel.conversations.submitInput(conv.id, 'steer one with image', {
        whenBusy: 'steer',
        attachments: [imgArtifact.id],
      })
      const s2 = await kernel.conversations.submitInput(conv.id, 'steer two text', {
        whenBusy: 'steer',
      })
      const f1 = await kernel.conversations.submitInput(conv.id, 'followup untouched', {
        whenBusy: 'followUp',
      })

      targetIdsToConsumeFirst = [Number(s1.submissionId)]
      readyToConsume.resolve()

      await readyForWithdrawCheck.promise
      // Queue another steer and immediately withdraw it before consumeQueuedSteers runs.
      const sWithdrawn = await kernel.conversations.submitInput(conv.id, 'to be withdrawn', {
        whenBusy: 'steer',
      })
      const withdrawRes = await kernel.conversations.withdrawQueuedInput(conv.id, {
        submissionId: Number(sWithdrawn.submissionId),
      })
      assert.equal(withdrawRes.status, 'withdrawn')
      withdrawDone.resolve()

      const followUpRes = await kernel.conversations.waitForInput(conv.id, f1.submissionId)
      await kernel.conversations.waitForIdle(conv.id)

      assert.equal(peekedAll.length, 2)
      assert.equal(peekedAll[0]!.submissionId, Number(s1.submissionId))
      assert.equal(peekedAll[1]!.submissionId, Number(s2.submissionId))
      assert.ok(Array.isArray(peekedAll[0]!.content), 'image attachment steer must expose multimodal content blocks')
      assert.ok(
        (peekedAll[0]!.content as ReadonlyArray<{ type: string }>).some((b) => b.type === 'image'),
        'multimodal steer content must preserve image block',
      )

      assert.equal(selectiveFirst.length, 1)
      assert.equal(selectiveFirst[0]!.submissionId, Number(s1.submissionId))
      assert.equal(selectiveSecond.length, 1)
      assert.equal(selectiveSecond[0]!.submissionId, Number(s2.submissionId))
      assert.deepEqual(withdrawnConsumeResult, [])
      assert.equal(followUpRes.text, 'followup selective')
    } finally {
      await kernel.close()
    }
  })

  it('cleans up steer subscriptions on abort and keeps nextTurn runtime model override intact across in-run steer', async () => {
    const dir = join(root, 'abort-and-next-turn')
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      autoResume: false,
    })

    const baselineFaux = fauxProvider({ provider: 'base-llm', models: [{ id: 'default' }] })
    baselineFaux.setResponses([fauxAssistantMessage('baseline followup reply')])

    const turnStarted = deferred<void>()
    const steerConsumed = deferred<void>()
    const finishTurn = deferred<void>()
    const abortTurnStarted = deferred<void>()
    let capturedResolve: ((signal?: AbortSignal) => TurnRequestContext | undefined) | undefined
    let overrideDuringSteer: boolean | undefined
    let abortListenerCalls = 0
    let abortTurnCtx: TurnRequestContext | undefined

    try {
      await kernel.models.registerRuntimeProvider(baselineFaux.provider, 'test:base-llm')
      await kernel.plugins.register({
        id: 'test:steer-override',
        definePlugin(ctx) {
          capturedResolve = (signal) => ctx.host.resolveTurnRequest(signal)
          const provider: Provider = createProvider({
            id: 'override-drv',
            name: 'Override Driver',
            baseUrl: 'http://localhost:0',
            auth: { apiKey: { name: 'local', resolve: async () => ({ auth: { apiKey: 'ok' }, source: 'test' }) } },
            models: [makeModel('override-drv', 'm1'), makeModel('override-drv', 'abort-m')],
            api: {
              stream: () => createAssistantMessageEventStream(),
              streamSimple: (model, _context, options) => {
                const stream = createAssistantMessageEventStream()
                const turnCtx = capturedResolve!(options?.signal)!
                void (async () => {
                  const partial = makeAssistantMessage(model.provider, model.id, '')
                  stream.push({ type: 'start', partial })
                  if (model.id === 'abort-m') {
                    abortTurnCtx = turnCtx
                    turnCtx.onSteerAvailable!(() => {
                      abortListenerCalls += 1
                    })
                    abortTurnStarted.resolve()
                    options?.signal?.addEventListener(
                      'abort',
                      () => {
                        const errMsg: AssistantMessage = {
                          ...makeAssistantMessage(model.provider, model.id, ''),
                          stopReason: 'aborted',
                        }
                        stream.push({ type: 'error', reason: 'aborted', error: errMsg })
                        stream.end(errMsg)
                      },
                      { once: true },
                    )
                    return
                  }

                  const steerArrived = deferred<void>()
                  const unsub = turnCtx.onSteerAvailable!(() => steerArrived.resolve())
                  turnStarted.resolve()
                  await steerArrived.promise
                  const consumed = await turnCtx.consumeQueuedSteers!()
                  assert.equal(consumed.length, 1)
                  overrideDuringSteer = kernel.conversations.hasRuntimeModelOverride(turnCtx.conversationId)
                  unsub()
                  steerConsumed.resolve()
                  await finishTurn.promise
                  const doneMsg = makeAssistantMessage(model.provider, model.id, 'override steered answer')
                  stream.push({ type: 'done', reason: 'stop', message: doneMsg })
                  stream.end(doneMsg)
                })()
                return stream
              },
            },
          })
          ctx.provider(provider, { executionMode: 'agent_turn', disableAutoCompaction: true })
        },
      })
      await kernel.start()

      // 1. nextTurn runtime model override stays intact during in-run steer and resets on final run end.
      const conv = await kernel.conversations.createConversation({
        title: 'nextTurn steer',
        model: 'base-llm/default',
        cwd: dir,
      })
      const sub1 = await kernel.conversations.submitInput(conv.id, 'run on override', {
        model: 'override-drv/m1',
        modelScope: 'nextTurn',
      })
      await turnStarted.promise

      const subSteer = await kernel.conversations.submitInput(conv.id, 'steer on override', {
        whenBusy: 'steer',
      })
      const subFollowUp = await kernel.conversations.submitInput(conv.id, 'followup on baseline', {
        whenBusy: 'followUp',
      })

      await steerConsumed.promise
      assert.equal(overrideDuringSteer, true, 'nextTurn runtime model override must remain active during in-run steer')
      finishTurn.resolve()

      const [r1, rSteer, rFollowUp] = await Promise.all([
        kernel.conversations.waitForInput(conv.id, sub1.submissionId),
        kernel.conversations.waitForInput(conv.id, subSteer.submissionId),
        kernel.conversations.waitForInput(conv.id, subFollowUp.submissionId),
      ])
      await kernel.conversations.waitForIdle(conv.id)
      assert.equal(r1.text, 'override steered answer')
      assert.equal(rSteer.text, 'override steered answer')
      assert.equal(rFollowUp.text, 'baseline followup reply')
      assert.equal(kernel.conversations.hasRuntimeModelOverride(conv.id), false)

      // 2. Abort cleans up steer listeners and makes consumeQueuedSteers return [].
      const abortConv = await kernel.conversations.createConversation({
        title: 'abort cleanup',
        model: 'override-drv/abort-m',
        cwd: dir,
      })
      await kernel.conversations.submitInput(abortConv.id, 'start abortable')
      await abortTurnStarted.promise
      await kernel.conversations.abortConversation(abortConv.id)
      await kernel.conversations.waitForIdle(abortConv.id)

      assert.deepEqual(await abortTurnCtx!.consumeQueuedSteers!(), [])
      assert.deepEqual(abortTurnCtx!.peekQueuedSteers!(), [])
      assert.equal(abortListenerCalls, 0)
    } finally {
      await kernel.close()
    }
  })

  it('notifies onSteerAvailable asynchronously when a steer is already queued before subscription', async () => {
    const dir = join(root, 'pre-queued-steer')
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      autoResume: false,
    })

    const turnStarted = deferred<void>()
    const steerEnqueued = deferred<void>()
    const notified = deferred<void>()
    let capturedResolve: ((signal?: AbortSignal) => TurnRequestContext | undefined) | undefined
    let firedSynchronously = false
    let consumedCount = 0

    try {
      await kernel.plugins.register({
        id: 'test:pre-queued-steer',
        definePlugin(ctx) {
          capturedResolve = (signal) => ctx.host.resolveTurnRequest(signal)
          const provider: Provider = createProvider({
            id: 'pre-steer-drv',
            name: 'Pre Steer Driver',
            baseUrl: 'http://localhost:0',
            auth: { apiKey: { name: 'local', resolve: async () => ({ auth: { apiKey: 'ok' }, source: 'test' }) } },
            models: [makeModel('pre-steer-drv', 'm1')],
            api: {
              stream: () => createAssistantMessageEventStream(),
              streamSimple: (model, _context, options) => {
                const stream = createAssistantMessageEventStream()
                const turnCtx = capturedResolve!(options?.signal)!
                void (async () => {
                  const partial = makeAssistantMessage(model.provider, model.id, '')
                  stream.push({ type: 'start', partial })
                  turnStarted.resolve()

                  // Wait until a steer is ALREADY sitting in pi.inbox before subscribing.
                  await steerEnqueued.promise
                  let syncCheck = false
                  const unsub = turnCtx.onSteerAvailable!(() => {
                    if (!syncCheck) firedSynchronously = true
                    notified.resolve()
                  })
                  syncCheck = true

                  await notified.promise
                  const consumed = await turnCtx.consumeQueuedSteers!()
                  consumedCount = consumed.length
                  unsub()

                  const doneMsg = makeAssistantMessage(model.provider, model.id, 'pre-queued handled')
                  stream.push({ type: 'done', reason: 'stop', message: doneMsg })
                  stream.end(doneMsg)
                })()
                return stream
              },
            },
          })
          ctx.provider(provider, { executionMode: 'agent_turn', disableAutoCompaction: true })
        },
      })
      await kernel.start()

      const conv = await kernel.conversations.createConversation({
        title: 'pre-queued steer conv',
        model: 'pre-steer-drv/m1',
        cwd: dir,
      })

      const s1 = await kernel.conversations.submitInput(conv.id, 'first')
      await turnStarted.promise
      const s2 = await kernel.conversations.submitInput(conv.id, 'already queued steer', { whenBusy: 'steer' })
      steerEnqueued.resolve()

      const [r1, r2] = await Promise.all([
        kernel.conversations.waitForInput(conv.id, s1.submissionId),
        kernel.conversations.waitForInput(conv.id, s2.submissionId),
      ])
      await kernel.conversations.waitForIdle(conv.id)

      assert.equal(firedSynchronously, false, 'pre-queued notification must fire via microtask, never synchronously')
      assert.equal(consumedCount, 1)
      assert.equal(r1.text, 'pre-queued handled')
      assert.equal(r2.text, 'pre-queued handled')
    } finally {
      await kernel.close()
    }
  })
})
