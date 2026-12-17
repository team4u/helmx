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
import { HelmxError, type PluginSummary, type NodeForwardEvent, type NodeForwardSession } from '@helmx/protocol'
import { ArtifactService, InMemoryArtifactRepository, PluginHost } from '@helmx/kernel'
import { ProfileService } from '@helmx/platform'
import { handleApi, type CoreRoutesTarget } from '../src/index.js'
import { ndjsonStreamResponse } from '../src/ndjson-stream.js'
import { createStreamAdmission } from '../src/sse.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { hostBackendStub, MemoryDocStore } from '@helmx/kernel/testing'
import { deferred, sleep as delay } from '@helmx/test-kit'
import { cleanupDir, makeTempDir, useTempDir } from '@helmx/test-kit/node'
import { createMockRoutesKernel, isHelmxErr, makeSummary as summaryOf } from './helpers/mock-kernel.js'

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
  const gate = deferred<Response>()
  await host.register({
    id: 'builtin:probe-route', name: 'probe-route',
    definePlugin(ctx) { ctx.route({ method: 'GET', path: '/slow', handler: () => gate.promise }) },
  }, { enabled: true })

  const kernel = { plugins: host } as unknown as CoreRoutesTarget
  const pending = handleApi(new Request('http://hub/api/plugins/builtin:probe-route/routes/slow'), kernel)
  await delay(30)
  assert.equal(host.activeTaskCount('builtin:probe-route'), 1)
  await assert.rejects(host.disable('builtin:probe-route'), isHelmxErr('plugin_has_live_tasks', 409))
  gate.resolve(Response.json({ ok: true }))
  assert.equal((await pending).status, 200)
  assert.equal(host.activeTaskCount('builtin:probe-route'), 0)

  await host.disable('builtin:probe-route')
  const afterDisable = await handleApi(new Request('http://hub/api/plugins/builtin:probe-route/routes/slow'), kernel)
  assert.equal(afterDisable.status, 404)
  assert.equal(((await afterDisable.json()) as any).error?.code, 'route_not_found')

  // Pre-dispatch summary re-check rejects 409 plugin_disabled without entering handler
  let called = false
  const staleSummary: PluginSummary = { id: 'stale-plugin', name: 'stale-plugin', enabled: false, status: 'disabled', hooks: [], actions: [], tools: [] }
  const staleKernel = {
    plugins: {
      listRoutes: () => [{ pluginId: 'stale-plugin', method: 'GET' as const, path: '/api/plugins/stale-plugin/routes/thing', handler: () => { called = true; return Response.json({ ok: true }) } }],
      get: (id: string) => (id === 'stale-plugin' ? staleSummary : undefined),
      beginTask: () => {}, endTask: () => {},
    },
  } as unknown as CoreRoutesTarget
  await assert.rejects(handleApi(new Request('http://hub/api/plugins/stale-plugin/routes/thing'), staleKernel), isHelmxErr('plugin_disabled', 409))
  assert.equal(called, false)

  // Balanced beginTask/endTask on completion & thrown error
  const events: string[] = []
  const trackedKernel = {
    plugins: {
      listRoutes: () => [
        { pluginId: 'tp', method: 'GET' as const, path: '/api/plugins/tp/routes/ping', handler: () => Response.json({ pong: true }) },
        { pluginId: 'tp', method: 'GET' as const, path: '/api/plugins/tp/routes/boom', handler: () => { throw new HelmxError('boom', 'fail', 500) } },
      ],
      get: () => undefined,
      beginTask: (id: string, label: string) => events.push(`begin:${id}:${label}`),
      endTask: (id: string, label: string) => events.push(`end:${id}:${label}`),
    },
  } as unknown as CoreRoutesTarget
  assert.deepEqual(await (await handleApi(new Request('http://hub/api/plugins/tp/routes/ping'), trackedKernel)).json(), { pong: true })
  await assert.rejects(handleApi(new Request('http://hub/api/plugins/tp/routes/boom'), trackedKernel), isHelmxErr('boom'))
  assert.deepEqual(events, [
    'begin:tp:route:GET /api/plugins/tp/routes/ping', 'end:tp:route:GET /api/plugins/tp/routes/ping',
    'begin:tp:route:GET /api/plugins/tp/routes/boom', 'end:tp:route:GET /api/plugins/tp/routes/boom',
  ])
})

function makeForwardFixture() {
  const session: NodeForwardSession = { forwardId: FORWARD_ID, nodeId: 'node-a', listenHost: '127.0.0.1', listenPort: 18080, targetHost: '127.0.0.1', targetPort: 8080, activeConnections: 0, totalConnections: 0 }
  const sessions = new Map([[session.forwardId, session]])
  const events: ((e: NodeForwardEvent) => void)[] = []
  const lease = { acquisitions: 0, releases: 0 }
  const kernel = createMockRoutesKernel(undefined, {
    nodeForward: {
      start: async () => { throw new Error('unused') }, stop: async () => {},
      get: (id: string) => sessions.get(id), list: () => [...sessions.values()],
      onEvent: (_id: string, fn: (e: NodeForwardEvent) => void) => { events.push(fn); return () => undefined },
      onStopped: () => () => undefined,
      acquireLease: () => { lease.acquisitions++; return () => { lease.releases++ } },
    },
  } as unknown as Partial<CoreRoutesTarget>)
  return { kernel, events, lease }
}

test('NDJSON forwarding monitor stream: pre-aborted preflight 409, idempotent lease release on abort & cancel', async () => {
  // Pre-aborted preflight never acquires lease
  const f1 = makeForwardFixture()
  const preRes = await handleApi(new Request(`http://hub${FORWARD_EVENTS_PATH}`, { signal: AbortSignal.abort() }), f1.kernel)
  assert.equal(preRes.status, 409)
  assert.equal(((await preRes.json()) as any).error?.code, 'client_disconnected')
  assert.deepEqual(f1.lease, { acquisitions: 0, releases: 0 })

  // Abort releases lease once; late callback is idempotent
  const f2 = makeForwardFixture()
  const ctrl2 = new AbortController()
  const r2 = await handleApi(new Request(`http://hub${FORWARD_EVENTS_PATH}`, { signal: ctrl2.signal }), f2.kernel)
  assert.equal(r2.status, 200)
  const first = await r2.body!.getReader().read()
  assert.equal(JSON.parse(new TextDecoder().decode(first.value!).trim()).type, 'started')
  await delay(20)
  assert.deepEqual(f2.lease, { acquisitions: 1, releases: 0 })
  ctrl2.abort()
  await delay(20)
  f2.events[0]!({ type: 'stopped' })
  await delay(20)
  assert.deepEqual(f2.lease, { acquisitions: 1, releases: 1 })

  // Reader cancel releases lease identically
  const f3 = makeForwardFixture()
  const r3 = await handleApi(new Request(`http://hub${FORWARD_EVENTS_PATH}`, { signal: new AbortController().signal }), f3.kernel)
  const reader3 = r3.body!.getReader()
  await reader3.read()
  await reader3.cancel()
  await delay(20)
  assert.deepEqual(f3.lease, { acquisitions: 1, releases: 1 })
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
  const pKernel = {
    profiles, plugins: host,
    conversations: { listConversations: () => (++listCalls === 1 ? [] : [{ ...summaryOf(7), profileId: 'race-profile' }]) },
  } as unknown as CoreRoutesTarget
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
  const aKernel = {
    plugins: host, artifacts: arts,
    conversations: {
      getConversationDetail: async (id: number) => {
        if (++detailCalls === 1) return { ...summaryOf(id), entries: [] }
        throw new HelmxError('not_found', `missing: ${id}`, 404)
      },
      getConversationEntry: async (id: number, entryId: number) => { throw new HelmxError('not_found', `entry ${entryId}`, 404) },
    },
  } as unknown as CoreRoutesTarget
  await assert.rejects(
    handleApi(new Request('http://hub/api/conversations/5/artifacts', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'late.bin', contentBase64: Buffer.from([9, 9]).toString('base64') }),
    }), aKernel),
    isHelmxErr('not_found', 404),
  )
  assert.equal(detailCalls, 2)
  await assert.rejects(() => stat(join(aDir, 'artifacts', '5')), (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT')
})
