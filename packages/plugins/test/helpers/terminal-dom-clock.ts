import { act } from 'react'
import { vi } from 'vitest'

// Leave setImmediate real so React can drain act() while the browser clock is paused.
export function startTerminalClock() {
  vi.useFakeTimers({ toFake: [
    'Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame',
  ] })
  return async (ms: number, event?: () => void) => {
    await act(async () => {
      event?.()
      await vi.advanceTimersByTimeAsync(ms)
    })
  }
}

// Run after unmount, before the global afterEach discards the fake clock. Nested zero-delay
// timeouts run at +1 ms each. Cover Radix's three turns without jumping to the next business timer.
export async function drainTerminalClock() {
  if (!vi.isFakeTimers()) return
  try {
    for (const ms of [0, 1, 1]) {
      if (vi.getTimerCount() === 0) break
      await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    }
  } finally { vi.useRealTimers() }
}
