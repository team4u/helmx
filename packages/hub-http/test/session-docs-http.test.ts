/**
 * HTTP-layer conversation document contract tests: GET `/api/plugins/:id/docs/:name?conversationId=N`,
 * dedicated SSE (`/events?conversationId=N`), 404 stop semantics, authentication, and global stream isolation.
 * Uses real PluginHost + real SessionDocEventHub + real router.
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
import {
  PluginHost,
  SessionDocEventHub,
  ProcessTokenAuthority,
  type PluginHostBackend,
} from '@helmx/kernel'
import { AccountService } from '@helmx/platform'
import { startHub, createHubHandler, type KernelHttpTarget } from '../src/index.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createPluginHostBackendFixture, MemoryDocStore } from '@helmx/kernel/testing'
import { makeConversationSummary } from '@helmx/test-kit'
import { cleanupDir, makeTempDir, waitFor } from '@helmx/test-kit/node'

function makeConversation(id: number) {
  return makeConversationSummary({ id, profileId: 'default' })
}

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

const backend: PluginHostBackend = {
  ...createPluginHostBackendFixture(),
  dispatchTrigger: async () => {},
  deliverAgentReport: async () => {},
  createConversation: async () => makeConversation(42),
  listConversations: () => [...existing].map(makeConversation),
  getConversation: (id) => {
    if (!existing.has(id)) throw new HelmxError('not_found', `conversation missing: ${id}`, 404)
    return makeConversation(id)
  },
  updateConversation: async (id) => makeConversation(id),
  manageConversation: () => () => {},
  markConversationOwnership: () => {},
  createAsk: async () => ({ id: 'ask-1', status: 'answered', answers: {} }),
  cancelAsk: async () => {},
  onEvent: () => () => {},
  getConversationOwnership(): 'helmx' | 'human' {
    return 'human'
  },
  spawnAgent: async () => ({}),
  runGate: async () => ({ ok: true, output: '' }),
  execEnv: async () => {
    throw new HelmxError('unsupported', 'this fixture does not execute node commands', 501)
  },
  emitEvent(type: string, payload: unknown) {
    if (type === 'plugin.session_doc.updated') {
      sessionDocHub.dispatch(payload)
      return
    }
    globalFrames.push({ seq: 0, event: { type, ...(payload as object) } as never })
  },
}

const memorySessionStore = new Map<string, string>()

beforeEach(async () => {
  dataDir = await makeTempDir('helmx-http-sd-')
  sessionDocHub = new SessionDocEventHub()
  globalFrames = []
  metricsHandle = undefined
  memorySessionStore.clear()
  const auth = new AccountService(dataDir)
  const processTokens = new ProcessTokenAuthority(dataDir)
  const setup = await auth.setup('test-password-123')
  token = setup.token
  pluginHost = new PluginHost({ buildProvider: createPluginBuildProvider(),
    dataDir,
    host: backend,
    docs: new MemoryDocStore(),
    sessionDocs: {
      get: (p, n, c) => memorySessionStore.get(`${p}\0${n}\0${c}`),
      put: (p, n, c, v) => memorySessionStore.set(`${p}\0${n}\0${c}`, v),
      delete: (p, n, c) => memorySessionStore.delete(`${p}\0${n}\0${c}`),
      deletePlugin: (p) => {
        const prefix = `${p}\0`
        for (const k of [...memorySessionStore.keys()]) {
          if (k.startsWith(prefix)) memorySessionStore.delete(k)
        }
      },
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
  const kernel = {
    dataDir,
    auth,
    processTokens,
    events: {
      openStream: (): never => {
        throw new HelmxError('not_implemented', 'global event stream is not wired in this fixture', 501)
      },
    },
    sessionDocEvents: sessionDocHub,
    profiles: new Proxy({}, { get: () => async () => [] }) as never,
    skills: new Proxy({}, { get: () => async () => [] }) as never,
    credentials: new Proxy({}, { get: () => async () => [] }) as never,
    providers: new Proxy({}, { get: () => async () => [] }) as never,
    artifacts: new Proxy({}, { get: () => { throw new HelmxError('not_found', 'x', 404) } }) as never,
    plugins: pluginHost,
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
      createConversation: async () => makeConversation(3),
      updateConversation: async (id: number) => makeConversation(id),
      deleteConversation: async () => {},
      deleteConversations: async (ids: readonly number[]) => ({ deleted: [...ids], failures: [] }),
      submitInput: async () => ({ submissionId: 's' }),
      waitForInput: async (id: number) => ({ conversationId: id, submissionId: 's', text: '', entry: { id: 'e', kind: 'user' } }) as never,
      abortConversation: async () => {},
      resetConversation: async (id: number) => makeConversation(id),
      compactConversation: async (id: number) => ({ taskId: 1, conversation: makeConversation(id) }) as never,
      forkConversation: async (id: number) => makeConversation(id + 100),
      search: async () => [],
    },
    asks: {
      listAsks: () => [],
      answerAsk: async () => ({ id: 'x' } as never),
      cancelAsk: async () => ({ id: 'x' } as never),
    },
    models: {
      listModels: async () => ({ models: [], thinkingLevels: {} }),
      listModelProviders: () => [],
    },
    nodes: {
      listNodes: async () => [],
      issueNodeToken: async () => ({ nodeId: 'local', token: 't', createdAt: 0 }),
      removeNode: async () => {},
      execEnv: async () => {
        throw new HelmxError('unsupported', 'this fixture does not execute node commands', 501)
      },
    },
  } as unknown as KernelHttpTarget
  testKernel = kernel
  const handle = await startHub({ kernel, port: 0 })
  hubUrl = handle.url
  closeHub = () => handle.close()
})

afterEach(async () => {
  sessionDocHub?.close()
  await closeHub?.()
  await cleanupDir(dataDir)
})

function authInit(): RequestInit {
  return { headers: { authorization: `Bearer ${token}` } }
}

test('GET docs?conversationId reads session doc; private/missing/disabled return 404; global doc name returns 400', async () => {
  metricsHandle!.set(1, { n: 5 })
  const ok = await fetch(
    `${hubUrl}/api/plugins/p%3Asd/docs/metrics?conversationId=1`,
    authInit(),
  )
  assert.equal(ok.status, 200)
  const body = (await ok.json()) as PublicPluginSessionDoc
  assert.deepEqual(body, { pluginId: 'p:sd', name: 'metrics', conversationId: 1, value: { n: 5 } })

  const priv = await fetch(`${hubUrl}/api/plugins/p%3Asd/docs/priv?conversationId=1`, authInit())
  assert.equal(priv.status, 404)
  const missing = await fetch(`${hubUrl}/api/plugins/p%3Asd/docs/nope?conversationId=1`, authInit())
  assert.equal(missing.status, 404)
  const convMissing = await fetch(`${hubUrl}/api/plugins/p%3Asd/docs/metrics?conversationId=999`, authInit())
  assert.equal(convMissing.status, 404)
  const globalDoc = await fetch(`${hubUrl}/api/plugins/p%3Asd/docs/global?conversationId=1`, authInit())
  assert.equal(globalDoc.status, 400)
  // sessionDoc name without conversationId: 400 session_doc_requires_conversation
  const noConv = await fetch(`${hubUrl}/api/plugins/p%3Asd/docs/metrics`, authInit())
  assert.equal(noConv.status, 400)
  // Invalid conversationId
  const badConv = await fetch(`${hubUrl}/api/plugins/p%3Asd/docs/metrics?conversationId=abc`, authInit())
  assert.equal(badConv.status, 400)
})

test('dedicated SSE emits initial snapshot + incremental updates, rejects unauthenticated 401, and never enters global stream', async () => {
  metricsHandle!.set(1, { n: 1 })
  const controller = new AbortController()
  const res = await fetch(
    `${hubUrl}/api/plugins/p%3Asd/docs/metrics/events?conversationId=1`,
    { ...authInit(), signal: controller.signal, headers: { ...authInit().headers, accept: 'text/event-stream' } },
  )
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type')!, /text\/event-stream/)
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  async function readFrame(): Promise<string> {
    let out = ''
    for (;;) {
      const { done, value } = await reader.read()
      assert.ok(!done, 'stream ended unexpectedly')
      out += decoder.decode(value, { stream: true })
      if (out.includes('\n\n')) return out
    }
  }
  const snap = await readFrame()
  assert.match(snap, /event: snapshot/)
  assert.match(snap, /"n":1/)
  metricsHandle!.set(1, { n: 2 })
  const update = await readFrame()
  assert.match(update, /event: plugin\.session_doc\.updated/)
  assert.match(update, /"n":2/)
  // Global stream receives zero frames (verified via emitEvent capture)
  assert.equal(globalFrames.filter((f) => (f.event as { type: string }).type === 'plugin.session_doc.updated').length, 0)
  controller.abort()

  // Authentication failure: 401 (explicit error, never establishes stream)
  const unauth = await fetch(`${hubUrl}/api/plugins/p%3Asd/docs/metrics/events?conversationId=1`, {
    headers: { accept: 'text/event-stream' },
  })
  assert.equal(unauth.status, 401)
  await unauth.arrayBuffer()
})

test('dedicated SSE returns 404 when plugin disabled or conversation deleted (basis for client stop-retry)', async () => {
  await pluginHost.disable('p:sd')
  const res = await fetch(
    `${hubUrl}/api/plugins/p%3Asd/docs/metrics/events?conversationId=1`,
    { ...authInit(), headers: { ...authInit().headers, accept: 'text/event-stream' } },
  )
  assert.equal(res.status, 404)
  const err = (await res.json()) as { error: { code: string } }
  assert.equal(err.error.code, 'plugin_doc_not_found')
})

// ---------------------------------------------------------------------------
// GET /api/session-docs/events: multiplexed SessionDoc SSE endpoint
// ---------------------------------------------------------------------------

function parseMultiplexBlocks(text: string): Array<{ event: string; data: unknown }> {
  const frames: Array<{ event: string; data: unknown }> = []
  for (const block of text.split('\n\n')) {
    if (block.trim() === '' || block.trimStart().startsWith(':')) continue
    let event = 'message'
    let data = ''
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice('event: '.length)
      else if (line.startsWith('data: ')) data += line.slice('data: '.length)
    }
    frames.push({ event, data: data === '' ? null : (JSON.parse(data) as unknown) })
  }
  return frames
}

test('GET /api/session-docs/events enforces auth, strict ?sub= 400 validation, doc/plugin 404/400, routing parity, and 501 port checks', async () => {
  // 1. Unauthenticated -> 401
  const unauth = await fetch(`${hubUrl}/api/session-docs/events?sub=p%3Asd/metrics/1`, {
    headers: { accept: 'text/event-stream' },
  })
  assert.equal(unauth.status, 401)
  await unauth.arrayBuffer()

  // 2. Empty / malformed / duplicate / over-limit (?sub= > 64) -> 400 validation_error
  const badSubQueries = [
    '',
    '?sub=',
    '?sub=only-one-part',
    '?sub=a/b',
    '?sub=a/b/1/extra',
    '?sub=a/b/0',
    '?sub=a/b/-1',
    '?sub=a/b/abc',
    '?sub=p%3Asd/metrics/1&sub=p%3Asd/metrics/1',
  ]
  for (const qs of badSubQueries) {
    const res = await fetch(`${hubUrl}/api/session-docs/events${qs}`, authInit())
    assert.equal(res.status, 400, `expected 400 for query ${qs}`)
    const err = (await res.json()) as { error: { code: string } }
    assert.equal(err.error.code, 'validation_error')
  }
  const overLimit = Array.from({ length: 65 }, (_, i) => `sub=p%3Asd/metrics/${i + 1}`).join('&')
  const overRes = await fetch(`${hubUrl}/api/session-docs/events?${overLimit}`, authInit())
  assert.equal(overRes.status, 400)
  assert.equal(((await overRes.json()) as { error: { code: string } }).error.code, 'validation_error')

  // 3. Domain errors: private/missing/disabled plugin doc -> 404; missing conv -> 404; global doc -> 400; zero leaked subscribers.
  const priv = await fetch(`${hubUrl}/api/session-docs/events?sub=p%3Asd/priv/1`, authInit())
  assert.equal(priv.status, 404)
  assert.equal(((await priv.json()) as { error: { code: string } }).error.code, 'plugin_doc_not_found')

  const missingConv = await fetch(`${hubUrl}/api/session-docs/events?sub=p%3Asd/metrics/1&sub=p%3Asd/metrics/999`, authInit())
  assert.equal(missingConv.status, 404)
  assert.equal(((await missingConv.json()) as { error: { code: string } }).error.code, 'not_found')

  const globalDoc = await fetch(`${hubUrl}/api/session-docs/events?sub=p%3Asd/global/1`, authInit())
  assert.equal(globalDoc.status, 400)
  assert.equal(((await globalDoc.json()) as { error: { code: string } }).error.code, 'global_doc_unexpected_conversation')
  assert.equal(sessionDocHub.subscriberCount, 0)

  // 4. Extra path segment / wrong HTTP method -> 404 not_found
  const extraSeg = await fetch(`${hubUrl}/api/session-docs/events/extra?sub=p%3Asd/metrics/1`, authInit())
  assert.equal(extraSeg.status, 404)
  const wrongMethod = await fetch(`${hubUrl}/api/session-docs/events?sub=p%3Asd/metrics/1`, {
    ...authInit(),
    method: 'POST',
  })
  assert.equal(wrongMethod.status, 404)

  // 5. Missing sessionDocEvents port -> 501 not_implemented
  const noPortHandler = createHubHandler({ ...testKernel, sessionDocEvents: undefined })
  const noPortRes = await noPortHandler(
    new Request('http://localhost/api/session-docs/events?sub=p%3Asd/metrics/1', {
      headers: { authorization: `Bearer ${token}` },
    }),
  )
  assert.equal(noPortRes.status, 501)
  assert.equal(((await noPortRes.json()) as { error: { code: string } }).error.code, 'not_implemented')
})

test('GET /api/session-docs/events multiplexes snapshots, incremental updates/deletes across plugins, and closes on abort or disable', async () => {
  let runsHandle: PluginSessionDocHandle<{ status: string }> | undefined
  await pluginHost.register({
    id: 'p:wf',
    definePlugin: (ctx) => {
      runsHandle = ctx.sessionDoc('runs', { status: 'idle' }, { public: true })
    },
  })
  metricsHandle!.set(1, { n: 10 })
  runsHandle!.set(1, { status: 'running' })

  const qs = [
    encodeSessionDocSubParam({ pluginId: 'p:sd', name: 'metrics', conversationId: 1 }),
    encodeSessionDocSubParam({ pluginId: 'p:wf', name: 'runs', conversationId: 1 }),
  ]
    .map((s) => `sub=${encodeURIComponent(s)}`)
    .join('&')

  const ctrl = new AbortController()
  const res = await fetch(`${hubUrl}/api/session-docs/events?${qs}`, {
    ...authInit(),
    signal: ctrl.signal,
    headers: { ...authInit().headers, accept: 'text/event-stream' },
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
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
      const parsed = parseMultiplexBlocks(buf)
      frames.length = 0
      for (const f of parsed) {
        if (f.event === 'session_doc' && f.data !== null) frames.push(f.data as SessionDocMultiplexFrame)
      }
    }
  })()

  try {
    await waitFor(() => frames.length >= 2)
    assert.deepEqual(
      frames.slice(0, 2).map((f) => ({
        action: f.action,
        pluginId: f.pluginId,
        name: f.name,
        conversationId: f.conversationId,
        value: f.doc.value,
      })),
      [
        { action: 'snapshot', pluginId: 'p:sd', name: 'metrics', conversationId: 1, value: { n: 10 } },
        { action: 'snapshot', pluginId: 'p:wf', name: 'runs', conversationId: 1, value: { status: 'running' } },
      ],
    )

    // Unsubscribed conversation 2 update must NOT leak onto this multiplexed stream.
    metricsHandle!.set(2, { n: 999 })
    metricsHandle!.set(1, { n: 11 })
    runsHandle!.delete(1)
    await waitFor(() => frames.length >= 4)

    assert.equal(frames.length, 4, 'unsubscribed conversationId=2 must be isolated')
    assert.deepEqual(
      frames.slice(2).map((f) => ({
        action: f.action,
        pluginId: f.pluginId,
        name: f.name,
        conversationId: f.conversationId,
        value: f.doc.value,
        deleted: f.doc.deleted,
      })),
      [
        { action: 'updated', pluginId: 'p:sd', name: 'metrics', conversationId: 1, value: { n: 11 }, deleted: undefined },
        { action: 'deleted', pluginId: 'p:wf', name: 'runs', conversationId: 1, value: { status: 'idle' }, deleted: true },
      ],
    )
    assert.equal(
      globalFrames.filter((f) => (f.event as { type: string }).type === 'plugin.session_doc.updated').length,
      0,
      'session doc events must never leak into global event stream',
    )

    // Disabling one subscribed plugin triggers closeForPlugin -> terminates multiplexed stream cleanly.
    sessionDocHub.closeForPlugin('p:wf')
    await reading
    assert.equal(sessionDocHub.subscriberCount, 0)
  } finally {
    ctrl.abort()
    await reader.cancel().catch(() => {})
    await reading.catch(() => {})
  }
})

// ---------------------------------------------------------------------------
// Session-doc SSE transport: keepalive, byte budgets and pre-aborted requests (shared `sse.ts` adapter)
// ---------------------------------------------------------------------------

/** Read until the stream yields a complete frame block (or a keepalive comment); returns the accumulated text. */
async function readBlock(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder()
  let out = ''
  for (;;) {
    const { done, value } = await reader.read()
    assert.equal(done, false, 'stream ended unexpectedly')
    out += decoder.decode(value, { stream: true })
    if (out.endsWith('\n\n')) return out
  }
}

test('dedicated and multiplexed session-doc SSE emit `: keepalive` when idle, never advancing seq, and clean up on abort', async () => {
  const kaHub = await startHub({ kernel: testKernel, port: 0, sse: { keepaliveMs: 20 } })
  try {
    const ctrl = new AbortController()
    const dedicated = await fetch(`${kaHub.url}/api/plugins/p%3Asd/docs/metrics/events?conversationId=1`, {
      ...authInit(),
      signal: ctrl.signal,
      headers: { ...authInit().headers, accept: 'text/event-stream' },
    })
    const reader = dedicated.body!.getReader()
    assert.match(await readBlock(reader), /event: snapshot/)
    assert.equal(await readBlock(reader), ': keepalive\n\n')
    assert.equal(sessionDocHub.seq, 0, 'keepalive must not increment SessionDocEventHub.seq')
    ctrl.abort()
    await waitFor(() => sessionDocHub.subscriberCount === 0, { message: 'dedicated stream released after abort' })

    const muxCtrl = new AbortController()
    const mux = await fetch(`${kaHub.url}/api/session-docs/events?sub=${encodeURIComponent('p:sd/metrics/1')}`, {
      ...authInit(),
      signal: muxCtrl.signal,
      headers: { ...authInit().headers, accept: 'text/event-stream' },
    })
    const muxReader = mux.body!.getReader()
    assert.match(await readBlock(muxReader), /event: session_doc/)
    assert.equal(await readBlock(muxReader), ': keepalive\n\n')
    muxCtrl.abort()
    await waitFor(() => sessionDocHub.subscriberCount === 0, { message: 'multiplexed stream released after abort' })
  } finally {
    await kaHub.close()
  }
})

test('session-doc SSE slow consumers exceeding the pending byte budget are closed explicitly and unsubscribed', async () => {
  const bpHub = await startHub({ kernel: testKernel, port: 0, sse: { keepaliveMs: 0, maxPendingBytes: 1024 } })
  try {
    const ctrl = new AbortController()
    const res = await fetch(`${bpHub.url}/api/plugins/p%3Asd/docs/metrics/events?conversationId=1`, {
      ...authInit(),
      signal: ctrl.signal,
      headers: { ...authInit().headers, accept: 'text/event-stream' },
    })
    const reader = res.body!.getReader()
    assert.match(await readBlock(reader), /event: snapshot/)
    // Stop reading while large updates pile up: the 1 KiB cap evicts the slow consumer instead of queuing unboundedly.
    for (let i = 0; i < 64; i++) {
      metricsHandle!.set(1, { n: i, bulk: 'x'.repeat(128) } as never)
      if (sessionDocHub.subscriberCount === 0) break
    }
    assert.equal(sessionDocHub.subscriberCount, 0, 'subscription evicted once queued bytes exceed the cap')
    let done = false
    while (!done) done = (await reader.read()).done === true
    ctrl.abort()
  } finally {
    await bpHub.close()
  }
})

test('session-doc SSE with a pre-aborted request never subscribes and reports 499 aborted', async () => {
  const handler = createHubHandler(testKernel)
  const aborted = new AbortController()
  aborted.abort()
  for (const path of ['/api/plugins/p%3Asd/docs/metrics/events?conversationId=1', '/api/session-docs/events?sub=p%3Asd/metrics/1']) {
    const res = await handler(new Request(`http://localhost${path}`, { headers: { authorization: `Bearer ${token}` }, signal: aborted.signal }))
    assert.equal(res.status, 499)
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'aborted')
    assert.equal(sessionDocHub.subscriberCount, 0)
  }
})

test('session-doc SSE samples the hub seq after the document read on both routes: a synchronous update published during the read is covered by the snapshot and never re-sent', async () => {
  let published = 0
  // The snapshot provider publishes while reading; the document it returns already contains the update, so the
  // watermark must be sampled afterwards (post-publish seq) or goLive would re-send the update as a duplicate.
  const samplingKernel = {
    ...testKernel,
    plugins: {
      getPublicSessionDoc: (pluginId: string, name: string, conversationId: number) => {
        published += 1
        metricsHandle!.set(conversationId, { n: 100 + published })
        return pluginHost.getPublicSessionDoc(pluginId, name, conversationId)
      },
    },
  } as unknown as KernelHttpTarget
  const hub = await startHub({ kernel: samplingKernel, port: 0, sse: { keepaliveMs: 20 } })
  try {
    for (const path of ['/api/plugins/p%3Asd/docs/metrics/events?conversationId=1', '/api/session-docs/events?sub=p%3Asd/metrics/1']) {
      const seqBefore = sessionDocHub.seq
      const res = await fetch(`${hub.url}${path}`, authInit())
      assert.equal(res.status, 200)
      const reader = res.body!.getReader()
      const snapshotBlock = await readBlock(reader)
      const snapshot = JSON.parse(snapshotBlock.slice(snapshotBlock.indexOf('data: ') + 6)) as { seq: number; doc: { value: { n: number } } }
      assert.equal(snapshot.seq, seqBefore + 1, `${path}: watermark sampled after the in-read publish`)
      assert.deepEqual(snapshot.doc.value, { n: 100 + published }, `${path}: snapshot carries the in-read update`)
      // The in-read update is covered by the snapshot: the next block is a keepalive comment, never a duplicate update.
      assert.equal(await readBlock(reader), ': keepalive\n\n', `${path}: in-read update must not be re-sent`)
      await reader.cancel().catch(() => {})
      await waitFor(() => sessionDocHub.subscriberCount === 0, { message: 'stream released after cancel' })
    }
  } finally {
    await hub.close()
  }
})

test('session-doc SSE partial ports fail closed with their original 501 not_implemented messages instead of throwing', async () => {
  const multiplex = '/api/session-docs/events?sub=p%3Asd/metrics/1'
  const dedicated = '/api/plugins/p%3Asd/docs/metrics/events?conversationId=1'
  const messageOf = async (kernel: unknown, path: string): Promise<string> => {
    const res = await createHubHandler(kernel as KernelHttpTarget)(new Request(`http://localhost${path}`, authInit()))
    assert.equal(res.status, 501)
    const err = (await res.json()) as { error: { code: string; message: string } }
    assert.equal(err.error.code, 'not_implemented')
    return err.error.message
  }
  // Multiplex route gates, in order: plugins port, sync getter, openMultiplexStream, then the async-getter snapshot path.
  assert.equal(await messageOf({ ...testKernel, plugins: undefined }, multiplex), 'current runtime does not provide plugin session document service')
  assert.equal(await messageOf({ ...testKernel, plugins: {} }, multiplex), 'current runtime does not provide plugin session document service')
  assert.equal(
    await messageOf({ ...testKernel, sessionDocEvents: { seq: 0 } }, multiplex),
    'current runtime does not provide multiplexed conversation document event stream',
  )
  assert.equal(
    await messageOf(
      { ...testKernel, plugins: { getPublicSessionDoc: async () => pluginHost.getPublicSessionDoc('p:sd', 'metrics', 1) } },
      multiplex,
    ),
    'current runtime getPublicSessionDoc is async; cannot provide sync conversation document snapshot',
  )
  // Dedicated route gate.
  assert.equal(
    await messageOf({ ...testKernel, sessionDocEvents: undefined }, dedicated),
    'Current runtime does not support sessionDoc event streams (sessionDocEvents port missing)',
  )
  assert.equal(sessionDocHub.subscriberCount, 0, 'no leaked subscriptions behind any gate')
})
