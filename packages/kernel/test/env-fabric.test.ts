/**
 * Cross-platform node fabric (EnvFabric) end-to-end tests: real Hub WS gateway + real @helmx/node daemon.
 * Covers auth, 4001 timeout, remote file/exec/abort/disconnect, ScopedExecutionEnv, revocation barrier,
 * cross-generation reader/sink guards, `/api/nodes` + `/api/env/exec`, and remote-bound conversation turns.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { PassThrough } from 'node:stream'
import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { WebSocket } from 'ws'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { NodeRegisterInput, NodeRegisterResult } from '@helmx/protocol'
import {
  attachNodeTunnelGateway,
  attachNodeWsGateway,
  createEnvFabric,
  RemoteExecutionEnv,
  type HubConnectionLocal,
} from '@helmx/envfabric'
import { testRegistryOf } from '@helmx/envfabric/testing'
import { createBirpc } from 'birpc'
import { startHub } from '@helmx/hub-http'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { createNodeDaemon, type NodeDaemon } from '@helmx/node'
import { withTimeout } from '@helmx/test-kit'
import { deferred, sleep as delay, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'

const bg = BACKGROUND_CONTEXT

async function useFabricHub(
  t: CleanupRegistrar,
  authenticate?: (nodeId: string, token: string) => boolean | Promise<boolean>,
  registerTimeoutMs?: number,
) {
  const fabric = createEnvFabric({
    ...(authenticate !== undefined ? { authenticate } : {}),
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 60_000,
    envOptions: ({ conversationId }): Record<string, string> =>
      conversationId === undefined ? {} : { HELMX_CONVERSATION_ID: String(conversationId) },
  })
  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const gateway = attachNodeWsGateway(server, {
    registry: testRegistryOf(fabric),
    ...(registerTimeoutMs !== undefined ? { registerTimeoutMs } : {}),
  })
  const tunnelGateway = attachNodeTunnelGateway(server, { registry: testRegistryOf(fabric) })
  const close = async () => {
    await tunnelGateway.close()
    await gateway.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await fabric.dispose()
  }
  t.onTestFinished(close)
  return { baseUrl: `http://127.0.0.1:${address.port}`, fabric }
}

async function useNode(
  t: CleanupRegistrar,
  opts: { url: string; nodeId: string; token: string; dataDir: string; reconnectBaseMs?: number; wait?: boolean },
): Promise<NodeDaemon> {
  const daemon = await createNodeDaemon({
    hubUrl: opts.url,
    identity: { nodeId: opts.nodeId, token: opts.token },
    dataDir: opts.dataDir,
    reconnectBaseDelayMs: opts.reconnectBaseMs ?? 100,
    reconnectMaxDelayMs: opts.reconnectBaseMs ?? 800,
    log: () => undefined,
  })
  t.onTestFinished(() => daemon.close().catch(() => undefined))
  if (opts.wait !== false) assert.ok(await daemon.waitUntilRegistered(), `node ${opts.nodeId} should register`)
  return daemon
}

describe('EnvFabric node connectivity and remote execution', () => {
  it('auth approval/rejection: valid token registers; invalid rejected; fail-closed without auth', async (t) => {
    const dir = useTempDir(t, 'helmx-ef-auth-')
    const TOKEN = 'node-a:secret-a1'
    const hub = await useFabricHub(t, (nodeId, token) => nodeId === 'node-a' && token === TOKEN)

    const good = await useNode(t, { url: hub.baseUrl, nodeId: 'node-a', token: TOKEN, dataDir: dir })
    assert.equal(hub.fabric.execution.isOnline('node-a'), true)
    await good.close()

    const bad = await useNode(t, {
      url: hub.baseUrl,
      nodeId: 'node-a',
      token: 'node-a:WRONG',
      dataDir: dir,
      wait: false,
    })
    assert.equal(await bad.waitUntilRegistered(500), false, 'wrong token must not register')
    assert.equal(hub.fabric.control.get('node-a'), undefined)
    await bad.close()

    const dir2 = useTempDir(t, 'helmx-ef-noauth-')
    const hub2 = await useFabricHub(t)
    const daemon = await useNode(t, { url: hub2.baseUrl, nodeId: 'x', token: 'x:t', dataDir: dir2, wait: false })
    assert.equal(await daemon.waitUntilRegistered(500), false, 'missing authenticate callback rejects all')
    assert.equal(hub2.fabric.control.get('x'), undefined)
  })

  it('unregistered connection times out with 4001 and closes via gateway', async (t) => {
    const hub = await useFabricHub(t, () => true, 80)
    const ws = new WebSocket(`${hub.baseUrl.replace(/^http/, 'ws')}/ws/node`)
    const closeCode = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)))
    await new Promise<void>((resolve) => ws.once('open', () => resolve()))
    const code = await withTimeout(closeCode, 5_000, 'unregistered socket did not close with 4001')
    assert.equal(code, 4001, `unregistered socket should close with 4001 (got ${code})`)
  })

  it('remote file I/O + envFlushFile/envFlushDir forwarding + streaming exec + abort propagation', async (t) => {
    const nodeData = useTempDir(t, 'helmx-ef-rw-node-')
    const workDir = useTempDir(t, 'helmx-ef-rw-work-')
    const TOKEN = 'node-rw:secret'
    const hub = await useFabricHub(t, (nodeId, token) => nodeId === 'node-rw' && token === TOKEN)
    await useNode(t, { url: hub.baseUrl, nodeId: 'node-rw', token: TOKEN, dataDir: nodeData })

    const env = hub.fabric.execution.envFor('node-rw', workDir)
    assert.ok(env instanceof RemoteExecutionEnv)

    assert.ok((await env.writeFile('hello.txt', '你好 helmx', bg)).ok)
    assert.ok((await env.flushFile('hello.txt', bg)).ok)
    assert.ok((await env.flushDir(workDir, bg)).ok)
    const r = await env.readTextFile('hello.txt', bg)
    assert.ok(r.ok && r.value === '你好 helmx')

    const chunks: string[] = []
    const exec = await env.exec("printf 'a\\nb\\nc'", { onOutput: (chunk) => chunks.push(chunk) }, bg)
    assert.ok(exec.ok && exec.value.exitCode === 0)
    assert.equal(chunks.join(''), 'a\nb\nc')

    const sentinel = join(workDir, 'cancel-sentinel.txt')
    const controller = new AbortController()
    const started = deferred<void>()
    const running = env.exec(
      `echo STARTED && sleep 30 && touch ${sentinel}`,
      { onOutput: (chunk) => { if (chunk.includes('STARTED')) started.resolve() } },
      withAbortSignal(controller.signal, bg),
    )
    await withTimeout(started.promise, 5_000, 'remote exec did not emit STARTED')
    controller.abort()
    const aborted = await running
    assert.ok(!aborted.ok && aborted.error.code === 'aborted')
    await delay(150)
    assert.ok(!existsSync(sentinel), 'aborted remote process tree must not leave sentinel file')
    const after = await env.exec('echo alive', undefined, bg)
    assert.ok(after.ok && after.value.exitCode === 0)
  })

  it('disconnect unknown: in-flight disconnect reports unknown, never retries or falls back locally', async (t) => {
    const nodeData = useTempDir(t, 'helmx-ef-disc-node-')
    const workDir = useTempDir(t, 'helmx-ef-disc-work-')
    const TOKEN = 'node-disc:secret'
    const hub = await useFabricHub(t, (nodeId, token) => nodeId === 'node-disc' && token === TOKEN)
    const daemon = await useNode(t, { url: hub.baseUrl, nodeId: 'node-disc', token: TOKEN, dataDir: nodeData })

    const env = hub.fabric.execution.envFor('node-disc', workDir)
    const localMarker = join(workDir, 'disc-local-marker.txt')
    const started = deferred<void>()
    const longRun = env.exec(
      'echo STARTED && sleep 5; echo done',
      { onOutput: (chunk) => { if (chunk.includes('STARTED')) started.resolve() } },
      bg,
    )
    await withTimeout(started.promise, 5_000, 'remote exec did not emit STARTED')
    await daemon.close()
    const result = await longRun
    assert.ok(!result.ok && result.error.code === 'unknown', `expected unknown, got ${JSON.stringify(result)}`)
    assert.match(result.error.message, /not auto-retried/)
    assert.ok(!existsSync(localMarker))
  })

  it('ScopedExecutionEnv: per-conversation env isolation on same node; per-call env cannot override', async (t) => {
    const nodeData = useTempDir(t, 'helmx-ef-scope-node-')
    const workDir = useTempDir(t, 'helmx-ef-scope-work-')
    const TOKEN = 'node-scope:secret'
    const hub = await useFabricHub(t, (nodeId, token) => nodeId === 'node-scope' && token === TOKEN)
    await useNode(t, { url: hub.baseUrl, nodeId: 'node-scope', token: TOKEN, dataDir: nodeData })

    const s1 = hub.fabric.execution.envForTarget({ conversationId: 101, nodeId: 'node-scope', cwd: workDir })
    const s2 = hub.fabric.execution.envForTarget({ conversationId: 202, nodeId: 'node-scope', cwd: workDir })
    await s1.exec('echo "$HELMX_CONVERSATION_ID" > who.txt', undefined, bg)
    assert.equal((await readFile(join(workDir, 'who.txt'), 'utf8')).trim(), '101')
    await s2.exec('echo "$HELMX_CONVERSATION_ID" > who.txt', undefined, bg)
    assert.equal((await readFile(join(workDir, 'who.txt'), 'utf8')).trim(), '202')
    await s1.exec('echo "$HELMX_CONVERSATION_ID" > who.txt', { env: { HELMX_CONVERSATION_ID: '999' } }, bg)
    assert.equal((await readFile(join(workDir, 'who.txt'), 'utf8')).trim(), '101')
  })

  it('revocation hard rule: delayed auth resolving true after disconnect never publishes stale conn', async (t) => {
    const TOKEN = 'node-rev:secret'
    const authEntered = deferred<void>()
    const allowAuth = deferred<boolean>()
    let gateAuth = true
    t.onTestFinished(() => allowAuth.resolve(false))
    const hub = await useFabricHub(t, async (nodeId, token) => {
      if (nodeId !== 'node-rev' || token !== TOKEN) return false
      if (gateAuth) {
        authEntered.resolve()
        return await allowAuth.promise
      }
      return true
    })

    const ws = new WebSocket(`${hub.baseUrl.replace(/^http/, 'ws')}/ws/node?nodeId=node-rev`)
    await new Promise<void>((resolve) => ws.once('open', () => resolve()))
    const hubRpc = createBirpc<
      { register(input: NodeRegisterInput): Promise<NodeRegisterResult>; heartbeat(nodeId: string): Promise<boolean> },
      HubConnectionLocal
    >(
      { onEnvExecOutput: () => undefined },
      {
        post: (data) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)) },
        on: (cb) => {
          ws.on('message', (raw) => {
            const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')
            try { cb(JSON.parse(text) as never) } catch { /* ignore non-JSON */ }
          })
        },
        serialize: (d) => d,
        deserialize: (d) => d as never,
        timeout: 10_000,
      },
    )
    t.onTestFinished(() => {
      try { hubRpc.$close() } catch { /* ignore */ }
      try { ws.close() } catch { /* ignore */ }
    })

    const registerPromise = hubRpc.register({
      nodeId: 'node-rev',
      token: TOKEN,
      hostname: 'revoke-probe',
      platform: process.platform,
    })
    await withTimeout(authEntered.promise, 5_000, 'auth callback did not start')
    hub.fabric.control.disconnect('node-rev')
    allowAuth.resolve(true)
    const outcome = await registerPromise
    assert.equal(outcome.ok, false)
    assert.match(outcome.reason ?? '', /superseded/)
    assert.equal(hub.fabric.control.get('node-rev'), undefined)
    assert.equal(hub.fabric.execution.isOnline('node-rev'), false)

    gateAuth = false
    await useNode(t, { url: hub.baseUrl, nodeId: 'node-rev', token: TOKEN, dataDir: useTempDir(t, 'helmx-ef-rev-') })
  })

  it('cross-generation reader guard: old readerId after reconnect never reads replacement conn', async (t) => {
    const nodeData = useTempDir(t, 'helmx-ef-reader-node-')
    const workDir = useTempDir(t, 'helmx-ef-reader-work-')
    await writeFile(join(workDir, 'a.txt'), 'A1\nA2\n')
    await writeFile(join(workDir, 'b.txt'), 'B1\nB2\n')
    const TOKEN = 'node-reader:secret'
    const hub = await useFabricHub(t, (nodeId, token) => nodeId === 'node-reader' && token === TOKEN)

    const daemon = await useNode(t, { url: hub.baseUrl, nodeId: 'node-reader', token: TOKEN, dataDir: nodeData })
    const env = hub.fabric.execution.envFor('node-reader', workDir)
    const opened = await env.openTextLineReader('a.txt', bg)
    assert.ok(opened.ok)
    const line1 = await opened.value.readLine(bg)
    assert.ok(line1.ok && line1.value?.text === 'A1')

    await daemon.close()
    await useNode(t, { url: hub.baseUrl, nodeId: 'node-reader', token: TOKEN, dataDir: nodeData })
    const openedB = await hub.fabric.execution.envFor('node-reader', workDir).openTextLineReader('b.txt', bg)
    assert.ok(openedB.ok)

    const stale = await opened.value.readLine(bg)
    if (stale.ok) {
      assert.notEqual(stale.value?.text, 'B1', 'old generation reader must never read new generation content')
    } else {
      assert.ok(['unknown', 'invalid', 'not_found', 'aborted'].includes(stale.error.code))
    }
  })

  it('output sink bound to generation: replacement connection continues routing to sink', async (t) => {
    const nodeData = useTempDir(t, 'helmx-ef-sink-node-')
    const workDir = useTempDir(t, 'helmx-ef-sink-work-')
    const TOKEN = 'node-sink:secret'
    const hub = await useFabricHub(t, (nodeId, token) => nodeId === 'node-sink' && token === TOKEN)
    const daemon = await useNode(t, { url: hub.baseUrl, nodeId: 'node-sink', token: TOKEN, dataDir: nodeData })

    const received: Array<{ execId: string; text: string }> = []
    testRegistryOf(hub.fabric).addOutputSink('node-sink', (ev) => received.push({ execId: ev.execId, text: ev.text }))
    const env = hub.fabric.execution.envFor('node-sink', workDir)
    assert.ok((await env.exec('echo old-gen', undefined, bg)).ok)
    await waitFor(() => received.some((e) => e.text.includes('old-gen')), 5_000, 10)
    await daemon.close()
    await waitFor(() => !hub.fabric.execution.isOnline('node-sink'), 5_000, 10)

    await useNode(t, { url: hub.baseUrl, nodeId: 'node-sink', token: TOKEN, dataDir: nodeData })
    assert.ok((await env.exec('echo new-gen', undefined, bg)).ok)
    await waitFor(() => received.some((e) => e.text.includes('new-gen')), 5_000, 10)
  })

  it('malformed WS upgrade URL destroys socket cleanly and TunnelTable.grant destroys orphan duplex', async (t) => {
    const hub = await useFabricHub(t, () => false)
    const port = Number(new URL(hub.baseUrl).port)
    await new Promise<void>((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(
          'GET http://[invalid/ws/node HTTP/1.1\r\n' +
            'Host: 127.0.0.1\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
            'Sec-WebSocket-Version: 13\r\n\r\n',
        )
      })
      sock.on('error', () => resolve())
      sock.on('close', () => resolve())
    })
    const { TunnelTable } = await import('@helmx/envfabric/testing')
    const orphan = new PassThrough()
    new TunnelTable().grant('missing-tunnel-id', orphan)
    assert.equal(orphan.destroyed, true, 'orphan tunnel duplex must be destroyed immediately')
  })
})

describe('node management and env/exec HTTP routes', () => {
  interface TestApp {
    kernel: TestRuntime
    hub: Awaited<ReturnType<typeof startHub>>
    token: string
  }

  async function openApp(t: CleanupRegistrar): Promise<TestApp> {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ef-app-' })
    const hub = await startHub({ kernel: kernel as never, port: 0 })
    t.onTestFinished(() => hub.close().catch(() => undefined))
    const setup = await fetch(`${hub.url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'envfabric-test-pass' }),
    })
    const { token } = (await setup.json()) as { token: string }
    return { kernel, hub, token }
  }

  async function call(app: TestApp, method: string, path: string, body?: unknown) {
    const res = await fetch(`${app.hub.url}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${app.token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let json: any
    try { json = text.length > 0 ? JSON.parse(text) : null } catch { json = text }
    return { status: res.status, json, text }
  }

  it('GET /api/nodes + issue (one-time token) + remove (disconnects and protects local)', async (t) => {
    const app = await openApp(t)
    const initial = await call(app, 'GET', '/api/nodes')
    assert.equal(initial.status, 200)
    assert.ok(Array.isArray(initial.json) && initial.json[0].id === 'local' && initial.json[0].online === true)
    assert.equal(initial.json[0].kind, 'local')

    const issue = await call(app, 'POST', '/api/nodes/issue', { nodeId: 'http-node' })
    assert.equal(issue.status, 201)
    assert.equal(issue.json.nodeId, 'http-node')
    assert.ok(typeof issue.json.token === 'string' && issue.json.token.startsWith('http-node:'))

    const list1 = await call(app, 'GET', '/api/nodes')
    assert.equal(list1.json.length, 2)
    assert.equal(list1.json[1].id, 'http-node')
    assert.equal(list1.json[1].online, false)

    const daemon = await useNode(t, {
      url: app.hub.url,
      nodeId: 'http-node',
      token: issue.json.token,
      dataDir: app.kernel.dataDir,
    })
    const list2 = await call(app, 'GET', '/api/nodes')
    assert.equal(list2.json[1].online, true)
    assert.ok(typeof list2.json[1].hostname === 'string' && list2.json[1].hostname.length > 0)

    const nodeEvents: Array<{ node: { id: string }; removed?: boolean; payload?: unknown }> = []
    const releaseEvents = app.kernel.events.subscribe((frame) => {
      const ev = frame.event as { type: string; node?: unknown; removed?: unknown; payload?: unknown }
      if (ev.type === 'node.changed') {
        assert.ok('node' in ev, `node.changed must follow NodeChangedEvent shape, got ${JSON.stringify(ev)}`)
        nodeEvents.push(ev as { node: { id: string }; removed?: boolean })
      }
    })
    const removed = await call(app, 'DELETE', `/api/nodes/${encodeURIComponent('http-node')}`)
    assert.equal(removed.status, 200)
    assert.deepEqual(removed.json, { ok: true })
    await waitFor(() => !daemon.isConnected(), 5_000, 10)
    await delay(30)
    releaseEvents()

    assert.equal(nodeEvents.filter((e) => e.removed === true && e.node.id === 'http-node').length, 1)
    assert.equal(nodeEvents.filter((e) => e.node.id === 'http-node' && e.removed !== true).length, 0)
    for (const e of nodeEvents) assert.equal(e.payload, undefined)
    assert.equal((await call(app, 'GET', '/api/nodes')).json.length, 1)

    const localRemove = await call(app, 'DELETE', '/api/nodes/local')
    assert.equal(localRemove.status, 400)
    assert.equal(localRemove.json.error.code, 'cannot_remove_local_node')
  })

  it('POST /api/nodes/issue (re-issue): revokes old conn, emits offline, brings replacement online', async (t) => {
    const app = await openApp(t)
    const issue1 = await call(app, 'POST', '/api/nodes/issue', { nodeId: 'reissue-node' })
    assert.equal(issue1.status, 201)
    const daemon1 = await useNode(t, {
      url: app.hub.url,
      nodeId: 'reissue-node',
      token: issue1.json.token,
      dataDir: useTempDir(t, 'helmx-ef-n1-'),
    })

    const findNode = async () =>
      ((await call(app, 'GET', '/api/nodes')).json as Array<{ id: string; online: boolean; hostname?: string }>).find(
        (n) => n.id === 'reissue-node',
      )
    const online1 = await findNode()
    assert.ok(online1?.online === true && typeof online1.hostname === 'string' && online1.hostname.length > 0)

    const nodeEvents: Array<{ node: { id: string; online: boolean; hostname?: string }; removed?: boolean }> = []
    const releaseEvents = app.kernel.events.subscribe((frame) => {
      if (frame.event.type === 'node.changed' && 'node' in frame.event && frame.event.node.id === 'reissue-node') {
        nodeEvents.push({
          node: frame.event.node,
          ...(frame.event.removed !== undefined ? { removed: frame.event.removed } : {}),
        })
      }
    })
    const issue2 = await call(app, 'POST', '/api/nodes/issue', { nodeId: 'reissue-node' })
    assert.equal(issue2.status, 201)
    assert.notEqual(issue2.json.token, issue1.json.token)

    await waitFor(() => !daemon1.isConnected(), 5_000, 10)
    await daemon1.close()
    assert.equal((await findNode())?.online, false)
    assert.equal(nodeEvents.length, 1)
    assert.equal(nodeEvents[0]?.node.online, false)

    await useNode(t, {
      url: app.hub.url,
      nodeId: 'reissue-node',
      token: issue2.json.token,
      dataDir: useTempDir(t, 'helmx-ef-n2-'),
    })
    const online2 = await findNode()
    assert.ok(online2?.online === true && typeof online2.hostname === 'string' && online2.hostname.length > 0)
    releaseEvents()
    assert.equal(nodeEvents.length, 2)
    assert.equal(nodeEvents[1]?.node.online, true)
    assert.ok(typeof nodeEvents[1]?.node.hostname === 'string' && nodeEvents[1].node.hostname.length > 0)
  })

  it('POST /api/env/exec: local JSON, remote NDJSON streaming, offline 409, target inheritance', async (t) => {
    const app = await openApp(t)
    const local = await call(app, 'POST', '/api/env/exec', { command: 'echo hello-env-exec' })
    assert.equal(local.status, 200)
    assert.ok(local.json.ok && local.json.exitCode === 0 && local.json.output.includes('hello-env-exec'))

    await call(app, 'POST', '/api/nodes/issue', { nodeId: 'offline-node' })
    const offline = await call(app, 'POST', '/api/env/exec', {
      command: 'echo x',
      nodeId: 'offline-node',
      cwd: '/tmp',
    })
    assert.equal(offline.status, 409)
    assert.equal(offline.json.error.code, 'node_offline')

    const workDir = useTempDir(t, 'helmx-ef-exec-work-')
    const issue = await call(app, 'POST', '/api/nodes/issue', { nodeId: 'stream-node' })
    await useNode(t, {
      url: app.hub.url,
      nodeId: 'stream-node',
      token: issue.json.token,
      dataDir: useTempDir(t, 'helmx-ef-exec-node-'),
    })

    const res = await fetch(`${app.hub.url}/api/env/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${app.token}` },
      body: JSON.stringify({ command: "printf 'line1\\nline2\\n'", nodeId: 'stream-node', cwd: workDir, stream: true }),
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/x-ndjson; charset=utf-8')
    const frames = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l))
    assert.ok(frames.every((f) => ['output', 'exit', 'error'].includes(f.type)))
    const exits = frames.filter((f) => f.type === 'exit')
    assert.equal(exits.length, 1)
    assert.ok(exits[0].ok && exits[0].exitCode === 0)
    const joined = frames.filter((f) => f.type === 'output').map((f) => f.text).join('')
    assert.ok(joined.includes('line1') && joined.includes('line2'))

    const conv = await call(app, 'POST', '/api/conversations', {
      nodeId: 'stream-node',
      cwd: workDir,
      title: 'remote conversation',
    })
    assert.equal(conv.json.nodeId, 'stream-node')
    await writeFile(join(workDir, 'target-only.txt'), 'TARGET\n')
    const inherited = await call(app, 'POST', '/api/env/exec', {
      command: 'cat target-only.txt',
      conversationId: conv.json.id,
    })
    assert.equal(inherited.status, 200)
    assert.ok(inherited.json.ok && inherited.json.output.includes('TARGET'))
  })

  it('conversation bound to remote nodeId runs bash/write/edit/read remotely during live turn', async (t) => {
    const app = await openApp(t)
    const workDir = useTempDir(t, 'helmx-ef-conv-work-')
    const issue = await call(app, 'POST', '/api/nodes/issue', { nodeId: 'work-node' })
    await useNode(t, {
      url: app.hub.url,
      nodeId: 'work-node',
      token: issue.json.token,
      dataDir: useTempDir(t, 'helmx-ef-conv-node-'),
    })

    const conv = (
      await call(app, 'POST', '/api/conversations', { nodeId: 'work-node', cwd: workDir, title: 'remote conversation' })
    ).json as { id: number; nodeId: string }
    assert.equal(conv.nodeId, 'work-node')
    await writeFile(join(workDir, 'remote-only.txt'), 'REMOTE-ONLY\n')

    app.kernel.__faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall('bash', { command: 'cat remote-only.txt && echo NODE=$HELMX_NODE_ID && pwd' })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage([fauxToolCall('write', { path: 'written.txt', content: 'written-by-write-tool' })], {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage(
        [fauxToolCall('edit', { path: 'written.txt', oldText: 'write-tool', newText: 'edit-tool-ok' })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage([fauxToolCall('read', { path: 'written.txt' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('all done'),
    ])
    await app.kernel.conversations.submitInput(conv.id, 'run remote tools suite')
    await app.kernel.conversations.waitForIdle(conv.id)

    assert.equal(await readFile(join(workDir, 'written.txt'), 'utf8'), 'written-by-edit-tool-ok')
    assert.equal(await app.kernel.conversations.getLastAssistantText(conv.id), 'all done')
  })
})
