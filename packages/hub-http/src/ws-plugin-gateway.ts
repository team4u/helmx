/**
 * WebSocket gateway for transport-neutral plugin bidirectional channels (`/ws/plugins/:pluginId/:channelId`).
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { attachWsKeepalive } from '@helmx/env-io'
import { compileValidator, HelmxError, s, type PluginChannelConnection } from '@helmx/protocol'
import {
  PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES,
  PLUGIN_CHANNEL_STOPPED_CLOSE_CODE,
  type ConsumedChannelTicket,
  type PluginChannelConfig,
} from '@helmx/kernel'
import {
  decodeSegment,
  describeError,
  extractHostHeaderHostname,
  LOOPBACK_HOSTS,
  parseStrictHttpOrigin,
  PathDecodeError,
} from './http-utils.js'

export const PLUGIN_WS_FIRST_FRAME_MAX_BYTES = 4096
export const PLUGIN_WS_FIRST_FRAME_TIMEOUT_MS = 10_000
const MAX_WS_CLOSE_REASON_BYTES = 123
const FIRST_AUTH_FRAME_VALIDATOR = compileValidator(s.object({ type: s.literal('auth'), ticket: s.string({ minLength: 1 }) }))

export interface PluginChannelGatewayTarget {
  consumeChannelTicket(pluginId: string, channelId: string, ticket: string): ConsumedChannelTicket
  getChannelConfig?(pluginId: string, channelId: string): PluginChannelConfig | undefined
}

export interface PluginChannelGatewayOptions {
  readonly plugins: PluginChannelGatewayTarget
  readonly allowedWsOrigins?: readonly string[]
  readonly firstFrameTimeoutMs?: number
  readonly keepaliveIntervalMs?: number
  readonly keepaliveMaxMissedPongs?: number
  readonly redactText?: (text: string) => string
}

export interface PluginChannelGatewayHandle { close(): Promise<void> }

export function isWsOriginAllowed(origin: string | undefined, hostHeader: string | undefined, allowedWsOrigins?: readonly string[]): boolean {
  if (origin === undefined) return true
  const parsed = parseStrictHttpOrigin(origin)
  if (!parsed) return false
  const originLower = parsed.origin.toLowerCase()
  for (const entry of allowedWsOrigins ?? []) {
    if (typeof entry !== 'string' || !entry.trim()) continue
    try {
      const u = new URL(entry.trim())
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin.toLowerCase() === originLower) return true
    } catch { /* ignore */ }
  }
  const host = parsed.hostname.toLowerCase()
  return LOOPBACK_HOSTS.has(host) || host === extractHostHeaderHostname(hostHeader)
}

function rejectUpgrade(socket: Duplex, status: number, statusText: string, body: string): void {
  const payload = Buffer.from(body, 'utf8')
  const head = `HTTP/1.1 ${status} ${statusText}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${payload.byteLength}\r\nConnection: close\r\n\r\n`
  socket.end(Buffer.concat([Buffer.from(head, 'ascii'), payload]), () => socket.destroy())
}

function truncateCloseReason(reason: string): string {
  const buf = Buffer.from(reason, 'utf8')
  if (buf.byteLength <= MAX_WS_CLOSE_REASON_BYTES) return reason
  let end = MAX_WS_CLOSE_REASON_BYTES
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8')
}

function closeSocket(ws: WebSocket, code: number, reason: string): void {
  if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) return
  try { ws.close(code, truncateCloseReason(reason)) } catch { ws.terminate() }
}

function sendJsonErrorAndClose(ws: WebSocket, closeCode: number, code: string, message: string): void {
  if (ws.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify({ type: 'error', code, message }), { binary: false }) } catch { /* closing */ } }
  closeSocket(ws, closeCode, code)
}

function parseFirstAuthFrame(buf: Buffer): { ticket: string } | { errorCode: string; message: string } {
  if (buf.byteLength > PLUGIN_WS_FIRST_FRAME_MAX_BYTES) {
    return { errorCode: 'auth_frame_too_large', message: `auth frame exceeds ${PLUGIN_WS_FIRST_FRAME_MAX_BYTES} bytes` }
  }
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf)) } catch {
    return { errorCode: 'invalid_auth_frame', message: 'first frame must be valid UTF-8 JSON' }
  }
  return FIRST_AUTH_FRAME_VALIDATOR.check(parsed)
    ? { ticket: parsed.ticket }
    : { errorCode: 'invalid_auth_frame', message: 'first frame must be { type: "auth", ticket: "<non-empty>" } without extra fields' }
}

function createWsChannelConnection(ws: WebSocket) {
  const msgListeners = new Set<(data: string | Uint8Array) => void>()
  const closeListeners = new Set<(code: number, reason: string) => void>()
  const pending: Array<string | Uint8Array> = []
  let closed = false, closedCode = 1006, closedReason = ''

  const conn: PluginChannelConnection = {
    send(data) { if (!closed && ws.readyState === WebSocket.OPEN) ws.send(data, { binary: typeof data !== 'string' }) },
    onMessage(listener) {
      if (closed) return () => {}
      const hadNone = msgListeners.size === 0
      msgListeners.add(listener)
      if (hadNone && pending.length > 0) {
        for (const item of pending.splice(0)) { if (closed || !msgListeners.has(listener)) break; listener(item) }
      }
      return () => { msgListeners.delete(listener) }
    },
    onClose(listener) {
      if (closed) { queueMicrotask(() => { try { listener(closedCode, closedReason) } catch { /* isolate */ } }); return () => {} }
      closeListeners.add(listener)
      return () => { closeListeners.delete(listener) }
    },
    close(code, reason) { if (!closed) closeSocket(ws, code ?? 1000, reason ?? '') },
    bufferedAmount: () => ws.bufferedAmount,
  }

  return {
    conn,
    deliverMessage(payload: string | Uint8Array) {
      if (closed) return
      if (msgListeners.size === 0) { pending.push(payload); return }
      for (const l of [...msgListeners]) l(payload)
    },
    markClosed(code: number, reason: string) {
      if (closed) return
      closed = true; closedCode = code; closedReason = reason; pending.length = 0
      const ls = [...closeListeners]; closeListeners.clear(); msgListeners.clear()
      for (const l of ls) { try { l(code, reason) } catch { /* isolate */ } }
    },
  }
}

export function attachPluginChannelGateway(server: HttpServer, options: PluginChannelGatewayOptions): PluginChannelGatewayHandle {
  const { plugins, allowedWsOrigins, redactText, keepaliveIntervalMs, keepaliveMaxMissedPongs } = options
  const firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? PLUGIN_WS_FIRST_FRAME_TIMEOUT_MS
  const wssByMax = new Map<number, WebSocketServer>()
  const openSockets = new Set<WebSocket>()
  let closing = false
  const logErr = (label: string, err: unknown) => {
    const raw = describeError(err)
    console.error(`[hub] ${label}:`, redactText ? redactText(raw) : raw)
  }

  const handleConnection = (ws: WebSocket, pluginId: string, channelId: string): void => {
    openSockets.add(ws)
    let authenticated = false
    let activeMaxPayloadBytes = PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES
    let adapter: ReturnType<typeof createWsChannelConnection> | undefined

    const authTimer = setTimeout(() => {
      if (!authenticated) sendJsonErrorAndClose(ws, 4008, 'auth_timeout', 'first-frame channel authentication timed out')
    }, firstFrameTimeoutMs)
    authTimer.unref?.()

    ws.once('close', (code, reasonBuf) => { clearTimeout(authTimer); openSockets.delete(ws); adapter?.markClosed(code, reasonBuf.toString('utf8')) })
    ws.on('error', (err) => { clearTimeout(authTimer); logErr('plugin channel ws error', err) })
    ws.on('message', (data: RawData, isBinary) => {
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
      if (!authenticated) {
        clearTimeout(authTimer)
        if (isBinary) return sendJsonErrorAndClose(ws, 4000, 'invalid_auth_frame', 'first frame must be UTF-8 JSON text')
        const parsed = parseFirstAuthFrame(buf)
        if ('errorCode' in parsed) return sendJsonErrorAndClose(ws, 4000, parsed.errorCode, parsed.message)
        let grant: ConsumedChannelTicket
        try { grant = plugins.consumeChannelTicket(pluginId, channelId, parsed.ticket) } catch (err) {
          if (err instanceof HelmxError) return sendJsonErrorAndClose(ws, err.code === 'plugin_disabled' ? PLUGIN_CHANNEL_STOPPED_CLOSE_CODE : 4001, err.code, err.message)
          logErr('plugin channel auth error', err)
          return sendJsonErrorAndClose(ws, 1011, 'internal_error', 'internal server error')
        }
        if (ws.readyState !== WebSocket.OPEN) return
        authenticated = true; activeMaxPayloadBytes = grant.maxPayloadBytes; adapter = createWsChannelConnection(ws)
        ws.send(JSON.stringify({ type: 'ok' }), { binary: false })
        attachWsKeepalive(ws, {
          ...(keepaliveIntervalMs !== undefined ? { intervalMs: keepaliveIntervalMs } : {}),
          ...(keepaliveMaxMissedPongs !== undefined ? { maxMissedPongs: keepaliveMaxMissedPongs } : {}),
        })
        void grant.attach(adapter.conn).catch((err: unknown) => {
          if (err instanceof HelmxError) return adapter?.conn.close(err.code === 'plugin_disabled' ? PLUGIN_CHANNEL_STOPPED_CLOSE_CODE : 1011, err.code)
          logErr('plugin channel onConnect error', err)
          adapter?.conn.close(1011, 'channel_connect_failed')
        })
        return
      }
      if (buf.byteLength > activeMaxPayloadBytes) return ws.close(1009, 'message_too_big')
      if (!adapter) return
      if (isBinary) { const copy = new Uint8Array(buf.byteLength); copy.set(buf); adapter.deliverMessage(copy) }
      else adapter.deliverMessage(buf.toString('utf8'))
    })
  }

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    let url: URL
    try { url = new URL(request.url ?? '/', 'http://localhost') } catch { socket.destroy(); return }
    const segs = url.pathname.split('/').filter((s) => s.length > 0)
    if (segs[0] !== 'ws' || segs[1] !== 'plugins') return
    if (closing) { socket.destroy(); return }
    if (segs.length !== 4) return rejectUpgrade(socket, 404, 'Not Found', 'Plugin channel route not found')
    let pluginId: string, channelId: string
    try { pluginId = decodeSegment(segs[2]!); channelId = decodeSegment(segs[3]!) } catch (err) {
      return rejectUpgrade(socket, 400, 'Bad Request', err instanceof PathDecodeError ? err.message : 'Invalid plugin channel path')
    }
    if (url.search.length > 0) return rejectUpgrade(socket, 400, 'Bad Request', 'Query parameters are not allowed on plugin channel WebSocket URLs')
    const originHeader = Array.isArray(request.headers.origin) ? '' : request.headers.origin
    const hostHeader = Array.isArray(request.headers.host) ? undefined : request.headers.host
    if (!isWsOriginAllowed(originHeader, hostHeader, allowedWsOrigins)) return rejectUpgrade(socket, 403, 'Forbidden', 'Origin not allowed')

    let maxPayload = PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES
    try { maxPayload = plugins.getChannelConfig?.(pluginId, channelId)?.maxPayloadBytes ?? maxPayload } catch { /* default */ }
    const effective = Math.max(maxPayload, PLUGIN_WS_FIRST_FRAME_MAX_BYTES)
    let wss = wssByMax.get(effective)
    if (!wss) { wss = new WebSocketServer({ noServer: true, maxPayload: effective }); wssByMax.set(effective, wss) }
    wss.handleUpgrade(request, socket, head, (ws) => handleConnection(ws, pluginId, channelId))
  }

  server.on('upgrade', onUpgrade)
  return {
    async close(): Promise<void> {
      closing = true
      server.removeListener('upgrade', onUpgrade)
      for (const ws of [...openSockets]) closeSocket(ws, 1001, 'hub_closing')
      openSockets.clear()
      const servers = [...wssByMax.values()]; wssByMax.clear()
      await Promise.all(servers.map((wss) => new Promise<void>((r) => wss.close(() => r()))))
    },
  }
}
