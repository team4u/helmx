/** Pure time-observability human formatting helpers for CLI output. */
import { resolveConversationTiming, type ConversationTimingInput, type ConversationTimingSnapshot } from '@helmx/protocol'

export { resolveConversationTiming, type ConversationTimingInput, type ConversationTimingSnapshot }

const isNonNegativeFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

export function formatDurationMs(ms: number | undefined): string {
  if (!isNonNegativeFinite(ms)) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`
  const s = Math.round(ms / 1000)
  return s < 3600 ? `${Math.floor(s / 60)}m${s % 60}s` : `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`
}

export function formatStopwatchMs(ms: number | undefined): string {
  if (!isNonNegativeFinite(ms)) return ''
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const pad2 = (n: number): string => String(n).padStart(2, '0')
  return s < 3600 ? `${Math.floor(s / 60)}m${pad2(s % 60)}s` : `${Math.floor(s / 3600)}h${pad2(Math.floor((s % 3600) / 60))}m`
}

export function formatConversationTiming(conv: ConversationTimingInput, nowMs?: number): string {
  const t = resolveConversationTiming(conv, nowMs)
  if (t.waitingMs !== undefined) {
    const wait = `waiting ${formatStopwatchMs(t.waitingMs)}`
    if (t.settledRunMs > 0 && t.totalRunMs !== undefined) {
      return `${wait} (total ${t.currentRunMs !== undefined ? formatStopwatchMs(t.totalRunMs) : formatDurationMs(t.totalRunMs)})`
    }
    return wait
  }
  if (t.currentRunMs !== undefined) {
    const run = `running ${formatStopwatchMs(t.currentRunMs)}`
    return t.settledRunMs > 0 && t.totalRunMs !== undefined ? `${run} (total ${formatStopwatchMs(t.totalRunMs)})` : run
  }
  return t.totalRunMs !== undefined ? `total ${formatDurationMs(t.totalRunMs)}` : ''
}

const RAW_TIMING_KEYS = new Set(['runDurationMs', 'runStartedAt', 'pendingAskSince'])

export function projectConversationForHuman(record: Record<string, unknown>, nowMs: number): Record<string, unknown> {
  const timing = formatConversationTiming(record as ConversationTimingInput, nowMs)
  const out: Record<string, unknown> = {}
  let inserted = false
  for (const [k, v] of Object.entries(record)) {
    if (RAW_TIMING_KEYS.has(k)) continue
    out[k] = v
    if (k === 'status' && timing !== '') {
      out.timing = timing
      inserted = true
    }
  }
  if (!inserted && timing !== '') out.timing = timing
  return out
}

export function formatAskWaiting(ask: { status?: string; createdAt?: number }, nowMs?: number): string {
  if (ask.status !== 'pending' || typeof ask.createdAt !== 'number' || !Number.isFinite(ask.createdAt) || ask.createdAt <= 0 || !isNonNegativeFinite(nowMs)) {
    return ''
  }
  return formatStopwatchMs(Math.max(0, nowMs - ask.createdAt))
}
