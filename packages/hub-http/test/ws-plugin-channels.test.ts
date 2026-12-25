/**
 * `@helmx/hub-http` plugin bidirectional channel tests:
 * `isWsOriginAllowed`, ticket HTTP route (`user`-only Bearer auth, content-type, active state),
 * `/ws/plugins/:pluginId/:channelId` gateway (Origin 403, query ban, first-frame timeout/tamper/size,
 * bidirectional text+binary frames, replay rejection, `4009 plugin_stopped`, and post-auth RFC 6455 ping).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { on } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket, type RawData } from 'ws'
import { HelmxError, type PluginChannelConnection, type PluginDefinition } from '@helmx/protocol'
import { SecretStash } from '@helmx/kernel'
import { deferred, waitFor, withTimeout } from '@helmx/test-kit'
import type { CleanupRegistrar } from '@helmx/test-kit/node'
import { isWsOriginAllowed, startHub, type NodeServerKernelTarget } from '../src/index.js'
import { attachPluginChannelGateway } from '../src/ws-plugin-gateway.js'
import { createPluginHostHarness } from './helpers/mock-kernel.js'

async function connectWs(url: string, headers?: Record<string, string>) {
  const ws = new WebSocket(url, headers ? { headers } : undefined)
  const opened = deferred()
  ws.once('open', () => opened.resolve())
  ws.once('error', opened.reject)
  ws.once('unexpected-response', (_req, res) => {
    opened.reject(Object.assign(new Error(`Unexpected response: ${res.statusCode ?? 0}`), { statusCode: res.statusCode }))
    res.resume()
    ws.terminate()
  })
  await opened.promise
  // Auth can emit multiple frames before the caller starts reading.
  const frames = on(ws, 'message', { close: ['close'] })
  const closed = deferred<{ code: number; reason: string }>()
  ws.once('close', (code, reason) => closed.resolve({ code, reason: reason.toString('utf8') }))
  return {
    ws,
    async nextFrame() {
      const next = await withTimeout(frames.next(), 5_000, 'WS frame timeout')
      assert.ok(!next.done, 'WS closed before the next frame')
      const [raw, isBinary] = next.value as [RawData, boolean]
      const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw)
      return { data: isBinary ? new Uint8Array(buf) : buf.toString('utf8'), isBinary }
    },
    waitClose: () => withTimeout(closed.promise, 5_000, 'WS close timeout'),
  }
}

async function createChannelHubHarness(
  t: CleanupRegistrar,
  options: { plugins: PluginDefinition[]; allowedWsOrigins?: readonly string[]; firstFrameTimeoutMs?: number },
) {
  const stash = new SecretStash()
  const { kernel, host, processTokens } = await createPluginHostHarness(t, options.plugins, {
    prefix: 'helmx-hub-channel-', token: 'user-bearer-token', stash, redactText: (text) => stash.redact(text),
  })
  const hub = await startHub({
    kernel: kernel as NodeServerKernelTarget,
    port: 0,
    ...(options.allowedWsOrigins ? { allowedWsOrigins: options.allowedWsOrigins } : {}),
    ...(options.firstFrameTimeoutMs !== undefined ? { pluginChannelFirstFrameTimeoutMs: options.firstFrameTimeoutMs } : {}),
  })
  t.onTestFinished(() => hub.close())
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
  async function expectDenied(code: string, closeCode: number, auth?: Record<string, unknown>, origin?: string) {
    const client = await connectWs(wsPath, origin ? { Origin: origin } : undefined)
    if (auth) client.ws.send(JSON.stringify({ type: 'auth', ...auth }))
    assert.equal(JSON.parse((await client.nextFrame()).data as string).code, code)
    assert.equal((await client.waitClose()).code, closeCode)
  }
  await expectDenied('auth_timeout', 4008, undefined, 'http://localhost:3201')
  await expectDenied('invalid_auth_frame', 4000, { ticket: await mint('term-A'), terminalId: 'term-EVIL' }, 'https://allowed.example.com')
  await expectDenied('auth_frame_too_large', 4000, { ticket: 'x'.repeat(5000) })
  assert.equal(connectedScopes.length, 0)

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
  await expectDenied('invalid_channel_ticket', 4001, { ticket: validTicket })

  const closeP = client.waitClose()
  await env.host.disable('ext:term')
  assert.deepEqual(await closeP, { code: 4009, reason: 'plugin_stopped' })

  await expectDenied('invalid_channel_ticket', 4001, { ticket: pendingTicket })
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
