import { omitUndefined } from '@helmx/protocol/browser'
import type { ToolTrace } from './timeline-model.js'
import { readPositiveTs } from './timeline-entries.js'

export function unionDurationMs(intervals: ReadonlyArray<readonly [number, number]>): number | undefined {
  const valid = intervals.filter(([s, e]) => typeof s === 'number' && typeof e === 'number' && Number.isFinite(s) && Number.isFinite(e) && e > s)
  if (valid.length === 0) return undefined
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let total = 0
  let [curS, curE] = valid[0]!
  for (let i = 1; i < valid.length; i++) {
    const [ns, ne] = valid[i]!
    if (ns <= curE) curE = Math.max(curE, ne)
    else { total += curE - curS; curS = ns; curE = ne }
  }
  total += curE - curS
  return total > 0 ? total : undefined
}

/** A single missing time anchor makes the whole union unreliable. Keep cumulative time separately. */
export class ToolTiming {
  total?: number
  private intervals: Array<readonly [number, number]> | undefined = []

  record(duration?: number, end?: number, start?: number) {
    if (duration === undefined || !Number.isFinite(duration) || duration < 0) return
    this.total = (this.total ?? 0) + duration
    if (!duration || !this.intervals) return
    if (end !== undefined && Number.isFinite(end) && end > 0) this.intervals.push([end - duration, end])
    else if (start !== undefined) this.intervals.push([start, start + duration])
    else this.intervals = undefined
  }

  get wall() { return this.intervals && unionDurationMs(this.intervals) }
}

export class TurnTiming {
  private readonly tools = new ToolTiming()
  private startedAt?: number
  private settledAt?: number
  private modelDurationMs?: number
  private retryDurationMs?: number

  advance(timestamp?: number) {
    const time = readPositiveTs(timestamp)
    if (time !== undefined) this.settledAt = Math.max(this.settledAt ?? time, time)
  }

  message(timestamp?: number, duration?: number, failed = false) {
    if (timestamp !== undefined) {
      this.startedAt = Math.min(this.startedAt ?? timestamp, timestamp)
      this.advance(timestamp + (duration ?? 0))
    }
    if (!failed && duration !== undefined) this.modelDurationMs = (this.modelDurationMs ?? 0) + duration
  }

  tool(tool: ToolTrace | undefined, source: 'result' | 'external') {
    if (!tool) return
    const { durationMs, startedAt, endedAt } = tool
    // Native start times can be estimates. Only receipts and external clocks anchor the union.
    this.tools.record(durationMs, endedAt, source === 'external' ? startedAt : undefined)
    this.advance(endedAt)
    if (startedAt !== undefined && durationMs !== undefined && (source === 'result' || endedAt === undefined)) this.advance(startedAt + durationMs)
  }

  retry(duration?: number) {
    if (duration) this.retryDurationMs = (this.retryDurationMs ?? 0) + duration
  }

  snapshot() {
    return { startedAt: this.startedAt, settledAt: this.settledAt, modelDurationMs: this.modelDurationMs,
      retryDurationMs: this.retryDurationMs, toolDurationMs: this.tools.total, toolWallDurationMs: this.tools.wall }
  }
}

export function turnDurations(timing: ReturnType<TurnTiming['snapshot']>, pendingMs: number | undefined, retrying: boolean) {
  const { startedAt, settledAt, toolDurationMs, toolWallDurationMs } = timing
  const modelDurationMs = !retrying && pendingMs !== undefined ? (timing.modelDurationMs ?? 0) + pendingMs : timing.modelDurationMs
  const retryDurationMs = retrying && pendingMs ? (timing.retryDurationMs ?? 0) + pendingMs : timing.retryDurationMs
  const tools = toolWallDurationMs ?? toolDurationMs
  const durationMs = startedAt !== undefined && settledAt !== undefined && settledAt > startedAt ? settledAt - startedAt
    : modelDurationMs !== undefined || retryDurationMs !== undefined || tools !== undefined
      ? (modelDurationMs ?? 0) + (retryDurationMs ?? 0) + (tools ?? 0) : undefined
  return omitUndefined({ startedAt, settledAt, durationMs, modelDurationMs, retryDurationMs, toolDurationMs, toolWallDurationMs })
}
