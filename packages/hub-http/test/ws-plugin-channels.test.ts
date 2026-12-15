/**
 * `@helmx/hub-http` plugin bidirectional channel tests:
 * `isWsOriginAllowed`, ticket HTTP route (`user`-only Bearer auth, content-type, active state),
 * `/ws/plugins/:pluginId/:channelId` gateway (Origin 403, query ban, first-frame timeout/tamper/size,
 * bidirectional text+binary frames, replay rejection, `4009 plugin_stopped`, and post-auth RFC 6455 ping).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket, type RawData } from 'ws'
import { HelmxError, type PluginChannelConnection, type PluginDefinition } from '@helmx/protocol'
import { PluginHost, ProcessTokenAuthority, SecretStash } from '@helmx/kernel'
import { createPluginHostBackendFixture, MemoryDocStore } from '@helmx/kernel/testing'
import { cleanupDir, makeTempDir, waitFor } from '@helmx/test-kit/node'
import { isWsOriginAllowed, startHub, type NodeServerKernelTarget } from '../src/index.js'
import { attachPluginChannelGateway } from '../src/ws-plugin-gateway.js'
import { createHttpTestKernel } from './helpers/mock-kernel.js'

interface WsFrame { data: string | Uint8Array; isBinary: boolean }
interface WsTestClient {
  readonly ws: WebSocket
  nextFrame(timeoutMs?: number): Promise<WsFrame>
  waitClose(timeoutMs?: number): Promise<{ code: number; reason: string }>
}

function connectWs(url: string, headers?: Record<string, string>): Promise<WsTestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined)
    const queued: WsFrame[] = []
    const waiters: Array<(f: WsFrame) => void> = []
    let closedInfo: { code: number; reason: string } | undefined
    const closeWaiters: Array<(i: { code: number; reason: string }) => void> = []

    ws.on('message', (raw: RawData, isBinary: boolean) => {
      const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw)
      const frame: WsFrame = isBinary
        ? { data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice(), isBinary: true }
        : { data: buf.toString('utf8'), isBinary: false }
      const w = waiters.shift()
      if (w) w(frame); else queued.push(frame)
    })
    ws.once('close', (code, reasonBuf) => {
      closedInfo = { code, reason: reasonBuf.toString('utf8') }
      for (const fn of closeWaiters.splice(0)) fn(closedInfo)
    })

    const waitWith = <T>(list: Array<(v: T) => void>, ms: number, msg: string) =>
      new Promise<T>((res, rej) => {
        const timer = setTimeout(() => { const i = list.indexOf(cb); if (i >= 0) list.splice(i, 1); rej(new Error(msg)) }, ms)
        const cb = (v: T) => { clearTimeout(timer); res(v) }
        list.push(cb)
      })

    const cleanup = () => { ws.off('open', onOpen); ws.off('error', onErr); ws.off('unexpected-response', onUnexp) }
    const onOpen = () => {
      cleanup()
      resolve({
        ws,
        nextFrame: (ms = 5_000) => (queued.length > 0 ? Promise.resolve(queued.shift()!) : waitWith(waiters, ms, 'WS frame timeout')),
        waitClose: (ms = 5_000) => (closedInfo ? Promise.resolve(closedInfo) : waitWith(closeWaiters, ms, 'WS close timeout')),
      })
    }
    const onErr = (err: Error) => { cleanup(); reject(err) }
    const onUnexp = (_req: unknown, res: { statusCode?: number }) => {
      cleanup()
      reject(Object.assign(new Error(`Unexpected response: ${res.statusCode ?? 0}`), { statusCode: res.statusCode }))
    }
    ws.once('open', onOpen).once('error', onErr).once('unexpected-response', onUnexp)
  })
}

async function createChannelHubHarness(
  t: { onTestFinished: (fn: () => void | Promise<void>) => void },
  options: { plugins: PluginDefinition[]; allowedWsOrigins?: readonly string[]; firstFrameTimeoutMs?: number },
) {
  const dataDir = await makeTempDir('helmx-hub-channel-')
  const stash = new SecretStash()
  const processTokens = new ProcessTokenAuthority(dataDir)
  const host = new PluginHost({
    dataDir, docs: new MemoryDocStore(), redactText: (s) => stash.redact(s),
    host: { ...createPluginHostBackendFixture(), emitEvent: () => {}, redact: (s) => stash.redact(s) },
  })
  for (const def of options.plugins) await host.register(def, { enabled: true })
  const hub = await startHub({
    kernel: createHttpTestKernel({
      dataDir, auth: { verifyToken: async (tok: string) => tok === 'user-bearer-token' }, processTokens, plugins: host, stash,
    }) as unknown as NodeServerKernelTarget,
    port: 0,
    ...(options.allowedWsOrigins ? { allowedWsOrigins: options.allowedWsOrigins } : {}),
    ...(options.firstFrameTimeoutMs !== undefined ? { pluginChannelFirstFrameTimeoutMs: options.firstFrameTimeoutMs } : {}),
  })
  t.onTestFinished(async () => { await hub.close().catch(() => {}); await host.dispose().catch(() => {}); await cleanupDir(dataDir) })
  return {
    hub, host, processTokens, wsBaseUrl: hub.url.replace(/^http:/, 'ws:'),
    requestTicket(pluginId: string, channelId: string, body: unknown, token: string | null = 'user-bearer-token', contentType = 'application/json') {
      const headers: Record<string, string> = {}
      if (token !== null) headers.authorization = `Bearer ${token}`
      if (contentType !== '') headers['content-type'] = contentType
      return fetch(`${hub.url}/api/plugins/${encodeURIComponent(pluginId)}/channels/${encodeURIComponent(channelId)}/ticket`, {
        method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
      })
    },
  }
}

test('isWsOriginAllowed enforces loopback, same-host, allowlist, and rejects null/third-party/non-HTTP(S)', () => {
  const cases: Array<[string | undefined, string, readonly string[] | undefined, boolean]> = [
    [undefined, '127.0.0.1:3202', undefined, true],
    ['http://localhost:3201', '127.0.0.1:3202', undefined, true],
    ['http://127.0.0.1:3201', '127.0.0.1:3202', undefined, true],
    ['http://[::1]:3201', '127.0.0.1:3202', undefined, true],
    ['https://hub.example.com:8443', 'hub.example.com:3202', undefined, true],
    ['https://proxy.example.com', 'hub.example.com:3202', ['https://proxy.example.com/'], true],
    ['null', '127.0.0.1:3202', undefined, false],
    ['NULL', '127.0.0.1:3202', undefined, false],
    ['', '127.0.0.1:3202', undefined, false],
    ['https://evil.example.com', '127.0.0.1:3202', undefined, false],
    ['https://evil.example.com', 'hub.example.com:3202', ['https://proxy.example.com'], false],
    ['file://localhost', '127.0.0.1:3202', undefined, false],
    ['ws://localhost:3202', '127.0.0.1:3202', undefined, false],
    ['http://localhost:3201/path', '127.0.0.1:3202', undefined, false],
  ]
  for (const [origin, host, allow, expected] of cases) assert.equal(isWsOriginAllowed(origin, host, allow), expected, `${origin} @ ${host}`)
})

test('HTTP ticket route enforces user-only Bearer auth, content-type, and plugin active state', async (t) => {
  const env = await createChannelHubHarness(t, {
    plugins: [{
      id: 'ext:term',
      definePlugin(ctx) {
        ctx.channel<{ terminalId: string }>({
          id: 'attach',
          authorizeTicket(raw) {
            const id = (raw as { terminalId?: unknown })?.terminalId
            if (typeof id !== 'string' || !id) throw new HelmxError('validation_error', 'terminalId required', 400)
            return { terminalId: id }
          },
          onConnect: () => {},
        })
      },
    }],
  })

  assert.equal((await env.requestTicket('ext:term', 'attach', { terminalId: 't1' }, null)).status, 401)
  const proc = env.processTokens.createProcessToken()
  try {
    const res = await env.requestTicket('ext:term', 'attach', { terminalId: 't1' }, proc.tokenForScope({ nodeId: 'local', conversationId: 1 }))
    assert.equal(res.status, 403)
    assert.equal(((await res.json()) as any).error.code, 'forbidden')
  } finally { proc.dispose() }

  assert.equal((await env.requestTicket('ext:term', 'attach', '{"terminalId":"t1"}', 'user-bearer-token', 'text/plain')).status, 415)
  const ok = await env.requestTicket('ext:term', 'attach', { terminalId: 't1' })
  assert.equal(ok.status, 200)
  const issued = (await ok.json()) as { ticket: string; expiresAt: number }
  assert.ok(typeof issued.ticket === 'string' && issued.ticket.length >= 43 && typeof issued.expiresAt === 'number')
  assert.equal((await env.requestTicket('ext:term', 'missing', { terminalId: 't1' })).status, 404)

  await env.host.disable('ext:term')
  const disabled = await env.requestTicket('ext:term', 'attach', { terminalId: 't1' })
  assert.equal(disabled.status, 409)
  assert.equal(((await disabled.json()) as any).error.code, 'plugin_disabled')
})

test('WS /ws/plugins gateway: Origin/query/auth/timeout/tamper/size guards, bidirectional frames, replay, and 4009 plugin_stopped', async (t) => {
  const connectedScopes: Array<{ terminalId: string }> = []
  const activeConns: PluginChannelConnection[] = []
  const env = await createChannelHubHarness(t, {
    allowedWsOrigins: ['https://allowed.example.com'],
    firstFrameTimeoutMs: 120,
    plugins: [{
      id: 'ext:term',
      definePlugin(ctx) {
        ctx.channel<{ terminalId: string }>({
          id: 'attach',
          authorizeTicket(raw) {
            const id = (raw as { terminalId?: unknown })?.terminalId
            if (typeof id !== 'string' || !id) throw new HelmxError('not_found', 'missing', 404)
            return { terminalId: id }
          },
          onConnect(conn, scope) {
            connectedScopes.push(scope); activeConns.push(conn)
            conn.send(JSON.stringify({ type: 'attached', terminalId: scope.terminalId }))
            conn.onMessage((d) => conn.send(typeof d === 'string' ? `echo:${d}` : new Uint8Array(d).reverse()))
          },
        })
      },
    }],
  })

  const wsPath = `${env.wsBaseUrl}/ws/plugins/${encodeURIComponent('ext:term')}/attach`
  const mint = async (terminalId: string) => ((await (await env.requestTicket('ext:term', 'attach', { terminalId })).json()) as { ticket: string }).ticket

  // Upgrade-phase rejections: Origin 403, query ban 400
  for (const [url, headers, status] of [
    [wsPath, { Origin: 'null' }, 403],
    [wsPath, { Origin: 'https://evil.example.com' }, 403],
    [`${wsPath}?terminalId=evil`, { Origin: 'http://localhost:3201' }, 400],
  ] as const) {
    await assert.rejects(connectWs(url, headers), (e: unknown) => (e as { statusCode?: number }).statusCode === status)
  }

  // First-frame timeout (4008), target tamper (4000), oversized frame (4000)
  const tClient = await connectWs(wsPath, { Origin: 'http://localhost:3201' })
  assert.equal(JSON.parse((await tClient.nextFrame()).data as string).code, 'auth_timeout')
  assert.equal((await tClient.waitClose()).code, 4008)

  const tamperClient = await connectWs(wsPath, { Origin: 'https://allowed.example.com' })
  tamperClient.ws.send(JSON.stringify({ type: 'auth', ticket: await mint('term-A'), terminalId: 'term-EVIL' }))
  assert.equal(JSON.parse((await tamperClient.nextFrame()).data as string).code, 'invalid_auth_frame')
  assert.equal((await tamperClient.waitClose()).code, 4000)
  assert.equal(connectedScopes.length, 0)

  const bigClient = await connectWs(wsPath)
  bigClient.ws.send(JSON.stringify({ type: 'auth', ticket: 'x'.repeat(5000) }))
  assert.equal(JSON.parse((await bigClient.nextFrame()).data as string).code, 'auth_frame_too_large')
  assert.equal((await bigClient.waitClose()).code, 4000)

  // Valid auth + bidirectional text & binary + single-use replay rejection + disable 4009 & ticket revocation
  const validTicket = await mint('term-42')
  const client = await connectWs(wsPath, { Origin: 'http://127.0.0.1:3201' })
  client.ws.send(JSON.stringify({ type: 'auth', ticket: validTicket }))
  assert.deepEqual(JSON.parse((await client.nextFrame()).data as string), { type: 'ok' })
  assert.deepEqual(JSON.parse((await client.nextFrame()).data as string), { type: 'attached', terminalId: 'term-42' })
  assert.deepEqual(connectedScopes, [{ terminalId: 'term-42' }])
  assert.equal(typeof activeConns[0]!.bufferedAmount(), 'number')

  client.ws.send('hello')
  assert.deepEqual(await client.nextFrame(), { data: 'echo:hello', isBinary: false })
  client.ws.send(Uint8Array.from([1, 2, 3, 4]))
  const binReply = await client.nextFrame()
  assert.equal(binReply.isBinary, true)
  assert.deepEqual(Array.from(binReply.data as Uint8Array), [4, 3, 2, 1])

  const pendingTicket = await mint('term-99')
  const replay = await connectWs(wsPath)
  replay.ws.send(JSON.stringify({ type: 'auth', ticket: validTicket }))
  assert.equal(JSON.parse((await replay.nextFrame()).data as string).code, 'invalid_channel_ticket')
  assert.equal((await replay.waitClose()).code, 4001)

  const closeP = client.waitClose()
  await env.host.disable('ext:term')
  assert.deepEqual(await closeP, { code: 4009, reason: 'plugin_stopped' })

  const stale = await connectWs(wsPath)
  stale.ws.send(JSON.stringify({ type: 'auth', ticket: pendingTicket }))
  assert.equal(JSON.parse((await stale.nextFrame()).data as string).code, 'invalid_channel_ticket')
  assert.equal((await stale.waitClose()).code, 4001)
})

test('WS /ws/plugins gateway emits RFC 6455 ping keepalive strictly after { type: ok } auth while idle', async () => {
  const server = createServer()
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/plugins/${encodeURIComponent('ext:ping')}/idle`
  const gateway = attachPluginChannelGateway(server, {
    plugins: {
      consumeChannelTicket: (pluginId, channelId, ticket) => {
        if (ticket !== 'valid-ticket') throw new HelmxError('invalid_channel_ticket', 'bad', 401)
        return { pluginId, channelId, epoch: 1, authKind: 'user', grantedScope: {}, maxPayloadBytes: 64 * 1024, attach: async () => undefined }
      },
    },
    firstFrameTimeoutMs: 5_000, keepaliveIntervalMs: 30, keepaliveMaxMissedPongs: 3,
  })
  try {
    const ws = new WebSocket(wsUrl)
    let pre = 0; let post = 0; let authed = false
    ws.on('ping', () => { if (authed) post++; else pre++ })
    await new Promise<void>((res, rej) => ws.once('open', () => res()).once('error', rej))
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(pre, 0)
    const okMsg = new Promise<string>((r) => ws.once('message', (raw) => r(raw.toString())))
    ws.send(JSON.stringify({ type: 'auth', ticket: 'valid-ticket' }))
    assert.deepEqual(JSON.parse(await okMsg), { type: 'ok' })
    authed = true
    await waitFor(() => post >= 2, { timeoutMs: 2_000 })
    ws.close()
  } finally {
    await gateway.close()
    await new Promise<void>((r) => server.close(() => r()))
  }
})
