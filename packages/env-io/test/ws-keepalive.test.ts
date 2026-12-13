/**
 * Unit tests for `@helmx/env-io` shared RFC 6455 WebSocket keepalive (`attachWsKeepalive`):
 * - Periodic `ping()` emission, `'pong'` / `'message'` liveness resets;
 * - Idle dead-peer reaping via `onTimeout` + `terminate()` after `maxMissedPongs` unanswered pings;
 * - Backpressure safety: `isPaused === true` and `bufferedAmount > 0` never falsely terminate healthy streams;
 * - Automatic listener/timer cleanup on `'close'`, `'error'`, manual `stop()`, and `intervalMs <= 0` opt-out.
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, test, vi } from 'vitest'
import { attachWsKeepalive, type WsKeepaliveSocket } from '../src/index.js'

class FakeWsSocket extends EventEmitter implements WsKeepaliveSocket {
  readonly OPEN = 1
  readyState = 1
  isPaused = false
  bufferedAmount = 0
  pings = 0
  terminated = 0

  ping(_data?: unknown, _mask?: boolean, cb?: (err: Error) => void): void {
    this.pings += 1
    void cb
  }

  terminate(): void {
    this.terminated += 1
    this.readyState = 3
    this.emit('close')
  }
}

describe('attachWsKeepalive', () => {
  test('emits periodic pings, resets missed count on pong/message, and terminates truly dead idle sockets', () => {
    vi.useFakeTimers()
    try {
      const ws = new FakeWsSocket()
      let timedOut = 0
      attachWsKeepalive(ws, {
        intervalMs: 100,
        maxMissedPongs: 2,
        onTimeout: () => {
          timedOut += 1
        },
      })

      // Tick 1 & 2 with pong/message activity keep the socket healthy indefinitely.
      vi.advanceTimersByTime(100)
      assert.equal(ws.pings, 1)
      ws.emit('pong')
      vi.advanceTimersByTime(100)
      assert.equal(ws.pings, 2)
      ws.emit('message')
      vi.advanceTimersByTime(100)
      assert.equal(ws.pings, 3)
      assert.equal(ws.terminated, 0)

      // Now peer stops responding: missedPongs reaches 1 (tick 3 already sent ping), 2 (tick 4), then tick 5 terminates.
      vi.advanceTimersByTime(100)
      assert.equal(ws.pings, 4)
      assert.equal(ws.terminated, 0)
      vi.advanceTimersByTime(100)
      assert.equal(ws.terminated, 1)
      assert.equal(timedOut, 1)
      assert.equal(ws.listenerCount('pong'), 0)
      assert.equal(ws.listenerCount('message'), 0)
      assert.equal(ws.listenerCount('close'), 0)
      assert.equal(ws.listenerCount('error'), 0)
    } finally {
      vi.useRealTimers()
    }
  })

  test('backpressure safety: local isPaused still sends proxy-refreshing pings without false termination, and outbound bufferedAmount suspends misses', () => {
    vi.useFakeTimers()
    try {
      const ws = new FakeWsSocket()
      ws.isPaused = true
      const handle = attachWsKeepalive(ws, { intervalMs: 100, maxMissedPongs: 2 })

      // 5 intervals while locally paused (`createWebSocketStream` backpressure): pings still go out to refresh proxies,
      // but missedPongs is never incremented because inbound pongs wait in the paused TCP receive buffer.
      vi.advanceTimersByTime(500)
      assert.equal(ws.pings, 5)
      assert.equal(ws.terminated, 0)

      // Outbound backpressure (`bufferedAmount > 0`): skip queuing extra pings and never falsely terminate.
      ws.isPaused = false
      ws.bufferedAmount = 65_536
      vi.advanceTimersByTime(500)
      assert.equal(ws.pings, 5)
      assert.equal(ws.terminated, 0)

      handle.stop()
      assert.equal(ws.listenerCount('pong'), 0)
    } finally {
      vi.useRealTimers()
    }
  })

  test('disables cleanly when intervalMs <= 0 or socket not OPEN, and cleans up on close/error', () => {
    vi.useFakeTimers()
    try {
      const disabledWs = new FakeWsSocket()
      attachWsKeepalive(disabledWs, { intervalMs: 0 })
      vi.advanceTimersByTime(500)
      assert.equal(disabledWs.pings, 0)
      assert.equal(disabledWs.listenerCount('pong'), 0)

      const closedWs = new FakeWsSocket()
      closedWs.readyState = 3
      attachWsKeepalive(closedWs, { intervalMs: 50 })
      assert.equal(closedWs.listenerCount('pong'), 0)

      const errWs = new FakeWsSocket()
      errWs.on('error', () => undefined)
      attachWsKeepalive(errWs, { intervalMs: 100 })
      errWs.emit('error', new Error('boom'))
      vi.advanceTimersByTime(500)
      assert.equal(errWs.pings, 0)
      assert.equal(errWs.listenerCount('pong'), 0)
    } finally {
      vi.useRealTimers()
    }
  })
})
