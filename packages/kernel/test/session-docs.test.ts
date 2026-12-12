/**
 * Backend extensions and session document tests (P0-P4):
 * - UI extension point registration validation (`slot` target / reserved slash / safe integer priority & order);
 * - cross-plugin `slash` uniqueness (define phase + commit-point re-check);
 * - `ctx.sessionDoc` lifecycle (deep cloning / flush / post-delete rejection / handle expiration / namespace / 501);
 * - `SessionDocEventHub` dedicated & multiplexed streams (snapshot / updates / isolation / atomic window / teardown);
 * - `HelmxStore` session document persistence and cascade cleanup on conversation deletion (real sqlite).
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  HelmxError,
  type HelmxEventFrame,
  type PluginDefinition,
  type SessionDocMultiplexFrame,
  type SessionDocSubscription,
} from '@helmx/protocol'
import {
  type PluginDocStore,
  type PluginHostBackend,
  type PluginSessionDocStore,
} from '../src/plugins/index.js'
import { PluginDocRegistry } from '../src/plugins/doc-registry.js'
import { SessionDocEventHub } from '../src/runtime/events.js'
import { RecordingEventSink, startStream } from './helpers/event-stream-sink.js'
import {
  MemorySessionDocStore,
  createTestPluginHost,
  makeConversation,
  throwsCode,
} from './helpers/plugins-fixture.js'
import { openTestStore } from './helpers/runtime-fixture.js'
import { MemoryDocStore, assertRejectsCode, useTempDir } from './helpers.js'

// ---------------------------------------------------------------------------
// Test infrastructure
// ---------------------------------------------------------------------------

/** Mutable conversation table overrides: deleting a conversation causes getConversation to throw 404. */
function existingHostOverrides(existing: Set<number>): Partial<PluginHostBackend> {
  return {
    listConversations: () => [...existing].map((id) => makeConversation(id)),
    getConversation: (id) => {
      if (!existing.has(id)) {
        throw new HelmxError('not_found', `conversation missing: ${id}`, 404)
      }
      return makeConversation(id)
    },
  }
}

function makeSessionHost(opts: {
  dataDir?: string
  docs?: PluginDocStore
  sessionDocs?: MemorySessionDocStore | null
  existing?: Set<number>
} = {}) {
  const existing = opts.existing ?? new Set([1, 2])
  const sessionDocs = opts.sessionDocs === null ? undefined : (opts.sessionDocs ?? new MemorySessionDocStore())
  const { host, docs, eventPayloads } = createTestPluginHost({
    dataDir: opts.dataDir,
    docs: opts.docs as MemoryDocStore | undefined,
    sessionDocs,
    hostOverrides: existingHostOverrides(existing),
  })
  return { host, docs, sessionDocs, events: eventPayloads, existing }
}

function convMeta(id: number, now = Date.now()) {
  return {
    id,
    title: `c${id}`,
    profileId: 'default',
    tags: [],
    nodeId: 'local',
    cwd: '/tmp',
    model: '',
    thinkingLevel: '',
    unread: false,
    pinned: false,
    stateChangeSeq: 1,
    completionSeq: 0,
    runDurationMs: 0,
    createdAt: now,
    updatedAt: now,
  }
}

// ---------------------------------------------------------------------------
// UI extension point registration validation
// ---------------------------------------------------------------------------

test('slot registration succeeds and validates safe integer order', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-session-doc-test-')
  const clientRoot = join(dataDir, 'p-ui-client')
  mkdirSync(clientRoot, { recursive: true })
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function ToolbarSlot() { return null }\n')
  const { host } = makeSessionHost({ dataDir })
  await host.register({
    id: 'p:ui',
    clientRoot,
    definePlugin: (ctx) => {
      ctx.ui.slot({
        id: 's1',
        target: 'p:other/toolbar',
        order: 5,
        client: { module: 'index.tsx', export: 'ToolbarSlot' },
      })
    },
  })
  const ui = host.listUi()
  assert.equal(ui.length, 1)
  assert.deepEqual(ui.map((u) => u.surface), ['plugin.slot'])
})

test('invalid shapes reject: non-integer priority, reserved slash, multi-slash slot, missing client', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-session-doc-test-')
  const clientRoot = join(dataDir, 'p-invalid-client')
  mkdirSync(clientRoot, { recursive: true })
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function X() { return null }\n')
  const { host } = makeSessionHost({ dataDir })
  const invalidDefs: PluginDefinition[] = [
    { id: 'p:bad1', definePlugin: (ctx) => { ctx.ui.toolView({ id: 't', toolNames: ['bash'], priority: 1.5 }) } },
    { id: 'p:x2', definePlugin: (ctx) => { ctx.ui.command({ id: 'c', title: 'new chat', slash: 'new' }) } },
    { id: 'p:x3', definePlugin: (ctx) => { ctx.ui.command({ id: 'c', title: 'skill', slash: 'skill:foo' }) } },
    {
      id: 'p:x4',
      clientRoot,
      definePlugin: (ctx) => {
        ctx.ui.slot({ id: 's', target: 'a/b/c', client: { module: 'index.tsx', export: 'X' } })
      },
    },
    {
      id: 'p:x4-no-client',
      clientRoot,
      definePlugin: (ctx) => { ctx.ui.slot({ id: 's', target: 'p:other/toolbar' } as never) },
    },
  ]
  for (const def of invalidDefs) {
    await assertRejectsCode(() => host.register(def), 'invalid_ui_spec')
  }
})

test('cross-plugin slash conflict rejects in both define phase and commit point', async () => {
  const { host } = makeSessionHost()
  await host.register({
    id: 'p:a',
    definePlugin: (ctx) => {
      ctx.ui.command({ id: 'c', title: 'archive', slash: 'archive', actionId: 'archive' })
      ctx.action({
        id: 'archive',
        description: 'archive',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: () => ({}),
      })
    },
  })
  await assertRejectsCode(
    () =>
      host.register({
        id: 'p:b',
        definePlugin: (ctx) => {
          ctx.ui.command({ id: 'c', title: 'archiveB', slash: 'archive', actionId: 'x' })
        },
      }),
    'duplicate_command_slash',
  )
})

// ---------------------------------------------------------------------------
// ctx.sessionDoc lifecycle
// ---------------------------------------------------------------------------

test('sessionDoc read/write deep cloning, initial-value fallback, listConversationIds, and delete events', async () => {
  const { host, events } = makeSessionHost()
  let handle!: {
    get(id: number): { tokens: number }
    set(id: number, v: { tokens: number }): void
    update(id: number, fn: (c: { tokens: number }) => { tokens: number }): void
    delete(id: number): void
    listConversationIds(): number[]
  }
  await host.register({
    id: 'p:sd',
    definePlugin: (ctx) => {
      handle = ctx.sessionDoc('metrics', { tokens: 0 }, { public: true }) as never
    },
  })
  assert.deepEqual(handle.get(1), { tokens: 0 })
  handle.set(1, { tokens: 5 })
  const got = handle.get(1)
  got.tokens = 99
  assert.deepEqual(handle.get(1), { tokens: 5 }, 'get returns deep clone; external mutation never writes back')
  handle.update(1, (c) => ({ tokens: c.tokens + 1 }))
  assert.deepEqual(handle.get(1), { tokens: 6 })
  handle.set(2, { tokens: 100 })
  assert.deepEqual(handle.listConversationIds(), [1, 2])
  handle.delete(1)
  assert.deepEqual(handle.get(1), { tokens: 0 }, 'falls back to initial value after delete')
  assert.deepEqual(handle.listConversationIds(), [2])
  const sessionEvents = events.filter((e) => e.type === 'plugin.session_doc.updated')
  // set(1) + update(1) + set(2) + delete(1) = 4 public events
  assert.equal(sessionEvents.length, 4)
  const deleted = sessionEvents[3]!.payload as { doc: { deleted?: boolean; value: unknown } }
  assert.equal(deleted.doc.deleted, true)
  assert.deepEqual(deleted.doc.value, { tokens: 0 })
})

test('sessionDoc read/write validation rejects invalid IDs and missing conversations', async () => {
  const { host } = makeSessionHost()
  let handle!: { get(id: number): unknown; set(id: number, v: unknown): void }
  await host.register({
    id: 'p:sd',
    definePlugin: (ctx) => {
      handle = ctx.sessionDoc('m', { a: 1 }) as never
    },
  })
  throwsCode(() => handle.get(0), 'invalid_conversation_id', 400)
  throwsCode(() => handle.get(1.5), 'invalid_conversation_id', 400)
  throwsCode(() => handle.get(999), 'not_found', 404)
  throwsCode(() => handle.set(-1, {}), 'invalid_conversation_id', 400)
  assert.deepEqual(handle.get(1), { a: 1 })
})

test('doc and sessionDoc share namespace against duplicate names; 501 without persistence store', async () => {
  const { host } = makeSessionHost()
  await assertRejectsCode(
    () =>
      host.register({
        id: 'p:d1',
        definePlugin: (ctx) => {
          ctx.doc('shared', { a: 1 })
          ctx.sessionDoc('shared', { b: 2 })
        },
      }),
    'duplicate_doc',
  )
  const { host: noStoreHost } = makeSessionHost({ sessionDocs: null })
  await assertRejectsCode(
    () =>
      noStoreHost.register({
        id: 'p:d2',
        definePlugin: (ctx) => { ctx.sessionDoc('m', { a: 1 }) },
      }),
    'session_doc_store_unavailable',
    501,
  )
})

test('getPublicSessionDoc enforces public/private/disabled/missing semantics and global doc hint', async () => {
  const { host } = makeSessionHost()
  await host.register({
    id: 'p:pub',
    definePlugin: (ctx) => {
      ctx.sessionDoc('pub', { n: 1 }, { public: true })
      ctx.sessionDoc('priv', { n: 1 })
      ctx.doc('global', { g: 1 }, { public: true })
    },
  })
  assert.deepEqual(host.getPublicSessionDoc('p:pub', 'pub', 1), {
    pluginId: 'p:pub',
    name: 'pub',
    conversationId: 1,
    value: { n: 1 },
  })
  throwsCode(() => host.getPublicSessionDoc('p:pub', 'priv', 1), 'plugin_doc_not_found', 404)
  throwsCode(() => host.getPublicSessionDoc('p:pub', 'nope', 1), 'plugin_doc_not_found', 404)
  throwsCode(() => host.getPublicSessionDoc('p:pub', 'pub', 999), 'not_found', 404)
  throwsCode(() => host.getPublicSessionDoc('p:pub', 'global', 1), 'global_doc_unexpected_conversation', 400)
  throwsCode(() => host.getPublicSessionDoc('p:pub', 'pub', 0), 'invalid_conversation_id', 400)
  // Calling getPublicDoc with a sessionDoc name hints session_doc_requires_conversation
  throwsCode(() => host.getPublicDoc('p:pub', 'pub'), 'session_doc_requires_conversation', 400)
  await host.disable('p:pub')
  throwsCode(() => host.getPublicSessionDoc('p:pub', 'pub', 1), 'plugin_doc_not_found', 404)
})

test('sessionDoc writes reject after conversation deletion to prevent orphan records', async () => {
  const { host, existing } = makeSessionHost()
  let handle!: { get(id: number): unknown; set(id: number, v: unknown): void }
  await host.register({
    id: 'p:sd',
    definePlugin: (ctx) => {
      handle = ctx.sessionDoc('m', { a: 1 }, { public: true }) as never
    },
  })
  handle.set(2, { a: 2 })
  existing.delete(2)
  throwsCode(() => handle.set(2, { a: 3 }), 'not_found', 404)
  // Conversation 1 remains writable
  handle.set(1, { a: 1 })
  assert.deepEqual(handle.get(1), { a: 1 })
})

test('disabling plugin expires sessionDoc handle while re-enabling preserves persistent data', async () => {
  const { host } = makeSessionHost()
  let handle!: { get(id: number): { n: number }; set(id: number, v: { n: number }): void }
  await host.register({
    id: 'p:sd',
    definePlugin: (ctx) => {
      handle = ctx.sessionDoc('m', { n: 0 }, { public: true }) as never
    },
  })
  handle.set(1, { n: 7 })
  await host.disable('p:sd')
  throwsCode(() => handle.set(1, { n: 8 }), 'plugin_context_expired')
  await host.enable('p:sd')
  // Enable re-runs definePlugin and assigns the new cycle handle: reading { n: 7 } proves persistence across cycles
  assert.deepEqual(handle.get(1), { n: 7 })
})

// ---------------------------------------------------------------------------
// SessionDocEventHub dedicated stream
// ---------------------------------------------------------------------------

test('SessionDocEventHub: dispatch notifies matching listeners and rejects invalid payloads', () => {
  const hub = new SessionDocEventHub()
  const frames: HelmxEventFrame[] = []
  const other: HelmxEventFrame[] = []
  const off = hub.subscribe({ pluginId: 'p:a', name: 'm', conversationId: 1 }, (f) => frames.push(f))
  const offOther = hub.subscribe({ pluginId: 'p:a', name: 'm', conversationId: 2 }, (f) => other.push(f))
  hub.dispatch({
    type: 'plugin.session_doc.updated',
    doc: { pluginId: 'p:a', name: 'm', conversationId: 1, value: { n: 1 } },
  })
  assert.equal(frames.length, 1)
  assert.equal(other.length, 0, 'subscriber on another conversation receives no frames')
  assert.equal(frames[0]!.event.type, 'plugin.session_doc.updated')
  for (const bad of [
    { type: 'plugin.session_doc.updated', doc: { pluginId: 'p:a', name: 'm', value: {} } },
    { type: 'plugin.session_doc.updated' },
    { type: 'plugin.session_doc.updated', doc: null },
    undefined,
    'junk',
  ]) {
    throwsCode(() => hub.dispatch(bad as never), 'invalid_event')
  }
  const seqBefore = hub.seq
  assert.equal(hub.seq, seqBefore)
  assert.equal(hub.subscriberCount, 2, 'subscriberCount tracks active subscriptions')
  off()
  offOther()
  hub.close()
  assert.equal(hub.subscriberCount, 0)
})

test('SessionDocEventHub: multiple subscribers on same triple increment count and close cleanly', () => {
  const hub = new SessionDocEventHub()
  const target = { pluginId: 'p:a', name: 'm', conversationId: 1 }
  const first = new RecordingEventSink()
  const second = new RecordingEventSink()
  const snap = () => ({ seq: 0, doc: { ...target, value: { n: 0 } } })
  const r1 = hub.openStream(first, { snapshot: snap, target })
  const r2 = hub.openStream(second, { snapshot: snap, target })
  assert.equal(hub.subscriberCount, 2, 'each stream counts as one subscription')
  assert.equal(startStream(r1, first), true)
  assert.equal(startStream(r2, second), true)
  hub.close()
  assert.equal(hub.subscriberCount, 0, 'close clears all subscriptions')
  assert.equal(first.closed && second.closed, true, 'close() closes every connected sink')
  hub.dispatch({ type: 'plugin.session_doc.updated', doc: { ...target, value: { n: 9 } } })
  assert.deepEqual(first.names(), ['snapshot'])
  assert.deepEqual(second.names(), ['snapshot'])
})

test('SessionDocEventHub: closeForPlugin and closeForConversation only terminate matching streams', () => {
  const hub = new SessionDocEventHub()
  const t1 = { pluginId: 'p:a', name: 'm', conversationId: 1 }
  const t2 = { pluginId: 'p:b', name: 'm', conversationId: 2 }
  const sinks: RecordingEventSink[] = []
  const open = (target: SessionDocSubscription) => {
    const sink = new RecordingEventSink()
    sinks.push(sink)
    const handle = hub.openStream(sink, { snapshot: () => ({ seq: 0, doc: { ...target, value: {} } }), target })
    assert.equal(startStream(handle, sink), true)
    return handle
  }
  open(t1)
  open(t2)
  assert.equal(hub.subscriberCount, 2)
  hub.closeForPlugin('p:a')
  assert.equal(hub.subscriberCount, 1, 'stream for plugin p:a closed')
  assert.equal(sinks[0]!.closed, true)
  assert.equal(sinks[1]!.closed, false)
  hub.closeForConversation(2)
  assert.equal(hub.subscriberCount, 0, 'stream for conversation 2 closed')
  assert.equal(sinks[1]!.closed, true)
})

test('SessionDocEventHub.openStream: re-publishing inside snapshot provider dedupes covered seqs', () => {
  const hub = new SessionDocEventHub()
  const target = { pluginId: 'p:a', name: 'm', conversationId: 1 }
  const sink = new RecordingEventSink()
  const handle = hub.openStream(sink, {
    snapshot: () => {
      hub.dispatch({ type: 'plugin.session_doc.updated', doc: { ...target, value: { n: 1 } } })
      return { seq: hub.seq, doc: { ...target, value: { n: 1 } } }
    },
    target,
  })
  assert.equal(startStream(handle, sink), true)
  assert.deepEqual(sink.names(), ['snapshot'], 'update included in snapshot must not re-deliver')
  assert.equal((sink.frames[0]!.data as { doc: { value: { n: number } } }).doc.value.n, 1)
  hub.dispatch({ type: 'plugin.session_doc.updated', doc: { ...target, value: { n: 2 } } })
  assert.deepEqual(sink.names(), ['snapshot', 'plugin.session_doc.updated'])
  const update = sink.frames[1]!.data as HelmxEventFrame
  assert.equal(update.seq, 2)
  assert.deepEqual((update.event as { doc: { value: { n: number } } }).doc.value, { n: 2 })
  handle.close()
  hub.close()
  assert.equal(hub.subscriberCount, 0)
})

test('SessionDocEventHub.openStream: synchronous snapshot provider failure cleans up without leaking', () => {
  const hub = new SessionDocEventHub()
  const target = { pluginId: 'p:a', name: 'm', conversationId: 1 }
  const sink = new RecordingEventSink()
  throwsCode(
    () =>
      hub.openStream(sink, {
        snapshot: () => {
          throw new HelmxError('plugin_doc_not_found', 'plugin disabled', 404)
        },
        target,
      }),
    'plugin_doc_not_found',
  )
  assert.equal(hub.subscriberCount, 0, 'no leaked subscription after provider failure')
  assert.equal(sink.closed, true, 'sink closed so the transport never opens a stream')
})

test('SessionDocEventHub.openStream: buffer overflow during snapshot closes cleanly and preserves throws', () => {
  const target = { pluginId: 'p:overflow', name: 'metrics', conversationId: 1 }
  for (const shouldThrow of [false, true]) {
    const hub = new SessionDocEventHub()
    const sink = new RecordingEventSink()
    const create = () =>
      hub.openStream(sink, {
        target,
        snapshot: () => {
          for (let index = 0; index < 514; index++) hub.dispatch({ doc: { ...target, value: index } })
          if (shouldThrow) throw new Error('snapshot source failed')
          return { seq: hub.seq, doc: { ...target, value: 514 } }
        },
      })
    if (shouldThrow) assert.throws(create, /snapshot source failed/)
    else {
      const handle = create()
      assert.equal(sink.closed, true, 'overflow before the snapshot closes the stream')
      assert.equal(startStream(handle, sink), false)
      assert.deepEqual(sink.frames, [], 'closed stream never receives the handshake')
    }
    assert.equal(hub.subscriberCount, 0)
    hub.close()
  }
})

test('SessionDocEventHub.openStream: emits initial snapshot, updates, and cleans up on close', () => {
  const hub = new SessionDocEventHub()
  const target = { pluginId: 'p:a', name: 'm', conversationId: 1 }
  const sink = new RecordingEventSink()
  const handle = hub.openStream(sink, {
    snapshot: () => ({ seq: 0, doc: { ...target, value: { n: 0 } } }),
    target,
  })
  assert.deepEqual(handle.handshake.map((f) => f.name), ['snapshot'])
  assert.equal(handle.replay.length, 0, 'session-doc streams have no ring replay')
  assert.equal(startStream(handle, sink), true)
  assert.deepEqual(sink.frames[0]!.data, { seq: 0, doc: { ...target, value: { n: 0 } } })
  hub.dispatch({ type: 'plugin.session_doc.updated', doc: { ...target, value: { n: 2 } } })
  assert.deepEqual(sink.names(), ['snapshot', 'plugin.session_doc.updated'])
  assert.deepEqual(sink.frames[1]!.data, {
    seq: 1,
    event: { type: 'plugin.session_doc.updated', doc: { ...target, value: { n: 2 } } },
  })
  sink.close()
  handle.close()
  assert.equal(hub.subscriberCount, 0, 'subscription cleaned up after transport close')
  hub.dispatch({ type: 'plugin.session_doc.updated', doc: { ...target, value: { n: 3 } } })
  assert.equal(sink.frames.length, 2)
})

// ---------------------------------------------------------------------------
// HelmxStore durable layer (real sqlite)
// ---------------------------------------------------------------------------

test('HelmxStore session document CRUD + cascade cleanup on conversation deletion (real sqlite)', async (t) => {
  const { store, database: db } = await openTestStore(t, { prefix: 'helmx-store-sd-' })
  store.upsertConv(convMeta(1))
  store.upsertConv(convMeta(2))
  store.putPluginSessionDoc('p:a', 'm', 1, '{"n":1}')
  store.putPluginSessionDoc('p:a', 'm', 2, '{"n":2}')
  store.putPluginSessionDoc('p:b', 'x', 1, '{"k":true}')
  assert.equal(store.getPluginSessionDoc('p:a', 'm', 1), '{"n":1}')
  assert.deepEqual(store.listPluginSessionDocConversations('p:a', 'm'), [1, 2])
  store.putPluginSessionDoc('p:a', 'm', 1, '{"n":3}')
  assert.equal(store.getPluginSessionDoc('p:a', 'm', 1), '{"n":3}')
  store.deletePluginSessionDoc('p:a', 'm', 2)
  assert.equal(store.getPluginSessionDoc('p:a', 'm', 2), undefined)
  // Conversation deletion cleans up all session docs for that conversation in the same transaction
  store.deleteConv(1)
  assert.equal(store.getPluginSessionDoc('p:a', 'm', 1), undefined)
  assert.equal(store.getPluginSessionDoc('p:b', 'x', 1), undefined)
  await store.flushPublic()
  const rows = await db.db.all<{ conversation_id: number }>(
    'SELECT conversation_id FROM helmx_plugin_session_docs',
  )
  assert.equal(rows.length, 0, 'no session doc rows remain in store after conversation deletion')
  // Invalid JSON rejected
  assert.throws(() => store.putPluginSessionDoc('p:a', 'bad', 2, '{oops'))
  await store.close()
})

test('HelmxStore restores session documents after restart (real sqlite)', async (t) => {
  const { store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-sd2-' })
  store.upsertConv(convMeta(3))
  store.putPluginSessionDoc('p:a', 'm', 3, '{"persisted":true}')
  await store.flushPublic()
  await store.close()
  await database.close()

  const { store: reopened } = await reopen()
  assert.equal(reopened.getPluginSessionDoc('p:a', 'm', 3), '{"persisted":true}')
  await reopened.close()
})

// ---------------------------------------------------------------------------
// SessionDocEventHub multiplexed stream ports
// ---------------------------------------------------------------------------

test('SessionDocEventHub.openMultiplexStream validates, emits snapshots/updates/deletes, dedupes window', () => {
  const hub = new SessionDocEventHub()
  const subA: SessionDocSubscription = { pluginId: 'p:a', name: 'runs', conversationId: 1 }
  const subB: SessionDocSubscription = { pluginId: 'p:b', name: 'state', conversationId: 2 }

  throwsCode(
    () =>
      hub.openMultiplexStream(new RecordingEventSink(), [], {
        snapshot: () => ({ seq: 0, doc: { ...subA, value: null } }),
      }),
    'validation_error',
    400,
  )
  throwsCode(
    () =>
      hub.openMultiplexStream(new RecordingEventSink(), [subA, { ...subA }], {
        snapshot: () => ({ seq: 0, doc: { ...subA, value: null } }),
      }),
    'validation_error',
    400,
  )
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
  assert.equal(handle.handshake.length, 2, 'one snapshot handshake frame per target')
  assert.equal(startStream(handle, sink), true)
  const collected = (): SessionDocMultiplexFrame[] => sink.frames.map((f) => f.data as SessionDocMultiplexFrame)
  const summary = (f: SessionDocMultiplexFrame) => ({
    action: f.action,
    pluginId: f.pluginId,
    name: f.name,
    conversationId: f.conversationId,
    value: f.doc.value,
  })
  assert.deepEqual(collected().slice(0, 2).map(summary), [
    { action: 'snapshot', pluginId: 'p:a', name: 'runs', conversationId: 1, value: { phase: 'during-snap' } },
    { action: 'snapshot', pluginId: 'p:b', name: 'state', conversationId: 2, value: { phase: 'snap-b' } },
  ])

  // Unsubscribed targets must not leak onto this multiplexed connection.
  hub.dispatch({ doc: { pluginId: 'p:other', name: 'x', conversationId: 1, value: { leak: true } } })
  hub.dispatch({ doc: { pluginId: 'p:a', name: 'runs', conversationId: 99, value: { leak: true } } })
  hub.dispatch({ doc: { ...subA, value: { step: 2 } } })
  hub.dispatch({ doc: { ...subB, value: null, deleted: true } })

  assert.equal(sink.frames.length, 4, 'unsubscribed targets must be filtered out')
  assert.ok(sink.frames.every((f) => f.name === 'session_doc'), 'every multiplex frame uses session_doc')
  assert.deepEqual(
    collected()
      .slice(2)
      .map((f) => ({ ...summary(f), deleted: f.doc.deleted })),
    [
      { action: 'updated', pluginId: 'p:a', name: 'runs', conversationId: 1, value: { step: 2 }, deleted: undefined },
      { action: 'deleted', pluginId: 'p:b', name: 'state', conversationId: 2, value: null, deleted: true },
    ],
  )
  handle.close()
  hub.close()
  assert.equal(hub.subscriberCount, 0)
})

test('SessionDocEventHub.openMultiplexStream: later snapshot failure cleans up; closeForPlugin/Conv closes', () => {
  const subA: SessionDocSubscription = { pluginId: 'p:a', name: 'runs', conversationId: 1 }
  const subB: SessionDocSubscription = { pluginId: 'p:b', name: 'state', conversationId: 2 }

  // 1. Throwing on 2nd snapshot cleans up the 1st subscription without leaking.
  const errHub = new SessionDocEventHub()
  const errSink = new RecordingEventSink()
  throwsCode(
    () =>
      errHub.openMultiplexStream(errSink, [subA, subB], {
        snapshot: (sub) => {
          if (sub.pluginId === 'p:b') throw new HelmxError('plugin_doc_not_found', 'missing doc', 404)
          return { seq: 0, doc: { ...sub, value: {} } }
        },
      }),
    'plugin_doc_not_found',
  )
  assert.equal(errHub.subscriberCount, 0)
  assert.equal(errSink.closed, true)

  // 2. closeForPlugin / closeForConversation close the multiplexed stream cleanly when ANY tuple matches.
  for (const killer of [
    (h: SessionDocEventHub) => h.closeForPlugin('p:b'),
    (h: SessionDocEventHub) => h.closeForConversation(2),
  ]) {
    const hub = new SessionDocEventHub()
    const sink = new RecordingEventSink()
    const handle = hub.openMultiplexStream(sink, [subA, subB], {
      snapshot: (sub) => ({ seq: 0, doc: { ...sub, value: { ok: true } } }),
    })
    assert.equal(hub.subscriberCount, 2)
    assert.equal(startStream(handle, sink), true)
    assert.equal(sink.frames.length, 2, 'both initial snapshots written before any update')
    killer(hub)
    assert.equal(hub.subscriberCount, 0)
    assert.equal(sink.closed, true)
    hub.dispatch({ doc: { ...subA, value: { late: true } } })
    assert.equal(sink.frames.length, 2, 'closed multiplex stream receives nothing further')
    handle.close()
    hub.close()
  }
})

// ---------------------------------------------------------------------------
// Transient in-memory plugin docs (`durable: false`)
// ---------------------------------------------------------------------------

test('durable: false on ctx.doc performs zero store I/O, broadcasts SSE, snapshots, clears on disable', async () => {
  let storeCalls = 0
  const spyDocStore: PluginDocStore = {
    get() { storeCalls += 1; throw new Error('transient doc must not call store.get') },
    set() { storeCalls += 1; throw new Error('transient doc must not call store.set') },
    deletePlugin() {},
    async flush() { storeCalls += 1; throw new Error('transient doc flush must not call store.flush') },
  }
  const { host, events } = makeSessionHost({ docs: spyDocStore })

  let handle!: {
    get(): { tps: number }
    set(v: { tps: number }): void
    update(fn: (c: { tps: number }) => { tps: number }): void
    flush(): Promise<void>
  }
  await host.register({
    id: 'p:transient-doc',
    definePlugin: (ctx) => {
      handle = ctx.doc('live', { tps: 0 }, { public: true, durable: false }) as never
    },
  })

  assert.deepEqual(handle.get(), { tps: 0 })
  assert.deepEqual(host.getPublicDoc('p:transient-doc', 'live'), {
    pluginId: 'p:transient-doc',
    name: 'live',
    value: { tps: 0 },
  })
  assert.deepEqual(host.listPublicDocs(), [
    { pluginId: 'p:transient-doc', name: 'live', value: { tps: 0 } },
  ])

  handle.set({ tps: 42 })
  handle.update((cur) => ({ tps: cur.tps + 8 }))
  await handle.flush()
  assert.deepEqual(handle.get(), { tps: 50 })
  assert.deepEqual(host.getPublicDoc('p:transient-doc', 'live').value, { tps: 50 })
  assert.equal(storeCalls, 0, 'durable: false must perform zero PluginDocStore reads/writes/flushes')
  assert.equal(events.filter((e) => e.type === 'plugin.doc.updated').length, 2)

  // Disable clears transient state; re-enabling resets back to initial value.
  await host.disable('p:transient-doc')
  throwsCode(() => handle.get(), 'plugin_context_expired')
  await host.enable('p:transient-doc')
  assert.deepEqual(handle.get(), { tps: 0 }, 're-enabling transient doc starts fresh at initial value')
  assert.equal(storeCalls, 0)
})

test('durable: false on ctx.sessionDoc works without store, enforces byte cap, clears on delete/stop', async () => {
  const existing = new Set([1, 2, 3])
  const { host: noStoreHost, docs, events } = makeSessionHost({ sessionDocs: null, existing })
  let handle!: {
    get(id: number): { runs: string[] }
    set(id: number, v: { runs: string[] }): void
    update(id: number, fn: (c: { runs: string[] }) => { runs: string[] }): void
    delete(id: number): void
    listConversationIds(): number[]
    flush(): Promise<void>
  }
  await noStoreHost.register({
    id: 'p:transient-sd',
    definePlugin: (ctx) => {
      handle = ctx.sessionDoc('runs', { runs: [] }, { public: true, durable: false }) as never
    },
  })

  assert.deepEqual(handle.get(1), { runs: [] })
  handle.set(1, { runs: ['r1'] })
  handle.update(1, (cur) => ({ runs: [...cur.runs, 'r2'] }))
  handle.set(2, { runs: ['r3'] })
  await handle.flush()
  assert.deepEqual(handle.get(1), { runs: ['r1', 'r2'] })
  assert.deepEqual(noStoreHost.getPublicSessionDoc('p:transient-sd', 'runs', 1), {
    pluginId: 'p:transient-sd',
    name: 'runs',
    conversationId: 1,
    value: { runs: ['r1', 'r2'] },
  })
  assert.deepEqual(handle.listConversationIds(), [1, 2])

  // Conversation 2 deleted: listConversationIds prunes dead conversation, reads/writes reject 404.
  existing.delete(2)
  assert.deepEqual(handle.listConversationIds(), [1])
  throwsCode(() => handle.get(2), 'not_found', 404)
  throwsCode(() => handle.set(2, { runs: ['orphan'] }), 'not_found', 404)

  // Explicit delete on live conversation emits deleted: true with initial value.
  handle.delete(1)
  assert.deepEqual(handle.get(1), { runs: [] })
  assert.deepEqual(handle.listConversationIds(), [])

  const sdEvents = events.filter((e) => e.type === 'plugin.session_doc.updated')
  assert.equal(sdEvents.length, 4)
  const lastPayload = sdEvents[3]!.payload as { doc: { deleted?: boolean; value: unknown } }
  assert.equal(lastPayload.doc.deleted, true)
  assert.deepEqual(lastPayload.doc.value, { runs: [] })

  // Disable clears transient state; re-enable resets to initial value.
  handle.set(3, { runs: ['r-before-stop'] })
  assert.deepEqual(handle.listConversationIds(), [3])
  await noStoreHost.disable('p:transient-sd')
  await noStoreHost.enable('p:transient-sd')
  assert.deepEqual(handle.get(3), { runs: [] })
  assert.deepEqual(handle.listConversationIds(), [])

  // 2. Direct PluginDocRegistry test: zero sessionStore writes + maxDocJsonBytes cap + deleteConversation.
  let sessionStoreCalls = 0
  const spySessionStore: PluginSessionDocStore = {
    get() { sessionStoreCalls += 1; return undefined },
    put() { sessionStoreCalls += 1 },
    delete() { sessionStoreCalls += 1 },
    deletePlugin() {},
    listConversationIds() { sessionStoreCalls += 1; return [] },
    async flush() { sessionStoreCalls += 1 },
  }
  const assertConversationExists = (cid: number) => {
    if (!existing.has(cid)) throw new HelmxError('not_found', 'missing', 404)
  }
  const smallRegistry = new PluginDocRegistry(docs, () => {}, {
    sessionStore: spySessionStore,
    assertConversationExists,
    emitSessionDocUpdated: () => {},
    maxDocJsonBytes: 64,
  })

  throwsCode(
    () => smallRegistry.registerDoc('p:bad', 'd', {}, { durable: 'nope' as never }, () => {}),
    'invalid_doc_spec',
    400,
  )

  const cappedDoc = smallRegistry.registerDoc('p:cap', 'd', { s: 'ok' }, { public: true, durable: false }, () => {})
  const cappedSd = smallRegistry.registerSessionDoc(
    'p:cap', 'sd', { s: 'ok' }, { public: true, durable: false }, () => {},
  )
  cappedDoc.set({ s: 'fine' })
  cappedSd.set(1, { s: 'fine' })
  throwsCode(() => cappedDoc.set({ s: 'x'.repeat(200) }), 'plugin_doc_too_large', 413)
  throwsCode(() => cappedSd.set(1, { s: 'x'.repeat(200) }), 'plugin_doc_too_large', 413)
  assert.deepEqual(cappedDoc.get(), { s: 'fine' }, 'rejected oversized write preserves previous doc value')
  assert.deepEqual(cappedSd.get(1), { s: 'fine' }, 'rejected oversized write preserves previous sessionDoc value')
  assert.equal(sessionStoreCalls, 0, 'transient sessionDoc never touches sessionStore even when provided')

  smallRegistry.deleteConversation(1)
  assert.deepEqual(cappedSd.get(1), { s: 'ok' }, 'deleteConversation clears transient sessionDoc entry')
  assert.deepEqual(cappedSd.listConversationIds(), [])

  // 3. A6-DocRegistry: redactText redacts doc & sessionDoc initial values, set, and update payloads.
  const secret = 'SECRET_DOC_TOKEN_12345'
  const redactRegistry = new PluginDocRegistry(docs, () => {}, {
    sessionStore: spySessionStore,
    assertConversationExists,
    emitSessionDocUpdated: () => {},
    redactText: (text) => text.replaceAll(secret, '[REDACTED]'),
  })
  const rDoc = redactRegistry.registerDoc(
    'p:redact', 'd', { token: secret }, { public: true, durable: false }, () => {},
  )
  const rSd = redactRegistry.registerSessionDoc(
    'p:redact', 'sd', { nested: [secret] }, { public: true, durable: false }, () => {},
  )
  assert.deepEqual(rDoc.get(), { token: '[REDACTED]' })
  assert.deepEqual(rSd.get(1), { nested: ['[REDACTED]'] })
  rDoc.set({ token: `prefix-${secret}` })
  rSd.set(1, { nested: [`prefix-${secret}`] })
  assert.deepEqual(rDoc.get(), { token: 'prefix-[REDACTED]' })
  assert.deepEqual(rSd.get(1), { nested: ['prefix-[REDACTED]'] })
  rDoc.update((cur) => ({ token: `${cur.token}-${secret}` }))
  rSd.update(1, (cur) => ({ nested: [...cur.nested, secret] }))
  assert.deepEqual(rDoc.get(), { token: 'prefix-[REDACTED]-[REDACTED]' })
  assert.deepEqual(rSd.get(1), { nested: ['prefix-[REDACTED]', '[REDACTED]'] })
})
