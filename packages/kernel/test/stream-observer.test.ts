/**
 * Raw stream observer (`ModelStreamObserver` / `wrapModelsForStreamObservation` / `EventHub.dispatchTransientStream`)
 * unit and integration tests:
 * - CJK/fullwidth character scanner (`countDeltaChars`);
 * - Content-free `conversation.stream` emission across text / thinking / toolCall streams;
 * - Proxy forwarding (`stream.result()` private fields stay bound to underlying stream);
 * - Unregistered callers (`completeSimple` compaction, missing signal) emit zero events;
 * - Early loop exit / abort / synchronous open error emit terminal `response_end`;
 * - `EventHub.dispatchTransientStream` delivers internally with `seq === 0` and zero SSE broadcast;
 * - Real `KernelRuntime` + `faux` provider integration: fires on short non-thinking & toolCall turns, silent during compaction.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import { createModels, createProvider } from '@earendil-works/pi-ai/models'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationStreamEvent, HelmxEventFrame } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import { EventHub } from '../src/runtime/events.js'
import { ModelStreamObserver, countDeltaChars, wrapModelsForStreamObservation } from '../src/runtime/stream-observer.js'
import { cleanupDir, makeTempDir, waitFor } from './helpers.js'
import { openRuntime } from './helpers/runtime-fixture.js'

let root: string

before(async () => {
  root = await makeTempDir('helmx-stream-observer-')
}, { timeout: 60_000 })

after(async () => {
  await cleanupDir(root)
}, { timeout: 60_000 })

function dummyAssistant(stopReason: AssistantMessage['stopReason'], outputUsage = 0): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'faux',
    provider: 'test',
    model: 'm1',
    usage: {
      input: 10,
      output: outputUsage,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 10 + outputUsage,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 1000,
  }
}

describe('countDeltaChars', { timeout: 60_000 }, () => {
  it('counts ASCII, CJK/fullwidth, mixed text, and JSON deltas accurately', { timeout: 60_000 }, () => {
    assert.deepEqual(countDeltaChars(''), { chars: 0, cjkChars: 0 })
    assert.deepEqual(countDeltaChars('hello world!'), { chars: 12, cjkChars: 0 })
    assert.deepEqual(countDeltaChars('你好世界！'), { chars: 5, cjkChars: 5 })
    assert.deepEqual(countDeltaChars('hi 你好 123'), { chars: 9, cjkChars: 2 })
    assert.deepEqual(countDeltaChars('{"cmd":"ls -la"}'), { chars: 16, cjkChars: 0 })
  })
})

describe('ModelStreamObserver + wrapModelsForStreamObservation', { timeout: 60_000 }, () => {
  it('emits content-free events for thinking, text, and toolCall streams and preserves stream.result()', { timeout: 60_000 }, async () => {
    let tick = 100
    const emitted: ConversationStreamEvent[] = []
    const observer = new ModelStreamObserver({
      emit: (ev) => emitted.push(ev),
      now: () => {
        tick += 10
        return tick
      },
    })

    const provider = createProvider({
      id: 'obs-test',
      name: 'Observer Test',
      baseUrl: 'http://localhost:0',
      auth: { apiKey: { name: 'none', resolve: async () => ({ auth: { apiKey: 'k' }, source: 'test' }) } },
      models: [
        {
          id: 'm1',
          name: 'M1',
          api: 'obs-api' as Api,
          provider: 'obs-test',
          baseUrl: 'http://localhost:0',
          reasoning: true,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_000,
          maxTokens: 4096,
        },
      ],
      api: {
        stream: () => createAssistantMessageEventStream(),
        streamSimple: (_model, _ctx, _opts) => {
          const stream = createAssistantMessageEventStream()
          queueMicrotask(() => {
            const partial = dummyAssistant('stop', 0)
            stream.push({ type: 'start', partial })
            partial.content = [{ type: 'thinking', thinking: '' }]
            stream.push({ type: 'thinking_start', contentIndex: 0, partial })
            stream.push({ type: 'thinking_delta', contentIndex: 0, delta: '思考ab', partial })
            stream.push({ type: 'thinking_end', contentIndex: 0, content: '思考ab', partial })
            partial.content.push({ type: 'text', text: '' })
            stream.push({ type: 'text_start', contentIndex: 1, partial })
            stream.push({ type: 'text_delta', contentIndex: 1, delta: '回复', partial })
            stream.push({ type: 'text_end', contentIndex: 1, content: '回复', partial })
            partial.content.push({ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} })
            stream.push({ type: 'toolcall_start', contentIndex: 2, partial })
            stream.push({ type: 'toolcall_delta', contentIndex: 2, delta: '{"cmd":"pwd"}', partial })
            stream.push({
              type: 'toolcall_end',
              contentIndex: 2,
              toolCall: { type: 'toolCall', id: 'c1', name: 'bash', arguments: { cmd: 'pwd' } },
              partial,
            })
            const finalMsg = dummyAssistant('toolUse', 35)
            stream.push({ type: 'done', reason: 'toolUse', message: finalMsg })
            stream.end(finalMsg)
          })
          return stream
        },
      },
    })

    const baseModels = createModels()
    baseModels.setProvider(provider)
    const wrapped = wrapModelsForStreamObservation(baseModels, () => observer)
    const model = wrapped.getModel('obs-test', 'm1')! as Model<Api>
    const ac = new AbortController()

    observer.registerRequest(ac.signal, { conversationId: 9, taskId: 42, attempt: 1 })
    const stream = wrapped.streamSimple(model, { messages: [] }, { signal: ac.signal })
    const seenTypes: string[] = []
    for await (const ev of stream) {
      seenTypes.push(ev.type)
    }
    const result = await stream.result()
    assert.equal(result.stopReason, 'toolUse')
    assert.equal(result.usage.output, 35)
    assert.ok(seenTypes.includes('toolcall_delta'))

    // Verify no text/thinking/tool arguments leak into emitted events.
    const serialized = JSON.stringify(emitted)
    assert.equal(serialized.includes('思考'), false)
    assert.equal(serialized.includes('回复'), false)
    assert.equal(serialized.includes('pwd'), false)

    assert.deepEqual(
      emitted.map((e) => e.kind),
      [
        'request_start',
        'block_start',
        'delta',
        'block_end',
        'block_start',
        'delta',
        'block_end',
        'block_start',
        'delta',
        'block_end',
        'response_end',
      ],
    )
    const toolStart = emitted[7]!
    assert.equal(toolStart.kind, 'block_start')
    assert.equal(toolStart.blockType, 'toolCall')
    assert.equal(toolStart.chars, 'bash'.length)
    assert.equal(toolStart.cjkChars, 0)

    const thinkDelta = emitted[2]!
    assert.equal(thinkDelta.kind, 'delta')
    assert.equal(thinkDelta.blockType, 'thinking')
    assert.deepEqual({ chars: thinkDelta.chars, cjkChars: thinkDelta.cjkChars }, { chars: 4, cjkChars: 2 })

    const end = emitted[10]!
    assert.equal(end.kind, 'response_end')
    assert.equal(end.stopReason, 'toolUse')
    assert.equal(end.usageOutput, 35)

    // Unregistered calls (e.g. compaction completeSimple or missing signal) emit zero events.
    emitted.length = 0
    await wrapped.completeSimple(model, { messages: [] })
    assert.equal(emitted.length, 0)
  })

  it('emits terminal response_end on early loop exit / abort and synchronous open failures', { timeout: 60_000 }, async () => {
    const emitted: ConversationStreamEvent[] = []
    const observer = new ModelStreamObserver({
      emit: (ev) => emitted.push(ev),
      now: () => 500,
    })

    const ac = new AbortController()
    observer.registerRequest(ac.signal, { conversationId: 3, taskId: 1, attempt: 1 })
    const meta = observer.consumeRequest(ac.signal)!
    const stream = observer.observeStream(meta, ac.signal, () => {
      const s = createAssistantMessageEventStream()
      queueMicrotask(() => {
        const partial = dummyAssistant('stop', 0)
        partial.content = [{ type: 'text', text: '' }]
        s.push({ type: 'text_start', contentIndex: 0, partial })
        s.push({ type: 'text_delta', contentIndex: 0, delta: 'abc', partial })
        s.end(dummyAssistant('aborted', 0))
      })
      return s
    })

    ac.abort()
    for await (const ev of stream) {
      if (ev.type === 'text_delta') break
    }
    const last = emitted.at(-1)
    assert.equal(last?.kind, 'response_end')
    assert.equal(last?.stopReason, 'aborted')

    emitted.length = 0
    assert.throws(() => {
      observer.observeStream({ conversationId: 3, taskId: 2, attempt: 1 }, undefined, () => {
        throw new Error('sync open boom')
      })
    }, /sync open boom/)
    assert.deepEqual(
      emitted.map((e) => e.kind),
      ['request_start', 'response_end'],
    )
    assert.equal((emitted[1] as Extract<ConversationStreamEvent, { kind: 'response_end' }>).stopReason, 'error')
  })
})

describe('EventHub.dispatchTransientStream', { timeout: 60_000 }, () => {
  it('delivers internally with seq=0 and zero SSE broadcast, while EventHub.publish rejects conversation.stream', { timeout: 60_000 }, () => {
    const hub = new EventHub({
      initialSeq: 0,
      snapshot: () => ({ seq: 0, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] }),
    })
    const durable: HelmxEventFrame[] = []
    const internal: unknown[] = []
    hub.subscribe((f) => durable.push(f))
    hub.setHostDispatcher((ev) => {
      internal.push(ev)
    })

    const sample: ConversationStreamEvent = {
      type: 'conversation.stream',
      kind: 'delta',
      conversationId: 7,
      taskId: 11,
      attempt: 1,
      blockType: 'toolCall',
      chars: 18,
      cjkChars: 0,
      at: 1234,
    }

    assert.throws(() => hub.publish('conversation.stream', sample), HelmxError)
    hub.dispatchTransientStream(sample)

    assert.equal(hub.seq, 0)
    assert.equal(durable.length, 0)
    assert.equal(internal.length, 1)
    assert.deepEqual(internal[0], sample)
    hub.close()
  })
})

describe('KernelRuntime real conversation.stream integration', { timeout: 60_000 }, () => {
  it('emits conversation.stream on short non-thinking & toolCall turns, and stays silent during compaction', { timeout: 60_000 }, async () => {
    const dir = join(root, 'kernel-stream-e2e')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    const streamEvents: ConversationStreamEvent[] = []
    try {
      await kernel.plugins.register({
        id: 'test:echo-tool',
        definePlugin(ctx) {
          ctx.host.onEvent('conversation.stream', (ev) => {
            streamEvents.push(ev)
          })
          ctx.tool({
            name: 'fast_echo',
            description: 'fast test tool',
            inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false },
            execute: async () => ({ output: [{ type: 'text', text: 'ok' }] }),
          })
        },
      })

      const conv = await kernel.conversations.createConversation({ title: 'stream integration' })

      // 1. Short non-thinking reply + toolCall round
      kernel.__faux.setResponses([
        fauxAssistantMessage([fauxToolCall('fast_echo', { q: 'hi' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('short non-thinking reply'),
      ])
      await kernel.conversations.submitInput(conv.id, 'run fast tool')
      await kernel.conversations.waitForIdle(conv.id)

      const convEvents = streamEvents.filter((e) => e.conversationId === conv.id)
      assert.ok(convEvents.some((e) => e.kind === 'request_start'))
      assert.ok(convEvents.some((e) => e.kind === 'block_start' && e.blockType === 'toolCall'))
      assert.ok(convEvents.some((e) => e.kind === 'delta' && e.blockType === 'toolCall'))
      assert.ok(convEvents.some((e) => e.kind === 'block_start' && e.blockType === 'text'))
      assert.ok(convEvents.some((e) => e.kind === 'delta' && e.blockType === 'text'))
      assert.ok(convEvents.some((e) => e.kind === 'response_end' && e.stopReason === 'toolUse'))
      assert.ok(convEvents.some((e) => e.kind === 'response_end' && e.stopReason === 'stop'))

      // 2. Compaction (completeSimple) must NOT emit conversation.stream events
      const big = 'context chunk '.repeat(3500)
      kernel.__faux.setResponses([
        fauxAssistantMessage('c1 ok'),
        fauxAssistantMessage('c2 ok'),
        fauxAssistantMessage('c3 ok'),
        fauxAssistantMessage('compaction summary text'),
      ])
      for (const label of ['c1', 'c2', 'c3']) {
        await kernel.conversations.submitInput(conv.id, `${label}: ${big}`)
        await kernel.conversations.waitForIdle(conv.id)
      }
      const countBeforeCompact = streamEvents.length
      await kernel.conversations.compactConversation(conv.id)
      await waitFor(() => kernel.conversations.getConversation(conv.id).contextUsage?.compacting === undefined, 20_000)
      assert.equal(streamEvents.length, countBeforeCompact, 'compaction completeSimple must never emit conversation.stream')
    } finally {
      await kernel.close()
    }
  })
})
