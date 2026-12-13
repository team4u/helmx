/**
 * `@helmx/hub-http` plugin bidirectional channel tests:
 * - `isWsOriginAllowed` unit coverage (absent, loopback, same-host, allowlist, `null`, third-party, non-HTTP(S));
 * - `POST /api/plugins/:pluginId/channels/:channelId/ticket`: Bearer auth gate, `authKind === 'user'`-only
 *   enforcement (rejects `process` tokens with `403`), `409 plugin_disabled` when inactive, and `scope` forwarding;
 * - `/ws/plugins/:pluginId/:channelId` real listener via `startHub({ port: 0 })`:
 *   - `upgrade`-phase `Origin` check rejecting `Origin: null` & third-party origins with HTTP `403`;
 *   - URL query parameter rejection (`400`) & first-frame target tamper impossibility (`4000 invalid_auth_frame`);
 *   - First-frame timeout (`4008 auth_timeout`) and `> 4096`-byte / binary auth frame rejection;
 *   - `{ type: 'ok' }` before `onConnect`, locked `grantedScope` delivery, bidirectional text + binary frames,
 *     single-use ticket replay rejection, and `(4009, 'plugin_stopped')` close on plugin disable/stop.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { WebSocket, type RawData } from 'ws'
import { HelmxError, type PluginChannelConnection, type PluginDefinition } from '@helmx/protocol'
import { PluginHost, ProcessTokenAuthority, SecretStash } from '@helmx/kernel'
import { createPluginHostBackendFixture, MemoryDocStore } from '@helmx/kernel/testing'
import { cleanupDir, makeTempDir, waitFor } from '@helmx/test-kit/node'
import {
  isWsOriginAllowed,
  startHub,
  type NodeServerKernelTarget,
} from '../src/index.js'
import { createHttpTestKernel } from './helpers/mock-kernel.js'

interface WsTestClient {
  readonly ws: WebSocket
  nextFrame(timeoutMs?: number): Promise<{ data: string | Uint8Array; isBinary: boolean }>
  waitClose(timeoutMs?: number): Promise<{ code: number; reason: string }>
}

function connectWs(url: string, headers?: Record<string, string>): Promise<WsTestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers !== undefined ? { headers } : undefined)
    const queuedFrames: Array<{ data: string | Uint8Array; isBinary: boolean }> = []
    const waiters: Array<(frame: { data: string | Uint8Array; isBinary: boolean }) => void> = []
    let closedInfo: { code: number; reason: string } | undefined
    const closeWaiters: Array<(info: { code: number; reason: string }) => void> = []

    ws.on('message', (raw: RawData, isBinary: boolean) => {
      const buf = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw)
      const frame = isBinary
        ? { data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice(), isBinary: true }
        : { data: buf.toString('utf8'), isBinary: false }
      const waiter = waiters.shift()
      if (waiter !== undefined) {
        waiter(frame)
      } else {
        queuedFrames.push(frame)
      }
    })

    ws.once('close', (code, reasonBuf) => {
      closedInfo = { code, reason: reasonBuf.toString('utf8') }
      for (const fn of closeWaiters.splice(0)) fn(closedInfo)
    })

    const onOpen = () => {
      ws.off('error', onEarlyError)
      ws.off('unexpected-response', onUnexpectedResponse)
      resolve({
        ws,
        nextFrame(timeoutMs = 5_000) {
          const queued = queuedFrames.shift()
          if (queued !== undefined) return Promise.resolve(queued)
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(onFrame)
              if (idx >= 0) waiters.splice(idx, 1)
              rej(new Error('timed out waiting for WS frame'))
            }, timeoutMs)
            const onFrame = (frame: { data: string | Uint8Array; isBinary: boolean }) => {
              clearTimeout(timer)
              res(frame)
            }
            waiters.push(onFrame)
          })
        },
        waitClose(timeoutMs = 5_000) {
          if (closedInfo !== undefined) return Promise.resolve(closedInfo)
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = closeWaiters.indexOf(onClose)
              if (idx >= 0) closeWaiters.splice(idx, 1)
              rej(new Error('timed out waiting for WS close'))
            }, timeoutMs)
            const onClose = (info: { code: number; reason: string }) => {
              clearTimeout(timer)
              res(info)
            }
            closeWaiters.push(onClose)
          })
        },
      })
    }

    const onEarlyError = (err: Error) => {
      ws.off('open', onOpen)
      ws.off('unexpected-response', onUnexpectedResponse)
      reject(err)
    }

    const onUnexpectedResponse = (_req: unknown, res: { statusCode?: number }) => {
      ws.off('open', onOpen)
      ws.off('error', onEarlyError)
      const err = new Error(`Unexpected server response: ${res.statusCode ?? 0}`) as Error & { statusCode?: number }
      err.statusCode = res.statusCode
      reject(err)
    }

    ws.once('open', onOpen)
    ws.once('error', onEarlyError)
    ws.once('unexpected-response', onUnexpectedResponse)
  })
}

async function createChannelHubHarness(options: {
  plugins: PluginDefinition[]
  allowedWsOrigins?: readonly string[]
  firstFrameTimeoutMs?: number
}) {
  const dataDir = await makeTempDir('helmx-hub-channel-')
  const stash = new SecretStash()
  const processTokens = new ProcessTokenAuthority(dataDir)
  const host = new PluginHost({
    dataDir,
    host: {
      ...createPluginHostBackendFixture(),
      emitEvent: () => {},
      redact: (text) => stash.redact(text),
    },
    redactText: (text) => stash.redact(text),
    docs: new MemoryDocStore(),
  })
  for (const def of options.plugins) {
    await host.register(def, { enabled: true })
  }
  const kernelStub = createHttpTestKernel({
    dataDir,
    auth: { verifyToken: async (token: string) => token === 'user-bearer-token' },
    processTokens,
    plugins: host,
    stash,
  }) as unknown as NodeServerKernelTarget

  const hub = await startHub({
    kernel: kernelStub,
    port: 0,
    ...(options.allowedWsOrigins !== undefined ? { allowedWsOrigins: options.allowedWsOrigins } : {}),
    ...(options.firstFrameTimeoutMs !== undefined
      ? { pluginChannelFirstFrameTimeoutMs: options.firstFrameTimeoutMs }
      : {}),
  })

  const wsBaseUrl = hub.url.replace(/^http:/, 'ws:')

  return {
    hub,
    host,
    processTokens,
    wsBaseUrl,
    async requestTicket(
      pluginId: string,
      channelId: string,
      body: unknown,
      token: string | null = 'user-bearer-token',
      contentType = 'application/json',
    ) {
      const headers: Record<string, string> = {}
      if (token !== null) headers.authorization = `Bearer ${token}`
      if (contentType !== '') headers['content-type'] = contentType
      return fetch(
        `${hub.url}/api/plugins/${encodeURIComponent(pluginId)}/channels/${encodeURIComponent(channelId)}/ticket`,
        {
          method: 'POST',
          headers,
          body: typeof body === 'string' ? body : JSON.stringify(body),
        },
      )
    },
    async close() {
      await hub.close().catch(() => {})
      await host.dispose().catch(() => {})
      await cleanupDir(dataDir)
    },
  }
}

test('isWsOriginAllowed enforces loopback, same-host, allowlist, and rejects null and third-party origins', () => {
  assert.equal(isWsOriginAllowed(undefined, '127.0.0.1:3202'), true, 'absent Origin permitted for non-browser callers')
  assert.equal(isWsOriginAllowed('http://localhost:3201', '127.0.0.1:3202'), true)
  assert.equal(isWsOriginAllowed('http://127.0.0.1:3201', '127.0.0.1:3202'), true)
  assert.equal(isWsOriginAllowed('http://[::1]:3201', '127.0.0.1:3202'), true)
  assert.equal(isWsOriginAllowed('https://hub.example.com:8443', 'hub.example.com:3202'), true)
  assert.equal(
    isWsOriginAllowed('https://proxy.example.com', 'hub.example.com:3202', ['https://proxy.example.com/']),
    true,
  )

  assert.equal(isWsOriginAllowed('null', '127.0.0.1:3202'), false)
  assert.equal(isWsOriginAllowed('NULL', '127.0.0.1:3202'), false)
  assert.equal(isWsOriginAllowed('', '127.0.0.1:3202'), false)
  assert.equal(isWsOriginAllowed('https://evil.example.com', '127.0.0.1:3202'), false)
  assert.equal(isWsOriginAllowed('https://evil.example.com', 'hub.example.com:3202', ['https://proxy.example.com']), false)
  assert.equal(isWsOriginAllowed('file://localhost', '127.0.0.1:3202'), false)
  assert.equal(isWsOriginAllowed('ws://localhost:3202', '127.0.0.1:3202'), false)
  assert.equal(isWsOriginAllowed('http://localhost:3201/path', '127.0.0.1:3202'), false)
})

test('HTTP ticket route enforces user-only Bearer auth, content-type, and plugin active state', async () => {
  const env = await createChannelHubHarness({
    plugins: [
      {
        id: 'ext:term',
        definePlugin(ctx) {
          ctx.channel<{ terminalId: string }>({
            id: 'attach',
            authorizeTicket(rawScope) {
              const id = (rawScope as { terminalId?: unknown })?.terminalId
              if (typeof id !== 'string' || id.length === 0) {
                throw new HelmxError('validation_error', 'terminalId required', 400)
              }
              return { terminalId: id }
            },
            onConnect: () => {},
          })
        },
      },
    ],
  })

  try {
    // Missing Bearer -> 401
    const unauth = await env.requestTicket('ext:term', 'attach', { terminalId: 't1' }, null)
    assert.equal(unauth.status, 401)

    // Process token -> 403 forbidden (only user tokens may mint channel tickets)
    const procHandle = env.processTokens.createProcessToken()
    try {
      const scopedToken = procHandle.tokenForScope({ nodeId: 'local', conversationId: 1 })
      const procRes = await env.requestTicket('ext:term', 'attach', { terminalId: 't1' }, scopedToken)
      assert.equal(procRes.status, 403)
      const procJson = (await procRes.json()) as { error: { code: string } }
      assert.equal(procJson.error.code, 'forbidden')
    } finally {
      procHandle.dispose()
    }

    // Cross-site text/plain body -> 415
    const plainRes = await env.requestTicket('ext:term', 'attach', '{"terminalId":"t1"}', 'user-bearer-token', 'text/plain')
    assert.equal(plainRes.status, 415)

    // Valid user Bearer + scope -> 200 { ticket, expiresAt }
    const okRes = await env.requestTicket('ext:term', 'attach', { terminalId: 't1' })
    assert.equal(okRes.status, 200)
    const issued = (await okRes.json()) as { ticket: string; expiresAt: number }
    assert.equal(typeof issued.ticket, 'string')
    assert.ok(issued.ticket.length >= 43)
    assert.equal(typeof issued.expiresAt, 'number')

    // Unknown channel -> 404
    const missingChannel = await env.requestTicket('ext:term', 'missing', { terminalId: 't1' })
    assert.equal(missingChannel.status, 404)

    // Disabled plugin -> 409 plugin_disabled
    await env.host.disable('ext:term')
    const disabledRes = await env.requestTicket('ext:term', 'attach', { terminalId: 't1' })
    assert.equal(disabledRes.status, 409)
    const disabledJson = (await disabledRes.json()) as { error: { code: string } }
    assert.equal(disabledJson.error.code, 'plugin_disabled')
  } finally {
    await env.close()
  }
})

test('WS /ws/plugins gateway: Origin 403 gate, query ban, first-frame auth/timeout/tamper-proof, bidirectional frames, and 4009 plugin_stopped', async () => {
  const connectedScopes: Array<{ terminalId: string }> = []
  const activeConns: PluginChannelConnection[] = []

  const env = await createChannelHubHarness({
    allowedWsOrigins: ['https://allowed.example.com'],
    firstFrameTimeoutMs: 120,
    plugins: [
      {
        id: 'ext:term',
        definePlugin(ctx) {
          ctx.channel<{ terminalId: string }>({
            id: 'attach',
            authorizeTicket(rawScope) {
              const id = (rawScope as { terminalId?: unknown })?.terminalId
              if (typeof id !== 'string' || id.length === 0) {
                throw new HelmxError('not_found', 'terminal missing', 404)
              }
              return { terminalId: id }
            },
            onConnect(conn, grantedScope) {
              connectedScopes.push(grantedScope)
              activeConns.push(conn)
              conn.send(JSON.stringify({ type: 'attached', terminalId: grantedScope.terminalId }))
              conn.onMessage((data) => {
                if (typeof data === 'string') {
                  conn.send(`echo:${data}`)
                } else {
                  const reversed = new Uint8Array(data).reverse()
                  conn.send(reversed)
                }
              })
            },
          })
        },
      },
    ],
  })

  try {
    const wsPath = `${env.wsBaseUrl}/ws/plugins/${encodeURIComponent('ext:term')}/attach`

    // 1. Upgrade-phase Origin rejection: `Origin: null` and third-party cross-site -> HTTP 403
    await assert.rejects(
      connectWs(wsPath, { Origin: 'null' }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403,
    )
    await assert.rejects(
      connectWs(wsPath, { Origin: 'https://evil.example.com' }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403,
    )

    // 2. URL query target override forbidden at upgrade -> HTTP 400
    await assert.rejects(
      connectWs(`${wsPath}?terminalId=evil`, { Origin: 'http://localhost:3201' }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400,
    )

    // 3. First-frame timeout (120ms test override) -> { type: 'error', code: 'auth_timeout' } + 4008
    const timeoutClient = await connectWs(wsPath, { Origin: 'http://localhost:3201' })
    const timeoutFrame = await timeoutClient.nextFrame()
    assert.equal(timeoutFrame.isBinary, false)
    assert.equal((JSON.parse(timeoutFrame.data as string) as { code: string }).code, 'auth_timeout')
    const timeoutClose = await timeoutClient.waitClose()
    assert.equal(timeoutClose.code, 4008)

    // 4. First-frame target tamper rejection (extra `terminalId` field forbidden)
    const tamperTicketRes = await env.requestTicket('ext:term', 'attach', { terminalId: 'term-A' })
    const tamperTicket = ((await tamperTicketRes.json()) as { ticket: string }).ticket
    const tamperClient = await connectWs(wsPath, { Origin: 'https://allowed.example.com' })
    tamperClient.ws.send(JSON.stringify({ type: 'auth', ticket: tamperTicket, terminalId: 'term-EVIL' }))
    const tamperErrFrame = await tamperClient.nextFrame()
    assert.equal((JSON.parse(tamperErrFrame.data as string) as { code: string }).code, 'invalid_auth_frame')
    const tamperClose = await tamperClient.waitClose()
    assert.equal(tamperClose.code, 4000)
    assert.equal(connectedScopes.length, 0, 'tampered auth frame must never reach onConnect')

    // 5. Oversized auth frame (> 4096 bytes) rejected
    const bigClient = await connectWs(wsPath)
    bigClient.ws.send(JSON.stringify({ type: 'auth', ticket: 'x'.repeat(5000) }))
    const bigErrFrame = await bigClient.nextFrame()
    assert.equal((JSON.parse(bigErrFrame.data as string) as { code: string }).code, 'auth_frame_too_large')
    assert.equal((await bigClient.waitClose()).code, 4000)

    // 6. Valid pure ticket auth over same-host Origin + bidirectional text & binary frames + `{ type: 'ok' }` first
    const validTicketRes = await env.requestTicket('ext:term', 'attach', { terminalId: 'term-42' })
    const validTicket = ((await validTicketRes.json()) as { ticket: string }).ticket
    const client = await connectWs(wsPath, { Origin: 'http://127.0.0.1:3201' })
    client.ws.send(JSON.stringify({ type: 'auth', ticket: validTicket }))

    const okFrame = await client.nextFrame()
    assert.equal(okFrame.isBinary, false)
    assert.deepEqual(JSON.parse(okFrame.data as string), { type: 'ok' })

    const attachedFrame = await client.nextFrame()
    assert.equal(attachedFrame.isBinary, false)
    assert.deepEqual(JSON.parse(attachedFrame.data as string), { type: 'attached', terminalId: 'term-42' })
    assert.deepEqual(connectedScopes, [{ terminalId: 'term-42' }])
    assert.equal(typeof activeConns[0]!.bufferedAmount(), 'number')

    // Text roundtrip
    client.ws.send('hello')
    const textReply = await client.nextFrame()
    assert.equal(textReply.isBinary, false)
    assert.equal(textReply.data, 'echo:hello')

    // Binary Uint8Array roundtrip
    client.ws.send(Uint8Array.from([1, 2, 3, 4]))
    const binReply = await client.nextFrame()
    assert.equal(binReply.isBinary, true)
    assert.deepEqual(Array.from(binReply.data as Uint8Array), [4, 3, 2, 1])

    // 7. Replaying the already-consumed ticket fails with 4001 invalid_channel_ticket
    const replayClient = await connectWs(wsPath)
    replayClient.ws.send(JSON.stringify({ type: 'auth', ticket: validTicket }))
    const replayErr = await replayClient.nextFrame()
    assert.equal((JSON.parse(replayErr.data as string) as { code: string }).code, 'invalid_channel_ticket')
    assert.equal((await replayClient.waitClose()).code, 4001)

    // 8. Disabling the plugin closes the live WS connection with (4009, 'plugin_stopped')
    const pendingBeforeDisable = ((await (await env.requestTicket('ext:term', 'attach', { terminalId: 'term-99' })).json()) as {
      ticket: string
    }).ticket
    const closePromise = client.waitClose()
    await env.host.disable('ext:term')
    const closed = await closePromise
    assert.equal(closed.code, 4009)
    assert.equal(closed.reason, 'plugin_stopped')

    // Pending ticket issued prior to disable is revoked
    const staleClient = await connectWs(wsPath)
    staleClient.ws.send(JSON.stringify({ type: 'auth', ticket: pendingBeforeDisable }))
    const staleErr = await staleClient.nextFrame()
    assert.equal((JSON.parse(staleErr.data as string) as { code: string }).code, 'invalid_channel_ticket')
    assert.equal((await staleClient.waitClose()).code, 4001)
  } finally {
    await env.close()
  }
})

test('WS /ws/plugins gateway emits RFC 6455 ping keepalive strictly after { type: ok } auth while idle', async () => {
  const { createServer } = await import('node:http')
  const { attachPluginChannelGateway } = await import('../src/ws-plugin-gateway.js')
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as import('node:net').AddressInfo
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws/plugins/${encodeURIComponent('ext:ping')}/idle`

  const gateway = attachPluginChannelGateway(server, {
    plugins: {
      consumeChannelTicket: (pluginId, channelId, ticket) => {
        if (ticket !== 'valid-ticket') throw new HelmxError('invalid_channel_ticket', 'bad ticket', 401)
        return {
          pluginId,
          channelId,
          epoch: 1,
          authKind: 'user',
          grantedScope: {},
          maxPayloadBytes: 64 * 1024,
          attach: async () => undefined,
        }
      },
    },
    firstFrameTimeoutMs: 5_000,
    keepaliveIntervalMs: 30,
    keepaliveMaxMissedPongs: 3,
  })

  try {
    const ws = new WebSocket(wsUrl)
    let preAuthPings = 0
    let postAuthPings = 0
    let authed = false
    ws.on('ping', () => {
      if (authed) postAuthPings += 1
      else preAuthPings += 1
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    // Before auth: no keepalive pings should be sent.
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(preAuthPings, 0, 'unauthenticated plugin channel socket must not receive keepalive pings')

    const okMsg = new Promise<string>((resolve) => ws.once('message', (raw) => resolve(raw.toString())))
    ws.send(JSON.stringify({ type: 'auth', ticket: 'valid-ticket' }))
    assert.deepEqual(JSON.parse(await okMsg), { type: 'ok' })
    authed = true

    await waitFor(() => postAuthPings >= 2, { timeoutMs: 2_000 })
    assert.ok(postAuthPings >= 2, `expected >= 2 RFC 6455 pings on idle plugin WS, got ${postAuthPings}`)
    ws.close()
  } finally {
    await gateway.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
