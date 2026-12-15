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
  ping(_data?: unknown, _mask?: boolean, cb?: (err: Error) => void): void { this.pings += 1; void cb }
  terminate(): void { this.terminated += 1; this.readyState = 3; this.emit('close') }
}

function withFakeTimers(fn: () => void) {
  vi.useFakeTimers()
  try { fn() } finally { vi.useRealTimers() }
}

function assertCleanListeners(ws: FakeWsSocket) {
  for (const ev of ['pong', 'message', 'close', 'error'] as const) assert.equal(ws.listenerCount(ev), 0)
}

describe('attachWsKeepalive', () => {
  test('emits periodic pings, resets missed count on pong/message, and terminates truly dead idle sockets', () => {
    withFakeTimers(() => {
      const ws = new FakeWsSocket()
      let timedOut = 0
      attachWsKeepalive(ws, { intervalMs: 100, maxMissedPongs: 2, onTimeout: () => { timedOut += 1 } })

      vi.advanceTimersByTime(100)
      assert.equal(ws.pings, 1)
      ws.emit('pong')
      vi.advanceTimersByTime(100)
      assert.equal(ws.pings, 2)
      ws.emit('message')
      vi.advanceTimersByTime(100)
      assert.deepEqual([ws.pings, ws.terminated], [3, 0])

      vi.advanceTimersByTime(100)
      assert.deepEqual([ws.pings, ws.terminated], [4, 0])
      vi.advanceTimersByTime(100)
      assert.deepEqual([ws.terminated, timedOut], [1, 1])
      assertCleanListeners(ws)
    })
  })

  test('backpressure safety: local isPaused still sends proxy-refreshing pings without false termination, and outbound bufferedAmount suspends misses', () => {
    withFakeTimers(() => {
      const ws = new FakeWsSocket()
      ws.isPaused = true
      const handle = attachWsKeepalive(ws, { intervalMs: 100, maxMissedPongs: 2 })

      vi.advanceTimersByTime(500)
      assert.deepEqual([ws.pings, ws.terminated], [5, 0])

      ws.isPaused = false
      ws.bufferedAmount = 65_536
      vi.advanceTimersByTime(500)
      assert.deepEqual([ws.pings, ws.terminated], [5, 0])

      handle.stop()
      assert.equal(ws.listenerCount('pong'), 0)
    })
  })

  test('disables cleanly when intervalMs <= 0 or socket not OPEN, and cleans up on close/error', () => {
    withFakeTimers(() => {
      const disabledWs = new FakeWsSocket()
      attachWsKeepalive(disabledWs, { intervalMs: 0 })
      vi.advanceTimersByTime(500)
      assert.deepEqual([disabledWs.pings, disabledWs.listenerCount('pong')], [0, 0])

      const closedWs = new FakeWsSocket()
      closedWs.readyState = 3
      attachWsKeepalive(closedWs, { intervalMs: 50 })
      assert.equal(closedWs.listenerCount('pong'), 0)

      const errWs = new FakeWsSocket()
      errWs.on('error', () => undefined)
      attachWsKeepalive(errWs, { intervalMs: 100 })
      errWs.emit('error', new Error('boom'))
      vi.advanceTimersByTime(500)
      assert.deepEqual([errWs.pings, errWs.listenerCount('pong')], [0, 0])
    })
  })
})
