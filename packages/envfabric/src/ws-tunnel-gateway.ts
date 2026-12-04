/**
 * Dedicated gateway for node passthrough tunnels: `/ws/node-tunnel`.
 *
 * Unlike `/ws/node` (birpc control plane), this gateway only performs first-frame JSON auth
 * and then switches to a raw byte-stream tunnel:
 * - The first frame must be a `NodeTunnelHello` (without a `type` field) and `<= 4096` bytes;
 *   invalid JSON, shape mismatch, auth failure, or missing/mismatched pending entry sends a
 *   `NodeTunnelControl` error frame then closes (honest rejection, never silently hangs), and
 *   errors never enter the data phase;
 * - First-frame timeout: closes connections that never send `hello` within the deadline (default 10s,
 *   matching `/ws/node`'s `registerTimeoutMs`) with 4001 to prevent idle connection accumulation;
 * - Success path: **auth + single-use match + epoch recheck must all pass (`acceptTunnel`) before
 *   sending `{ type: 'ok' }` and handing the `createWebSocketStream` Duplex to `grantTunnel`**—the `ok`
 *   frame is never sent prior to authentication; if `grantTunnel` sees pending already failed to settle,
 *   it destroys the incoming stream (no registry leak) and the gateway retains zero leaked resources;
 *   a socket that closed while authentication was in flight never receives `ok` nor hands off a dead
 *   stream (ws emits `close` only once, so such a stream would never settle): the pending tunnel is
 *   rejected explicitly instead;
 * - After handoff, all JSON parsing stops: subsequent frames flow strictly over the Duplex byte stream
 *   (data-phase single-frame limit is governed by `wss maxPayload`, far larger than the 4096-byte hello cap).
 */
import type { Server as HttpServer } from 'node:http'
import { WebSocketServer, createWebSocketStream, type WebSocket } from 'ws'
import { HelmxError, type NodeTunnelControl, type NodeTunnelErrorCode, type NodeTunnelHello } from '@helmx/protocol'
import type { NodeRegistry } from './registry.js'
import { attachWsUpgradeRoute } from './ws-upgrade-route.js'

export interface NodeTunnelGatewayOptions {
  registry: NodeRegistry
  path?: string
  /** First-frame hello timeout (ms), defaults to 10s (matching `/ws/node` gateway). */
  helloTimeoutMs?: number
  log?: (message: string) => void
}

export interface NodeTunnelGateway {
  close(): Promise<void>
}

const HELLO_MAX_BYTES = 4096

/** Default first-frame hello timeout (matches `ws-gateway` `registerTimeoutMs = 10s`). */
const DEFAULT_HELLO_TIMEOUT_MS = 10_000

const isHello = (data: unknown): data is NodeTunnelHello =>
  data !== null && typeof data === 'object' && !Array.isArray(data) &&
  typeof (data as Record<string, unknown>)['tunnelId'] === 'string' &&
  typeof (data as Record<string, unknown>)['nodeId'] === 'string' &&
  typeof (data as Record<string, unknown>)['token'] === 'string'

/** Normalize an inbound WebSocket `RawData` first hello frame and enforce `HELLO_MAX_BYTES`. */
export function normalizeTunnelHelloFrame(
  raw: unknown,
  maxBytes = HELLO_MAX_BYTES,
): { ok: true; text: string } | { ok: false; message: string } {
  let bytes: number
  let text: string
  if (typeof raw === 'string') {
    bytes = Buffer.byteLength(raw)
    text = raw
  } else if (Buffer.isBuffer(raw)) {
    bytes = raw.length
    text = raw.toString('utf8')
  } else if (Array.isArray(raw)) {
    const chunks = raw.filter((item): item is Buffer => Buffer.isBuffer(item))
    if (chunks.length !== raw.length) {
      return { ok: false, message: 'tunnel first frame has unsupported payload shape' }
    }
    const buf = Buffer.concat(chunks)
    bytes = buf.length
    text = buf.toString('utf8')
  } else if (raw instanceof ArrayBuffer) {
    bytes = raw.byteLength
    text = Buffer.from(raw).toString('utf8')
  } else if (ArrayBuffer.isView(raw)) {
    bytes = raw.byteLength
    text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
  } else {
    return { ok: false, message: 'tunnel first frame has unsupported payload shape' }
  }
  if (bytes > maxBytes) {
    return { ok: false, message: `tunnel first frame exceeds ${maxBytes}-byte limit` }
  }
  return { ok: true, text }
}

export function attachNodeTunnelGateway(server: HttpServer, options: NodeTunnelGatewayOptions): NodeTunnelGateway {
  const {
    registry,
    path = '/ws/node-tunnel',
    helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS,
    log = (message: string) => console.error(`[helmx] node tunnel gateway: ${message}`),
  } = options
  // Data-phase frame cap is 1 MiB (daemon stream writer HWM stays aligned with frames);
  // first-frame hello is independently capped at <= 4096 bytes.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  let closing: Promise<void> | undefined
  // Shares the server `upgrade` event stream with `/ws/node` (demuxed by pathname).
  const detachUpgradeRoute = attachWsUpgradeRoute(server, {
    wss,
    path,
    isClosing: () => closing !== undefined,
    onConnection: (ws) => handleConnection(ws),
  })

  function fail(ws: WebSocket, code: NodeTunnelErrorCode, message: string): void {
    const frame: NodeTunnelControl = { type: 'error', code, message }
    try {
      ws.send(JSON.stringify(frame))
    } catch {
      // Send failure is cleaned up on close.
    }
    ws.close(4004, 'tunnel rejected')
  }

  function handleConnection(ws: WebSocket): void {
    // First-frame timeout: close connections that never send hello (no silent hang, no unbounded accumulation).
    const helloTimer = setTimeout(() => ws.close(4001, 'tunnel hello timeout'), helloTimeoutMs)
    helloTimer.unref()
    const onFirstFrame = (raw: unknown): void => {
      clearTimeout(helloTimer)
      // The hello frame is consumed whatever comes next: data-phase frames must never re-enter this handler.
      ws.removeListener('message', onFirstFrame)
      const normalized = normalizeTunnelHelloFrame(raw)
      if (!normalized.ok) {
        fail(ws, 'invalid', normalized.message)
        return
      }
      const text = normalized.text
      let data: unknown
      try {
        data = JSON.parse(text)
      } catch {
        fail(ws, 'invalid', 'tunnel first frame is not valid JSON')
        return
      }
      if (!isHello(data)) {
        fail(ws, 'invalid', 'tunnel first frame is not a valid hello')
        return
      }
      const hello = data
      void registry.acceptTunnel(hello.nodeId, hello.token, hello.tunnelId).then((accepted) => {
        if (!accepted) {
          // Auth / single-use match / epoch recheck failed: error frame + close (never emits ok,
          // never enters data phase; no stream created so nothing to reclaim).
          fail(ws, 'permission_denied', 'tunnel rejected: invalid tunnelId, superseded node, or auth failure')
          return
        }
        // Authentication is async: the socket may have closed meanwhile. A dead socket never gets `ok`, and a
        // stream wrapped around it would never emit `close` (already fired), leaking the active entry until the
        // node is evicted—so reject the pending tunnel explicitly and drop the connection.
        if (ws.readyState !== ws.OPEN) {
          registry.rejectTunnel(hello.tunnelId, new HelmxError(
            'node_tunnel_connect_failed',
            `node ${hello.nodeId} tunnel ${hello.tunnelId} socket closed while authentication was in flight`,
            502,
            { nodeId: hello.nodeId, tunnelId: hello.tunnelId },
          ))
          ws.terminate()
          return
        }
        // Passed: send ok first (signals node to begin forwarding bytes), then create stream and hand off.
        // If grantTunnel finds pending already failed (race with timeout/abort), it destroys the incoming stream;
        // ws close/error fallback here ensures zero leaks on both ends.
        const okFrame: NodeTunnelControl = { type: 'ok' }
        try {
          ws.send(JSON.stringify(okFrame))
        } catch {
          ws.terminate()
          return
        }
        const stream = createWebSocketStream(ws)
        registry.grantTunnel(hello.tunnelId, stream)
      }).catch((error: unknown) => {
        log(`tunnel handoff failed: ${error instanceof Error ? error.message : String(error)}`)
        fail(ws, 'unknown', 'tunnel handoff failed')
      })
    }
    ws.on('message', onFirstFrame)
    // Pre-hello teardown (timeout close / transport error): nothing was consumed yet, so detach the pending listener too.
    ws.once('close', () => {
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
    })
    ws.once('error', (error) => {
      log(`tunnel connection error: ${error instanceof Error ? error.message : String(error)}`)
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
      ws.terminate()
    })
  }

  return {
    close() {
      if (!closing) closing = (async () => {
        detachUpgradeRoute()
        for (const socket of wss.clients) socket.terminate()
        await new Promise<void>((resolve) => wss.close(() => resolve()))
      })()
      return closing
    },
  }
}
