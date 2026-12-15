/**
 * Generic streaming fact contracts for ConversationLive.generation (zero rate-calculation policy in kernel):
 * 1. Pure functions: bounded projection in liveGenerationOf / deriveConversationLive;
 * 2. EventHub boundary: transient live generation shape validation and entry.taskId validation;
 * 3. Real SDK: faux provider driving ConversationTracker streaming text & tool-call arguments.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import type { ConversationEntry, ConversationLive, HelmxSnapshot } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import { ConversationTracker } from '../src/runtime/conversations.js'
import { deriveConversationLive, liveGenerationOf } from '../src/runtime/entries.js'
import { EventHub } from '../src/runtime/events.js'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { HelmxStore } from '../src/runtime/store.js'
import { makeFauxModels, useTempDir as allocTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { makeConvMeta } from './helpers/conv-fixture.js'

describe('liveGenerationOf & deriveConversationLive: bounded projection', () => {
  const cases: Array<[string, unknown, number | undefined, Parameters<typeof liveGenerationOf>[2], unknown]> = [
    ['missing message omits message', { attempt: 1 }, 7, undefined, { taskId: 7, attempt: 1 }],
    ['empty content omits message', { attempt: 3, message: { content: [] } }, 7, undefined, { taskId: 7, attempt: 3 }],
    ['undefined message omits message', { attempt: 2, message: undefined }, 7, undefined, { taskId: 7, attempt: 2 }],
    [
      'projects text/thinking/toolCall and cumulative usage.output',
      {
        attempt: 1,
        message: {
          content: [
            { type: 'thinking', thinking: 'reasoning' },
            { type: 'text', text: 'answer text' },
            { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
          ],
          usage: { input: 100, output: 42, cacheRead: 0, cacheWrite: 0 },
          timestamp: 123,
          model: 'faux/faux-1',
        },
      },
      9,
      undefined,
      {
        taskId: 9,
        attempt: 1,
        message: {
          content: [
            { type: 'thinking', thinking: 'reasoning' },
            { type: 'text', text: 'answer text' },
            { type: 'toolCall', name: 'bash', arguments: { command: 'ls' } },
          ],
          usage: { output: 42 },
        },
      },
    ],
    ['non-positive attempt omits generation', { attempt: 0 }, 7, undefined, undefined],
    ['NaN attempt omits generation', { attempt: Number.NaN }, 7, undefined, undefined],
    ['undefined gen omits generation', undefined, 7, undefined, undefined],
    ['non-positive taskId omits generation', { attempt: 1 }, 0, undefined, undefined],
    ['NaN taskId omits generation', { attempt: 1 }, Number.NaN, undefined, undefined],
    ['missing taskId omits generation', { attempt: 1 }, undefined, undefined, undefined],
    ['non-object message omits message', { attempt: 1, message: 'bad' }, 7, undefined, { taskId: 7, attempt: 1 }],
    ['non-array content omits message', { attempt: 1, message: { content: 'bad' } }, 7, undefined, { taskId: 7, attempt: 1 }],
    ['unknown/invalid chunks stripped', { attempt: 1, message: { content: [{ type: 'image', data: 'x' }, { type: 'text', text: 42 }] } }, 7, undefined, { taskId: 7, attempt: 1 }],
    ['zero usage.output omitted', { attempt: 1, message: { content: [{ type: 'text', text: 'a' }], usage: { output: 0 } } }, 7, undefined, { taskId: 7, attempt: 1, message: { content: [{ type: 'text', text: 'a' }] } }],
    ['NaN usage.output omitted', { attempt: 1, message: { content: [{ type: 'text', text: 'a' }], usage: { output: Number.NaN } } }, 7, undefined, { taskId: 7, attempt: 1, message: { content: [{ type: 'text', text: 'a' }] } }],
    [
      '0-content message still projects model + providerThinkingLevel',
      { attempt: 1, message: { content: [], provider: 'acp', model: 'claude/default', providerThinkingLevel: 'high' } },
      7,
      undefined,
      { taskId: 7, attempt: 1, model: { provider: 'acp', model: 'claude/default', thinkingLevel: 'high' } },
    ],
    [
      'explicit thinkingLevel=off omitted over fallback',
      { attempt: 1, message: { content: [{ type: 'text', text: 'ok' }], provider: 'openai', model: 'gpt-5', thinkingLevel: 'off' } },
      7,
      { provider: 'openai', model: 'gpt-5', thinkingLevel: 'high' },
      { taskId: 7, attempt: 1, model: { provider: 'openai', model: 'gpt-5' }, message: { content: [{ type: 'text', text: 'ok' }] } },
    ],
    [
      'explicit providerThinkingLevel=OFF omitted',
      { attempt: 1, message: { content: [], provider: 'openai', model: 'gpt-5', providerThinkingLevel: 'OFF' } },
      7,
      { provider: 'openai', model: 'gpt-5', thinkingLevel: 'medium' },
      { taskId: 7, attempt: 1, model: { provider: 'openai', model: 'gpt-5' } },
    ],
    [
      'inherits real reasoning level from observed fallback when message omits it',
      { attempt: 1, message: { content: [{ type: 'text', text: 'hi' }], provider: 'anthropic', model: 'claude-sonnet-4-6' } },
      7,
      { provider: 'anthropic', model: 'claude-sonnet-4-6', thinkingLevel: 'high' },
      { taskId: 7, attempt: 1, model: { provider: 'anthropic', model: 'claude-sonnet-4-6', thinkingLevel: 'high' }, message: { content: [{ type: 'text', text: 'hi' }] } },
    ],
    [
      'message providerThinkingLevel wins over fallback',
      { attempt: 1, message: { content: [], provider: 'acp', model: 'claude/claude-sonnet-4-6', providerThinkingLevel: 'medium' } },
      7,
      { provider: 'acp', model: 'claude/default', thinkingLevel: 'high' },
      { taskId: 7, attempt: 1, model: { provider: 'acp', model: 'claude/claude-sonnet-4-6', thinkingLevel: 'medium' } },
    ],
    [
      'fallback used when message undefined, normalizing off away',
      { attempt: 1 },
      7,
      { provider: 'acp', model: 'claude/default', thinkingLevel: 'off' },
      { taskId: 7, attempt: 1, model: { provider: 'acp', model: 'claude/default' } },
    ],
  ]

  it.each(cases)('%s', (_label, gen, taskId, fallback, expected) => {
    assert.deepEqual(liveGenerationOf(gen as Parameters<typeof liveGenerationOf>[0], taskId, fallback), expected)
  })

  it('deriveConversationLive binds run.taskId and projects activeObserved only on exact match', () => {
    const live = deriveConversationLive(7, { run: { taskId: 12 }, generation: { attempt: 1, message: { content: [{ type: 'text', text: '你好' }] } } }, 123)
    assert.equal(live.conversationId, 7)
    assert.equal(live.text, '你好')
    assert.deepEqual(live.generation, { taskId: 12, attempt: 1, message: { content: [{ type: 'text', text: '你好' }] } })

    const anon = deriveConversationLive(7, { generation: { attempt: 1, message: { content: [{ type: 'text', text: '你好' }] } } }, 123)
    assert.ok(anon.text === '你好' && anon.generation === undefined)
    assert.equal(deriveConversationLive(7, { generation: undefined }, 456).generation, undefined)

    const obs = { taskId: 15, attempt: 1, model: { provider: 'acp', model: 'claude/default', thinkingLevel: 'high' } }
    assert.deepEqual(deriveConversationLive(7, { run: { taskId: 15 } }, 100, undefined, undefined, obs).generation, obs)
    assert.equal(deriveConversationLive(7, {}, 100, undefined, undefined, obs).generation, undefined)
    assert.deepEqual(deriveConversationLive(7, { run: { taskId: 16 }, generation: { attempt: 1 } }, 100, undefined, undefined, obs).generation, { taskId: 16, attempt: 1 })
    assert.deepEqual(deriveConversationLive(7, { run: { taskId: 15 }, generation: { attempt: 2 } }, 100, undefined, undefined, obs).generation, { taskId: 15, attempt: 2 })
  })
})

describe('conversation.live generation event boundary validation', () => {
  const baseLive = { conversationId: 1, text: '', tools: [], updatedAt: 1 }
  const makeHub = () =>
    new EventHub({
      initialSeq: 0,
      snapshot: () => ({ bootId: 'test-boot', seq: 0, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [], conversationLives: [], nodes: [] } as HelmxSnapshot),
    })

  it('valid generation passes publishTransientLive (seq=0); durable publish rejects live & validates entry.taskId', () => {
    const hub = makeHub()
    try {
      const received: number[] = []
      hub.subscribeTransientLive((f) => received.push(f.live.generation?.attempt ?? 0))
      assert.throws(() => hub.publish('conversation.live', { live: { ...baseLive, generation: { taskId: 1, attempt: 1 } } }), (e: unknown) => e instanceof HelmxError && e.code === 'invalid_event')

      hub.publishTransientLive({ ...baseLive, generation: { taskId: 1, attempt: 1 } })
      hub.publishTransientLive({ ...baseLive, generation: { taskId: 1, attempt: 1, model: { provider: 'acp', model: 'claude/default', thinkingLevel: 'high' } } })
      hub.publishTransientLive({
        ...baseLive,
        generation: {
          taskId: 1,
          attempt: 2,
          model: { provider: 'openai', model: 'gpt-5' },
          message: { content: [{ type: 'text', text: 'a' }, { type: 'toolCall', name: 'bash', arguments: { command: 'ls' } }], usage: { output: 5 } },
        },
      })
      assert.equal(hub.seq, 0)
      assert.deepEqual(received, [1, 1, 2])

      hub.publish('conversation.entry', { conversationId: 1, entry: { id: '9', kind: 'pi.assistant', taskId: 3, model: [] } })
      hub.publish('conversation.entry', { conversationId: 1, entry: { id: '10', kind: 'pi.assistant', model: [] } })
      assert.equal(hub.seq, 2)
    } finally {
      hub.close()
    }
  })

  it('invalid generation / entry.taskId rejects explicitly without advancing seq', () => {
    const hub = makeHub()
    try {
      const rejects: unknown[] = [
        { attempt: 0 }, { attempt: 1.5 }, { attempt: '1' }, { attempt: 1 }, { taskId: 1 },
        { taskId: 0, attempt: 1 }, { taskId: 1.5, attempt: 1 }, { taskId: 1, attempt: 1, extra: true },
        { taskId: 1, attempt: 1, message: null }, { taskId: 1, attempt: 1, message: { content: 'bad' } },
        { taskId: 1, attempt: 1, message: { content: [{ type: 'unknown' }] } },
        { taskId: 1, attempt: 1, message: { content: [{ type: 'text', text: 1 }] } },
        { taskId: 1, attempt: 1, message: { content: [{ type: 'text', text: 'a', extra: 1 }] } },
        { taskId: 1, attempt: 1, message: { content: [], usage: 'bad' } },
        { taskId: 1, attempt: 1, message: { content: [], usage: { output: 0 } } },
        { taskId: 1, attempt: 1, message: { content: [], usage: { output: 5, input: 1 } } },
        { taskId: 1, attempt: 1, model: null },
        { taskId: 1, attempt: 1, model: { provider: '', model: 'm1' } },
        { taskId: 1, attempt: 1, model: { provider: 'p', model: '' } },
        { taskId: 1, attempt: 1, model: { provider: 'p', model: 'm1', thinkingLevel: '' } },
        { taskId: 1, attempt: 1, model: { provider: 'p', model: 'm1', extra: true } },
      ]
      for (const generation of rejects) {
        assert.throws(() => hub.publishTransientLive({ ...baseLive, generation } as never), HelmxError, `must reject ${JSON.stringify(generation)}`)
      }
      assert.throws(() => hub.publish('conversation.entry', { conversationId: 1, entry: { id: '9', kind: 'pi.assistant', taskId: 0, model: [] } }), HelmxError)
      assert.equal(hub.seq, 0)
    } finally {
      hub.close()
    }
  })
})

describe('ConversationTracker real SDK: live frame generation facts', () => {
  async function openThrottled(t: CleanupRegistrar) {
    const dir = allocTempDir(t, 'helmx-live-generation-')
    const db = await openHelmxDatabase(dir)
    const store = new HelmxStore(db)
    await store.load()
    const { models, faux } = makeFauxModels({ tokensPerSecond: 20 })
    const harness = await Harness.open(db.storage, { models: () => models, registry: createRegistry() }, BACKGROUND_CONTEXT)
    harness.resume()
    const lives: ConversationLive[] = []
    const entries: ConversationEntry[] = []
    const tracker = new ConversationTracker({
      harness,
      store,
      events: { onSummaryChanged: () => {}, onInputCommitted: () => {}, onAssistantText: () => {}, onTurnSettled: () => {}, onLiveChanged: (l) => lives.push(l), onEntryCommitted: (_id, e) => entries.push(e) },
    })
    const conv = await harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } }, BACKGROUND_CONTEXT)
    const id = conv.id as number
    store.upsertConv(makeConvMeta(id))
    await tracker.observe(id)
    t.onTestFinished(async () => {
      for (const { id: cid } of store.listConvs()) { await tracker.ensureContextUsage(cid); tracker.stopObserving(cid) }
      await harness.close(BACKGROUND_CONTEXT)
      const err = await store.close()
      await db.close()
      if (err !== undefined) throw new HelmxError('store_flush_failed', String(err), 500)
    })
    return { conv, harness, lives, entries, faux }
  }

  it('text streaming: live frames carry generation (stable taskId, monotonic message, cleared on settle; matches entry.taskId)', async (t) => {
    const { conv, harness, lives, entries, faux } = await openThrottled(t)
    faux.setResponses([fauxAssistantMessage('one two three four five six seven eight nine ten')])
    await conv.submit({ type: 'input', content: 'prompt' }, BACKGROUND_CONTEXT)
    await harness.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => lives.some((l) => l.generation !== undefined))

    const withGen = lives.filter((l) => l.generation !== undefined)
    assert.ok(withGen.length >= 1)
    const taskIds = new Set<number>()
    for (const l of withGen) {
      const g = l.generation!
      assert.ok(Number.isInteger(g.taskId) && g.taskId >= 1 && typeof g.attempt === 'number' && g.attempt >= 1)
      taskIds.add(g.taskId)
      for (const b of g.message?.content ?? []) assert.ok(b.type === 'text' || b.type === 'thinking' || b.type === 'toolCall')
    }
    assert.equal(taskIds.size, 1)
    const withModel = withGen.filter((l) => l.generation?.model !== undefined)
    assert.ok(withModel.length >= 1 && withModel.every((l) => l.generation?.model?.provider === 'faux' && l.generation?.model?.model === 'faux-1'))

    const assistant = entries.find((e) => e.kind === 'pi.assistant')
    assert.ok(assistant !== undefined && assistant.taskId === [...taskIds][0])

    const lens = withGen.map((l) => (l.generation?.message?.content ?? []).reduce((a, b) => a + (b.type === 'text' ? b.text.length : 0), 0))
    for (let i = 1; i < lens.length; i += 1) assert.ok(lens[i]! >= lens[i - 1]!)

    await waitFor(() => lives.at(-1)?.text === '' && lives.at(-1)?.tools.length === 0)
    assert.equal(lives.at(-1)?.generation, undefined)
  })

  it('pure tool-call streaming: live frames flow as arguments grow with bounded argument projection', async (t) => {
    const { conv, harness, lives, faux } = await openThrottled(t)
    faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: 'echo one two three four five six seven eight nine ten' })], { stopReason: 'toolUse' })])
    await conv.submit({ type: 'input', content: 'run command' }, BACKGROUND_CONTEXT)
    await harness.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => lives.some((l) => l.generation?.message !== undefined))

    const argFrames = lives.filter((l) => (l.generation?.message?.content ?? []).some((b) => b.type === 'toolCall'))
    assert.ok(argFrames.length >= 1)
    const call = argFrames.at(-1)!.generation!.message!.content.find((b) => b.type === 'toolCall') as { name: string; arguments?: unknown }
    assert.ok(call.name === 'bash' && call.arguments !== undefined)
  })
})
