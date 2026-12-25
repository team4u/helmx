const SAMPLE_WINDOW = 32

export interface ServerClock {
  observeServerEpoch(epochMs: number): void
  offsetMs(): number
  now(): number
  reset(): void
}

export function createServerClock(nowMs: () => number = Date.now): ServerClock {
  const samples: number[] = []
  return {
    observeServerEpoch(epochMs: number): void {
      if (!Number.isFinite(epochMs) || epochMs <= 0) return
      samples.push(nowMs() - epochMs)
      if (samples.length > SAMPLE_WINDOW) samples.splice(0, samples.length - SAMPLE_WINDOW)
    },
    offsetMs(): number {
      return samples.length > 0 ? Math.min(...samples) : 0
    },
    now(): number {
      return nowMs() - this.offsetMs()
    },
    reset(): void {
      samples.length = 0
    },
  }
}

const serverClock = createServerClock(() => Date.now())
export const observeServerEpoch = (epochMs: number): void => serverClock.observeServerEpoch(epochMs)
export const serverNow = (): number => serverClock.now()
export const resetServerClock = (): void => serverClock.reset()
