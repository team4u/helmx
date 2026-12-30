/**
 * Regressions for HTTP layer concurrency bugs:
 * 1) Plugin dynamic route dispatch guard (liveTasks blocks disable 409; stale summary re-check 409; balanced begin/endTask);
 * 2) NDJSON forwarding monitor stream (pre-aborted 409 preflight; idempotent lease release on abort/cancel);
 * 3) Profile deletion TOCTOU (service-layer binding re-check);
 * 4) Artifact upload TOCTOU (service-layer conversation existence re-check).
 */
import assert from 'node:assert/strict'
import { test, beforeAll, afterAll, vi } from 'vitest'
import { join } from 'node:path'
import { stat, writeFile } from 'node:fs/promises'
import { HelmxError, readBody, type PluginSummary, type NodeForwardEvent, type NodeForwardSession } from '@helmx/protocol'
import { ArtifactService, InMemoryArtifactRepository, PluginHost } from '@helmx/kernel'
import { ProfileService } from '@helmx/platform'
import { handleApi } from '../src/index.js'
import { readBinaryBodyWithLimit, readBoundedResponse, readJsonValue } from '../src/http-utils.js'
import { ndjsonStreamResponse } from '../src/ndjson-stream.js'
import { createStreamAdmission } from '../src/sse.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { hostBackendStub, MemoryDocStore } from '@helmx/kernel/testing'
import { deferred } from '@helmx/test-kit'
import { cleanupDir, makeTempDir, useTempDir } from '@helmx/test-kit/node'
import { expectHttpError, createHttpTestKernel, isHelmxErr, makeSummary as summaryOf } from './helpers/mock-kernel.js'

const FORWARD_ID = 'fwd-11111111-2222-3333-4444-555555555555'
const FORWARD_EVENTS_PATH = `/api/nodes/forward/${FORWARD_ID}/events`

let dataDir: string
let host: PluginHost

beforeAll(async () => {
  dataDir = await makeTempDir('helmx-http-conc-')
  host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: hostBackendStub(), docs: new MemoryDocStore() })
})

afterAll(async () => {
  await host.dispose().catch(() => undefined)
  await cleanupDir(dataDir)
})

test('plugin route dispatch guard: liveTasks blocks disable 409, stale summary rejects 409, and begin/endTask balance on success & error', async () => {
  const entered = deferred()
  const gate = deferred<Response>()
  await host.register({
    id: 'builtin:probe-route', name: 'probe-route',
    definePlugin(ctx) { ctx.route({ method: 'GET', path: '/slow', handler: () => { entered.resolve(); return gate.promise } }) },
  }, { enabled: true })

  const kernel = createHttpTestKernel({ plugins: host, stash: undefined })
  const pending = handleApi(new Request('http://hub/api/plugins/builtin:probe-route/routes/slow'), kernel)
  await entered.promise
  assert.equal(host.activeTaskCount('builtin:probe-route'), 1)
  await assert.rejects(host.disable('builtin:probe-route'), isHelmxErr('plugin_has_live_tasks', 409))
  gate.resolve(Response.json({ ok: true }))
  assert.equal((await pending).status, 200)
  assert.equal(host.activeTaskCount('builtin:probe-route'), 0)

  await host.disable('builtin:probe-route')
  const afterDisable = await handleApi(new Request('http://hub/api/plugins/builtin:probe-route/routes/slow'), kernel)
  await expectHttpError(afterDisable, 404, 'route_not_found')

  // Pre-dispatch summary re-check rejects 409 plugin_disabled without entering handler
  let called = false
  const staleSummary: PluginSummary = { id: 'stale-plugin', name: 'stale-plugin', enabled: false, status: 'disabled', hooks: [], actions: [], tools: [] }
  const staleKernel = createHttpTestKernel({
    plugins: {
      listRoutes: () => [{ pluginId: 'stale-plugin', method: 'GET' as const, path: '/api/plugins/stale-plugin/routes/thing', handler: () => { called = true; return Response.json({ ok: true }) } }],
      get: (id: string) => (id === 'stale-plugin' ? staleSummary : undefined),
      beginTask: () => {}, endTask: () => {},
    },
  })
  await assert.rejects(handleApi(new Request('http://hub/api/plugins/stale-plugin/routes/thing'), staleKernel), isHelmxErr('plugin_disabled', 409))
  assert.equal(called, false)

  // Balanced beginTask/endTask on completion & thrown error
  const events: string[] = []
  const trackedKernel = createHttpTestKernel({
    plugins: {
      listRoutes: () => [
        { pluginId: 'tp', method: 'GET' as const, path: '/api/plugins/tp/routes/ping', handler: () => Response.json({ pong: true }) },
        { pluginId: 'tp', method: 'GET' as const, path: '/api/plugins/tp/routes/boom', handler: () => { throw new HelmxError('boom', 'fail', 500) } },
      ],
      get: () => undefined,
      beginTask: (id: string, label: string) => events.push(`begin:${id}:${label}`),
      endTask: (id: string, label: string) => events.push(`end:${id}:${label}`),
    },
  })
  assert.deepEqual(await (await handleApi(new Request('http://hub/api/plugins/tp/routes/ping'), trackedKernel)).json(), { pong: true })
  await assert.rejects(handleApi(new Request('http://hub/api/plugins/tp/routes/boom'), trackedKernel), isHelmxErr('boom'))
  assert.deepEqual(events, [
    'begin:tp:route:GET /api/plugins/tp/routes/ping', 'end:tp:route:GET /api/plugins/tp/routes/ping',
    'begin:tp:route:GET /api/plugins/tp/routes/boom', 'end:tp:route:GET /api/plugins/tp/routes/boom',
  ])
})

test.for(['pre-abort', 'abort', 'cancel'])('NDJSON forwarding monitor lease lifecycle on %s', async (mode) => {
  const session: NodeForwardSession = { forwardId: FORWARD_ID, nodeId: 'node-a', listenHost: '127.0.0.1', listenPort: 18080, targetHost: '127.0.0.1', targetPort: 8080, activeConnections: 0, totalConnections: 0 }
  const events: ((e: NodeForwardEvent) => void)[] = []
  const lease = { acquisitions: 0, releases: 0 }
  const kernel = createHttpTestKernel({
    nodeForward: {
      get: (id: string) => id === session.forwardId ? session : undefined,
      onEvent: (_id: string, fn: (e: NodeForwardEvent) => void) => { events.push(fn); return () => undefined },
      onStopped: () => () => undefined,
      acquireLease: () => { lease.acquisitions++; return () => { lease.releases++ } },
    },
  })
  const controller = new AbortController()
  if (mode === 'pre-abort') controller.abort()
  const response = await handleApi(new Request(`http://hub${FORWARD_EVENTS_PATH}`, { signal: controller.signal }), kernel)
  if (mode === 'pre-abort') {
    await expectHttpError(response, 409, 'client_disconnected')
    assert.deepEqual(lease, { acquisitions: 0, releases: 0 })
    return
  }

  assert.equal(response.status, 200)
  const reader = response.body!.getReader()
  const first = await reader.read()
  assert.equal(JSON.parse(new TextDecoder().decode(first.value)).type, 'started')
  assert.deepEqual(lease, { acquisitions: 1, releases: 0 })
  if (mode === 'abort') controller.abort()
  else await reader.cancel()
  assert.deepEqual(lease, { acquisitions: 1, releases: 1 })
  // A stopped event already in flight must not release the lease a second time.
  events[0]!({ type: 'stopped' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(lease, { acquisitions: 1, releases: 1 })
})

test('completed NDJSON retains admission until its unread output drains or times out', async () => {
  vi.useFakeTimers()
  try {
    const request = new Request('http://hub/stream')
    const options = { maxPendingBytes: 2048, keepaliveMs: 0, stallMs: 20, admit: createStreamAdmission(1) }
    const open = () => ndjsonStreamResponse(request, options, (write, signal, finish) => {
      write({ type: 'stdout', text: 'x'.repeat(512) })
      finish()
      assert.equal(signal.aborted, true)
    })
    const unread = open()
    assert.throws(open, isHelmxErr('stream_capacity_exceeded', 429))
    await vi.advanceTimersByTimeAsync(20)
    await assert.rejects(unread.text(), /stopped reading/)

    const draining = open()
    assert.throws(open, isHelmxErr('stream_capacity_exceeded', 429))
    const frame = JSON.parse(await draining.text())
    assert.equal(frame.text, 'x'.repeat(512))
    await open().body!.cancel()
  } finally {
    vi.useRealTimers()
  }
})

test('Profile DELETE & Artifact upload TOCTOU: service-layer re-checks close concurrent race windows', async (t) => {
  // 1. ProfileService.delete re-check + HTTP route race
  const pDir = await useTempDir(t, 'helmx-profile-tou-')
  const profiles = new ProfileService(pDir)
  await profiles.save({ id: 'bound-profile', name: 'bound' })
  await writeFile(join(pDir, 'profiles', 'bound-profile', 'SYSTEM.md'), '# sys')
  await assert.rejects(profiles.delete('bound-profile', { isProfileInUse: async () => true }), isHelmxErr('profile_in_use', 409))
  assert.notEqual(await profiles.get('bound-profile'), undefined)
  await profiles.delete('bound-profile', { isProfileInUse: async () => false })
  assert.equal(await profiles.get('bound-profile'), undefined)

  await profiles.save({ id: 'race-profile', name: 'race' })
  let listCalls = 0
  const pKernel = createHttpTestKernel({
    profiles, plugins: host,
    conversations: { listConversations: () => (++listCalls === 1 ? [] : [{ ...summaryOf(7), profileId: 'race-profile' }]) },
  })
  await assert.rejects(handleApi(new Request('http://hub/api/profiles/race-profile', { method: 'DELETE' }), pKernel), isHelmxErr('profile_in_use', 409))
  assert.equal(listCalls, 2)
  assert.notEqual(await profiles.get('race-profile'), undefined)

  // 2. ArtifactService.writeUploaded re-check + HTTP route race
  const aDir = await useTempDir(t, 'helmx-artifact-tou-')
  const arts = new ArtifactService(aDir, new InMemoryArtifactRepository())
  await assert.rejects(arts.writeUploaded(99, { name: 'orphan.bin', bytes: new Uint8Array([1, 2, 3]) }, { conversationExists: async () => false }), isHelmxErr('not_found', 404))
  await assert.rejects(() => stat(join(aDir, 'artifacts', '99')), (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT')
  assert.equal((await arts.writeUploaded(99, { name: 'ok.bin', bytes: new Uint8Array([4, 5]) }, { conversationExists: async () => true })).conversationId, 99)

  let detailCalls = 0
  const aKernel = createHttpTestKernel({
    plugins: host, artifacts: arts,
    conversations: {
      getConversationDetail: async (id: number) => {
        if (++detailCalls === 1) return { ...summaryOf(id), entries: [] }
        throw new HelmxError('not_found', `missing: ${id}`, 404)
      },
      getConversationEntry: async (id: number, entryId: number) => { throw new HelmxError('not_found', `entry ${entryId}`, 404) },
    },
  })
  await assert.rejects(
    handleApi(new Request('http://hub/api/conversations/5/artifacts', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'late.bin', contentBase64: Buffer.from([9, 9]).toString('base64') }),
    }), aKernel, undefined, { authKind: 'user' }),
    isHelmxErr('not_found', 404),
  )
  assert.equal(detailCalls, 2)
  await assert.rejects(() => stat(join(aDir, 'artifacts', '5')), (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT')
})

test('bounded HTTP reads preserve the prefix and propagate cancellation on either side of the limit', async () => {
  const cancelled: unknown[] = []
  const open = () => new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of [1, 2, 3]) controller.enqueue(Uint8Array.of(byte))
    },
    cancel(reason) { cancelled.push(reason) },
  })
  const upload = (headers?: Record<string, string>) => new Request('http://hub/upload', {
    method: 'POST', body: open(), duplex: 'half', headers,
  } as RequestInit)
  const binary = upload()
  await assert.rejects(readBinaryBodyWithLimit(binary, 1), isHelmxErr('artifact_too_large', 413))
  assert.equal(binary.body?.locked, false)
  const json = upload({ 'content-length': '3' })
  await assert.rejects(readJsonValue(json, 1), isHelmxErr('body_too_large', 413))
  assert.equal(json.body?.locked, false)
  assert.deepEqual(cancelled, [undefined, undefined])
  const source = open()
  const body = await readBoundedResponse(source, 1)
  assert.ok(body instanceof ReadableStream)
  const reader = body.getReader()
  for (const byte of [1, 2, 3]) assert.deepEqual((await reader.read()).value, Uint8Array.of(byte))
  await reader.cancel('disconnect')
  assert.deepEqual(cancelled, [undefined, undefined, 'disconnect'])
  assert.equal(source.locked, false)

  const exact = new ReadableStream<Uint8Array>({ start(c) {
    c.enqueue(Uint8Array.of(1)); c.enqueue(new Uint8Array()); c.enqueue(Uint8Array.of(2)); c.close()
  } })
  assert.deepEqual(await readBoundedResponse(exact, 2), Uint8Array.of(1, 2))
  assert.equal(exact.locked, false)
})

test.for([true, false])('reject oversized requests without waiting on the other branch of a cloned stream (declared=%s)', async declared => {
  const request = new Request('http://hub/upload', {
    method: 'POST', body: Uint8Array.of(1, 2), headers: declared ? { 'content-length': '2' } : {},
  })
  const copy = request.clone()
  const rejected = assert.rejects(readBody(request, 1), isHelmxErr('body_too_large', 413))
  try {
    assert.equal(await Promise.race([rejected.then(() => 'rejected'), new Promise(resolve => setImmediate(resolve, 'blocked'))]), 'rejected')
  } finally {
    await copy.arrayBuffer()
    await rejected
  }
})

test.for([true, false])('body read failures retain their cause unless the caller aborted (abort=%s)', async abort => {
  const ac = new AbortController()
  let controller!: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({ start(c) { controller = c } })
  const read = readBody({ headers: new Headers(), body }, 100, {
    abort: { signal: ac.signal, error: () => new HelmxError('aborted', 'Cancelled', 499) },
  })
  controller.error(new Error('stream closed'))
  if (abort) ac.abort()
  if (abort) await assert.rejects(read, isHelmxErr('aborted', 499))
  else await assert.rejects(read, /stream closed/)
  assert.equal(body.locked, false)
})
