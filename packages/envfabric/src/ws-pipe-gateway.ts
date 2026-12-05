/**
 * Dedicated gateway for cross-node bidirectional pipe processes: `/ws/node-pipe`.
 *
 * Structurally isomorphic to `ws-tunnel-gateway.ts`:
 * - First frame must be JSON `NodePipeHello` (`{ pipeId, nodeId, token }`, `<= 4096` bytes) within
 *   `helloTimeoutMs` (default 10s; idle connections close with `4001`);
 * - Runs atomic `registry.acceptPipe(nodeId, token, pipeId)` (verifying token, pending entry,
 *   current node connection health, and matching epoch) BEFORE sending `{ type: 'ok' }`;
 * - On failure sends `{ type: 'error', code, message }` and closes with `4004` without leaking pending;
 * - After `{ type: 'ok' }`, stops all JSON first-frame handling and wraps the socket in
 *   `createWebSocketStream(ws, { highWaterMark: 256 KiB })` for 5-byte binary framing.
 */
import type { Server as HttpServer } from 'node:http'
import { WebSocketServer, createWebSocketStream, type WebSocket } from 'ws'
import {
  HelmxError,
  NODE_PIPE_HELLO_MAX_BYTES,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  type NodePipeControl,
  type NodePipeErrorCode,
  type NodePipeHello,
} from '@helmx/protocol'
import type { NodeRegistry } from './registry.js'
import { attachWsUpgradeRoute } from './ws-upgrade-route.js'

export interface NodePipeGatewayOptions {
  registry: NodeRegistry
  path?: string
  /** First-frame hello timeout (ms), defaults to 10s. */
  helloTimeoutMs?: number
  log?: (message: string) => void
}

export interface NodePipeGateway {
  close(): Promise<void>
}

const DEFAULT_HELLO_TIMEOUT_MS = 10_000

const isPipeHello = (data: unknown): data is NodePipeHello =>
  data !== null &&
  typeof data === 'object' &&
  !Array.isArray(data) &&
  typeof (data as Record<string, unknown>)['pipeId'] === 'string' &&
  typeof (data as Record<string, unknown>)['nodeId'] === 'string' &&
  typeof (data as Record<string, unknown>)['token'] === 'string'

/** Normalize an inbound WebSocket `RawData` first hello frame and enforce `NODE_PIPE_HELLO_MAX_BYTES`. */
export function normalizePipeHelloFrame(
  raw: unknown,
  maxBytes = NODE_PIPE_HELLO_MAX_BYTES,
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
      return { ok: false, message: 'pipe first frame has unsupported payload shape' }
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
    return { ok: false, message: 'pipe first frame has unsupported payload shape' }
  }
  if (bytes > maxBytes) {
    return { ok: false, message: `pipe first frame exceeds ${maxBytes}-byte limit` }
  }
  return { ok: true, text }
}

export function attachNodePipeGateway(server: HttpServer, options: NodePipeGatewayOptions): NodePipeGateway {
  const {
    registry,
    path = '/ws/node-pipe',
    helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS,
    log = (message: string) => console.error(`[helmx] node pipe gateway: ${message}`),
  } = options
  // Data-phase WS maxPayload is 1 MiB (binary frame payload cap is 256 KiB; hello cap is 4 KiB).
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  let closing: Promise<void> | undefined
  const detachUpgradeRoute = attachWsUpgradeRoute(server, {
    wss,
    path,
    isClosing: () => closing !== undefined,
    onConnection: (ws) => handleConnection(ws),
  })

  function fail(ws: WebSocket, code: NodePipeErrorCode, message: string): void {
    const frame: NodePipeControl = { type: 'error', code, message }
    try {
      ws.send(JSON.stringify(frame))
    } catch {
      // Send failure is cleaned up on close.
    }
    ws.close(4004, 'pipe rejected')
  }

  function handleConnection(ws: WebSocket): void {
    const helloTimer = setTimeout(() => ws.close(4001, 'pipe hello timeout'), helloTimeoutMs)
    helloTimer.unref()
    const onFirstFrame = (raw: unknown): void => {
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
      const normalized = normalizePipeHelloFrame(raw)
      if (!normalized.ok) {
        fail(ws, 'invalid', normalized.message)
        return
      }
      let data: unknown
      try {
        data = JSON.parse(normalized.text)
      } catch {
        fail(ws, 'invalid', 'pipe first frame is not valid JSON')
        return
      }
      if (!isPipeHello(data)) {
        fail(ws, 'invalid', 'pipe first frame is not a valid hello')
        return
      }
      const hello = data
      void registry
        .acceptPipe(hello.nodeId, hello.token, hello.pipeId)
        .then((accepted) => {
          if (!accepted) {
            fail(
              ws,
              'permission_denied',
              'pipe rejected: invalid pipeId, superseded node epoch, or auth failure',
            )
            return
          }
          if (ws.readyState !== ws.OPEN) {
            registry.rejectPipe(
              hello.pipeId,
              new HelmxError(
                'node_pipe_open_failed',
                `node ${hello.nodeId} pipe ${hello.pipeId} socket closed while authentication was in flight`,
                502,
                { nodeId: hello.nodeId, pipeId: hello.pipeId },
              ),
            )
            ws.terminate()
            return
          }
          const okFrame: NodePipeControl = { type: 'ok' }
          try {
            ws.send(JSON.stringify(okFrame))
          } catch {
            registry.rejectPipe(
              hello.pipeId,
              new HelmxError(
                'node_pipe_open_failed',
                `node ${hello.nodeId} pipe ${hello.pipeId} failed to send ok control frame`,
                502,
                { nodeId: hello.nodeId, pipeId: hello.pipeId },
              ),
            )
            ws.terminate()
            return
          }
          const stream = createWebSocketStream(ws, {
            highWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
          })
          registry.grantPipe(hello.pipeId, stream)
        })
        .catch((error: unknown) => {
          log(`pipe handoff failed: ${error instanceof Error ? error.message : String(error)}`)
          fail(ws, 'unknown', 'pipe handoff failed')
        })
    }
    ws.on('message', onFirstFrame)
    ws.once('close', () => {
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
    })
    ws.once('error', (error) => {
      log(`pipe connection error: ${error instanceof Error ? error.message : String(error)}`)
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
      ws.terminate()
    })
  }

  return {
    close() {
      if (!closing) {
        closing = (async () => {
          detachUpgradeRoute()
          for (const socket of wss.clients) socket.terminate()
          await new Promise<void>((resolve) => wss.close(() => resolve()))
        })()
      }
      return closing
    },
  }
}
