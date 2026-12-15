/**
 * Shared reverse-WS first-frame JSON-auth -> raw Duplex stream gateway for both
 * `/ws/node-pipe` and `/ws/node-tunnel`.
 */
import type { Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, createWebSocketStream, type WebSocket } from 'ws'
import { attachWsKeepalive, decodeWsRawData } from '@helmx/env-io'
import {
  HelmxError,
  NODE_PIPE_HELLO_MAX_BYTES,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  type NodePipeHello,
  type NodeTunnelHello,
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

interface NodeStreamGatewayConfig<THello extends { nodeId: string; token: string }> {
  readonly label: 'pipe' | 'tunnel'
  readonly path: string
  readonly helloMaxBytes: number
  readonly helloTimeoutMs: number
  readonly streamHighWaterMark?: number
  readonly keepaliveIntervalMs?: number
  readonly keepaliveMaxMissedPongs?: number
  readonly log: (message: string) => void
  readonly idField: keyof THello & string
  readonly accept: (nodeId: string, token: string, streamId: string) => Promise<boolean>
  readonly grant: (streamId: string, duplex: Duplex) => void
  readonly reject: (streamId: string, error: HelmxError) => void
  readonly closedErrorCode: string
  readonly rejectSendOkFailure?: boolean
  readonly authFailureMessage: string
}

export function normalizeHelloFrame(
  raw: unknown,
  label: 'pipe' | 'tunnel',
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

export const normalizePipeHelloFrame = (raw: unknown, maxBytes = NODE_PIPE_HELLO_MAX_BYTES) =>
  normalizeHelloFrame(raw, 'pipe', maxBytes)

export const normalizeTunnelHelloFrame = (raw: unknown, maxBytes = TUNNEL_HELLO_MAX_BYTES) =>
  normalizeHelloFrame(raw, 'tunnel', maxBytes)

function isStreamHello<T extends { nodeId: string; token: string }>(data: unknown, idField: string): data is T {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false
  const rec = data as Record<string, unknown>
  return typeof rec[idField] === 'string' && typeof rec['nodeId'] === 'string' && typeof rec['token'] === 'string'
}

function attachNodeStreamGateway<THello extends { nodeId: string; token: string }>(
  server: HttpServer,
  config: NodeStreamGatewayConfig<THello>,
): NodeStreamGatewayHandle {
  const { label, path, helloMaxBytes, helloTimeoutMs, streamHighWaterMark, keepaliveIntervalMs, keepaliveMaxMissedPongs, log } = config
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  let closing: Promise<void> | undefined
  const detachUpgradeRoute = attachWsUpgradeRoute(server, {
    wss,
    path,
    isClosing: () => closing !== undefined,
    onConnection: (ws) => handleConnection(ws),
  })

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
      if (!isStreamHello<THello>(data, config.idField)) { fail(ws, 'invalid', `${label} first frame is not a valid hello`); return }
      const streamId = String(data[config.idField])
      const { nodeId, token } = data
      void config.accept(nodeId, token, streamId).then(
        (accepted) => {
          if (!accepted) { fail(ws, 'permission_denied', config.authFailureMessage); return }
          if (ws.readyState !== ws.OPEN) {
            config.reject(streamId, new HelmxError(config.closedErrorCode, `node ${nodeId} ${label} ${streamId} socket closed while authentication was in flight`, 502, { nodeId, [config.idField]: streamId }))
            ws.terminate()
            return
          }
          try {
            ws.send(JSON.stringify({ type: 'ok' }))
          } catch {
            if (config.rejectSendOkFailure) {
              config.reject(streamId, new HelmxError(config.closedErrorCode, `node ${nodeId} ${label} ${streamId} failed to send ok control frame`, 502, { nodeId, [config.idField]: streamId }))
            }
            ws.terminate()
            return
          }
          attachWsKeepalive(ws, {
            ...(keepaliveIntervalMs !== undefined ? { intervalMs: keepaliveIntervalMs } : {}),
            ...(keepaliveMaxMissedPongs !== undefined ? { maxMissedPongs: keepaliveMaxMissedPongs } : {}),
          })
          config.grant(streamId, streamHighWaterMark !== undefined ? createWebSocketStream(ws, { highWaterMark: streamHighWaterMark }) : createWebSocketStream(ws))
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

  return {
    close() {
      return (closing ??= (async () => {
        detachUpgradeRoute()
        for (const socket of wss.clients) socket.terminate()
        await new Promise<void>((resolve) => wss.close(() => resolve()))
      })())
    },
  }
}

export function attachNodePipeGateway(server: HttpServer, options: NodePipeGatewayOptions): NodePipeGateway {
  const { registry, path = '/ws/node-pipe', helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS, keepaliveIntervalMs, keepaliveMaxMissedPongs, log = (m: string) => console.error(`[helmx] node pipe gateway: ${m}`) } = options
  return attachNodeStreamGateway<NodePipeHello>(server, {
    label: 'pipe', path, helloMaxBytes: NODE_PIPE_HELLO_MAX_BYTES, helloTimeoutMs,
    streamHighWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES, keepaliveIntervalMs, keepaliveMaxMissedPongs, log,
    idField: 'pipeId',
    accept: (n, t, id) => registry.acceptPipe(n, t, id),
    grant: (id, d) => registry.grantPipe(id, d),
    reject: (id, e) => registry.rejectPipe(id, e),
    closedErrorCode: 'node_pipe_open_failed',
    rejectSendOkFailure: true,
    authFailureMessage: 'pipe rejected: invalid pipeId, superseded node epoch, or auth failure',
  })
}

export function attachNodeTunnelGateway(server: HttpServer, options: NodeTunnelGatewayOptions): NodeTunnelGateway {
  const { registry, path = '/ws/node-tunnel', helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS, keepaliveIntervalMs, keepaliveMaxMissedPongs, log = (m: string) => console.error(`[helmx] node tunnel gateway: ${m}`) } = options
  return attachNodeStreamGateway<NodeTunnelHello>(server, {
    label: 'tunnel', path, helloMaxBytes: TUNNEL_HELLO_MAX_BYTES, helloTimeoutMs,
    keepaliveIntervalMs, keepaliveMaxMissedPongs, log,
    idField: 'tunnelId',
    accept: (n, t, id) => registry.acceptTunnel(n, t, id),
    grant: (id, d) => registry.grantTunnel(id, d),
    reject: (id, e) => registry.rejectTunnel(id, e),
    closedErrorCode: 'node_tunnel_connect_failed',
    authFailureMessage: 'tunnel rejected: invalid tunnelId, superseded node, or auth failure',
  })
}
