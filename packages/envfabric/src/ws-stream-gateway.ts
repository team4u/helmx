/**
 * Shared reverse-WS first-frame JSON-auth -> raw Duplex stream gateway for both
 * `/ws/node-pipe` and `/ws/node-tunnel`.
 */
import type { Server as HttpServer } from 'node:http'
import { createWebSocketStream, type WebSocket } from 'ws'
import { attachWsKeepalive, decodeWsRawData } from '@helmx/env-io'
import {
  HelmxError,
  NODE_PIPE_HELLO_MAX_BYTES,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  isJsonObject,
} from '@helmx/protocol'
import type { NodeRegistry } from './registry.js'
import { attachWsUpgradeRoute } from './ws-upgrade-route.js'

const DEFAULT_HELLO_TIMEOUT_MS = 10_000
const TUNNEL_HELLO_MAX_BYTES = 4096

export interface NodeStreamGatewayHandle {
  close(): Promise<void>
}

export interface NodeStreamGatewayBaseOptions {
  registry: NodeRegistry
  path?: string
  helloTimeoutMs?: number
  keepaliveIntervalMs?: number
  keepaliveMaxMissedPongs?: number
  log?: (message: string) => void
}

export type NodePipeGatewayOptions = NodeStreamGatewayBaseOptions
export type NodePipeGateway = NodeStreamGatewayHandle
export type NodeTunnelGatewayOptions = NodeStreamGatewayBaseOptions
export type NodeTunnelGateway = NodeStreamGatewayHandle

type StreamKind = 'pipe' | 'tunnel'

export function normalizeHelloFrame(
  raw: unknown,
  label: StreamKind,
  maxBytes: number,
): { ok: true; text: string } | { ok: false; message: string } {
  try {
    return { ok: true, text: decodeWsRawData(raw, maxBytes) }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      message: msg.includes('exceeds')
        ? `${label} first frame exceeds ${maxBytes}-byte limit`
        : `${label} first frame has unsupported payload shape`,
    }
  }
}

export const normalizeTunnelHelloFrame = (raw: unknown, maxBytes = TUNNEL_HELLO_MAX_BYTES) =>
  normalizeHelloFrame(raw, 'tunnel', maxBytes)

function attachNodeStreamGateway(server: HttpServer, label: StreamKind, options: NodeStreamGatewayBaseOptions): NodeStreamGatewayHandle {
  const {
    registry, path = `/ws/node-${label}`, helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS,
    keepaliveIntervalMs, keepaliveMaxMissedPongs,
    log = (message: string) => console.error(`[helmx] node ${label} gateway: ${message}`),
  } = options
  const pipe = label === 'pipe'
  const helloMaxBytes = pipe ? NODE_PIPE_HELLO_MAX_BYTES : TUNNEL_HELLO_MAX_BYTES
  const idField = pipe ? 'pipeId' : 'tunnelId'
  const accept = pipe ? 'acceptPipe' : 'acceptTunnel'
  const grant = pipe ? 'grantPipe' : 'grantTunnel'
  const reject = pipe ? 'rejectPipe' : 'rejectTunnel'
  const closedErrorCode = pipe ? 'node_pipe_open_failed' : 'node_tunnel_connect_failed'
  const authFailureMessage = pipe
    ? 'pipe rejected: invalid pipeId, superseded node epoch, or auth failure'
    : 'tunnel rejected: invalid tunnelId, superseded node, or auth failure'
  const fail = (ws: WebSocket, code: string, message: string): void => {
    try { ws.send(JSON.stringify({ type: 'error', code, message })) } catch { /* cleaned up on close */ }
    ws.close(4004, `${label} rejected`)
  }

  function handleConnection(ws: WebSocket): void {
    const helloTimer = setTimeout(() => ws.close(4001, `${label} hello timeout`), helloTimeoutMs)
    helloTimer.unref()
    const onFirstFrame = (raw: unknown): void => {
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
      const normalized = normalizeHelloFrame(raw, label, helloMaxBytes)
      if (!normalized.ok) { fail(ws, 'invalid', normalized.message); return }
      let data: unknown
      try { data = JSON.parse(normalized.text) } catch { fail(ws, 'invalid', `${label} first frame is not valid JSON`); return }
      if (!isJsonObject(data) || typeof data[idField] !== 'string' || typeof data.nodeId !== 'string' || typeof data.token !== 'string') {
        fail(ws, 'invalid', `${label} first frame is not a valid hello`)
        return
      }
      const streamId = data[idField]
      const { nodeId, token } = data
      const rejectStream = (reason: string) => registry[reject](streamId, new HelmxError(
        closedErrorCode, `node ${nodeId} ${label} ${streamId} ${reason}`, 502, { nodeId, [idField]: streamId },
      ))
      void registry[accept](nodeId, token, streamId).then(
        (accepted) => {
          if (!accepted) { fail(ws, 'permission_denied', authFailureMessage); return }
          if (ws.readyState !== ws.OPEN) {
            rejectStream('socket closed while authentication was in flight')
            ws.terminate()
            return
          }
          try {
            ws.send(JSON.stringify({ type: 'ok' }))
          } catch {
            if (pipe) rejectStream('failed to send ok control frame')
            ws.terminate()
            return
          }
          attachWsKeepalive(ws, { intervalMs: keepaliveIntervalMs, maxMissedPongs: keepaliveMaxMissedPongs })
          const stream = pipe ? createWebSocketStream(ws, { highWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES }) : createWebSocketStream(ws)
          registry[grant](streamId, stream)
        },
        (error: unknown) => {
          log(`${label} handoff failed: ${error instanceof Error ? error.message : String(error)}`)
          fail(ws, 'unknown', `${label} handoff failed`)
        },
      )
    }
    ws.on('message', onFirstFrame)
    ws.once('close', () => { clearTimeout(helloTimer); ws.removeListener('message', onFirstFrame) })
    ws.once('error', (error) => {
      log(`${label} connection error: ${error instanceof Error ? error.message : String(error)}`)
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
      ws.terminate()
    })
  }

  return attachWsUpgradeRoute(server, { path, maxPayload: 1024 * 1024, onConnection: handleConnection })
}

export function attachNodePipeGateway(server: HttpServer, options: NodePipeGatewayOptions): NodePipeGateway {
  return attachNodeStreamGateway(server, 'pipe', options)
}

export function attachNodeTunnelGateway(server: HttpServer, options: NodeTunnelGatewayOptions): NodeTunnelGateway {
  return attachNodeStreamGateway(server, 'tunnel', options)
}
