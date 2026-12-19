/**
 * Shared `upgrade` routing and lifetime for the node WebSocket gateways.
 *
 * The gateways listen on one HTTP server's `upgrade` event and demux by pathname: a route only claims
 * requests for its own `path` and leaves every other path untouched so the sibling gateway (or any other
 * upgrade consumer) can claim it. Malformed request URLs destroy the socket instead of leaving it hanging.
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'

interface WsUpgradeRouteOptions {
  path: string
  maxPayload: number
  onConnection: (ws: WebSocket, url: URL) => void
  onClose?: () => Promise<void>
}

export function attachWsUpgradeRoute(server: HttpServer, options: WsUpgradeRouteOptions): { close(): Promise<void> } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: options.maxPayload })
  let closing: Promise<void> | undefined
  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    let url: URL
    try { url = new URL(request.url ?? '/', 'http://localhost') } catch { socket.destroy(); return }
    if (url.pathname !== options.path) return
    if (closing !== undefined) { socket.destroy(); return }
    wss.handleUpgrade(request, socket, head, (ws) => options.onConnection(ws, url))
  }
  server.on('upgrade', onUpgrade)
  return {
    close() {
      return (closing ??= (async () => {
        server.removeListener('upgrade', onUpgrade)
        for (const socket of wss.clients) socket.terminate()
        if (options.onClose) await options.onClose()
        await new Promise<void>((resolve) => wss.close(() => resolve()))
      })())
    },
  }
}
