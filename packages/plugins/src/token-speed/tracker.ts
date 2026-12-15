/**
 * Pure raw-stream token decoding speed tracker (no IO, injectable clock).
 * Segments key by `(taskId, attempt)`; completed segments fold into totals immediately while
 * failed/aborted/deferred attempts are discarded; mid-stream joins omit TTFT and settled rate.
 */
import type { ConversationStreamEvent } from '@helmx/protocol'
import {
  MIN_BUFFERED_REQUEST_MS, MIN_BUFFERED_TOKENS, MIN_SETTLED_DECODE_MS,
  type TokenSpeedBasis, type TokenSpeedSource, type TokenSpeedStatus,
} from './contracts.js'

interface Segment {
  id: number; taskId: number; attempt: number; chars: number; cjkChars: number
  providerOutput: number; tokens: number; usedEstimate: boolean; usedProvider: boolean
  requestStartedAt?: number; firstActivityAt?: number; lastActivityAt?: number
  hasTokenDelta: boolean; midStream: boolean; rateExcluded: boolean
}

const COMPACT_AT = 5000
const MAX_TRACKED = 256
const emptyTotals = () => ({
  tokens: 0, decodeMs: 0, rateTokens: 0, rateDecodeMs: 0,
  bufferedTokens: 0, bufferedRequestMs: 0, provider: false, estimate: false, count: 0,
})
const spanOf = (s: Segment): number =>
  s.firstActivityAt === undefined || s.lastActivityAt === undefined ? 0 : Math.max(0, s.lastActivityAt - s.firstActivityAt)

/** CJK-aware lightweight output token estimate (CJK/fullwidth ~0.7 tok/char, non-CJK ~0.25 tok/char). */
export const estimateTokensOf = (chars: number, cjkChars = 0): number => {
  if (chars <= 0) return 0
  const cjk = Math.min(Math.max(0, cjkChars), chars)
  return Math.max(1, Math.ceil(cjk * 0.7 + (chars - cjk) * 0.25))
}

export class SlidingWindow {
  private readonly events: Array<{ time: number; tokens: number; segment: number }> = []
  private start = 0
  constructor(private windowMs: number, private readonly minSpanMs: number) {}

  setWindowMs(windowMs: number): void { if (windowMs > this.windowMs) this.start = 0; this.windowMs = windowMs }
  reset(): void { this.events.length = 0; this.start = 0 }

  private push(time: number, tokens: number, segment: number): void {
    this.events.push({ time, tokens, segment })
    if (this.start >= COMPACT_AT) { this.events.splice(0, this.start); this.start = 0 }
  }

  /** Record a 0-token segment activity anchor (e.g. silent reasoning start) without inflating token sums. */
  markAnchor(time: number, segment: number): void {
    if (this.events[this.events.length - 1]?.segment !== segment) this.push(time, 0, segment)
  }

  record(time: number, tokens: number, segment: number): void { if (tokens > 0) this.push(time, tokens, segment) }

  getTps(now: number): number {
    const cutoff = now - this.windowMs
    while (this.start < this.events.length && this.events[this.start]!.time < cutoff) this.start += 1
    if (this.start >= this.events.length) return 0
    let tokens = 0
    for (let i = this.start; i < this.events.length; i += 1) tokens += this.events[i]!.tokens
    if (tokens <= 0) return 0
    const first = this.events[this.start]!
    const last = this.events[this.events.length - 1]!
    const prev = this.start > 0 ? this.events[this.start - 1] : undefined
    const spanStart = first.time === last.time && first.segment === last.segment && prev?.segment === first.segment ? prev.time : first.time
    return (1000 * tokens) / Math.max(now - spanStart, this.minSpanMs)
  }
}

export class ConversationTokenSpeedTracker {
  private segmentSeq = 0
  private active?: Segment
  private readonly pending = new Map<number, Segment>()
  private readonly completedAttempts = new Map<number, number>()
  private highestTaskId = 0
  private readonly totals = emptyTotals()
  private readonly window: SlidingWindow
  private windowMs: number
  private lastLiveTps?: number
  private lastLiveBasis?: TokenSpeedBasis
  private firstContentAt?: number
  private ttftMs?: number
  private phase: 'decoding' | 'tools' = 'decoding'

  constructor(options: { windowMs: number; minSpanMs: number }) {
    this.windowMs = options.windowMs
    this.window = new SlidingWindow(options.windowMs, options.minSpanMs)
  }

  setWindowMs(windowMs: number): void {
    if (this.windowMs === windowMs) return
    this.windowMs = windowMs
    this.window.setWindowMs(windowMs)
  }

  observeStream(event: ConversationStreamEvent): void {
    if (event.taskId < this.highestTaskId || event.attempt <= (this.completedAttempts.get(event.taskId) ?? 0)) return
    const held = this.pending.get(event.taskId)
    if (held && event.attempt < held.attempt) return
    this.highestTaskId = Math.max(this.highestTaskId, event.taskId)

    if (event.kind === 'request_start') {
      this.phase = 'decoding'
      if (held?.attempt === event.attempt) return
      if (this.active && (this.active.taskId !== event.taskId || this.active.attempt !== event.attempt || this.active === held)) this.active = undefined
      this.startSegment(event.taskId, event.attempt, { requestStartedAt: event.at, midStream: false, providerOutput: 0 })
      return
    }

    const seg = held?.attempt === event.attempt
      ? held
      : (this.active = undefined, this.startSegment(event.taskId, event.attempt, {
          midStream: true, providerOutput: event.kind !== 'response_end' ? (event.usageOutput ?? 0) : 0,
        }))
    if (event.kind === 'response_end') { this.finishSegment(seg, event); return }

    this.phase = 'decoding'
    this.active = seg
    this.captureFirstContent(seg, event.at)
    seg.firstActivityAt ??= event.at
    seg.lastActivityAt = Math.max(seg.lastActivityAt ?? event.at, event.at)
    this.window.markAnchor(seg.firstActivityAt, seg.id)

    const hasChars = event.kind === 'delta' || event.kind === 'block_start'
    this.applyChunkTokens(seg, hasChars ? (event.chars ?? 0) : 0, hasChars ? (event.cjkChars ?? 0) : 0, event.usageOutput, event.at)
  }

  liveStatus(now: number): TokenSpeedStatus | undefined {
    const base = this.buildStatus(this.phase, now)
    if (!base) return undefined
    if (this.phase === 'decoding' && this.active?.hasTokenDelta) {
      const tps = this.window.getTps(now)
      if (tps > 0) { this.lastLiveTps = tps; this.lastLiveBasis = 'decode'; return { ...base, tps, basis: 'decode' } }
    }
    if (this.lastLiveTps !== undefined && this.lastLiveTps > 0) {
      return this.lastLiveBasis === 'end_to_end'
        ? { ...base, decodeMs: this.totals.bufferedRequestMs, tps: this.lastLiveTps, basis: 'end_to_end' }
        : { ...base, tps: this.lastLiveTps, basis: 'decode' }
    }
    return base
  }

  settle(now: number): TokenSpeedStatus | undefined {
    this.active = undefined
    const base = this.buildStatus('settled', now)
    if (!base) return undefined
    let { rateTokens, rateDecodeMs } = this.totals
    for (const s of this.pending.values()) {
      const span = spanOf(s)
      if (!s.rateExcluded && span >= MIN_SETTLED_DECODE_MS && s.tokens > 0) { rateTokens += s.tokens; rateDecodeMs += span }
    }
    const rate = this.computeRate(rateTokens, rateDecodeMs)
    return rate ? { ...base, decodeMs: rate.decodeMs, tps: rate.tps, basis: rate.basis } : base
  }

  resetChain(): void {
    this.active = this.lastLiveTps = this.lastLiveBasis = this.firstContentAt = this.ttftMs = undefined
    this.pending.clear()
    this.completedAttempts.clear()
    this.highestTaskId = this.segmentSeq = 0
    Object.assign(this.totals, emptyTotals())
    this.window.reset()
    this.phase = 'decoding'
  }

  private computeRate(rateTokens: number, rateDecodeMs: number): { tps: number; basis: TokenSpeedBasis; decodeMs: number } | undefined {
    if (rateTokens > 0 && rateDecodeMs > 0) {
      const tps = (rateTokens / rateDecodeMs) * 1000
      if (Number.isFinite(tps) && tps > 0) return { tps, basis: 'decode', decodeMs: rateDecodeMs }
    }
    if (this.totals.bufferedTokens >= MIN_BUFFERED_TOKENS && this.totals.bufferedRequestMs >= MIN_BUFFERED_REQUEST_MS) {
      const tps = (this.totals.bufferedTokens / this.totals.bufferedRequestMs) * 1000
      if (Number.isFinite(tps) && tps > 0) return { tps, basis: 'end_to_end', decodeMs: this.totals.bufferedRequestMs }
    }
    return undefined
  }

  private startSegment(taskId: number, attempt: number, init: { requestStartedAt?: number; midStream: boolean; providerOutput: number }): Segment {
    const seg: Segment = {
      id: ++this.segmentSeq, taskId, attempt, chars: 0, cjkChars: 0,
      providerOutput: init.providerOutput, tokens: 0, usedEstimate: false, usedProvider: false,
      ...(init.requestStartedAt !== undefined ? { requestStartedAt: init.requestStartedAt } : {}),
      hasTokenDelta: false, midStream: init.midStream, rateExcluded: false,
    }
    this.window.reset()
    this.pending.set(taskId, seg)
    this.active = seg
    return seg
  }

  private applyChunkTokens(seg: Segment, deltaChars: number, deltaCjk: number, usageOutput: number | undefined, at: number): void {
    const prevChars = seg.chars, prevCjk = seg.cjkChars, prevTokens = seg.tokens
    const addChars = Math.max(0, deltaChars)
    seg.chars = prevChars + addChars
    seg.cjkChars = prevCjk + Math.min(Math.max(0, deltaCjk), addChars)

    let deltaTokens = 0
    if (usageOutput !== undefined && usageOutput > seg.providerOutput) {
      deltaTokens = seg.midStream ? usageOutput - seg.providerOutput : Math.max(0, usageOutput - prevTokens)
      seg.tokens = seg.midStream ? prevTokens + deltaTokens : usageOutput
      seg.providerOutput = usageOutput
      seg.usedProvider = true
    } else if (seg.chars > prevChars) {
      const estTotal = estimateTokensOf(seg.chars, seg.cjkChars)
      const target = seg.midStream
        ? prevTokens + Math.max(0, estTotal - estimateTokensOf(prevChars, prevCjk))
        : Math.max(seg.providerOutput, estTotal)
      if (target > prevTokens) { deltaTokens = target - prevTokens; seg.tokens = target; seg.usedEstimate = true }
    }

    if (deltaTokens > 0) {
      seg.hasTokenDelta = true
      this.window.record(at, deltaTokens, seg.id)
      const tps = this.window.getTps(at)
      if (tps > 0) { this.lastLiveTps = tps; this.lastLiveBasis = 'decode' }
    }
  }

  private finishSegment(seg: Segment, event: Extract<ConversationStreamEvent, { kind: 'response_end' }>): void {
    this.pending.delete(event.taskId)
    this.completedAttempts.set(event.taskId, seg.attempt)
    if (this.completedAttempts.size > MAX_TRACKED) {
      const oldest = this.completedAttempts.keys().next().value
      if (oldest !== undefined) this.completedAttempts.delete(oldest)
    }
    if (this.active === seg) this.active = undefined

    if (event.stopReason === 'error' || event.stopReason === 'aborted' || event.stopReason === 'deferred') {
      this.window.reset()
      if (this.totals.count === 0 && this.pending.size === 0) {
        this.lastLiveTps = this.lastLiveBasis = this.firstContentAt = this.ttftMs = undefined
      } else this.syncLiveBaselineFromTotals()
      return
    }

    if (event.usageOutput !== undefined && event.usageOutput > 0) {
      if (seg.midStream) seg.rateExcluded = true
      seg.tokens = seg.providerOutput = event.usageOutput
      seg.usedProvider = true
      seg.usedEstimate = false
    }
    if (seg.tokens > 0 && !seg.midStream && this.firstContentAt === undefined && seg.requestStartedAt !== undefined && event.at >= seg.requestStartedAt) {
      if (this.totals.count === 0 && this.pending.size === 0) this.ttftMs = event.at - seg.requestStartedAt
      this.firstContentAt = event.at
    }
    this.foldSegment(seg, event.at)
    if (event.stopReason === 'toolUse') this.phase = 'tools'
  }

  private syncLiveBaselineFromTotals(): void {
    const rate = this.computeRate(this.totals.rateTokens, this.totals.rateDecodeMs)
    this.lastLiveTps = rate?.tps
    this.lastLiveBasis = rate?.basis
  }

  private captureFirstContent(seg: Segment, at: number): void {
    if (this.firstContentAt !== undefined) return
    if (seg.midStream) { this.firstContentAt = -1; return }
    const hasPrior = this.totals.count > 0 || [...this.pending.values()].some((s) => s !== seg)
    if (!hasPrior && seg.requestStartedAt !== undefined && at >= seg.requestStartedAt) this.ttftMs = at - seg.requestStartedAt
    this.firstContentAt = at
  }

  private foldSegment(seg: Segment, endedAt: number): void {
    const span = spanOf(seg)
    this.totals.count += 1
    this.totals.tokens += seg.tokens
    this.totals.provider ||= seg.usedProvider
    this.totals.estimate ||= seg.usedEstimate
    if (!seg.rateExcluded && span >= MIN_SETTLED_DECODE_MS && seg.tokens > 0) {
      this.totals.decodeMs += span
      this.totals.rateTokens += seg.tokens
      this.totals.rateDecodeMs += span
      this.lastLiveTps = (seg.tokens * 1000) / span
      this.lastLiveBasis = 'decode'
      return
    }
    if (!seg.rateExcluded && seg.tokens >= MIN_BUFFERED_TOKENS && seg.requestStartedAt !== undefined && endedAt > seg.requestStartedAt) {
      const reqMs = endedAt - seg.requestStartedAt
      if (reqMs >= MIN_BUFFERED_REQUEST_MS) { this.totals.bufferedTokens += seg.tokens; this.totals.bufferedRequestMs += reqMs }
    }
    this.syncLiveBaselineFromTotals()
  }

  private buildStatus(phase: TokenSpeedStatus['phase'], now: number): TokenSpeedStatus | undefined {
    let { tokens, decodeMs, provider, estimate } = this.totals
    for (const s of this.pending.values()) {
      tokens += s.tokens; decodeMs += spanOf(s); provider ||= s.usedProvider; estimate ||= s.usedEstimate
    }
    if (tokens <= 0) return undefined
    const source: TokenSpeedSource = provider && estimate ? 'mixed' : provider ? 'provider' : 'estimate'
    return { phase, outputTokens: tokens, decodeMs, source, ...(this.ttftMs !== undefined ? { ttftMs: this.ttftMs } : {}), windowMs: this.windowMs, updatedAt: now }
  }
}
