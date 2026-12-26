/**
 * Size guard and JSON serialization tests for `ctx.doc` and `ctx.sessionDoc`:
 * 2 MiB default cap (`413 plugin_doc_too_large`), exact boundary success, custom `maxDocJsonBytes`,
 * unserializable values, single-pass JSON serialization, and transient boundary clone isolation.
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError, type PluginDocHandle, type PluginSessionDocHandle } from '@helmx/protocol'
import { PLUGIN_DOC_MAX_JSON_BYTES, type PluginHostBackend } from '../src/plugins/index.js'
import { PluginDocRegistry } from '../src/plugins/doc-registry.js'
import { createPluginDoctorHost } from '../src/plugins/plugin-doctor-host.js'
import { MemoryDocStore, useTempDir } from './helpers.js'
import { makeTestPlugin, MemorySessionDocStore, createTestPluginHost } from './helpers/plugin-fixture.js'

const MAX = PLUGIN_DOC_MAX_JSON_BYTES

function setupHost(hostOverrides?: Partial<PluginHostBackend>) {
  const sessionDocs = new MemorySessionDocStore()
  const { host, docs, eventPayloads: events } = createTestPluginHost({
    sessionDocs,
    hostOverrides: {
      getConversation: () => { throw new HelmxError('not_found', 'unused', 404) },
      ...hostOverrides,
    },
  })
  return { host, docs, sessionDocs, events }
}

test('doctor reads an unwritten durable document with the same JSON isolation as the runtime', async (t) => {
  const doctor = createPluginDoctorHost(useTempDir(t))
  t.onTestFinished(() => doctor.dispose())
  let nested: unknown = null
  for (let i = 0; i < 1_800; i++) nested = { n: nested }
  await doctor.register(makeTestPlugin('p:deep', ctx => {
    const doc = ctx.doc('state', { nested })
    doc.get().nested = null
    assert.equal(JSON.stringify(doc.get().nested), JSON.stringify(nested))
  }), { enabled: false, onManifestProjected: () => {} })
})

test('initial values exceeding 2 MiB reject with 413 plugin_doc_too_large and complete details', async () => {
  assert.equal(MAX, 2 * 1024 * 1024)
  const { host, docs, sessionDocs } = setupHost()

  for (const [pluginId, kind, char] of [['p:big', 'doc', 'x'], ['p:sbig', 'sessionDoc', 'q']] as const) {
    const plugin = makeTestPlugin(pluginId, (ctx) => { ctx[kind]('big', char.repeat(MAX)) })
    const err = await rejectsCode(host.register(plugin), 'plugin_doc_too_large', 413)
    assert.deepEqual({ ...(err.details as object) }, { pluginId, name: 'big', kind, bytes: MAX + 2, maxBytes: MAX })
    assert.equal(host.list().length, 0)
    assert.equal(docs.store.size, 0)
    assert.equal(sessionDocs.size, 0)
  }
})

test('set/update exceeding cap reject leaving prior value, store, and events untouched; exact boundary succeeds', async () => {
  let docH!: PluginDocHandle<{ keep: string; blob?: string }>
  let docEdge!: PluginDocHandle<string>
  let sdH!: PluginSessionDocHandle<{ n: number; blob?: string }>
  let sdEdge!: PluginSessionDocHandle<string>
  const { host, docs, sessionDocs, events } = setupHost({
    getConversation: (id: number) => {
      if (id !== 7 && id !== 3) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      return { id } as never
    },
  })
  await host.register(makeTestPlugin('p:doc', (ctx) => {
    docH = ctx.doc('state', { keep: 'old' }, { public: true })
    docEdge = ctx.doc('edge', '')
    sdH = ctx.sessionDoc('runs', { n: 0 }, { public: true })
    sdEdge = ctx.sessionDoc('sedge', '')
  }))

  // Global doc: oversized set & update preserve state, store, and event count
  docH.set({ keep: 'v1' })
  assert.ok(events.some((e) => e.type === 'plugin.doc.updated'))
  let baseline = events.length
  const dErr = throwsCode(() => docH.set({ keep: 'v2', blob: 'y'.repeat(MAX) }), 'plugin_doc_too_large', 413)
  assert.deepEqual([(dErr.details as { kind: string }).kind, docH.get(), docs.store.get('p:doc:state'), events.length], ['doc', { keep: 'v1' }, { keep: 'v1' }, baseline])
  throwsCode(() => docH.update((s) => ({ ...s, blob: 'z'.repeat(MAX) })), 'plugin_doc_too_large', 413)
  assert.deepEqual([docH.get(), docs.store.get('p:doc:state'), events.length], [{ keep: 'v1' }, { keep: 'v1' }, baseline])

  // Session doc: oversized set & update preserve state, store, and event count
  sdH.set(7, { n: 1 })
  baseline = events.length
  const sErr = throwsCode(() => sdH.set(7, { n: 2, blob: 'w'.repeat(MAX) }), 'plugin_doc_too_large', 413)
  assert.deepEqual([
    (sErr.details as Record<string, unknown>).kind, (sErr.details as Record<string, unknown>).conversationId,
    sdH.get(7), sessionDocs.get('p:doc', 'runs', 7), events.length,
  ], ['sessionDoc', 7, { n: 1 }, JSON.stringify({ n: 1 }), baseline])
  throwsCode(() => sdH.update(7, (s) => ({ ...s, blob: 'v'.repeat(MAX) })), 'plugin_doc_too_large', 413)
  assert.deepEqual([sdH.get(7), events.length], [{ n: 1 }, baseline])

  // Exact boundary (MAX - 2 quotes = MAX bytes) succeeds for both doc and sessionDoc
  docEdge.set('a'.repeat(MAX - 2))
  assert.equal(docEdge.get().length, MAX - 2)
  docEdge.update(() => 'b'.repeat(MAX - 2))
  sdEdge.set(3, 'c'.repeat(MAX - 2))
  assert.deepEqual([docEdge.get()[0], sdEdge.get(3).length], ['b', MAX - 2])
})

test('custom maxDocJsonBytes, unserializable values, single-pass stringify, and transient isolation', async () => {
  const store = new MemoryDocStore()
  const smallReg = new PluginDocRegistry(store, () => {}, { maxDocJsonBytes: 64 })
  const smallH = smallReg.registerDoc('p:small', 'blob', '', undefined, () => {})
  smallH.set('a'.repeat(61))
  const capErr = throwsCode(() => smallH.set('a'.repeat(63)), 'plugin_doc_too_large', 413)
  assert.equal((capErr.details as { maxBytes: number }).maxBytes, 64)
  assert.equal(smallH.get().length, 61)
  assert.equal(store.get('p:small:blob', '').length, 61)

  // Unserializable values fail explicitly
  let jsonH!: PluginDocHandle<unknown>
  const { host } = setupHost()
  await host.register({ id: 'p:json', definePlugin: (ctx) => { jsonH = ctx.doc('val', 0) } })
  const circular: Record<string, unknown> = {}
  circular.self = circular
  for (const bad of [undefined, circular]) throwsCode(() => jsonH.set(bad), 'invalid_json_value')

  // Single-pass JSON serialization on durable sessionDoc + clone isolation across transient boundaries
  const sStore = new MemorySessionDocStore()
  const emittedSession: Array<{ value: { nested: { n: number } }; deleted?: boolean }> = []
  const emittedGlobal: Array<{ nested: { n: number } }> = []
  const reg = new PluginDocRegistry(
    new MemoryDocStore(),
    (_p, _n, value) => { emittedGlobal.push(value as { nested: { n: number } }) },
    {
      sessionStore: sStore,
      assertConversationExists: () => {},
      emitSessionDocUpdated: (doc) => {
        emittedSession.push({ value: doc.value as { nested: { n: number } }, deleted: doc.deleted })
      },
    },
  )
  const durableSess = reg.registerSessionDoc('p:opt', 'durable', { nested: { n: 0 } }, { public: true }, () => {})
  const transientSess = reg.registerSessionDoc('p:opt', 'transient', { nested: { n: 0 } }, { public: true, durable: false }, () => {})
  const transientDoc = reg.registerDoc('p:opt', 'tglobal', { nested: { n: 0 } }, { public: true, durable: false }, () => {})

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

  transientSess.update(1, (cur) => { cur.nested.n = 555; return { nested: { n: 2 } } })
  assert.deepEqual(transientSess.get(1), { nested: { n: 2 } })
  transientSess.delete(1)
  emittedSession.at(-1)!.value.nested.n = 666
  assert.deepEqual(transientSess.get(1), { nested: { n: 0 } })

  transientDoc.set({ nested: { n: 3 } })
  emittedGlobal.at(-1)!.nested.n = 444
  transientDoc.get().nested.n = 333
  assert.deepEqual(transientDoc.get(), { nested: { n: 3 } })
})
