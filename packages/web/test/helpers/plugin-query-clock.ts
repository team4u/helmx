import { act } from 'react'
import { onTestFinished, vi } from 'vitest'
import { actType } from './dom-harness.js'

// Each dependent query schedules its debounce in a separate React commit.
export function startQueryClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  return flushQuery
}

async function flushQuery() {
  await act(async () => { await vi.advanceTimersByTimeAsync(200) })
}

export async function typePluginSearch(input: HTMLInputElement, text: string) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await actType(input, text)
    await flushQuery()
  } finally { vi.useRealTimers() }
}
