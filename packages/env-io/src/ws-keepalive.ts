/**
 * Backpressure-safe RFC 6455 WebSocket `ping`/`pong` keepalive and dead-peer reaper (zero `ws` dep).
 */

export const DEFAULT_WS_KEEPALIVE_INTERVAL_MS = 20_000
export const DEFAULT_WS_KEEPALIVE_MAX_MISSED_PONGS = 3

type KeepaliveEvent = 'pong' | 'message' | 'close' | 'error'

export interface WsKeepaliveSocket {
  readonly readyState: number
  readonly OPEN: number
  readonly isPaused?: boolean
  readonly bufferedAmount?: number
  ping(data?: unknown, mask?: boolean, cb?: (err: Error) => void): void
  terminate(): void
  on(event: KeepaliveEvent, listener: () => void): unknown
  off?(event: KeepaliveEvent, listener: () => void): unknown
  removeListener?(event: KeepaliveEvent, listener: () => void): unknown
}

export interface WsKeepaliveOptions {
  readonly intervalMs?: number
  readonly maxMissedPongs?: number
  readonly onTimeout?: () => void
}

export interface WsKeepaliveHandle {
  stop(): void
}

const NOOP_HANDLE: WsKeepaliveHandle = { stop: () => undefined }

export function attachWsKeepalive(socket: WsKeepaliveSocket, options: WsKeepaliveOptions = {}): WsKeepaliveHandle {
  const intervalMs = options.intervalMs ?? DEFAULT_WS_KEEPALIVE_INTERVAL_MS
  if (!Number.isFinite(intervalMs) || intervalMs <= 0 || socket.readyState !== socket.OPEN) return NOOP_HANDLE
  const rawMax = options.maxMissedPongs ?? DEFAULT_WS_KEEPALIVE_MAX_MISSED_PONGS
  const maxMissedPongs = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 0

  let stopped = false
  let missedPongs = 0
  let timer: ReturnType<typeof setInterval> | undefined

  const detach = (event: KeepaliveEvent, listener: () => void): void => {
    if (typeof socket.off === 'function') socket.off(event, listener)
    else socket.removeListener?.(event, listener)
  }
  const onActivity = () => { missedPongs = 0 }
  const stop = () => {
    if (stopped) return
    stopped = true
    if (timer !== undefined) { clearInterval(timer); timer = undefined }
    for (const [ev, fn] of [['pong', onActivity], ['message', onActivity], ['close', stop], ['error', stop]] as const) {
      detach(ev, fn)
    }
  }

  socket.on('pong', onActivity)
  socket.on('message', onActivity)
  socket.on('close', stop)
  socket.on('error', stop)

  timer = setInterval(() => {
    if (stopped) return
    if (socket.readyState !== socket.OPEN) { stop(); return }
    const backpressured = (socket.bufferedAmount ?? 0) > 0
    if (socket.isPaused === true || backpressured) {
      missedPongs = 0
    } else {
      if (maxMissedPongs > 0 && missedPongs >= maxMissedPongs) {
        stop()
        try { options.onTimeout?.() } catch { /* isolate */ }
        try { socket.terminate() } catch { /* already closed */ }
        return
      }
      missedPongs += 1
    }
    if (backpressured) return
    try {
      socket.ping(undefined, undefined, (err) => { if (err != null) stop() })
    } catch {
      stop()
    }
  }, intervalMs)
  timer.unref?.()

  return { stop }
}
