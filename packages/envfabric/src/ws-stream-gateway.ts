/**
 * Shared reverse-WS first-frame JSON-auth -> raw Duplex stream gateway used by both
 * `/ws/node-pipe` and `/ws/node-tunnel`.
 */
import type { Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, createWebSocketStream, type WebSocket } from 'ws'
import { attachWsKeepalive, decodeWsRawData } from '@helmx/env-io'
import { HelmxError } from '@helmx/protocol'
import { attachWsUpgradeRoute } from './ws-upgrade-route.js'

export interface NodeStreamGatewayHandle {
  close(): Promise<void>
}

export interface NodeStreamGatewayConfig<THello extends { nodeId: string; token: string }> {
  readonly label: 'pipe' | 'tunnel'
  readonly path: string
  readonly helloMaxBytes: number
  readonly helloTimeoutMs: number
  readonly streamHighWaterMark?: number
  readonly keepaliveIntervalMs?: number
  readonly keepaliveMaxMissedPongs?: number
  readonly log: (message: string) => void
  readonly idField: keyof THello & string
  readonly isHello: (data: unknown) => data is THello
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
    if (msg.includes('exceeds')) {
      return { ok: false, message: `${label} first frame exceeds ${maxBytes}-byte limit` }
    }
    return { ok: false, message: `${label} first frame has unsupported payload shape` }
  }
}

export function attachNodeStreamGateway<THello extends { nodeId: string; token: string }>(
  server: HttpServer,
  config: NodeStreamGatewayConfig<THello>,
): NodeStreamGatewayHandle {
  const {
    label,
    path,
    helloMaxBytes,
    helloTimeoutMs,
    streamHighWaterMark,
    keepaliveIntervalMs,
    keepaliveMaxMissedPongs,
    log,
  } = config
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  let closing: Promise<void> | undefined
  const detachUpgradeRoute = attachWsUpgradeRoute(server, {
    wss,
    path,
    isClosing: () => closing !== undefined,
    onConnection: (ws) => handleConnection(ws),
  })

  function fail(ws: WebSocket, code: string, message: string): void {
    try {
      ws.send(JSON.stringify({ type: 'error', code, message }))
    } catch {
      // Send failure cleaned up on close.
    }
    ws.close(4004, `${label} rejected`)
  }

  function handleConnection(ws: WebSocket): void {
    const helloTimer = setTimeout(() => ws.close(4001, `${label} hello timeout`), helloTimeoutMs)
    helloTimer.unref()
    const onFirstFrame = (raw: unknown): void => {
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
      const normalized = normalizeHelloFrame(raw, label, helloMaxBytes)
      if (!normalized.ok) {
        fail(ws, 'invalid', normalized.message)
        return
      }
      let data: unknown
      try {
        data = JSON.parse(normalized.text)
      } catch {
        fail(ws, 'invalid', `${label} first frame is not valid JSON`)
        return
      }
      if (!config.isHello(data)) {
        fail(ws, 'invalid', `${label} first frame is not a valid hello`)
        return
      }
      const streamId = String(data[config.idField])
      const { nodeId, token } = data
      void config
        .accept(nodeId, token, streamId)
        .then((accepted) => {
          if (!accepted) {
            fail(ws, 'permission_denied', config.authFailureMessage)
            return
          }
          if (ws.readyState !== ws.OPEN) {
            config.reject(
              streamId,
              new HelmxError(
                config.closedErrorCode,
                `node ${nodeId} ${label} ${streamId} socket closed while authentication was in flight`,
                502,
                { nodeId, [config.idField]: streamId },
              ),
            )
            ws.terminate()
            return
          }
          try {
            ws.send(JSON.stringify({ type: 'ok' }))
          } catch {
            if (config.rejectSendOkFailure) {
              config.reject(
                streamId,
                new HelmxError(
                  config.closedErrorCode,
                  `node ${nodeId} ${label} ${streamId} failed to send ok control frame`,
                  502,
                  { nodeId, [config.idField]: streamId },
                ),
              )
            }
            ws.terminate()
            return
          }
          attachWsKeepalive(ws, {
            ...(keepaliveIntervalMs !== undefined ? { intervalMs: keepaliveIntervalMs } : {}),
            ...(keepaliveMaxMissedPongs !== undefined ? { maxMissedPongs: keepaliveMaxMissedPongs } : {}),
          })
          const stream =
            streamHighWaterMark !== undefined
              ? createWebSocketStream(ws, { highWaterMark: streamHighWaterMark })
              : createWebSocketStream(ws)
          config.grant(streamId, stream)
        })
        .catch((error: unknown) => {
          log(`${label} handoff failed: ${error instanceof Error ? error.message : String(error)}`)
          fail(ws, 'unknown', `${label} handoff failed`)
        })
    }
    ws.on('message', onFirstFrame)
    ws.once('close', () => {
      clearTimeout(helloTimer)
      ws.removeListener('message', onFirstFrame)
    })
    ws.once('error', (error) => {
      log(`${label} connection error: ${error instanceof Error ? error.message : String(error)}`)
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
