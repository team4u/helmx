/**
 * Shared RFC 6455 WebSocket protocol-level `ping`/`pong` keepalive and dead-peer reaper.
 *
 * Uses a minimal structural socket interface (zero `ws` runtime dependency in `@helmx/env-io`) so
 * every Node-side WS gateway and client (`@helmx/envfabric`, `@helmx/hub-http`, `@helmx/node`)
 * shares one backpressure-safe implementation:
 * - Sends native `ws.ping()` every `intervalMs` (default 20s, safely below Nginx/ALB 60s and
 *   OpenResty/Cloudflare 100s idle timeouts) without polluting binary or text payload streams;
 * - Resets the missed-pong counter on any inbound `'pong'` or `'message'` activity;
 * - Backpressure-safe: when `isPaused === true` (e.g. `createWebSocketStream` paused the underlying
 *   TCP socket) or `bufferedAmount > 0` (remote peer paused reading), suspends missed-pong counting
 *   so healthy backpressured streams are never falsely terminated;
 * - Reaps truly dead/blackholed idle sockets via `terminate()` after `maxMissedPongs` unanswered
 *   pings (default 3 = 60s), and always `.unref()`s its timer and detaches listeners on close/error.
 */

export const DEFAULT_WS_KEEPALIVE_INTERVAL_MS = 20_000
export const DEFAULT_WS_KEEPALIVE_MAX_MISSED_PONGS = 3

/** Structural subset of `ws.WebSocket` needed for RFC 6455 keepalive (zero `ws` dependency). */
export interface WsKeepaliveSocket {
  readonly readyState: number
  readonly OPEN: number
  readonly isPaused?: boolean
  readonly bufferedAmount?: number
  ping(data?: unknown, mask?: boolean, cb?: (err: Error) => void): void
  terminate(): void
  on(event: 'pong', listener: () => void): unknown
  on(event: 'message', listener: () => void): unknown
  on(event: 'close', listener: () => void): unknown
  on(event: 'error', listener: () => void): unknown
  off?(event: 'pong', listener: () => void): unknown
  off?(event: 'message', listener: () => void): unknown
  off?(event: 'close', listener: () => void): unknown
  off?(event: 'error', listener: () => void): unknown
  removeListener?(event: 'pong', listener: () => void): unknown
  removeListener?(event: 'message', listener: () => void): unknown
  removeListener?(event: 'close', listener: () => void): unknown
  removeListener?(event: 'error', listener: () => void): unknown
}

export interface WsKeepaliveOptions {
  /** Interval between protocol pings in ms (defaults to 20_000; <= 0 disables keepalive). */
  readonly intervalMs?: number
  /** Consecutive unanswered pings before calling `terminate()` (defaults to 3; <= 0 disables termination). */
  readonly maxMissedPongs?: number
  /** Optional diagnostic callback invoked right before `terminate()` on keepalive timeout. */
  readonly onTimeout?: () => void
}

export interface WsKeepaliveHandle {
  /** Idempotently stop the keepalive timer and detach all socket listeners. */
  stop(): void
}

const NOOP_HANDLE: WsKeepaliveHandle = {
  stop: () => undefined,
}

function detach(
  socket: WsKeepaliveSocket,
  event: 'pong' | 'message' | 'close' | 'error',
  listener: () => void,
): void {
  if (typeof socket.off === 'function') {
    socket.off(event as never, listener)
  } else if (typeof socket.removeListener === 'function') {
    socket.removeListener(event as never, listener)
  }
}

/**
 * Attach RFC 6455 `ping`/`pong` keepalive to an already-open, authenticated WebSocket.
 * Call strictly AFTER first-frame authentication succeeds so unauthenticated sockets never stay alive.
 */
export function attachWsKeepalive(
  socket: WsKeepaliveSocket,
  options: WsKeepaliveOptions = {},
): WsKeepaliveHandle {
  const intervalMs = options.intervalMs ?? DEFAULT_WS_KEEPALIVE_INTERVAL_MS
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return NOOP_HANDLE
  }
  if (socket.readyState !== socket.OPEN) {
    return NOOP_HANDLE
  }

  const rawMaxMissed = options.maxMissedPongs ?? DEFAULT_WS_KEEPALIVE_MAX_MISSED_PONGS
  const maxMissedPongs = Number.isFinite(rawMaxMissed) && rawMaxMissed > 0 ? Math.floor(rawMaxMissed) : 0

  let stopped = false
  let missedPongs = 0
  let timer: ReturnType<typeof setInterval> | undefined

  const stop = (): void => {
    if (stopped) return
    stopped = true
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
    detach(socket, 'pong', onActivity)
    detach(socket, 'message', onActivity)
    detach(socket, 'close', stop)
    detach(socket, 'error', stop)
  }

  const onActivity = (): void => {
    missedPongs = 0
  }

  socket.on('pong', onActivity)
  socket.on('message', onActivity)
  socket.on('close', stop)
  socket.on('error', stop)

  timer = setInterval(() => {
    if (stopped) return
    if (socket.readyState !== socket.OPEN) {
      stop()
      return
    }
    const locallyPaused = socket.isPaused === true
    const outboundBackpressured = (socket.bufferedAmount ?? 0) > 0
    if (locallyPaused || outboundBackpressured) {
      missedPongs = 0
    } else {
      if (maxMissedPongs > 0 && missedPongs >= maxMissedPongs) {
        stop()
        try {
          options.onTimeout?.()
        } catch {
          // Isolate diagnostic callback errors from socket teardown.
        }
        try {
          socket.terminate()
        } catch {
          // Socket already closing/closed.
        }
        return
      }
      missedPongs += 1
    }

    if (outboundBackpressured) return

    try {
      socket.ping(undefined, undefined, (err) => {
        if (err !== undefined && err !== null) stop()
      })
    } catch {
      stop()
    }
  }, intervalMs)
  timer.unref?.()

  return { stop }
}
