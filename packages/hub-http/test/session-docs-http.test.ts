/**
 * HTTP-layer session-doc contract tests: GET `/api/plugins/:id/docs/:name?conversationId=N`,
 * dedicated & multiplexed SSE (`/events`), auth/400/404 guards, keepalive, backpressure,
 * pull-paced multi-target snapshots, and post-read seq watermark sampling.
 */
import { test, beforeEach, afterEach } from 'vitest'
import assert from 'node:assert/strict'
import {
  HelmxError,
  encodeSessionDocSubParam,
  type HelmxEventFrame,
  type PluginSessionDocHandle,
  type PublicPluginSessionDoc,
  type SessionDocMultiplexFrame,
} from '@helmx/protocol'
import { PluginHost, SessionDocEventHub, ProcessTokenAuthority, type PluginHostBackend } from '@helmx/kernel'
import { AccountService } from '@helmx/platform'
import { startHub, createHubHandler, DEFAULT_MAX_PENDING_BYTES, type KernelHttpTarget } from '../src/index.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createPluginHostBackendFixture, MemoryDocStore } from '@helmx/kernel/testing'
import { cleanupDir, makeTempDir, waitFor } from '@helmx/test-kit/node'
import { createHttpTestKernel, makeSummary, parseSseBlocks, readSseBlock } from './helpers/mock-kernel.js'

const makeConversation = (id: number) => makeSummary(id, `conversation ${id}`, { profileId: 'default' })
const parseDataBlocks = (text: string) => parseSseBlocks(text).filter((f) => f.data !== null)

let dataDir: string
let pluginHost: PluginHost
let sessionDocHub: SessionDocEventHub
let testKernel: KernelHttpTarget
let hubUrl: string
let closeHub: (() => Promise<void>) | undefined
let token: string
const existing = new Set<number>([1, 2])
let metricsHandle: PluginSessionDocHandle<{ n: number }> | undefined
let globalFrames: HelmxEventFrame[] = []
const memorySessionStore = new Map<string, string>()

const authHeaders = (extra: Record<string, string> = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra } })
const sseInit = (signal?: AbortSignal): RequestInit => ({ ...authHeaders({ accept: 'text/event-stream' }), ...(signal ? { signal } : {}) })

const backend: PluginHostBackend = {
  ...createPluginHostBackendFixture(),
  createConversation: async () => makeConversation(42),
  listConversations: () => [...existing].map(makeConversation),
  getConversation: (id) => { if (!existing.has(id)) throw new HelmxError('not_found', `conversation missing: ${id}`, 404); return makeConversation(id) },
  updateConversation: async (id) => makeConversation(id),
  emitEvent(type: string, payload: unknown) {
    if (type === 'plugin.session_doc.updated') { sessionDocHub.dispatch(payload); return }
    globalFrames.push({ seq: 0, event: { type, ...(payload as object) } as never })
  },
}

beforeEach(async () => {
  dataDir = await makeTempDir('helmx-http-sd-')
  sessionDocHub = new SessionDocEventHub()
  globalFrames = []
  metricsHandle = undefined
  memorySessionStore.clear()
  const auth = new AccountService(dataDir)
  token = (await auth.setup('test-password-123')).token
  pluginHost = new PluginHost({
    buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs: new MemoryDocStore(),
    sessionDocs: {
      get: (p, n, c) => memorySessionStore.get(`${p}\0${n}\0${c}`),
      put: (p, n, c, v) => memorySessionStore.set(`${p}\0${n}\0${c}`, v),
      delete: (p, n, c) => memorySessionStore.delete(`${p}\0${n}\0${c}`),
      deletePlugin: (p) => { for (const k of [...memorySessionStore.keys()]) if (k.startsWith(`${p}\0`)) memorySessionStore.delete(k) },
      listConversationIds: (p, n) => [...memorySessionStore.keys()].filter((k) => k.startsWith(`${p}\0${n}\0`)).map((k) => Number(k.split('\0')[2])),
      flush: async () => {},
    },
  })
  await pluginHost.register({
    id: 'p:sd',
    definePlugin: (ctx) => {
      metricsHandle = ctx.sessionDoc('metrics', { n: 0 }, { public: true })
      ctx.sessionDoc('priv', { n: 0 })
      ctx.doc('global', { g: 1 }, { public: true })
    },
  })
  testKernel = createHttpTestKernel({
    dataDir, auth, processTokens: new ProcessTokenAuthority(dataDir), sessionDocEvents: sessionDocHub, plugins: pluginHost,
    conversations: {
      listConversations: () => [...existing].map(makeConversation),
      getConversationDetail: async (id: number) => {
        if (!existing.has(id)) throw new HelmxError('not_found', `conversation missing: ${id}`, 404)
        return { ...makeConversation(id), entries: [] } as never
      },
      getConversationEntry: async (id: number, entryId: number) => {
        if (!existing.has(id)) throw new HelmxError('not_found', `conversation missing: ${id}`, 404)
        throw new HelmxError('not_found', `entry ${entryId} missing in conversation ${id}`, 404)
      },
    },
  })
  const handle = await startHub({ kernel: testKernel, port: 0 })
  hubUrl = handle.url
  closeHub = () => handle.close()
})

afterEach(async () => {
  sessionDocHub?.close()
  await closeHub?.()
  await cleanupDir(dataDir)
})

test('GET session doc & dedicated/multiplexed SSE validation, auth, and 404 stop semantics', async () => {
  metricsHandle!.set(1, { n: 5 })
  const ok = await fetch(`${hubUrl}/api/plugins/p%3Asd/docs/metrics?conversationId=1`, authHeaders())
  assert.equal(ok.status, 200)
  assert.deepEqual((await ok.json()) as PublicPluginSessionDoc, { pluginId: 'p:sd', name: 'metrics', conversationId: 1, value: { n: 5 } })

  for (const [path, status] of [
    ['/api/plugins/p%3Asd/docs/priv?conversationId=1', 404],
    ['/api/plugins/p%3Asd/docs/nope?conversationId=1', 404],
    ['/api/plugins/p%3Asd/docs/metrics?conversationId=999', 404],
    ['/api/plugins/p%3Asd/docs/global?conversationId=1', 400],
    ['/api/plugins/p%3Asd/docs/metrics', 400],
    ['/api/plugins/p%3Asd/docs/metrics?conversationId=abc', 400],
  ] as const) {
    assert.equal((await fetch(`${hubUrl}${path}`, authHeaders())).status, status, path)
  }

  // Dedicated SSE snapshot + update + 401 unauth + global isolation
  metricsHandle!.set(1, { n: 1 })
  const ctrl = new AbortController()
  const res = await fetch(`${hubUrl}/api/plugins/p%3Asd/docs/metrics/events?conversationId=1`, sseInit(ctrl.signal))
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type')!, /text\/event-stream/)
  const reader = res.body!.getReader()
  assert.match(await readSseBlock(reader), /event: snapshot[\s\S]*"n":1/)
  metricsHandle!.set(1, { n: 2 })
  assert.match(await readSseBlock(reader), /event: plugin\.session_doc\.updated[\s\S]*"n":2/)
  assert.equal(globalFrames.filter((f) => (f.event as { type: string }).type === 'plugin.session_doc.updated').length, 0)
  ctrl.abort()

  for (const path of ['/api/plugins/p%3Asd/docs/metrics/events?conversationId=1', '/api/session-docs/events?sub=p%3Asd/metrics/1']) {
    const unauth = await fetch(`${hubUrl}${path}`, { headers: { accept: 'text/event-stream' } })
    assert.equal(unauth.status, 401, path)
    await unauth.arrayBuffer()
  }

  // Multiplexed ?sub= validation & domain errors
  const overLimit = Array.from({ length: 65 }, (_, i) => `sub=p%3Asd/metrics/${i + 1}`).join('&')
  for (const qs of ['', '?sub=', '?sub=only-one-part', '?sub=a/b', '?sub=a/b/1/extra', '?sub=a/b/0', '?sub=a/b/-1', '?sub=a/b/abc', '?sub=p%3Asd/metrics/1&sub=p%3Asd/metrics/1', `?${overLimit}`]) {
    const r = await fetch(`${hubUrl}/api/session-docs/events${qs}`, authHeaders())
    assert.equal(r.status, 400, qs)
    assert.equal(((await r.json()) as any).error.code, 'validation_error')
  }
  for (const [path, status, code] of [
    ['/api/session-docs/events?sub=p%3Asd/priv/1', 404, 'plugin_doc_not_found'],
    ['/api/session-docs/events?sub=p%3Asd/metrics/1&sub=p%3Asd/metrics/999', 404, 'not_found'],
    ['/api/session-docs/events?sub=p%3Asd/global/1', 400, 'global_doc_unexpected_conversation'],
  ] as const) {
    const r = await fetch(`${hubUrl}${path}`, authHeaders())
    assert.equal(r.status, status)
    assert.equal(((await r.json()) as any).error.code, code)
  }
  assert.equal(sessionDocHub.subscriberCount, 0)
  assert.equal((await fetch(`${hubUrl}/api/session-docs/events/extra?sub=p%3Asd/metrics/1`, authHeaders())).status, 404)
  assert.equal((await fetch(`${hubUrl}/api/session-docs/events?sub=p%3Asd/metrics/1`, { ...authHeaders(), method: 'POST' })).status, 404)

  // Disabled plugin returns 404 plugin_doc_not_found
  await pluginHost.disable('p:sd')
  const disabled = await fetch(`${hubUrl}/api/plugins/p%3Asd/docs/metrics/events?conversationId=1`, sseInit())
  assert.equal(disabled.status, 404)
  assert.equal(((await disabled.json()) as any).error.code, 'plugin_doc_not_found')
})

test('GET /api/session-docs/events multiplexes snapshots, incremental updates/deletes, isolation, and closeForPlugin', async () => {
  let runsHandle: PluginSessionDocHandle<{ status: string }> | undefined
  await pluginHost.register({ id: 'p:wf', definePlugin: (ctx) => { runsHandle = ctx.sessionDoc('runs', { status: 'idle' }, { public: true }) } })
  metricsHandle!.set(1, { n: 10 })
  runsHandle!.set(1, { status: 'running' })

  const qs = [
    encodeSessionDocSubParam({ pluginId: 'p:sd', name: 'metrics', conversationId: 1 }),
    encodeSessionDocSubParam({ pluginId: 'p:wf', name: 'runs', conversationId: 1 }),
  ].map((s) => `sub=${encodeURIComponent(s)}`).join('&')

  const ctrl = new AbortController()
  const res = await fetch(`${hubUrl}/api/session-docs/events?${qs}`, sseInit(ctrl.signal))
  assert.equal(res.status, 200)
  assert.equal(sessionDocHub.subscriberCount, 2)

  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const frames: SessionDocMultiplexFrame[] = []
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      frames.splice(0, frames.length, ...parseDataBlocks(buf).filter((f) => f.event === 'session_doc').map((f) => f.data as SessionDocMultiplexFrame))
    }
  })()

  try {
    await waitFor(() => frames.length >= 2)
    assert.deepEqual(frames.slice(0, 2).map((f) => [f.action, f.pluginId, f.name, f.doc.value]), [
      ['snapshot', 'p:sd', 'metrics', { n: 10 }],
      ['snapshot', 'p:wf', 'runs', { status: 'running' }],
    ])
    metricsHandle!.set(2, { n: 999 }) // unsubscribed conv 2 isolated
    metricsHandle!.set(1, { n: 11 })
    runsHandle!.delete(1)
    await waitFor(() => frames.length >= 4)
    assert.equal(frames.length, 4)
    assert.deepEqual(frames.slice(2).map((f) => [f.action, f.pluginId, f.doc.value, f.doc.deleted]), [
      ['updated', 'p:sd', { n: 11 }, undefined],
      ['deleted', 'p:wf', { status: 'idle' }, true],
    ])
    assert.equal(globalFrames.filter((f) => (f.event as { type: string }).type === 'plugin.session_doc.updated').length, 0)
    sessionDocHub.closeForPlugin('p:wf')
    await reading
    assert.equal(sessionDocHub.subscriberCount, 0)
  } finally {
    ctrl.abort(); await reader.cancel().catch(() => {}); await reading.catch(() => {})
  }
})

test('session-doc SSE transport: keepalive, slow-consumer eviction, pre-aborted 499, pull-paced snapshots, and post-read seq sampling', async () => {
  // 1. Keepalive on dedicated & multiplexed routes
  const kaHub = await startHub({ kernel: testKernel, port: 0, sse: { keepaliveMs: 20 } })
  try {
    for (const [path, firstRe] of [
      ['/api/plugins/p%3Asd/docs/metrics/events?conversationId=1', /event: snapshot/],
      [`/api/session-docs/events?sub=${encodeURIComponent('p:sd/metrics/1')}`, /event: session_doc/],
    ] as const) {
      const ctrl = new AbortController()
      const r = (await fetch(`${kaHub.url}${path}`, sseInit(ctrl.signal))).body!.getReader()
      assert.match(await readSseBlock(r), firstRe)
      assert.equal(await readSseBlock(r), ': keepalive\n\n')
      assert.equal(sessionDocHub.seq, 0)
      ctrl.abort()
      await waitFor(() => sessionDocHub.subscriberCount === 0)
    }
  } finally {
    await kaHub.close()
  }

  // 2. Latest-value coalescing under backpressure, slow-consumer eviction, & pull-paced multi-target snapshots
  assert.ok(DEFAULT_MAX_PENDING_BYTES >= 4 * 1024 * 1024)
  const bpHub = await startHub({ kernel: testKernel, port: 0, sse: { keepaliveMs: 0, maxPendingBytes: 1024 } })
  existing.add(3); existing.add(4)
  try {
    // 2a. Same-key rapid updates under backpressure coalesce in place instead of queueing 64 stale frames or evicting.
    const directHandler = createHubHandler({ kernel: testKernel, sse: { keepaliveMs: 0, maxPendingBytes: 1024 } })
    const coalCtrl = new AbortController()
    const coalRes = await directHandler(new Request('http://localhost/api/plugins/p%3Asd/docs/metrics/events?conversationId=1', { ...authHeaders(), signal: coalCtrl.signal }))
    const coalReader = coalRes.body!.getReader()
    assert.match(await readSseBlock(coalReader), /event: snapshot/)
    for (let i = 0; i < 64; i++) metricsHandle!.set(1, { n: i, bulk: 'x'.repeat(128) } as never)
    assert.equal(sessionDocHub.subscriberCount, 1)
    const firstLive = parseDataBlocks(await readSseBlock(coalReader))[0]!.data as { event: { doc: { value: { n: number } } } }
    const latestLive = parseDataBlocks(await readSseBlock(coalReader))[0]!.data as { event: { doc: { value: { n: number } } } }
    assert.equal(firstLive.event.doc.value.n, 0)
    assert.equal(latestLive.event.doc.value.n, 63)
    // Oversized update exceeding maxPendingBytes still evicts the slow consumer cleanly.
    metricsHandle!.set(1, { n: 64, bulk: 'x'.repeat(1200) } as never)
    assert.equal(sessionDocHub.subscriberCount, 0)
    while (!(await coalReader.read()).done) { /* drain */ }
    coalCtrl.abort()

    for (const id of [1, 2, 3, 4]) metricsHandle!.set(id, { n: id, bulk: 'a'.repeat(550) } as never)
    const qs = [1, 2, 3, 4].map((id) => `sub=${encodeURIComponent(encodeSessionDocSubParam({ pluginId: 'p:sd', name: 'metrics', conversationId: id }))}`).join('&')
    const muxCtrl = new AbortController()
    const muxReader = (await fetch(`${bpHub.url}/api/session-docs/events?${qs}`, sseInit(muxCtrl.signal))).body!.getReader()
    const dec = new TextDecoder()
    let rawBuf = ''
    const readUntil = async (n: number) => {
      for (;;) {
        const list = parseDataBlocks(rawBuf).filter((b) => b.event === 'session_doc').map((b) => b.data as SessionDocMultiplexFrame)
        if (list.length >= n) return list
        const { done, value } = await muxReader.read()
        assert.equal(done, false)
        rawBuf += dec.decode(value, { stream: true })
      }
    }
    assert.deepEqual((await readUntil(4)).slice(0, 4).map((f) => [f.action, f.conversationId]), [['snapshot', 1], ['snapshot', 2], ['snapshot', 3], ['snapshot', 4]])
    assert.equal(sessionDocHub.subscriberCount, 4)
    metricsHandle!.set(4, { n: 404 })
    const live = (await readUntil(5))[4]!
    assert.deepEqual([live.action, live.conversationId, live.doc.value], ['updated', 4, { n: 404 }])
    muxCtrl.abort(); await muxReader.cancel().catch(() => {})
    await waitFor(() => sessionDocHub.subscriberCount === 0)
  } finally {
    existing.delete(3); existing.delete(4)
    await bpHub.close()
  }

  // 3. Pre-aborted 499 & post-read seq sampling
  const aborted = new AbortController(); aborted.abort()
  const stdHandler = createHubHandler(testKernel)
  const paths = ['/api/plugins/p%3Asd/docs/metrics/events?conversationId=1', '/api/session-docs/events?sub=p%3Asd/metrics/1']
  for (const path of paths) {
    const r = await stdHandler(new Request(`http://localhost${path}`, { ...authHeaders(), signal: aborted.signal }))
    assert.equal(r.status, 499)
    assert.equal(((await r.json()) as any).error.code, 'aborted')
    assert.equal(sessionDocHub.subscriberCount, 0)
  }

  let published = 0
  const samplingHandler = createHubHandler({
    kernel: {
      ...testKernel,
      plugins: {
        getPublicSessionDoc: (p: string, n: string, c: number) => {
          metricsHandle!.set(c, { n: 100 + (++published) })
          return pluginHost.getPublicSessionDoc(p, n, c)
        },
      },
    } as unknown as KernelHttpTarget,
    sse: { keepaliveMs: 0 },
  })
  for (const path of paths) {
    const seqBefore = sessionDocHub.seq
    const r = await samplingHandler(new Request(`http://localhost${path}`, authHeaders()))
    assert.equal(r.status, 200)
    sessionDocHub.close()
    const blocks = parseDataBlocks(await r.text())
    assert.equal(blocks.length, 1)
    const snap = blocks[0]!.data as { seq: number; doc: { value: { n: number } } }
    assert.equal(snap.seq, seqBefore + 1)
    assert.deepEqual(snap.doc.value, { n: 100 + published })
    assert.equal(sessionDocHub.subscriberCount, 0)
  }
})
