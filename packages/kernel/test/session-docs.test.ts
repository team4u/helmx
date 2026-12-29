/**
 * UI extension validation, `ctx.sessionDoc` lifecycle, `SessionDocEventHub` (dedicated & multiplexed),
 * `HelmxStore` SQLite cascade persistence, and `durable: false` / redaction tests.
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import {
  HelmxError,
  type HelmxEventFrame,
  type PluginDefinition,
  type PluginSessionDocHandle,
  type SessionDocMultiplexFrame,
  type SessionDocSubscription,
} from '@helmx/protocol'
import type { PluginSessionDocStore } from '../src/plugins/index.js'
import { ENCRYPTED_RESET_DOC_PREFIX, ENCRYPTED_SESSION_DOC_PREFIX, handoffDigest } from '../src/plugins/encrypted-session-doc.js'
import { PluginDocRegistry } from '../src/plugins/doc-registry.js'
import { SessionDocEventHub } from '../src/runtime/events.js'
import { RecordingEventSink, startStream } from './helpers/event-stream-sink.js'
import { makeTestPlugin, MemorySessionDocStore, createTestPluginHost, makeConversation } from './helpers/plugin-fixture.js'
import { openTestStore } from './helpers/store-fixture.js'
import { useTempDir } from './helpers.js'

function makeSessionHost(opts: {
  dataDir?: string
  sessionDocs?: MemorySessionDocStore | null
  existing?: Set<number>
} = {}) {
  const existing = opts.existing ?? new Set([1, 2])
  const sessionDocs = opts.sessionDocs === null ? undefined : (opts.sessionDocs ?? new MemorySessionDocStore())
  const { host, docs, eventPayloads: events } = createTestPluginHost({
    dataDir: opts.dataDir,
    sessionDocs,
    hostOverrides: {
      listConversations: () => [...existing].map((id) => makeConversation(id)),
      getConversation: (id) => {
        if (!existing.has(id)) throw new HelmxError('not_found', `conversation missing: ${id}`, 404)
        return makeConversation(id)
      },
    },
  })
  return { host, docs, sessionDocs, events, existing }
}

const convMeta = (id: number, now = Date.now()) => ({
  id, title: `c${id}`, profileId: 'default', tags: [], nodeId: 'local', cwd: '/tmp',
  model: '', thinkingLevel: '', unread: false, pinned: false,
  stateChangeSeq: 1, completionSeq: 0, runDurationMs: 0, createdAt: now, updatedAt: now,
})

function openDedicated(hub: SessionDocEventHub, target: SessionDocSubscription, value: unknown = {}) {
  const sink = new RecordingEventSink()
  const handle = hub.openStream(sink, { snapshot: () => ({ seq: 0, doc: { ...target, value } }), target })
  return { sink, handle }
}

test('UI slot/command validation and cross-plugin slash conflict', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-session-doc-test-')
  const clientRoot = join(dataDir, 'p-ui-client')
  mkdirSync(clientRoot, { recursive: true })
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function ToolbarSlot() { return null }\n')
  const { host } = makeSessionHost({ dataDir })

  await host.register({
    id: 'p:ui', clientRoot,
    definePlugin: (ctx) => { ctx.ui.slot({ id: 's1', target: 'p:other/toolbar', order: 5, client: { module: 'index.tsx', export: 'ToolbarSlot' } }) },
  })
  assert.deepEqual(host.listUi().map((u) => u.surface), ['plugin.slot'])

  const invalidDefs: PluginDefinition[] = [
    { id: 'p:b1', definePlugin: (ctx) => { ctx.ui.toolView({ id: 't', toolNames: ['bash'], priority: 1.5 }) } },
    { id: 'p:b2', definePlugin: (ctx) => { ctx.ui.command({ id: 'c', title: 'new chat', slash: 'new' }) } },
    { id: 'p:b3', definePlugin: (ctx) => { ctx.ui.command({ id: 'c', title: 'skill', slash: 'skill:foo' }) } },
    { id: 'p:b4', clientRoot, definePlugin: (ctx) => { ctx.ui.slot({ id: 's', target: 'a/b/c', client: { module: 'index.tsx', export: 'ToolbarSlot' } }) } },
    { id: 'p:b5', clientRoot, definePlugin: (ctx) => { ctx.ui.slot({ id: 's', target: 'p:other/toolbar' } as never) } },
  ]
  for (const def of invalidDefs) await rejectsCode(() => host.register(def), 'invalid_ui_spec')

  await host.register(makeTestPlugin('p:a', (ctx) => {
    ctx.ui.command({ id: 'c', title: 'archive', slash: 'archive', actionId: 'archive' })
    ctx.action({ id: 'archive', description: 'archive', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({}) })
  }))
  await rejectsCode(
    () => host.register({ id: 'p:b', definePlugin: (ctx) => { ctx.ui.command({ id: 'c', title: 'archiveB', slash: 'archive', actionId: 'x' }) } }),
    'duplicate_command_slash',
  )
})

test('sessionDoc CRUD, cloning, validation, delete events, orphan prevention, epoch expiration, and public error matrix', async () => {
  const { host, events, existing } = makeSessionHost()
  let handle!: PluginSessionDocHandle<{ tokens: number }>
  await host.register({ id: 'p:sd', definePlugin: (ctx) => { handle = ctx.sessionDoc('metrics', { tokens: 0 }, { public: true }) } })

  assert.deepEqual(handle.get(1), { tokens: 0 })
  handle.set(1, { tokens: 5 })
  handle.get(1).tokens = 99
  assert.deepEqual(handle.get(1), { tokens: 5 })
  handle.update(1, (c) => ({ tokens: c.tokens + 1 }))
  assert.deepEqual(handle.get(1), { tokens: 6 })
  handle.set(2, { tokens: 100 })
  assert.deepEqual(handle.listConversationIds(), [1, 2])
  handle.delete(1)
  assert.deepEqual(handle.get(1), { tokens: 0 })
  assert.deepEqual(handle.listConversationIds(), [2])

  const sdEvents = events.filter((e) => e.type === 'plugin.session_doc.updated')
  assert.equal(sdEvents.length, 4)
  assert.deepEqual((sdEvents[3]!.payload as { doc: { deleted?: boolean; value: unknown } }).doc, {
    pluginId: 'p:sd', name: 'metrics', conversationId: 1, value: { tokens: 0 }, deleted: true,
  })

  for (const badId of [0, 1.5]) throwsCode(() => handle.get(badId), 'invalid_conversation_id', 400)
  throwsCode(() => handle.get(999), 'not_found', 404)
  throwsCode(() => handle.set(-1, { tokens: 1 }), 'invalid_conversation_id', 400)

  existing.delete(2)
  throwsCode(() => handle.set(2, { tokens: 3 }), 'not_found', 404)
  handle.set(1, { tokens: 7 })
  assert.deepEqual(handle.get(1), { tokens: 7 })

  await host.disable('p:sd')
  throwsCode(() => handle.set(1, { tokens: 8 }), 'plugin_context_expired')
  await host.enable('p:sd')
  assert.deepEqual(handle.get(1), { tokens: 7 })

  // Shared doc/sessionDoc namespace, 501 without store, getPublicSessionDoc error matrix
  await rejectsCode(() => host.register({ id: 'p:d1', definePlugin: (ctx) => { ctx.doc('shared', { a: 1 }); ctx.sessionDoc('shared', { b: 2 }) } }), 'duplicate_doc')
  const { host: noStoreHost } = makeSessionHost({ sessionDocs: null })
  await rejectsCode(() => noStoreHost.register({ id: 'p:d2', definePlugin: (ctx) => { ctx.sessionDoc('m', { a: 1 }) } }), 'session_doc_store_unavailable', 501)

  await host.register(makeTestPlugin('p:pub', (ctx) => { ctx.sessionDoc('pub', { n: 1 }, { public: true }); ctx.sessionDoc('priv', { n: 1 }); ctx.doc('global', { g: 1 }, { public: true }) }))
  assert.deepEqual(host.getPublicSessionDoc('p:pub', 'pub', 1), { pluginId: 'p:pub', name: 'pub', conversationId: 1, value: { n: 1 } })
  assert.deepEqual(host.publicSessionProjection('p:pub', 'pub')?.(1), { n: 1 })
  assert.equal(host.publicSessionProjection('p:pub', 'priv'), undefined)
  assert.equal(host.publicSessionProjection('p:pub', 'global'), undefined)
  for (const [fn, code, status] of [
    [() => host.getPublicSessionDoc('p:pub', 'priv', 1), 'plugin_doc_not_found', 404],
    [() => host.getPublicSessionDoc('p:pub', 'nope', 1), 'plugin_doc_not_found', 404],
    [() => host.getPublicSessionDoc('p:pub', 'pub', 999), 'not_found', 404],
    [() => host.getPublicSessionDoc('p:pub', 'global', 1), 'global_doc_unexpected_conversation', 400],
    [() => host.getPublicSessionDoc('p:pub', 'pub', 0), 'invalid_conversation_id', 400],
    [() => host.getPublicDoc('p:pub', 'pub'), 'session_doc_requires_conversation', 400],
  ] as Array<[() => unknown, string, number]>) throwsCode(fn, code, status)
  await host.disable('p:pub')
  assert.equal(host.publicSessionProjection('p:pub', 'pub'), undefined)
  throwsCode(() => host.getPublicSessionDoc('p:pub', 'pub', 1), 'plugin_doc_not_found', 404)
})

test('SessionDocEventHub dedicated streams: dispatch, invalid payloads, targeting, dedupe, errors, and overflow', () => {
  const t1: SessionDocSubscription = { pluginId: 'p:a', name: 'm', conversationId: 1 }
  const t2: SessionDocSubscription = { pluginId: 'p:b', name: 'm', conversationId: 2 }

  // 1. subscribe/dispatch isolation & invalid payload rejection
  const hub = new SessionDocEventHub()
  const frames: HelmxEventFrame[] = []
  const other: HelmxEventFrame[] = []
  const off1 = hub.subscribe(t1, (f) => frames.push(f))
  const off2 = hub.subscribe({ ...t1, conversationId: 2 }, (f) => other.push(f))
  hub.dispatch({ type: 'plugin.session_doc.updated', doc: { ...t1, value: { n: 1 } } })
  assert.equal(frames.length, 1)
  assert.equal(other.length, 0)
  assert.equal(frames[0]!.event.type, 'plugin.session_doc.updated')
  for (const bad of [{ type: 'plugin.session_doc.updated', doc: { pluginId: 'p:a', name: 'm', value: {} } }, { type: 'plugin.session_doc.updated' }, { type: 'plugin.session_doc.updated', doc: null }, undefined, 'junk']) {
    throwsCode(() => hub.dispatch(bad as never), 'invalid_event')
  }
  assert.equal(hub.subscriberCount, 2)
  off1(); off2(); hub.close()
  assert.equal(hub.subscriberCount, 0)

  // 2. Multiple subscribers + close(), closeForPlugin, closeForConversation
  const hub2 = new SessionDocEventHub()
  const a1 = openDedicated(hub2, t1, { n: 0 })
  const a2 = openDedicated(hub2, t1, { n: 0 })
  assert.equal(hub2.subscriberCount, 2)
  assert.equal(startStream(a1.handle, a1.sink) && startStream(a2.handle, a2.sink), true)
  hub2.close()
  assert.equal(hub2.subscriberCount, 0)
  assert.equal(a1.sink.closed && a2.sink.closed, true)
  hub2.dispatch({ type: 'plugin.session_doc.updated', doc: { ...t1, value: { n: 9 } } })
  assert.deepEqual([a1.sink.names(), a2.sink.names()], [['snapshot'], ['snapshot']])

  const hub3 = new SessionDocEventHub()
  const s1 = openDedicated(hub3, t1)
  const s2 = openDedicated(hub3, t2)
  assert.equal(startStream(s1.handle, s1.sink) && startStream(s2.handle, s2.sink), true)
  hub3.closeForPlugin('p:a')
  assert.deepEqual([hub3.subscriberCount, s1.sink.closed, s2.sink.closed], [1, true, false])
  hub3.closeForConversation(2)
  assert.deepEqual([hub3.subscriberCount, s2.sink.closed], [0, true])

  // 3. Handshake/replay=0/live update/close cleanup
  const hub4 = new SessionDocEventHub()
  const live = openDedicated(hub4, t1, { n: 0 })
  assert.equal(live.handle.replay.length, 0)
  assert.equal(startStream(live.handle, live.sink), true)
  assert.deepEqual(live.sink.names(), ['snapshot'])
  hub4.dispatch({ type: 'plugin.session_doc.updated', doc: { ...t1, value: { n: 2 } } })
  assert.deepEqual(live.sink.names(), ['snapshot', 'plugin.session_doc.updated'])
  assert.deepEqual(live.sink.frames[1]!.data, { seq: 1, event: { type: 'plugin.session_doc.updated', doc: { ...t1, value: { n: 2 } } } })
  live.sink.close(); live.handle.close()
  assert.equal(hub4.subscriberCount, 0)
  hub4.dispatch({ type: 'plugin.session_doc.updated', doc: { ...t1, value: { n: 3 } } })
  assert.equal(live.sink.frames.length, 2)

  // 4. Snapshot re-publish dedupe + synchronous snapshot throw + buffer overflow (>512)
  const dHub = new SessionDocEventHub()
  const dSink = new RecordingEventSink()
  const dh = dHub.openStream(dSink, {
    target: t1,
    snapshot: () => {
      dHub.dispatch({ type: 'plugin.session_doc.updated', doc: { ...t1, value: { n: 1 } } })
      return { seq: dHub.seq, doc: { ...t1, value: { n: 1 } } }
    },
  })
  assert.equal(startStream(dh, dSink), true)
  assert.deepEqual(dSink.names(), ['snapshot'])
  dHub.dispatch({ type: 'plugin.session_doc.updated', doc: { ...t1, value: { n: 2 } } })
  assert.deepEqual(dSink.names(), ['snapshot', 'plugin.session_doc.updated'])
  assert.equal((dSink.frames[1]!.data as HelmxEventFrame).seq, 2)
  dh.close(); dHub.close()

  const errSink = new RecordingEventSink()
  throwsCode(() => hub4.openStream(errSink, { target: t1, snapshot: () => { throw new HelmxError('plugin_doc_not_found', 'disabled', 404) } }), 'plugin_doc_not_found')
  assert.deepEqual([hub4.subscriberCount, errSink.closed], [0, true])

  for (const shouldThrow of [false, true]) {
    const oHub = new SessionDocEventHub()
    const oSink = new RecordingEventSink()
    const create = () => oHub.openStream(oSink, {
      target: t1,
      snapshot: () => {
        for (let i = 0; i < 514; i++) oHub.dispatch({ doc: { ...t1, value: i } })
        if (shouldThrow) throw new Error('snapshot source failed')
        return { seq: oHub.seq, doc: { ...t1, value: 514 } }
      },
    })
    if (shouldThrow) assert.throws(create, /snapshot source failed/)
    else {
      const oh = create()
      assert.deepEqual([oSink.closed, startStream(oh, oSink), oSink.frames], [true, false, []])
    }
    assert.equal(oHub.subscriberCount, 0)
    oHub.close()
  }
})

test('HelmxStore session doc CRUD, cascade deletion, and restart persistence (real sqlite)', async (t) => {
  const { store, database: db, close, reopen } = await openTestStore(t, 'helmx-store-sd-')
  for (const id of [1, 2, 3]) store.upsertConv(convMeta(id))
  store.putPluginSessionDoc('p:a', 'm', 1, '{"n":1}')
  store.putPluginSessionDoc('p:a', 'm', 2, '{"n":2}')
  store.putPluginSessionDoc('p:b', 'x', 1, '{"k":true}')
  store.putPluginSessionDoc('p:a', 'm', 3, '{"persisted":true}')
  assert.equal(store.getPluginSessionDoc('p:a', 'm', 1), '{"n":1}')
  assert.deepEqual(store.listPluginSessionDocConversations('p:a', 'm'), [1, 2, 3])
  store.putPluginSessionDoc('p:a', 'm', 1, '{"n":3}')
  assert.equal(store.getPluginSessionDoc('p:a', 'm', 1), '{"n":3}')
  store.deletePluginSessionDoc('p:a', 'm', 2)
  assert.equal(store.getPluginSessionDoc('p:a', 'm', 2), undefined)

  store.deleteConv(1)
  assert.deepEqual([store.getPluginSessionDoc('p:a', 'm', 1), store.getPluginSessionDoc('p:b', 'x', 1)], [undefined, undefined])
  assert.throws(() => store.putPluginSessionDoc('p:a', 'bad', 2, '{oops'))
  await store.flushPublic()
  const rows = await db.db.all<{ conversation_id: number }>('SELECT conversation_id FROM helmx_plugin_session_docs')
  assert.deepEqual(rows.map((r) => r.conversation_id), [3])

  await close()
  const { store: reopened } = await reopen()
  assert.equal(reopened.getPluginSessionDoc('p:a', 'm', 3), '{"persisted":true}')
  await reopened.close()
})

test('streamed session docs keep plugin and conversation cascades scoped across restarts', async t => {
  const { database, close, reopen } = await openTestStore(t, 'helmx-session-paging-')
  const ids = Array.from({ length: 513 }, (_, i) => i + 1)
  for (const plugin of ['p:a', 'p:ab']) for (const name of ['links', 'notes']) {
    await database.db.run(`INSERT INTO helmx_plugin_session_docs (plugin_id, name, conversation_id, value, updated_at)
      SELECT ?, ?, CAST(value AS INTEGER), ?, 1 FROM json_each(?)`, plugin, name, JSON.stringify({ plugin, name }), JSON.stringify(ids))
  }
  await close()
  const { store, close: closeAgain } = await reopen()
  for (const plugin of ['p:a', 'p:ab']) for (const name of ['links', 'notes']) {
    assert.deepEqual(store.listPluginSessionDocConversations(plugin, name), ids)
    assert.equal(store.getPluginSessionDoc(plugin, name, 513), JSON.stringify({ plugin, name }))
  }
  store.deleteConv(512)
  store.deletePluginSessionDocs('p:a')
  store.deletePluginSessionDoc('p:ab', 'notes', 513)
  await closeAgain()
  const { store: remaining } = await reopen()
  assert.deepEqual(remaining.listPluginSessionDocConversations('p:a', 'links'), [])
  assert.deepEqual(remaining.listPluginSessionDocConversations('p:ab', 'links'), ids.filter(id => id !== 512))
  assert.deepEqual(remaining.listPluginSessionDocConversations('p:ab', 'notes'), ids.slice(0, 511))
})

test('staged handoffs stay isolated through activation, conversation deletion and plugin purge', async t => {
  const { store, close, reopen } = await openTestStore(t, 'helmx-session-staged-')
  const handoff = handoffDigest('first')
  const key = `${ENCRYPTED_RESET_DOC_PREFIX}${handoff}:state`
  for (const id of [1, 2, 3]) for (const plugin of ['p:a', 'p:b']) {
    store.putPluginSessionDoc(plugin, key, id, JSON.stringify({ handoff, through: 1, ciphertext: `${plugin}/${id}` }))
  }
  await close()
  const { store: loaded, close: closeAgain } = await reopen()
  loaded.applyEncryptedSessionReset(4, 2, [{ role: 'user', content: 'first' }])
  assert.equal(loaded.encryptedSessionContexts().filter(d => d.staged).length, 6)
  loaded.applyEncryptedSessionReset(1, 2, [{ role: 'user', content: 'first' }])
  assert.equal(loaded.encryptedSessionContexts().filter(d => d.staged).length, 4)
  loaded.deleteConv(2)
  loaded.deletePluginSessionDocs('p:a')
  assert.deepEqual(loaded.listPluginSessionDocConversations('p:b', key), [3])
  assert.deepEqual(loaded.listPluginSessionDocConversations('p:a', key), [])
  await closeAgain()
  const { store: restored } = await reopen()
  assert.deepEqual(restored.encryptedSessionContexts().map(d => [d.storageName, d.data.ciphertext, d.data.applied]), [
    [`${ENCRYPTED_SESSION_DOC_PREFIX}state`, 'p:b/1', 2], [key, 'p:b/3', undefined],
  ])
})
test('SessionDocEventHub.openMultiplexStream: validation, snapshots/updates/deletes, dedupe, error cleanup, and teardown', () => {
  const subA: SessionDocSubscription = { pluginId: 'p:a', name: 'runs', conversationId: 1 }
  const subB: SessionDocSubscription = { pluginId: 'p:b', name: 'state', conversationId: 2 }
  const hub = new SessionDocEventHub()

  for (const badSubs of [[], [subA, { ...subA }]]) {
    throwsCode(() => hub.openMultiplexStream(new RecordingEventSink(), badSubs, { snapshot: () => ({ seq: 0, doc: { ...subA, value: null } }) }), 'validation_error', 400)
  }
  assert.equal(hub.subscriberCount, 0)

  const sink = new RecordingEventSink()
  const handle = hub.openMultiplexStream(sink, [subA, subB], {
    snapshot: (sub) => {
      if (sub.pluginId === 'p:a') {
        hub.dispatch({ doc: { ...subA, value: { phase: 'during-snap' } } })
        const seq = hub.seq
        hub.dispatch({ doc: { ...subB, value: { phase: 'after-b-will-see' } } })
        return { seq, doc: { ...subA, value: { phase: 'during-snap' } } }
      }
      return { seq: hub.seq, doc: { ...subB, value: { phase: 'snap-b' } } }
    },
  })
  assert.equal(hub.subscriberCount, 2)
  assert.equal(startStream(handle, sink), true)
  assert.equal(sink.frames.length, 2)

  const summary = (f: SessionDocMultiplexFrame) => ({ action: f.action, pluginId: f.pluginId, name: f.name, conversationId: f.conversationId, value: f.doc.value })
  const collected = () => sink.frames.map((f) => f.data as SessionDocMultiplexFrame)
  assert.deepEqual(collected().slice(0, 2).map(summary), [
    { action: 'snapshot', pluginId: 'p:a', name: 'runs', conversationId: 1, value: { phase: 'during-snap' } },
    { action: 'snapshot', pluginId: 'p:b', name: 'state', conversationId: 2, value: { phase: 'snap-b' } },
  ])

  hub.dispatch({ doc: { pluginId: 'p:other', name: 'x', conversationId: 1, value: { leak: true } } })
  hub.dispatch({ doc: { pluginId: 'p:a', name: 'runs', conversationId: 99, value: { leak: true } } })
  hub.dispatch({ doc: { ...subA, value: { step: 2 } } })
  hub.dispatch({ doc: { ...subB, value: null, deleted: true } })
  assert.equal(sink.frames.length, 4)
  assert.ok(sink.frames.every((f) => f.name === 'session_doc'))
  assert.deepEqual(collected().slice(2).map((f) => ({ ...summary(f), deleted: f.doc.deleted })), [
    { action: 'updated', pluginId: 'p:a', name: 'runs', conversationId: 1, value: { step: 2 }, deleted: undefined },
    { action: 'deleted', pluginId: 'p:b', name: 'state', conversationId: 2, value: null, deleted: true },
  ])
  handle.close(); hub.close()
  assert.equal(hub.subscriberCount, 0)

  // Throwing on 2nd snapshot cleans up 1st subscription
  const errHub = new SessionDocEventHub()
  const errSink = new RecordingEventSink()
  throwsCode(() => errHub.openMultiplexStream(errSink, [subA, subB], {
    snapshot: (sub) => {
      if (sub.pluginId === 'p:b') throw new HelmxError('plugin_doc_not_found', 'missing doc', 404)
      return { seq: 0, doc: { ...sub, value: {} } }
    },
  }), 'plugin_doc_not_found')
  assert.deepEqual([errHub.subscriberCount, errSink.closed], [0, true])

  // closeForPlugin / closeForConversation tear down the multiplex stream
  for (const killer of [(h: SessionDocEventHub) => h.closeForPlugin('p:b'), (h: SessionDocEventHub) => h.closeForConversation(2)]) {
    const khub = new SessionDocEventHub()
    const ksink = new RecordingEventSink()
    const kh = khub.openMultiplexStream(ksink, [subA, subB], { snapshot: (sub) => ({ seq: 0, doc: { ...sub, value: { ok: true } } }) })
    assert.equal(startStream(kh, ksink), true)
    killer(khub)
    assert.deepEqual([khub.subscriberCount, ksink.closed], [0, true])
    khub.dispatch({ doc: { ...subA, value: { late: true } } })
    assert.equal(ksink.frames.length, 2)
    kh.close(); khub.close()
  }
})

test('durable: false on ctx.doc & ctx.sessionDoc + PluginDocRegistry cap, deleteConversation, and redactText', async () => {
  const existing = new Set([1, 2, 3])
  const { host: noStoreHost, docs, events: sdEvs } = makeSessionHost({ sessionDocs: null, existing })
  let sdH!: PluginSessionDocHandle<{ runs: string[] }>
  await noStoreHost.register({ id: 'p:tsd', definePlugin: (ctx) => { sdH = ctx.sessionDoc('runs', { runs: [] }, { public: true, durable: false }) } })
  sdH.set(1, { runs: ['r1'] }); sdH.update(1, (c) => ({ runs: [...c.runs, 'r2'] })); sdH.set(2, { runs: ['r3'] }); await sdH.flush()
  assert.deepEqual(noStoreHost.getPublicSessionDoc('p:tsd', 'runs', 1).value, { runs: ['r1', 'r2'] })
  assert.deepEqual(sdH.listConversationIds(), [1, 2])
  existing.delete(2)
  assert.deepEqual(sdH.listConversationIds(), [1])
  throwsCode(() => sdH.get(2), 'not_found', 404)
  throwsCode(() => sdH.set(2, { runs: ['orphan'] }), 'not_found', 404)
  sdH.delete(1)
  assert.deepEqual([sdH.get(1), sdH.listConversationIds()], [{ runs: [] }, []])
  const sdUpdated = sdEvs.filter((e) => e.type === 'plugin.session_doc.updated')
  assert.equal(sdUpdated.length, 4)
  assert.equal((sdUpdated[3]!.payload as { doc: { deleted?: boolean } }).doc.deleted, true)
  sdH.set(3, { runs: ['before'] })
  await noStoreHost.disable('p:tsd'); await noStoreHost.enable('p:tsd')
  assert.deepEqual([sdH.get(3), sdH.listConversationIds()], [{ runs: [] }, []])

  // Direct PluginDocRegistry: zero sessionStore I/O, maxDocJsonBytes cap, deleteConversation, redactText
  let sessionStoreCalls = 0
  const spySessionStore: PluginSessionDocStore = {
    get() { sessionStoreCalls += 1; return undefined }, put() { sessionStoreCalls += 1 },
    delete() { sessionStoreCalls += 1 }, deletePlugin() {},
    listConversationIds() { sessionStoreCalls += 1; return [] }, async flush() { sessionStoreCalls += 1 },
  }
  const assertConv = (cid: number) => { if (!existing.has(cid)) throw new HelmxError('not_found', 'missing', 404) }
  const capReg = new PluginDocRegistry(docs, () => {}, { sessionStore: spySessionStore, assertConversationExists: assertConv, emitSessionDocUpdated: () => {}, maxDocJsonBytes: 64 })
  throwsCode(() => capReg.registerDoc('p:bad', 'd', {}, { durable: 'nope' as never }, () => {}), 'invalid_doc_spec', 400)
  const capDoc = capReg.registerDoc('p:cap', 'd', { s: 'ok' }, { public: true, durable: false }, () => {})
  const capSd = capReg.registerSessionDoc('p:cap', 'sd', { s: 'ok' }, { public: true, durable: false }, () => {})
  capDoc.set({ s: 'fine' }); capSd.set(1, { s: 'fine' })
  throwsCode(() => capDoc.set({ s: 'x'.repeat(200) }), 'plugin_doc_too_large', 413)
  throwsCode(() => capSd.set(1, { s: 'x'.repeat(200) }), 'plugin_doc_too_large', 413)
  assert.deepEqual([capDoc.get(), capSd.get(1), sessionStoreCalls], [{ s: 'fine' }, { s: 'fine' }, 0])
  capReg.deleteConversation(1)
  assert.deepEqual([capSd.get(1), capSd.listConversationIds()], [{ s: 'ok' }, []])

  const secret = 'SECRET_DOC_TOKEN_12345'
  const redactReg = new PluginDocRegistry(docs, () => {}, {
    sessionStore: spySessionStore, assertConversationExists: assertConv, emitSessionDocUpdated: () => {},
    redactText: (text) => text.replaceAll(secret, '[REDACTED]'),
  })
  const rDoc = redactReg.registerDoc('p:r', 'd', { token: secret }, { public: true, durable: false }, () => {})
  const rSd = redactReg.registerSessionDoc('p:r', 'sd', { nested: [secret] }, { public: true, durable: false }, () => {})
  assert.deepEqual([rDoc.get(), rSd.get(1)], [{ token: '[REDACTED]' }, { nested: ['[REDACTED]'] }])
  rDoc.set({ token: `prefix-${secret}` }); rSd.set(1, { nested: [`prefix-${secret}`] })
  assert.deepEqual([rDoc.get(), rSd.get(1)], [{ token: 'prefix-[REDACTED]' }, { nested: ['prefix-[REDACTED]'] }])
  rDoc.update((c) => ({ token: `${c.token}-${secret}` })); rSd.update(1, (c) => ({ nested: [...c.nested, secret] }))
  assert.deepEqual([rDoc.get(), rSd.get(1)], [{ token: 'prefix-[REDACTED]-[REDACTED]' }, { nested: ['prefix-[REDACTED]', '[REDACTED]'] }])
})
