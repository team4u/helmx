/**
 * Raw stream observer (`ModelStreamObserver` / `wrapModelsForStreamObservation` / `EventHub.dispatchTransientStream`)
 * unit and integration tests: `countDeltaChars`, content-free `conversation.stream` events, `stream.result()`,
 * unregistered callers, early exit/abort/sync open error, active model identity, transient dispatch, and
 * real `KernelRuntime` + `agent_turn` provider integration.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { Api, AssistantMessage, Model, Provider } from '@earendil-works/pi-ai'
import { createModels, createProvider } from '@earendil-works/pi-ai/models'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationLive, ConversationStreamEvent, HelmxEventFrame } from '@helmx/protocol'
import { HelmxError, applyConversationLiveDelta } from '@helmx/protocol'
import { EventHub } from '../src/runtime/events.js'
import { buildModels } from '../src/runtime/models.js'
import { emptySnapshot } from './helpers/event-stream-sink.js'
import { ModelStreamObserver, countDeltaChars, wrapModelsForStreamObservation } from '../src/runtime/stream-observer.js'
import { fauxToolMsg, deferred, waitFor } from './helpers.js'
import { makeAssistantReply, makeTestModel } from './helpers/conv-fixture.js'
import { submitAndWait, openTestRuntime } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

const dummyMsg = (stopReason: AssistantMessage['stopReason'], output = 0): AssistantMessage =>
  makeAssistantReply('test', 'm1', '', { stopReason, inputTokens: 10, outputTokens: output })

type StreamSimpleFn = NonNullable<Extract<Parameters<typeof createProvider>[0]['api'], { streamSimple?: unknown }>['streamSimple']>

const makeStreamProvider = (id: string, modelId: string, streamSimple: StreamSimpleFn, extra: Partial<Model<Api>> = {}): Provider =>
  createProvider({
    id,
    name: id,
    baseUrl: 'http://localhost:0',
    auth: { apiKey: { name: 'none', resolve: async ({ credential }) => ({ auth: { apiKey: credential?.key ?? 'k' }, source: 'test' }) } },
    models: [makeTestModel(id, modelId, { api: `${id}-api` as Api, reasoning: true, contextWindow: 32_000, ...extra })],
    api: { stream: () => createAssistantMessageEventStream(), streamSimple },
  })

describe('countDeltaChars & EventHub.dispatchTransientStream', () => {
  it.each([
    ['', { chars: 0, cjkChars: 0 }],
    ['hello world!', { chars: 12, cjkChars: 0 }],
    ['你好世界！', { chars: 5, cjkChars: 5 }],
    ['hi 你好 123', { chars: 9, cjkChars: 2 }],
    ['{"cmd":"ls -la"}', { chars: 16, cjkChars: 0 }],
  ] as const)('countDeltaChars(%j)', (input, expected) => {
    assert.deepEqual(countDeltaChars(input), expected)
  })

  it('dispatchTransientStream delivers internally (seq=0, zero SSE) while publish rejects conversation.stream', () => {
    const hub = new EventHub({ initialSeq: 0, snapshot: emptySnapshot })
    const durable: HelmxEventFrame[] = []
    const internal: unknown[] = []
    hub.subscribe((f) => durable.push(f))
    hub.setHostDispatcher((ev) => { internal.push(ev) })
    const sample: ConversationStreamEvent = { type: 'conversation.stream', kind: 'delta', conversationId: 7, taskId: 11, attempt: 1, blockType: 'toolCall', chars: 18, cjkChars: 0, at: 1234 }
    assert.throws(() => hub.publish('conversation.stream', sample), HelmxError)
    hub.dispatchTransientStream(sample)
    assert.ok(hub.seq === 0 && durable.length === 0 && internal.length === 1)
    assert.deepEqual(internal[0], sample)
    hub.close()
  })
})

describe('ModelStreamObserver + wrapModelsForStreamObservation', () => {
  it('redacts saved keys in SDK stream events, results and telemetry status', async () => {
    const key = 'fixture-stream-diagnostic-key'
    const diagnostics = [{
      type: 'request_error', timestamp: 1, error: { message: `Denied ${key}`, stack: `Stack ${key}` },
      details: { nested: [{ [key]: key }] },
    }]
    const provider = makeStreamProvider('diagnostic', 'm1', (_model, _context, options) => {
      const stream = createAssistantMessageEventStream()
      assert.equal(options?.apiKey, key)
      const message = { ...dummyMsg('error'), errorMessage: `Denied ${key}`, rawStopReason: key, diagnostics }
      stream.push({ type: 'start', partial: { ...message, stopReason: 'pending' } })
      stream.push({ type: 'error', reason: 'error', error: message })
      return stream
    })
    const models = buildModels({ providers: [], extraProviders: [provider], apiKeys: () => ({ diagnostic: key }) })
    type Telemetry = NonNullable<NonNullable<Parameters<typeof models.streamSimple>[2]>['telemetry']>
    const statuses: unknown[] = []
    const telemetry: Telemetry = {
      async startSpan(_options, run) {
        return run({ ...telemetry, addLink() {}, addEvent() {}, setAttributes() {}, setStatus(status) { statuses.push(status) } })
      },
      addLink() {}, addEvent() {}, setAttributes() {}, setStatus() {},
    }
    const stream = models.streamSimple(models.getModel('diagnostic', 'm1')!, { messages: [] }, { telemetry })
    const events = []
    for await (const event of stream) events.push(event)
    const result = await stream.result()
    assert.equal(result.errorMessage, 'Denied [REDACTED]')
    assert.deepEqual(events.map(({ type }) => type), ['start', 'error'])
    assert.deepEqual(result.diagnostics?.[0]?.details, { nested: [{ '[REDACTED]': '[REDACTED]' }] })
    assert.match(JSON.stringify(statuses), /Denied \[REDACTED\]/)
    assert.ok(!JSON.stringify({ result, events, statuses }).includes(key))
  })

  it('emits content-free events for thinking/text/toolCall, preserves stream.result(), handles abort & sync open errors', async () => {
    let tick = 100
    const emitted: ConversationStreamEvent[] = []
    const observer = new ModelStreamObserver({ emit: (ev) => emitted.push(ev), now: () => (tick += 10) })
    const provider = makeStreamProvider('obs-test', 'm1', () => {
      const s = createAssistantMessageEventStream()
      queueMicrotask(() => {
        const p = dummyMsg('stop', 0)
        s.push({ type: 'start', partial: p })
        p.content = [{ type: 'thinking', thinking: '' }]
        s.push({ type: 'thinking_start', contentIndex: 0, partial: p })
        s.push({ type: 'thinking_delta', contentIndex: 0, delta: '思考ab', partial: p })
        s.push({ type: 'thinking_end', contentIndex: 0, content: '思考ab', partial: p })
        p.content.push({ type: 'text', text: '' })
        s.push({ type: 'text_start', contentIndex: 1, partial: p })
        s.push({ type: 'text_delta', contentIndex: 1, delta: '回复', partial: p })
        s.push({ type: 'text_end', contentIndex: 1, content: '回复', partial: p })
        p.content.push({ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} })
        s.push({ type: 'toolcall_start', contentIndex: 2, partial: p })
        s.push({ type: 'toolcall_delta', contentIndex: 2, delta: '{"cmd":"pwd"}', partial: p })
        s.push({ type: 'toolcall_end', contentIndex: 2, toolCall: { type: 'toolCall', id: 'c1', name: 'bash', arguments: { cmd: 'pwd' } }, partial: p })
        const fin = dummyMsg('toolUse', 35)
        fin.usage.reasoning = 8
        s.push({ type: 'done', reason: 'toolUse', message: fin })
        s.end(fin)
      })
      return s
    })

    const baseModels = createModels()
    baseModels.setProvider(provider)
    const wrapped = wrapModelsForStreamObservation(baseModels, () => observer, (text) => text)
    const model = wrapped.getModel('obs-test', 'm1')! as Model<Api>
    const ac = new AbortController()
    observer.registerRequest(ac.signal, { conversationId: 9, taskId: 42, attempt: 1 })
    const stream = wrapped.streamSimple(model, { messages: [] }, { signal: ac.signal })
    const seenTypes: string[] = []
    for await (const ev of stream) seenTypes.push(ev.type)
    const result = await stream.result()
    assert.ok(result.stopReason === 'toolUse' && result.usage.output === 35 && seenTypes.includes('toolcall_delta'))

    const serialized = JSON.stringify(emitted)
    assert.ok(!serialized.includes('思考') && !serialized.includes('回复') && !serialized.includes('pwd'))
    assert.deepEqual(emitted.map((e) => e.kind), [
      'request_start', 'block_start', 'delta', 'block_end', 'block_start', 'delta', 'block_end', 'block_start', 'delta', 'block_end', 'response_end',
    ])
    const toolStart = emitted[7] as Extract<ConversationStreamEvent, { kind: 'block_start' }>
    const thinkDelta = emitted[2] as Extract<ConversationStreamEvent, { kind: 'delta' }>
    const end = emitted[10] as Extract<ConversationStreamEvent, { kind: 'response_end' }>
    assert.ok(toolStart.blockType === 'toolCall' && toolStart.chars === 4 && toolStart.cjkChars === 0)
    assert.ok(thinkDelta.blockType === 'thinking' && thinkDelta.chars === 4 && thinkDelta.cjkChars === 2)
    assert.ok(end.stopReason === 'toolUse' && end.usageOutput === 35 && end.usageReasoning === 8)

    // Unregistered completeSimple emits zero events.
    emitted.length = 0
    await wrapped.completeSimple(model, { messages: [] })
    assert.equal(emitted.length, 0)

    // Early loop exit / abort emits response_end(aborted).
    const ac2 = new AbortController()
    observer.registerRequest(ac2.signal, { conversationId: 3, taskId: 1, attempt: 1 })
    const abortedStream = observer.observeStream(observer.consumeRequest(ac2.signal)!, ac2.signal, () => {
      const s = createAssistantMessageEventStream()
      queueMicrotask(() => {
        const p = dummyMsg('stop', 0)
        p.content = [{ type: 'text', text: '' }]
        s.push({ type: 'text_start', contentIndex: 0, partial: p })
        s.push({ type: 'text_delta', contentIndex: 0, delta: 'abc', partial: p })
        s.end(dummyMsg('aborted', 0))
      })
      return s
    })
    ac2.abort()
    for await (const ev of abortedStream) if (ev.type === 'text_delta') break
    assert.ok(emitted.at(-1)?.kind === 'response_end' && (emitted.at(-1) as { stopReason?: string }).stopReason === 'aborted')

    // Synchronous open failure emits request_start + response_end(error).
    emitted.length = 0
    assert.throws(() => observer.observeStream({ conversationId: 3, taskId: 2, attempt: 1 }, undefined, () => { throw new Error('sync open boom') }), /sync open boom/)
    assert.deepEqual(emitted.map((e) => e.kind), ['request_start', 'response_end'])
    assert.equal((emitted[1] as Extract<ConversationStreamEvent, { kind: 'response_end' }>).stopReason, 'error')
  })

  it('tracks active started model identity on streamSimple, omits off, ignores completeSimple, cleans up on end/abort/clear', async () => {
    const started: Array<{ conversationId: number; taskId: number; attempt: number; model: unknown }> = []
    const observer = new ModelStreamObserver({ emit: () => {}, onGenerationModelStarted: (cid, obs) => started.push({ conversationId: cid, ...obs }) })

    let release = deferred<void>()
    const provider = makeStreamProvider('acp-sim', 'claude/default', (_m, _ctx, opts) => {
      const s = createAssistantMessageEventStream()
      void (async () => {
        s.push({ type: 'start', partial: dummyMsg('stop', 0) })
        await release.promise
        if (opts?.signal?.aborted) {
          const ab = dummyMsg('aborted', 0)
          s.push({ type: 'error', reason: 'aborted', error: ab })
          s.end(ab)
          return
        }
        const done = dummyMsg('stop', 5)
        s.push({ type: 'done', reason: 'stop', message: done })
        s.end(done)
      })()
      return s
    })
    const baseModels = createModels()
    baseModels.setProvider(provider)
    const wrapped = wrapModelsForStreamObservation(baseModels, () => observer, (text) => text)
    const model = wrapped.getModel('acp-sim', 'claude/default')! as Model<Api>
    const drain = async (s: AsyncIterable<unknown>) => { for await (const _ of s) { /* drain */ } }

    const startOne = (cid: number, taskId: number, reasoning: string) => {
      release = deferred<void>()
      const ac = new AbortController()
      observer.registerRequest(ac.signal, { conversationId: cid, taskId, attempt: 1 })
      const stream = wrapped.streamSimple(model, { messages: [] }, { signal: ac.signal, reasoning: reasoning as never })
      return { ac, stream }
    }

    // 1. reasoning='high' active immediately, cleared on done.
    const r1 = startOne(12, 3, 'high')
    assert.deepEqual(observer.activeGenerationModelOf(12, 3, 1), { provider: 'acp-sim', model: 'claude/default', thinkingLevel: 'high' })
    assert.equal(observer.activeGenerationModelOf(12, 3, 2), undefined)
    assert.deepEqual(started, [{ conversationId: 12, taskId: 3, attempt: 1, model: { provider: 'acp-sim', model: 'claude/default', thinkingLevel: 'high' } }])
    release.resolve()
    await drain(r1.stream)
    assert.ok(observer.activeGenerationModelOf(12, 3, 1) === undefined && observer.activeGenerationOf(12) === undefined)

    // 2. reasoning='off' omits thinkingLevel; abort clears synchronously.
    const r2 = startOne(12, 4, 'off')
    assert.deepEqual(observer.activeGenerationModelOf(12, 4, 1), { provider: 'acp-sim', model: 'claude/default' })
    r2.ac.abort()
    assert.equal(observer.activeGenerationOf(12), undefined)
    release.resolve()
    await drain(r2.stream)

    // 3. clearConversation cleans up active model.
    const r3 = startOne(13, 5, 'medium')
    assert.deepEqual(observer.activeGenerationModelOf(13, 5, 1), { provider: 'acp-sim', model: 'claude/default', thinkingLevel: 'medium' })
    observer.clearConversation(13)
    assert.equal(observer.activeGenerationOf(13), undefined)
    release.resolve()
    await drain(r3.stream)

    // 4. Unregistered completeSimple never records or notifies.
    const before = started.length
    release = deferred<void>()
    release.resolve()
    await wrapped.completeSimple(model, { messages: [] }, { reasoning: 'high' })
    assert.ok(started.length === before && observer.activeGenerationOf(12) === undefined)
  })
})

describe('KernelRuntime real conversation.stream integration', () => {
  it('emits conversation.stream on short non-thinking & toolCall turns, and stays silent during compaction', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-stream-e2e-', model: 'faux/faux-1' })
    const streamEvents: ConversationStreamEvent[] = []
    await kernel.plugins.register(makeTestPlugin('test:echo-tool', (ctx) => {
      ctx.host.onEvent('conversation.stream', (ev) => { streamEvents.push(ev) })
      ctx.tool({
        name: 'fast_echo',
        description: 'fast test tool',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false },
        execute: async () => ({ output: [{ type: 'text', text: 'ok' }] }),
      })
    }))
    const conv = await kernel.conversations.createConversation({ title: 'stream integration' })

    kernel.__faux.setResponses([
      fauxToolMsg('fast_echo', { q: 'hi' }),
      fauxAssistantMessage('short non-thinking reply'),
    ])
    await submitAndWait(kernel.conversations, conv.id, 'run fast tool')

    const ce = streamEvents.filter((e) => e.conversationId === conv.id)
    for (const pred of [
      (e: ConversationStreamEvent) => e.kind === 'request_start',
      (e: ConversationStreamEvent) => e.kind === 'block_start' && e.blockType === 'toolCall',
      (e: ConversationStreamEvent) => e.kind === 'delta' && e.blockType === 'toolCall',
      (e: ConversationStreamEvent) => e.kind === 'block_start' && e.blockType === 'text',
      (e: ConversationStreamEvent) => e.kind === 'delta' && e.blockType === 'text',
      (e: ConversationStreamEvent) => e.kind === 'response_end' && e.stopReason === 'toolUse',
      (e: ConversationStreamEvent) => e.kind === 'response_end' && e.stopReason === 'stop',
    ]) assert.ok(ce.some(pred))

    const big = 'context chunk '.repeat(3500)
    kernel.__faux.setResponses([fauxAssistantMessage('c1'), fauxAssistantMessage('c2'), fauxAssistantMessage('c3'), fauxAssistantMessage('summary')])
    for (const label of ['c1', 'c2', 'c3']) {
      await submitAndWait(kernel.conversations, conv.id, `${label}: ${big}`)
    }
    const beforeCompact = streamEvents.length
    await kernel.conversations.compactConversation(conv.id)
    await waitFor(() => kernel.conversations.getConversation(conv.id).contextUsage?.compacting === undefined, 20_000)
    assert.equal(streamEvents.length, beforeCompact)
  })

  it('emits ConversationLive.generation.model immediately on streamSimple start for 0-text tool-only provider and clears on settle/abort', async (t) => {
    let turnGate = deferred<void>()
    let streamStarted = deferred<void>()
    let observedCallCount = 0
    t.onTestFinished(() => turnGate.resolve())

    const agentTurnProvider = makeStreamProvider('agent-sim', 'claude/default', (model, _ctx, opts) => {
      observedCallCount += 1
      const s = createAssistantMessageEventStream()
      streamStarted.resolve()
      void (async () => {
        const partial = Object.assign(makeAssistantReply(model.provider, model.id, '', { inputTokens: 0, outputTokens: 0 }), { api: model.api })
        s.push({ type: 'start', partial })
        const onAbort = () => turnGate.resolve()
        opts?.signal?.addEventListener('abort', onAbort, { once: true })
        await turnGate.promise
        opts?.signal?.removeEventListener('abort', onAbort)
        if (opts?.signal?.aborted) {
          const aborted: AssistantMessage = { ...partial, stopReason: 'aborted' }
          s.push({ type: 'error', reason: 'aborted', error: aborted })
          s.end(aborted)
          return
        }
        const done: AssistantMessage = { ...partial, content: [{ type: 'text', text: 'finished tool run' }], usage: { ...partial.usage, output: 12, totalTokens: 12 } }
        s.push({ type: 'text_start', contentIndex: 0, partial: done })
        s.push({ type: 'text_delta', contentIndex: 0, delta: 'finished tool run', partial: done })
        s.push({ type: 'text_end', contentIndex: 0, content: 'finished tool run', partial: done })
        s.push({ type: 'done', reason: 'stop', message: done })
        s.end(done)
      })()
      return s
    }, { contextWindow: 128_000, maxTokens: 8192 })

    const kernel = await openTestRuntime(t, { prefix: 'helmx-stream-live-model-', useFaux: false, model: 'agent-sim/claude/default', providers: [agentTurnProvider] })
    const liveFrames: ConversationLive[] = []
    const sseLives: ConversationLive[] = []
    let sseCurrentLive: ConversationLive | undefined
    t.onTestFinished(kernel.events.subscribeTransientLive((f) => { liveFrames.push(f.live) }))
    const sseHandle = kernel.events.openStream({
      send(frame) {
        const data = JSON.parse(new TextDecoder().decode(frame.data)) as Record<string, unknown>
        if (frame.name === 'conversation.live') sseLives.push((sseCurrentLive = data['live'] as ConversationLive))
        else if (frame.name === 'conversation.live.delta') sseLives.push((sseCurrentLive = applyConversationLiveDelta(sseCurrentLive, data['delta'])))
        return true
      },
      close() {},
    })
    sseHandle.goLive()
    t.onTestFinished(() => sseHandle.close())

    const conv = await kernel.conversations.createConversation({ title: 'agent-turn live model', model: 'agent-sim/claude/default' })
    await kernel.conversations.updateConversation(conv.id, { thinkingLevel: 'high' })
    await kernel.conversations.submitInput(conv.id, 'run long external tools')
    await streamStarted.promise

    const hasModel = (arr: ConversationLive[]) => arr.find((f) => f.conversationId === conv.id && f.generation?.model !== undefined)
    await waitFor(() => Boolean(hasModel(liveFrames) && hasModel(sseLives)))
    const expectedHigh = { provider: 'agent-sim', model: 'claude/default', thinkingLevel: 'high' }
    const firstLive = hasModel(liveFrames)!
    assert.ok(firstLive.text === '' && firstLive.generation?.message === undefined)
    assert.deepEqual(firstLive.generation?.model, expectedHigh)
    assert.deepEqual(hasModel(sseLives)!.generation?.model, expectedHigh)
    assert.deepEqual(kernel.events.currentSnapshot().conversationLives?.find((l) => l.conversationId === conv.id)?.generation?.model, expectedHigh)

    turnGate.resolve()
    await kernel.conversations.waitForIdle(conv.id)
    await waitFor(() => liveFrames.filter((f) => f.conversationId === conv.id).at(-1)?.generation === undefined)
    assert.equal(kernel.events.currentSnapshot().conversationLives?.find((l) => l.conversationId === conv.id), undefined)

    // Turn 2: thinkingLevel='off' omits thinkingLevel; abort clears cleanly.
    turnGate = deferred<void>()
    streamStarted = deferred<void>()
    liveFrames.length = 0
    sseLives.length = 0
    sseCurrentLive = undefined
    await kernel.conversations.updateConversation(conv.id, { thinkingLevel: 'off' })
    await kernel.conversations.submitInput(conv.id, 'second turn to abort')
    await streamStarted.promise
    await waitFor(() => Boolean(hasModel(liveFrames)))
    const secondModel = hasModel(liveFrames)!.generation!.model!
    assert.deepEqual(secondModel, { provider: 'agent-sim', model: 'claude/default' })
    assert.equal(Object.hasOwn(secondModel, 'thinkingLevel'), false)

    await kernel.conversations.abortConversation(conv.id)
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(kernel.events.currentSnapshot().conversationLives?.find((l) => l.conversationId === conv.id), undefined)
    assert.equal(observedCallCount, 2)
  })
})
