import { act } from 'react'
import { onTestFinished, vi } from 'vitest'

// Leave setImmediate real so React can drain act() while the browser clock is paused.
export function startTerminalClock() {
  vi.useFakeTimers({ toFake: [
    'Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame',
  ] })
  onTestFinished(() => { vi.useRealTimers() })
  return async (ms: number, event?: () => void) => {
    await act(async () => {
      event?.()
      await vi.advanceTimersByTimeAsync(ms)
    })
  }
}
