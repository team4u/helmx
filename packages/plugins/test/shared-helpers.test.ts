import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  HelmxError,
  errorMessageOf as protocolErrorMessageOf,
  type ConversationSummary,
  type ModelCatalog,
} from '@helmx/protocol'
import { createMemoryPluginKvHandle, deferred, makeConversationSummary } from './helpers/plugin-test-env.js'
import {
  asConversationEntryEvent,
  asDeletedConversationId,
  createKeyedQueue,
  createSerialQueue,
  errorMessageOf,
  getConversationOrUndefined,
  ignoreConversationNotFound,
  isConversationNotFoundError,
  isTopLevelHumanConversation,
  listAllKvEntries,
  normalizeThinkingLevel,
  reportPluginError,
  resolveCatalogExecutionMode,
  resolveTargetConversationId,
} from '../src/shared-helpers.js'

const sampleConv = (overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversationSummary({ id: 1, title: 'test', ...overrides })

test('normalizeThinkingLevel trims levels and omits blank or disabled effort', () => {
  for (const level of [undefined, '', '  ', 'off', ' off ']) assert.equal(normalizeThinkingLevel(level), undefined)
  assert.equal(normalizeThinkingLevel(' high '), 'high')
  assert.equal(normalizeThinkingLevel('custom'), 'custom')
})

test('resolveTargetConversationId resolves explicit/context and rejects conflicts or missing', () => {
  assert.equal(resolveTargetConversationId(5, {}), 5)
  assert.equal(resolveTargetConversationId(undefined, { conversationId: 9 }), 9)
  assert.equal(resolveTargetConversationId(9, { conversationId: 9 }), 9)

  assert.throws(
    () => resolveTargetConversationId(5, { conversationId: 9 }),
    (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
  )
  assert.throws(
    () => resolveTargetConversationId(undefined, {}),
    (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
  )
})

test('asDeletedConversationId strictly requires type === "conversation.deleted" and positive int', () => {
  assert.equal(asDeletedConversationId({ type: 'conversation.deleted', conversationId: 42 }), 42)
  assert.equal(asDeletedConversationId({ conversationId: 42 }), undefined)
  assert.equal(asDeletedConversationId({ type: 'conversation.upsert', conversationId: 42 }), undefined)
  assert.equal(asDeletedConversationId({ type: 'conversation.deleted', conversationId: 0 }), undefined)
  assert.equal(asDeletedConversationId({ type: 'conversation.deleted', conversationId: -1 }), undefined)
  assert.equal(asDeletedConversationId({ type: 'conversation.deleted', conversationId: 1.5 }), undefined)
})

test('asConversationEntryEvent strictly validates conversation.entry payload', () => {
  assert.deepEqual(
    asConversationEntryEvent({
      type: 'conversation.entry',
      conversationId: 7,
      entry: { id: 42, kind: 'pi.assistant' },
    }),
    { conversationId: 7, entryId: 42, kind: 'pi.assistant' },
  )
  assert.equal(asConversationEntryEvent({ conversationId: 7, entry: { kind: 'pi.assistant' } }), undefined)
  assert.equal(asConversationEntryEvent({ type: 'conversation.entry', conversationId: 7, entry: { id: '42', kind: 'pi.assistant' } }), undefined)
  assert.equal(asConversationEntryEvent({ type: 'conversation.entry', conversationId: 7, entry: { kind: '' } }), undefined)
  assert.equal(asConversationEntryEvent({ type: 'conversation.entry', conversationId: 0, entry: { kind: 'x' } }), undefined)
})

test('getConversationOrUndefined & ignoreConversationNotFound accept both status=404 and code=not_found', async () => {
  const byStatus = new HelmxError('missing', 'missing', 404)
  const byCode = new HelmxError('not_found', 'missing', 500)
  const unexpected = new HelmxError('internal', 'boom', 500)

  assert.equal(getConversationOrUndefined(() => { throw byStatus }, 1), undefined)
  assert.equal(getConversationOrUndefined(() => { throw byCode }, 1), undefined)
  assert.equal(getConversationOrUndefined(() => sampleConv({ id: 3 }), 0), undefined)
  assert.equal(getConversationOrUndefined({ getConversation: (id) => sampleConv({ id }) }, 3)?.id, 3)
  assert.throws(() => getConversationOrUndefined(() => { throw unexpected }, 1), unexpected)

  assert.equal(ignoreConversationNotFound(() => { throw byStatus }), undefined)
  assert.equal(ignoreConversationNotFound(() => { throw byCode }), undefined)
  assert.equal(ignoreConversationNotFound(() => 123), 123)
  assert.throws(() => ignoreConversationNotFound(() => { throw unexpected }), unexpected)

  assert.equal(await ignoreConversationNotFound(Promise.reject(byCode)), undefined)
  assert.equal(await ignoreConversationNotFound(async () => { throw byStatus }), undefined)
  assert.equal(await ignoreConversationNotFound(async () => 'ok'), 'ok')
  await assert.rejects(ignoreConversationNotFound(Promise.reject(unexpected)), unexpected)
  assert.equal(isConversationNotFoundError(byCode), true)
  assert.equal(isConversationNotFoundError(unexpected), false)
})

test('listAllKvEntries terminates safely when backend returns repeated or cycling cursors', () => {
  const stuck = createMemoryPluginKvHandle<string>()
  stuck.list = () => ({ items: [{ key: 'a', value: 'va', updatedAt: 1 }], nextCursor: 'stuck' })
  assert.deepEqual(listAllKvEntries(stuck), [{ key: 'a', value: 'va' }, { key: 'a', value: 'va' }])

  const cycle = createMemoryPluginKvHandle<number>()
  let calls = 0
  cycle.list = opts => {
    calls += 1
    const value = opts?.cursor === undefined ? 1 : opts.cursor === 'c1' ? 2 : 3
    return { items: [{ key: String(value), value, updatedAt: 1 }], nextCursor: value === 2 ? 'c2' : 'c1' }
  }
  assert.deepEqual(listAllKvEntries(cycle), [{ key: '1', value: 1 }, { key: '2', value: 2 }, { key: '3', value: 3 }])
  assert.equal(calls, 3)
})

test('createKeyedQueue serializes same key FIFO, runs distinct keys concurrently, and drains', async () => {
  const queue = createKeyedQueue<number>()
  const log: string[] = []
  const firstGate = deferred<void>()

  const p1 = queue.enqueue(1, async () => {
    log.push('1a:start')
    await firstGate.promise
    log.push('1a:end')
    return 'a'
  })
  const p2 = queue.enqueue(1, async () => {
    log.push('1b')
    return 'b'
  })
  const p3 = queue.enqueue(2, async () => {
    log.push('2a')
    return 'c'
  })

  await p3
  assert.deepEqual(log, ['1a:start', '2a'])
  firstGate.resolve()
  assert.equal(await p1, 'a')
  assert.equal(await p2, 'b')
  assert.deepEqual(log, ['1a:start', '2a', '1a:end', '1b'])

  let drained = false
  void queue.enqueue(3, async () => {
    await new Promise((r) => setTimeout(r, 10))
    drained = true
  })
  await queue.drain()
  assert.equal(drained, true)
})

test('isTopLevelHumanConversation checks undefined parent and human ownership', () => {
  assert.equal(isTopLevelHumanConversation(undefined), false)
  assert.equal(isTopLevelHumanConversation(sampleConv()), true)
  assert.equal(isTopLevelHumanConversation(sampleConv({ ownedBy: 'human' })), true)
  assert.equal(isTopLevelHumanConversation(sampleConv({ ownedBy: 'helmx' })), false)
  assert.equal(isTopLevelHumanConversation(sampleConv({ parentConversationId: 99 })), false)
})

test('reportPluginError redacts title and detail before notification emission and swallows emit errors', () => {
  const redact = (s: string) => s.replace(/sk-secret/g, '[REDACTED]')
  for (const [input, level, title, detail] of [
    [{ title: 'job sk-secret failed', detail: new Error('token sk-secret leaked') }, 'error', 'job [REDACTED] failed', 'token [REDACTED] leaked'],
    [{ title: 'warn sk-secret', detail: 'detail sk-secret', level: 'warning' }, 'warning', 'warn [REDACTED]', 'detail [REDACTED]'],
  ] as const) {
    const emitted: unknown[] = []
    const msg = reportPluginError({ redact, emitEvent(type: string, payload: unknown) { emitted.push({ type, payload }) } }, {
      ...input, logTag: 'test-plugin', bodyPrefix: '[test]', log: false,
    })
    assert.equal(msg, detail)
    assert.deepEqual(emitted, [{
      type: 'notification', payload: { type: 'notification', level, title, body: `[test] ${title}：${detail}` },
    }])
  }

  assert.equal(errorMessageOf, protocolErrorMessageOf, 'shared-helpers must re-export canonical @helmx/protocol errorMessageOf')
  assert.equal(errorMessageOf(new Error('err-msg')), 'err-msg')
  assert.equal(errorMessageOf('plain-str'), 'plain-str')
  assert.doesNotThrow(() =>
    reportPluginError(
      {
        redact,
        emitEvent: () => { throw new Error('sse closed sk-secret') },
      },
      { title: 't', detail: 'sk-secret', log: false },
    ),
  )
})

test('createSerialQueue executes FIFO, isolates rejections, and drains pending work', async () => {
  const queue = createSerialQueue()
  const log: string[] = []
  const firstGate = deferred<void>()

  const p1 = queue.enqueue(async () => {
    log.push('first:start')
    await firstGate.promise
    log.push('first:fail')
    throw new Error('boom')
  })
  const p2 = queue.enqueue(async () => {
    log.push('second')
    return 'ok'
  })

  firstGate.resolve()
  await assert.rejects(p1, /boom/)
  assert.equal(await p2, 'ok')
  assert.deepEqual(log, ['first:start', 'first:fail', 'second'])

  let finished = false
  void queue.enqueue(async () => {
    await new Promise((r) => setTimeout(r, 10))
    finished = true
  })
  await queue.drain()
  assert.equal(finished, true)
})

test('resolveCatalogExecutionMode resolves direct models, tier executionMode overrides, tier targets, and llm fallbacks', () => {
  const catalog: ModelCatalog = {
    defaultModel: 'openai/gpt-4o',
    thinkingLevels: {},
    models: [
      { provider: 'openai', modelId: 'gpt-4o', executionMode: 'llm', available: true },
      { provider: 'acp', modelId: 'codex/o3', executionMode: 'agent_turn', available: true },
    ],
    modelTiers: [
      { id: 'explicit-acp', model: 'openai/gpt-4o', executionMode: 'agent_turn', description: 'explicit', available: true },
      { id: 'inherited-acp', model: 'acp/codex/o3', description: 'inherited', available: true },
      { id: 'llm-tier', model: 'openai/gpt-4o', description: 'llm', available: true },
    ],
  }

  for (const model of [undefined, '   ', 'openai/gpt-4o', 'unknown/model', 'tier/llm-tier', 'tier/missing']) {
    assert.equal(resolveCatalogExecutionMode(catalog, model), 'llm', model)
  }
  for (const model of ['  acp/codex/o3  ', 'tier/explicit-acp', 'tier/inherited-acp']) {
    assert.equal(resolveCatalogExecutionMode(catalog, model), 'agent_turn', model)
  }
})
