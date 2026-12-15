import assert from 'node:assert/strict'
import { test } from 'vitest'
import { withTimeout } from '@helmx/test-kit'
import { handleApi, type CoreRoutesTarget } from '@helmx/hub-http'
import { createEnvFabric, NodeForwardService, type NodeForwardEvent, type NodeForwardSession } from '@helmx/envfabric'

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const FWD_ID = 'fwd-11111111-2222-3333-4444-555555555555'

function makeKernel(over: {
  sessions: Map<string, NodeForwardSession>
  events: ((event: NodeForwardEvent) => void)[]
  lease?: { acquisitions: number; releases: number; onLastRelease?: () => void }
  stopWaiters?: Set<() => void>
}): CoreRoutesTarget {
  return {
    nodes: { listNodes: async () => [], issueNodeToken: async () => { throw new Error('unused') }, removeNode: async () => { throw new Error('unused') }, execEnv: async () => { throw new Error('unused') } },
    nodeForward: {
      async start(nodeId: string, input: { listenHost: string; listenPort: number; targetHost?: string; targetPort: number }) {
        const session: NodeForwardSession = {
          forwardId: FWD_ID, nodeId, listenHost: input.listenHost, listenPort: input.listenPort,
          targetHost: input.targetHost ?? '127.0.0.1', targetPort: input.targetPort, activeConnections: 0, totalConnections: 0,
        }
        over.sessions.set(FWD_ID, session)
        return session
      },
      async stop(forwardId: string) { over.sessions.delete(forwardId) },
      get: (forwardId: string) => over.sessions.get(forwardId),
      list: () => [...over.sessions.values()],
      onEvent: (_id: string, l: (e: NodeForwardEvent) => void) => { over.events.push(l); return () => undefined },
      onStopped: (_id: string, l: () => void) => { over.stopWaiters?.add(l); return () => over.stopWaiters?.delete(l) },
      acquireLease: () => {
        if (!over.lease) return () => undefined
        over.lease.acquisitions += 1
        return () => { over.lease!.releases += 1; over.lease!.onLastRelease?.() }
      },
    },
  } as unknown as CoreRoutesTarget
}

async function post(kernel: CoreRoutesTarget, path: string, body?: unknown) {
  try {
    const res = await handleApi(new Request(`http://hub${path}`, {
      method: 'POST',
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    }), kernel)
    return { status: res.status, json: await res.json().catch(() => undefined) }
  } catch (error) {
    if (error instanceof Error && 'status' in error) return { status: (error as { status: number }).status, json: undefined }
    throw error
  }
}

test('POST validation/creation, GET list/detail, DELETE stop, and 400/404 handling', async () => {
  const kernel = makeKernel({ sessions: new Map(), events: [] })
  assert.equal((await post(kernel, '/api/nodes/node-a/forward', { listenHost: '127.0.0.1', listenPort: 18080, targetHost: 'db.internal', targetPort: 5432 })).status, 201)

  for (const bad of [
    {}, { listenHost: '127.0.0.1', listenPort: 18080 }, { listenPort: 18080, targetPort: 80 },
    { listenHost: '', listenPort: 18080, targetPort: 80 }, { listenHost: '127.0.0.1', listenPort: 0, targetPort: 80 },
    { listenHost: '127.0.0.1', listenPort: 18080, targetPort: 70000 },
    { listenHost: '127.0.0.1', listenPort: 18080, targetPort: 80, targetHost: 'bad host' },
    { listenHost: '127.0.0.1', listenPort: 18080, targetPort: 80, extra: true },
  ]) {
    assert.equal((await post(makeKernel({ sessions: new Map(), events: [] }), '/api/nodes/node-b/forward', bad)).status, 400)
  }

  assert.equal(((await (await handleApi(new Request('http://hub/api/nodes/forward'), kernel)).json()) as NodeForwardSession[]).length, 1)
  assert.equal((await handleApi(new Request(`http://hub/api/nodes/forward/${FWD_ID}`), kernel)).status, 200)
  assert.equal((await handleApi(new Request(`http://hub/api/nodes/forward/${FWD_ID}`, { method: 'DELETE' }), kernel)).status, 200)
  assert.equal((await handleApi(new Request(`http://hub/api/nodes/forward/${FWD_ID}`), kernel)).status, 404)
  assert.equal((await handleApi(new Request(`http://hub/api/nodes/forward/${FWD_ID}`, { method: 'DELETE' }), kernel)).status, 404)
  await assert.rejects(handleApi(new Request('http://hub/api/nodes/forward/not-a-uuid'), kernel), (e: unknown) => e instanceof Error && (e as { status?: number }).status === 400)
})

test('GET events: NDJSON started, unknown 404, terminal stopped EOF, and lease acquire/release on abort & cancel', async () => {
  const stopWaiters = new Set<() => void>()
  const over = { sessions: new Map<string, NodeForwardSession>(), events: [] as ((e: NodeForwardEvent) => void)[], stopWaiters }
  const kernel = makeKernel(over)
  assert.equal((await post(kernel, '/api/nodes/node-a/forward', { listenHost: '127.0.0.1', listenPort: 18080, targetPort: 8080 })).status, 201)

  // Unknown id -> 404
  assert.equal((await handleApi(new Request('http://hub/api/nodes/forward/fwd-99999999-2222-3333-4444-555555555555/events'), kernel)).status, 404)

  // Stream emits started, then closes cleanly on stopped + stopWaiters
  const ac = new AbortController()
  const res = await handleApi(new Request(`http://hub/api/nodes/forward/${FWD_ID}/events`, { headers: { accept: 'application/x-ndjson' }, signal: ac.signal }), kernel)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'application/x-ndjson; charset=utf-8')
  const reader = res.body!.getReader()
  assert.equal((JSON.parse(new TextDecoder().decode((await reader.read()).value).trim()) as { type?: string }).type, 'started')
  for (const l of [...over.events]) l({ type: 'stopped' })
  for (const w of [...stopWaiters]) w()
  try {
    await withTimeout((async () => { while (!(await reader.read()).done) { /* drain */ } })(), 5_000, 'EOF after stopped')
  } finally {
    await reader.cancel()
  }

  // Lease acquire/release on both abort and reader.cancel
  for (const mode of ['abort', 'cancel'] as const) {
    const lease = { acquisitions: 0, releases: 0 }
    const k = makeKernel({ sessions: new Map(), events: [], lease })
    assert.equal((await post(k, '/api/nodes/node-a/forward', { listenHost: '127.0.0.1', listenPort: 18080, targetPort: 8080 })).status, 201)
    const ctrl = new AbortController()
    const r = await handleApi(new Request(`http://hub/api/nodes/forward/${FWD_ID}/events`, { headers: { accept: 'application/x-ndjson' }, signal: ctrl.signal }), k)
    const rdr = r.body!.getReader()
    await rdr.read()
    await delay(20)
    assert.equal(lease.acquisitions, 1)
    assert.equal(lease.releases, 0)
    if (mode === 'abort') ctrl.abort()
    else await rdr.cancel()
    await delay(20)
    assert.equal(lease.releases, 1)
    if (mode === 'abort') await rdr.cancel().catch(() => undefined)
  }
})

test('real NodeForwardService preserves private #forwards receiver across GET /:forwardId and GET /:forwardId/events', async () => {
  const fabric = createEnvFabric({ authenticate: () => false })
  const nodeForward = new NodeForwardService(fabric.execution)
  const kernel = {
    nodes: { listNodes: async () => [], issueNodeToken: async () => { throw new Error('unused') }, removeNode: async () => { throw new Error('unused') }, execEnv: async () => { throw new Error('unused') } },
    nodeForward,
  } as unknown as CoreRoutesTarget
  try {
    const session = await nodeForward.start('node-a', { listenHost: '127.0.0.1', listenPort: 0, targetPort: 18080 })
    const detailRes = await handleApi(new Request(`http://hub/api/nodes/forward/${session.forwardId}`), kernel)
    assert.equal(detailRes.status, 200)
    assert.equal(((await detailRes.json()) as NodeForwardSession).forwardId, session.forwardId)

    const ac = new AbortController()
    const eventsRes = await handleApi(new Request(`http://hub/api/nodes/forward/${session.forwardId}/events`, { headers: { accept: 'application/x-ndjson' }, signal: ac.signal }), kernel)
    assert.equal(eventsRes.status, 200)
    const reader = eventsRes.body!.getReader()
    assert.equal((JSON.parse(new TextDecoder().decode((await reader.read()).value).trim()) as { type?: string }).type, 'started')
    await reader.cancel()
    ac.abort()
  } finally {
    await nodeForward.close()
    await fabric.dispose()
  }
})
