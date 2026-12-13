/**
 * WebSocket gateway for transport-neutral plugin bidirectional channels (`/ws/plugins/:pluginId/:channelId`).
 *
 * Security & transport boundaries:
 * - Lives strictly in `@helmx/hub-http` (owns `ws`, `upgrade` routing, `Origin` check, and framing);
 *   `@helmx/kernel` only exposes `consumeChannelTicket` and `PluginChannelConnection`.
 * - `upgrade`-phase `Origin` check (aligned with `http-utils.ts`): allows absent `Origin` (non-browser
 *   callers), valid `http:`/`https:` loopback origins, origins whose hostname matches the `Host` header,
 *   or origins explicitly listed in `allowedWsOrigins`. Rejects `Origin: null` and third-party cross-site
 *   origins with `HTTP/1.1 403 Forbidden` and destroys the socket without entering WS handshake.
 * - First-frame pure ticket auth: 10s timeout, `<= 4096` bytes UTF-8 JSON `{ type: 'auth', ticket }`
 *   with no extra fields (and rejects URL query parameters) so callers can never override the
 *   server-locked `grantedScope`. Replies `{ type: 'ok' }` before attaching `PluginChannelConnection`.
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { attachWsKeepalive } from '@helmx/env-io'
import { HelmxError, type PluginChannelConnection } from '@helmx/protocol'
import {
  PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES,
  PLUGIN_CHANNEL_STOPPED_CLOSE_CODE,
  type ConsumedChannelTicket,
  type PluginChannelConfig,
} from '@helmx/kernel'
import { describeError } from './http-utils.js'
import { decodeSegment, PathDecodeError } from './route-match.js'

export const PLUGIN_WS_FIRST_FRAME_MAX_BYTES = 4096
export const PLUGIN_WS_FIRST_FRAME_TIMEOUT_MS = 10_000

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const MAX_WS_CLOSE_REASON_BYTES = 123

export interface PluginChannelGatewayTarget {
  consumeChannelTicket(pluginId: string, channelId: string, ticket: string): ConsumedChannelTicket
  getChannelConfig?(pluginId: string, channelId: string): PluginChannelConfig | undefined
}

export interface PluginChannelGatewayOptions {
  readonly plugins: PluginChannelGatewayTarget
  /** Optional additional allowed `http:`/`https:` `Origin` values (e.g. reverse-proxy domain). */
  readonly allowedWsOrigins?: readonly string[]
  /** Override first-frame auth timeout in ms (defaults to 10_000; primarily for deterministic tests). */
  readonly firstFrameTimeoutMs?: number
  /** Override RFC 6455 ping keepalive interval in ms (defaults to 20_000; <= 0 disables). */
  readonly keepaliveIntervalMs?: number
  /** Override consecutive missed pongs before terminating idle dead sockets (defaults to 3). */
  readonly keepaliveMaxMissedPongs?: number
  /** Optional text redactor for unexpected error logs. */
  readonly redactText?: (text: string) => string
}

export interface PluginChannelGatewayHandle {
  close(): Promise<void>
}

function normalizeAllowedOrigins(allowedWsOrigins?: readonly string[]): ReadonlySet<string> {
  const normalized = new Set<string>()
  if (allowedWsOrigins === undefined) return normalized
  for (const entry of allowedWsOrigins) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        normalized.add(parsed.origin.toLowerCase())
      }
    } catch {
      // Ignore malformed entries rather than matching raw strings loosely.
    }
  }
  return normalized
}

function extractHostHeaderHostname(hostHeader: string | undefined): string | undefined {
  if (hostHeader === undefined) return undefined
  const trimmed = hostHeader.trim()
  if (trimmed.length === 0) return undefined
  try {
    return new URL(`http://${trimmed}`).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

/**
 * Validates the `Origin` header on `/ws/plugins/:pluginId/:channelId` upgrades:
 * - Absent `Origin` (`undefined`): permitted (non-browser callers: CLI/Node/tests).
 * - `Origin: null` or malformed/non-HTTP(S) origin: rejected.
 * - Valid `http:`/`https:` origin matching `allowedWsOrigins`, loopback (`localhost`/`127.0.0.1`/`::1`),
 *   or the request `Host` header hostname: permitted.
 * - Any other cross-site origin: rejected.
 */
export function isWsOriginAllowed(
  origin: string | undefined,
  hostHeader: string | undefined,
  allowedWsOrigins?: readonly string[],
): boolean {
  if (origin === undefined) return true
  const trimmed = origin.trim()
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'null') return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return false
  }
  const allowedSet = normalizeAllowedOrigins(allowedWsOrigins)
  if (allowedSet.has(parsed.origin.toLowerCase())) return true
  const originHost = parsed.hostname.toLowerCase()
  if (LOOPBACK_HOSTS.has(originHost)) return true
  const hostHostname = extractHostHeaderHostname(hostHeader)
  return hostHostname !== undefined && originHost === hostHostname
}

function rejectUpgrade(socket: Duplex, status: number, statusText: string, body: string): void {
  const payload = Buffer.from(body, 'utf8')
  const header =
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\n` +
    `Content-Length: ${payload.byteLength}\r\n` +
    `Connection: close\r\n\r\n`
  socket.end(Buffer.concat([Buffer.from(header, 'ascii'), payload]), () => {
    socket.destroy()
  })
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data)
}

function truncateCloseReason(reason: string): string {
  const buf = Buffer.from(reason, 'utf8')
  if (buf.byteLength <= MAX_WS_CLOSE_REASON_BYTES) return reason
  let end = MAX_WS_CLOSE_REASON_BYTES
  // Avoid splitting a multi-byte UTF-8 sequence at the boundary.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8')
}

function sendJsonErrorAndClose(ws: WebSocket, closeCode: number, code: string, message: string): void {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify({ type: 'error', code, message }), { binary: false })
    } catch {
      // Ignore send errors on closing sockets.
    }
  }
  if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
    try {
      ws.close(closeCode, truncateCloseReason(code))
    } catch {
      ws.terminate()
    }
  }
}

function parseFirstAuthFrame(buf: Buffer): { ticket: string } | { errorCode: string; message: string } {
  if (buf.byteLength > PLUGIN_WS_FIRST_FRAME_MAX_BYTES) {
    return {
      errorCode: 'auth_frame_too_large',
      message: `auth frame exceeds ${PLUGIN_WS_FIRST_FRAME_MAX_BYTES} bytes`,
    }
  }
  let parsed: unknown
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
    parsed = JSON.parse(text)
  } catch {
    return {
      errorCode: 'invalid_auth_frame',
      message: 'first frame must be valid UTF-8 JSON',
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      errorCode: 'invalid_auth_frame',
      message: 'first frame must be JSON object { type: "auth", ticket }',
    }
  }
  const record = parsed as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.some((key) => key !== 'type' && key !== 'ticket')) {
    return {
      errorCode: 'invalid_auth_frame',
      message: 'first frame only permits { type: "auth", ticket } without extra target fields',
    }
  }
  if (record.type !== 'auth' || typeof record.ticket !== 'string' || record.ticket.length === 0) {
    return {
      errorCode: 'invalid_auth_frame',
      message: 'first frame must be { type: "auth", ticket: "<non-empty>" }',
    }
  }
  return { ticket: record.ticket }
}

/**
 * Wraps a raw `ws.WebSocket` in the transport-neutral `PluginChannelConnection` adapter.
 * Buffers messages arriving after auth while `onConnect` is still registering its first listener
 * so rapid post-`{ type: 'ok' }` client frames are never dropped.
 */
function createWsChannelConnection(ws: WebSocket): {
  readonly conn: PluginChannelConnection
  deliverMessage(payload: string | Uint8Array): void
  markClosed(code: number, reason: string): void
} {
  const messageListeners = new Set<(data: string | Uint8Array) => void>()
  const closeListeners = new Set<(code: number, reason: string) => void>()
  const pendingMessages: Array<string | Uint8Array> = []
  let closed = false
  let closedCode = 1006
  let closedReason = ''

  const deliverMessage = (payload: string | Uint8Array): void => {
    if (closed) return
    if (messageListeners.size === 0) {
      pendingMessages.push(payload)
      return
    }
    for (const listener of [...messageListeners]) {
      listener(payload)
    }
  }

  const markClosed = (code: number, reason: string): void => {
    if (closed) return
    closed = true
    closedCode = code
    closedReason = reason
    pendingMessages.length = 0
    const listeners = [...closeListeners]
    closeListeners.clear()
    messageListeners.clear()
    for (const listener of listeners) {
      try {
        listener(code, reason)
      } catch {
        // Isolate listener failures during close fan-out.
      }
    }
  }

  const conn: PluginChannelConnection = {
    send(data: string | Uint8Array): void {
      if (closed || ws.readyState !== WebSocket.OPEN) return
      if (typeof data === 'string') {
        ws.send(data, { binary: false })
      } else {
        ws.send(data, { binary: true })
      }
    },
    onMessage(listener: (data: string | Uint8Array) => void): () => void {
      if (closed) return () => {}
      const hadNoListeners = messageListeners.size === 0
      messageListeners.add(listener)
      if (hadNoListeners && pendingMessages.length > 0) {
        const queued = pendingMessages.splice(0)
        for (const item of queued) {
          if (closed || !messageListeners.has(listener)) break
          listener(item)
        }
      }
      let removed = false
      return () => {
        if (removed) return
        removed = true
        messageListeners.delete(listener)
      }
    },
    onClose(listener: (code: number, reason: string) => void): () => void {
      if (closed) {
        queueMicrotask(() => {
          try {
            listener(closedCode, closedReason)
          } catch {
            // Isolate late close-listener error.
          }
        })
        return () => {}
      }
      closeListeners.add(listener)
      let removed = false
      return () => {
        if (removed) return
        removed = true
        closeListeners.delete(listener)
      }
    },
    close(code?: number, reason?: string): void {
      if (closed) return
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close(code ?? 1000, truncateCloseReason(reason ?? ''))
        } catch {
          ws.terminate()
        }
      }
    },
    bufferedAmount(): number {
      return ws.bufferedAmount
    },
  }

  return { conn, deliverMessage, markClosed }
}

/**
 * Attaches the `/ws/plugins/:pluginId/:channelId` upgrade gateway to an `http.Server`.
 * Only claims `/ws/plugins/*` paths so sibling upgrade routes (`/ws/node`, `/ws/node-tunnel`,
 * `/ws/node-pipe`) continue to receive their own upgrades undisturbed.
 */
export function attachPluginChannelGateway(
  server: HttpServer,
  options: PluginChannelGatewayOptions,
): PluginChannelGatewayHandle {
  const { plugins, allowedWsOrigins, redactText, keepaliveIntervalMs, keepaliveMaxMissedPongs } = options
  const firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? PLUGIN_WS_FIRST_FRAME_TIMEOUT_MS
  const wssByMaxPayload = new Map<number, WebSocketServer>()
  const openSockets = new Set<WebSocket>()
  let closing = false

  const getWss = (maxPayload: number): WebSocketServer => {
    const effective = Math.max(maxPayload, PLUGIN_WS_FIRST_FRAME_MAX_BYTES)
    let wss = wssByMaxPayload.get(effective)
    if (wss === undefined) {
      wss = new WebSocketServer({ noServer: true, maxPayload: effective })
      wssByMaxPayload.set(effective, wss)
    }
    return wss
  }

  const handleConnection = (ws: WebSocket, pluginId: string, channelId: string): void => {
    openSockets.add(ws)
    let authenticated = false
    let activeMaxPayloadBytes = PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES
    let adapter: ReturnType<typeof createWsChannelConnection> | undefined

    const authTimer = setTimeout(() => {
      if (!authenticated) {
        sendJsonErrorAndClose(ws, 4008, 'auth_timeout', 'first-frame channel authentication timed out')
      }
    }, firstFrameTimeoutMs)
    authTimer.unref?.()

    ws.once('close', (code, reasonBuf) => {
      clearTimeout(authTimer)
      openSockets.delete(ws)
      adapter?.markClosed(code, reasonBuf.toString('utf8'))
    })

    ws.on('error', (err) => {
      clearTimeout(authTimer)
      const raw = describeError(err)
      console.error('[hub] plugin channel ws error:', redactText ? redactText(raw) : raw)
    })

    ws.on('message', (data, isBinary) => {
      const buf = rawDataToBuffer(data)
      if (!authenticated) {
        clearTimeout(authTimer)
        if (isBinary) {
          sendJsonErrorAndClose(ws, 4000, 'invalid_auth_frame', 'first frame must be UTF-8 JSON text')
          return
        }
        const parsed = parseFirstAuthFrame(buf)
        if ('errorCode' in parsed) {
          sendJsonErrorAndClose(ws, 4000, parsed.errorCode, parsed.message)
          return
        }
        let grant: ConsumedChannelTicket
        try {
          grant = plugins.consumeChannelTicket(pluginId, channelId, parsed.ticket)
        } catch (err) {
          if (err instanceof HelmxError) {
            const closeCode = err.code === 'plugin_disabled' ? PLUGIN_CHANNEL_STOPPED_CLOSE_CODE : 4001
            sendJsonErrorAndClose(ws, closeCode, err.code, err.message)
            return
          }
          const raw = describeError(err)
          console.error('[hub] plugin channel auth error:', redactText ? redactText(raw) : raw)
          sendJsonErrorAndClose(ws, 1011, 'internal_error', 'internal server error')
          return
        }

        if (ws.readyState !== WebSocket.OPEN) return

        authenticated = true
        activeMaxPayloadBytes = grant.maxPayloadBytes
        adapter = createWsChannelConnection(ws)
        ws.send(JSON.stringify({ type: 'ok' }), { binary: false })
        attachWsKeepalive(ws, {
          ...(keepaliveIntervalMs !== undefined ? { intervalMs: keepaliveIntervalMs } : {}),
          ...(keepaliveMaxMissedPongs !== undefined ? { maxMissedPongs: keepaliveMaxMissedPongs } : {}),
        })

        void grant.attach(adapter.conn).catch((err: unknown) => {
          if (err instanceof HelmxError) {
            const closeCode = err.code === 'plugin_disabled' ? PLUGIN_CHANNEL_STOPPED_CLOSE_CODE : 1011
            adapter?.conn.close(closeCode, err.code)
            return
          }
          const raw = describeError(err)
          console.error('[hub] plugin channel onConnect error:', redactText ? redactText(raw) : raw)
          adapter?.conn.close(1011, 'channel_connect_failed')
        })
        return
      }

      if (buf.byteLength > activeMaxPayloadBytes) {
        ws.close(1009, 'message_too_big')
        return
      }

      if (adapter === undefined) return
      if (isBinary) {
        const copy = new Uint8Array(buf.byteLength)
        copy.set(buf)
        adapter.deliverMessage(copy)
      } else {
        adapter.deliverMessage(buf.toString('utf8'))
      }
    })
  }

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    let url: URL
    try {
      url = new URL(request.url ?? '/', 'http://localhost')
    } catch {
      socket.destroy()
      return
    }
    const rawSegments = url.pathname.split('/').filter((s) => s.length > 0)
    if (rawSegments[0] !== 'ws' || rawSegments[1] !== 'plugins') return
    if (closing) {
      socket.destroy()
      return
    }
    if (rawSegments.length !== 4) {
      rejectUpgrade(socket, 404, 'Not Found', 'Plugin channel route not found')
      return
    }

    let pluginId: string
    let channelId: string
    try {
      pluginId = decodeSegment(rawSegments[2]!)
      channelId = decodeSegment(rawSegments[3]!)
    } catch (err) {
      if (err instanceof PathDecodeError) {
        rejectUpgrade(socket, 400, 'Bad Request', err.message)
        return
      }
      rejectUpgrade(socket, 400, 'Bad Request', 'Invalid plugin channel path')
      return
    }

    // Forbid passing ticket or target overrides in the URL query string.
    if (url.search.length > 0) {
      rejectUpgrade(socket, 400, 'Bad Request', 'Query parameters are not allowed on plugin channel WebSocket URLs')
      return
    }

    // Strict upgrade-phase Origin validation: reject `Origin: null` and third-party origins with 403.
    const rawOrigin = request.headers.origin
    const originHeader = Array.isArray(rawOrigin) ? '' : rawOrigin
    const rawHost = request.headers.host
    const hostHeader = Array.isArray(rawHost) ? undefined : rawHost
    if (!isWsOriginAllowed(originHeader, hostHeader, allowedWsOrigins)) {
      rejectUpgrade(socket, 403, 'Forbidden', 'Origin not allowed')
      return
    }

    let maxPayloadBytes = PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES
    try {
      const cfg = plugins.getChannelConfig?.(pluginId, channelId)
      if (cfg !== undefined) maxPayloadBytes = cfg.maxPayloadBytes
    } catch {
      // Fall back to default maxPayload; auth frame will report exact plugin state.
    }

    const wss = getWss(maxPayloadBytes)
    wss.handleUpgrade(request, socket, head, (ws) => handleConnection(ws, pluginId, channelId))
  }

  server.on('upgrade', onUpgrade)

  return {
    async close(): Promise<void> {
      closing = true
      server.removeListener('upgrade', onUpgrade)
      for (const ws of [...openSockets]) {
        try {
          ws.close(1001, 'hub_closing')
        } catch {
          ws.terminate()
        }
      }
      openSockets.clear()
      const servers = [...wssByMaxPayload.values()]
      wssByMaxPayload.clear()
      await Promise.all(
        servers.map(
          (wss) =>
            new Promise<void>((resolve) => {
              wss.close(() => resolve())
            }),
        ),
      )
    },
  }
}
