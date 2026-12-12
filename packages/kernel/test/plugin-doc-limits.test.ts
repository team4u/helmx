/**
 * Size guard tests for plugin docs (doc / sessionDoc initial / set / update):
 * - Exceeding PLUGIN_DOC_MAX_JSON_BYTES (2 MiB) rejects explicitly (413 plugin_doc_too_large) BEFORE
 *   updating mirror, durable store, or public events;
 * - Exact boundary values succeed; constructor maxDocJsonBytes override works; unserializable values fail explicitly.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError, type PluginDocHandle, type PluginSessionDocHandle } from '@helmx/protocol'
import { PLUGIN_DOC_MAX_JSON_BYTES, type PluginHostBackend } from '../src/plugins/index.js'
import { PluginDocRegistry } from '../src/plugins/doc-registry.js'
import { MemoryDocStore, assertRejectsCode } from './helpers.js'
import { MemorySessionDocStore, createTestPluginHost, throwsCode } from './helpers/plugins-fixture.js'

function setupHost(hostOverrides?: Partial<PluginHostBackend>) {
  const sessionDocs = new MemorySessionDocStore()
  const { host, docs, eventPayloads: events } = createTestPluginHost({
    sessionDocs,
    hostOverrides: {
      getConversation: () => {
        throw new HelmxError('not_found', 'unused', 404)
      },
      ...hostOverrides,
    },
  })
  return { host, docs, sessionDocs, events }
}

test('doc initial exceeds limit: register rejects with plugin_doc_too_large and complete details', async () => {
  const { host, docs } = setupHost()
  const big = 'x'.repeat(PLUGIN_DOC_MAX_JSON_BYTES)
  const err = (await assertRejectsCode(
    () => host.register({ id: 'p:big', definePlugin: (ctx) => { ctx.doc('big', big) } }),
    'plugin_doc_too_large',
    413,
  )) as HelmxError
  assert.deepEqual(
    { ...(err.details as Record<string, unknown>) },
    {
      pluginId: 'p:big',
      name: 'big',
      kind: 'doc',
      bytes: PLUGIN_DOC_MAX_JSON_BYTES + 2,
      maxBytes: PLUGIN_DOC_MAX_JSON_BYTES,
    },
  )
  assert.equal(host.list().length, 0)
  assert.equal(docs.store.size, 0)
})

test('doc set/update exceeds limit: rejects leaving prior value unchanged, skips store and events', async () => {
  let handle: PluginDocHandle<{ keep: string; blob?: string }> | undefined
  const { host, docs, events } = setupHost()
  await host.register({
    id: 'p:doc',
    definePlugin: (ctx) => { handle = ctx.doc('state', { keep: 'old' }, { public: true }) },
  })
  const h = handle!
  h.set({ keep: 'v1' })
  assert.ok(events.some((e) => e.type === 'plugin.doc.updated'))
  const baseline = events.length

  const err = throwsCode(
    () => h.set({ keep: 'v2', blob: 'y'.repeat(PLUGIN_DOC_MAX_JSON_BYTES) }),
    'plugin_doc_too_large',
    413,
  )
  assert.equal((err.details as { kind: string }).kind, 'doc')
  assert.equal(h.get().keep, 'v1', 'prior value stays intact')
  assert.deepEqual(docs.store.get('p:doc:state'), { keep: 'v1' })
  assert.equal(events.length, baseline, 'oversized write must not publish plugin.doc.updated')

  throwsCode(
    () => h.update((s) => ({ ...s, blob: 'z'.repeat(PLUGIN_DOC_MAX_JSON_BYTES) })),
    'plugin_doc_too_large',
    413,
  )
  assert.deepEqual(h.get(), { keep: 'v1' })
  assert.deepEqual(docs.store.get('p:doc:state'), { keep: 'v1' })
  assert.equal(events.length, baseline)
})

test('doc boundary: serialized JSON exactly equal to cap succeeds', async () => {
  let handle: PluginDocHandle<string> | undefined
  const { host } = setupHost()
  await host.register({ id: 'p:edge', definePlugin: (ctx) => { handle = ctx.doc('edge', '') } })
  const h = handle!
  h.set('a'.repeat(PLUGIN_DOC_MAX_JSON_BYTES - 2))
  assert.equal(h.get().length, PLUGIN_DOC_MAX_JSON_BYTES - 2)
  h.update(() => 'b'.repeat(PLUGIN_DOC_MAX_JSON_BYTES - 2))
  assert.equal(h.get()[0], 'b')
})

test('sessionDoc initial exceeds limit: register rejects with plugin_doc_too_large', async () => {
  const { host, sessionDocs } = setupHost()
  const err = (await assertRejectsCode(
    () =>
      host.register({
        id: 'p:sbig',
        definePlugin: (ctx) => { ctx.sessionDoc('big', 'q'.repeat(PLUGIN_DOC_MAX_JSON_BYTES)) },
      }),
    'plugin_doc_too_large',
    413,
  )) as HelmxError
  const details = err.details as Record<string, unknown>
  assert.equal(details.kind, 'sessionDoc')
  assert.equal(details.pluginId, 'p:sbig')
  assert.equal(details.maxBytes, PLUGIN_DOC_MAX_JSON_BYTES)
  assert.equal(sessionDocs.store.size, 0)
})

test('sessionDoc set/update exceeds limit: rejects leaving prior value intact, skips store/events', async () => {
  let handle: PluginSessionDocHandle<{ n: number; blob?: string }> | undefined
  const { host, sessionDocs, events } = setupHost({
    getConversation: (id: number) => {
      if (id !== 7) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      return { id } as never
    },
  })
  await host.register({
    id: 'p:sdoc',
    definePlugin: (ctx) => { handle = ctx.sessionDoc('runs', { n: 0 }, { public: true }) },
  })
  const h = handle!
  h.set(7, { n: 1 })
  const baseline = events.length

  const err = throwsCode(
    () => h.set(7, { n: 2, blob: 'w'.repeat(PLUGIN_DOC_MAX_JSON_BYTES) }),
    'plugin_doc_too_large',
    413,
  )
  const details = err.details as Record<string, unknown>
  assert.equal(details.kind, 'sessionDoc')
  assert.equal(details.conversationId, 7)
  assert.deepEqual(h.get(7), { n: 1 })
  assert.equal(sessionDocs.store.get('p:sdoc\x00runs\x007'), JSON.stringify({ n: 1 }))
  assert.equal(events.length, baseline)

  throwsCode(
    () => h.update(7, (s) => ({ ...s, blob: 'v'.repeat(PLUGIN_DOC_MAX_JSON_BYTES) })),
    'plugin_doc_too_large',
    413,
  )
  assert.deepEqual(h.get(7), { n: 1 })
  assert.equal(events.length, baseline)
})

test('sessionDoc boundary: serialized JSON exactly equal to cap succeeds', async () => {
  let handle: PluginSessionDocHandle<string> | undefined
  const { host } = setupHost({ getConversation: (id: number) => ({ id } as never) })
  await host.register({ id: 'p:sedge', definePlugin: (ctx) => { handle = ctx.sessionDoc('edge', '') } })
  const h = handle!
  h.set(3, 'c'.repeat(PLUGIN_DOC_MAX_JSON_BYTES - 2))
  assert.equal(h.get(3).length, PLUGIN_DOC_MAX_JSON_BYTES - 2)
})

test('maxDocJsonBytes constructor parameter enforces smaller cap without breaking existing API', () => {
  const store = new MemoryDocStore()
  const registry = new PluginDocRegistry(store, () => {}, { maxDocJsonBytes: 64 })
  const handle = registry.registerDoc('p:small', 'blob', '', undefined, () => {})
  handle.set('a'.repeat(61))
  const err = throwsCode(() => handle.set('a'.repeat(63)), 'plugin_doc_too_large', 413)
  assert.equal((err.details as { maxBytes: number }).maxBytes, 64)
  assert.equal(handle.get().length, 61)
  assert.equal(store.get('p:small:blob', '').length, 61)
})

test('default cap constant is 2 MiB; unserializable values keep existing explicit failures', async () => {
  assert.equal(PLUGIN_DOC_MAX_JSON_BYTES, 2 * 1024 * 1024)
  let handle: PluginDocHandle<unknown> | undefined
  const { host } = setupHost()
  await host.register({ id: 'p:json', definePlugin: (ctx) => { handle = ctx.doc('val', 0) } })
  const h = handle!
  throwsCode(() => h.set(undefined), 'invalid_json_value')
  const circular: Record<string, unknown> = {}
  circular.self = circular
  throwsCode(() => h.set(circular), 'invalid_json_value')
})

test('sessionDoc set/update serializes JSON once and preserves full isolation across boundaries', () => {
  const sStore = new MemorySessionDocStore()
  const emittedSession: Array<{ value: { nested: { n: number } }; deleted?: boolean }> = []
  const emittedGlobal: Array<{ nested: { n: number } }> = []
  const registry = new PluginDocRegistry(
    new MemoryDocStore(),
    (_pluginId, _name, value) => { emittedGlobal.push(value as { nested: { n: number } }) },
    {
      sessionStore: sStore,
      assertConversationExists: () => {},
      emitSessionDocUpdated: (doc) => {
        emittedSession.push({ value: doc.value as { nested: { n: number } }, deleted: doc.deleted })
      },
    },
  )

  const durableSess = registry.registerSessionDoc('p:opt', 'durable', { nested: { n: 0 } }, { public: true }, () => {})
  const transientSess = registry.registerSessionDoc(
    'p:opt',
    'transient',
    { nested: { n: 0 } },
    { public: true, durable: false },
    () => {},
  )
  const transientDoc = registry.registerDoc(
    'p:opt',
    'tglobal',
    { nested: { n: 0 } },
    { public: true, durable: false },
    () => {},
  )

  const origStringify = JSON.stringify
  let stringifyCalls = 0
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    stringifyCalls += 1
    return origStringify(...args)
  }) as typeof JSON.stringify
  try {
    durableSess.set(1, { nested: { n: 10 } })
    assert.equal(stringifyCalls, 1, 'sessionDoc.set must serialize JSON only once')
    durableSess.update(1, (cur) => ({ nested: { n: cur.nested.n + 5 } }))
    assert.equal(stringifyCalls, 2, 'sessionDoc.update must serialize JSON only once')
  } finally {
    JSON.stringify = origStringify
  }
  assert.equal(sStore.get('p:opt', 'durable', 1), '{"nested":{"n":15}}')
  assert.deepEqual(durableSess.get(1), { nested: { n: 15 } })

  const input = { nested: { n: 1 } }
  transientSess.set(1, input)
  input.nested.n = 999
  emittedSession.at(-1)!.value.nested.n = 888
  transientSess.get(1).nested.n = 777
  assert.deepEqual(transientSess.get(1), { nested: { n: 1 } })

  transientSess.update(1, (cur) => {
    cur.nested.n = 555
    return { nested: { n: 2 } }
  })
  assert.deepEqual(transientSess.get(1), { nested: { n: 2 } })

  transientSess.delete(1)
  emittedSession.at(-1)!.value.nested.n = 666
  assert.deepEqual(transientSess.get(1), { nested: { n: 0 } })

  transientDoc.set({ nested: { n: 3 } })
  emittedGlobal.at(-1)!.nested.n = 444
  transientDoc.get().nested.n = 333
  assert.deepEqual(transientDoc.get(), { nested: { n: 3 } })
})
