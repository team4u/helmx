/**
 * Pure raw-stream token decoding speed tracker (no IO, injectable clock).
 * Segments key by `(taskId, attempt)`; completed segments fold into totals immediately while
 * failed/aborted/deferred attempts are discarded; mid-stream joins omit TTFT and settled rate.
 */
import type { ConversationStreamEvent } from '@helmx/protocol'
import {
  MIN_BUFFERED_REQUEST_MS,
  MIN_BUFFERED_TOKENS,
  MIN_SETTLED_DECODE_MS,
  type TokenSpeedBasis,
  type TokenSpeedSource,
  type TokenSpeedStatus,
} from './contracts.js'

interface Segment {
  id: number
  taskId: number
  attempt: number
  closed: boolean
  chars: number
  cjkChars: number
  providerOutput: number
  tokens: number
  usedEstimate: boolean
  usedProvider: boolean
  requestStartedAt?: number
  firstActivityAt?: number
  lastActivityAt?: number
  hasTokenDelta: boolean
  midStream: boolean
  rateExcluded: boolean
}

const COMPACT_AT = 5000
const MAX_TRACKED = 256
const emptyTotals = () => ({
  tokens: 0,
  decodeMs: 0,
  rateTokens: 0,
  rateDecodeMs: 0,
  bufferedTokens: 0,
  bufferedRequestMs: 0,
  provider: false,
  estimate: false,
  count: 0,
})
const spanOf = (s: Segment): number =>
  s.firstActivityAt === undefined || s.lastActivityAt === undefined
    ? 0
    : Math.max(0, s.lastActivityAt - s.firstActivityAt)

/** CJK-aware lightweight output token estimate (CJK/fullwidth ~0.7 tok/char, non-CJK ~0.25 tok/char). */
export const estimateTokensOf = (chars: number, cjkChars = 0): number => {
  if (chars <= 0) return 0
  const cjk = Math.min(Math.max(0, cjkChars), chars)
  const nonCjk = chars - cjk
  return Math.max(1, Math.ceil(cjk * 0.7 + nonCjk * 0.25))
}

export class SlidingWindow {
  private readonly events: Array<{ time: number; tokens: number; segment: number }> = []
  private start = 0
  constructor(private windowMs: number, private readonly minSpanMs: number) {}

  setWindowMs(windowMs: number): void {
    if (windowMs > this.windowMs) this.start = 0
    this.windowMs = windowMs
  }

  /** Record a 0-token segment activity anchor (e.g. silent reasoning start) without inflating token sums. */
  markAnchor(time: number, segment: number): void {
    const tail = this.events[this.events.length - 1]
    if (tail !== undefined && tail.segment === segment) return
    this.events.push({ time, tokens: 0, segment })
    if (this.start >= COMPACT_AT) { this.events.splice(0, this.start); this.start = 0 }
  }

  record(time: number, tokens: number, segment: number): void {
    if (tokens <= 0) return
    this.events.push({ time, tokens, segment })
    if (this.start >= COMPACT_AT) { this.events.splice(0, this.start); this.start = 0 }
  }

  getTps(now: number): number {
    const cutoff = now - this.windowMs
    while (this.start < this.events.length) {
      const head = this.events[this.start]
      if (!head || head.time >= cutoff) break
      this.start += 1
    }
    if (this.start >= this.events.length) return 0
    let tokens = 0
    for (let i = this.start; i < this.events.length; i += 1) {
      const ev = this.events[i]
      if (ev) tokens += ev.tokens
    }
    if (tokens <= 0) return 0
    const first = this.events[this.start]
    const last = this.events[this.events.length - 1]
    if (!first || !last) return 0
    const prev = this.start > 0 ? this.events[this.start - 1] : undefined
    const spanStart =
      first.time === last.time && first.segment === last.segment && prev !== undefined && prev.segment === first.segment
        ? prev.time
        : first.time
    return (1000 * tokens) / Math.max(now - spanStart, this.minSpanMs)
  }

  reset(): void { this.events.length = 0; this.start = 0 }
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
  private readonly minSpanMs: number
  private lastLiveTps?: number
  private lastLiveBasis?: TokenSpeedBasis
  private firstContentAt?: number
  private ttftMs?: number
  private phase: 'decoding' | 'tools' = 'decoding'

  constructor(options: { windowMs: number; minSpanMs: number }) {
    this.windowMs = options.windowMs
    this.minSpanMs = options.minSpanMs
    this.window = new SlidingWindow(options.windowMs, options.minSpanMs)
  }

  setWindowMs(windowMs: number): void {
    if (this.windowMs === windowMs) return
    this.windowMs = windowMs
    this.window.setWindowMs(windowMs)
  }

  observeStream(event: ConversationStreamEvent): void {
    if (event.taskId < this.highestTaskId) return
    if (event.attempt <= (this.completedAttempts.get(event.taskId) ?? 0)) return
    const held = this.pending.get(event.taskId)
    if (held && event.attempt < held.attempt) return
    this.highestTaskId = Math.max(this.highestTaskId, event.taskId)

    if (event.kind === 'request_start') {
      this.phase = 'decoding'
      if (held && held.attempt === event.attempt) return
      if (this.active && (this.active.taskId !== event.taskId || this.active.attempt !== event.attempt)) {
        this.closeActive()
      }
      if (held && this.active === held) this.active = undefined
      const seg: Segment = {
        id: ++this.segmentSeq,
        taskId: event.taskId,
        attempt: event.attempt,
        closed: false,
        chars: 0,
        cjkChars: 0,
        providerOutput: 0,
        tokens: 0,
        usedEstimate: false,
        usedProvider: false,
        requestStartedAt: event.at,
        hasTokenDelta: false,
        midStream: false,
        rateExcluded: false,
      }
      this.window.reset()
      this.pending.set(seg.taskId, seg)
      this.active = seg
      return
    }

    const seg = this.ensureSegment(event, held)
    if (event.kind === 'response_end') {
      this.finishSegment(seg, event)
      return
    }

    this.phase = 'decoding'
    if (this.active !== seg) {
      if (this.active && (this.active.taskId !== seg.taskId || this.active.attempt !== seg.attempt)) {
        this.closeActive()
      }
      seg.closed = false
      this.active = seg
    }

    this.captureFirstContent(seg, event.at)
    seg.firstActivityAt ??= event.at
    seg.lastActivityAt = Math.max(seg.lastActivityAt ?? event.at, event.at)
    this.window.markAnchor(seg.firstActivityAt, seg.id)

    const deltaChars = event.kind === 'delta' || event.kind === 'block_start' ? (event.chars ?? 0) : 0
    const deltaCjk = event.kind === 'delta' || event.kind === 'block_start' ? (event.cjkChars ?? 0) : 0
    this.applyChunkTokens(seg, deltaChars, deltaCjk, event.usageOutput, event.at)
  }

  liveStatus(now: number): TokenSpeedStatus | undefined {
    const base = this.buildStatus(this.phase, now)
    if (!base) return undefined
    if (this.phase === 'decoding' && this.active?.hasTokenDelta) {
      const tps = this.window.getTps(now)
      if (tps > 0) {
        this.lastLiveTps = tps
        this.lastLiveBasis = 'decode'
        return { ...base, tps, basis: 'decode' }
      }
    }
    if (this.lastLiveTps !== undefined && this.lastLiveTps > 0) {
      if (this.lastLiveBasis === 'end_to_end') {
        return { ...base, decodeMs: this.totals.bufferedRequestMs, tps: this.lastLiveTps, basis: 'end_to_end' }
      }
      return { ...base, tps: this.lastLiveTps, basis: 'decode' }
    }
    return base
  }

  settle(now: number): TokenSpeedStatus | undefined {
    this.closeActive()
    const base = this.buildStatus('settled', now)
    if (!base) return undefined
    let rateTokens = this.totals.rateTokens
    let rateDecodeMs = this.totals.rateDecodeMs
    for (const s of this.pending.values()) {
      const span = spanOf(s)
      if (!s.rateExcluded && span >= MIN_SETTLED_DECODE_MS && s.tokens > 0) {
        rateTokens += s.tokens
        rateDecodeMs += span
      }
    }
    if (rateTokens > 0 && rateDecodeMs > 0) {
      const tps = (rateTokens / rateDecodeMs) * 1000
      if (Number.isFinite(tps) && tps > 0) {
        return { ...base, decodeMs: rateDecodeMs, tps, basis: 'decode' }
      }
    }
    if (
      this.totals.bufferedTokens >= MIN_BUFFERED_TOKENS &&
      this.totals.bufferedRequestMs >= MIN_BUFFERED_REQUEST_MS
    ) {
      const tps = (this.totals.bufferedTokens / this.totals.bufferedRequestMs) * 1000
      if (Number.isFinite(tps) && tps > 0) {
        return { ...base, decodeMs: this.totals.bufferedRequestMs, tps, basis: 'end_to_end' }
      }
    }
    return base
  }

  resetChain(): void {
    this.active = undefined
    this.pending.clear()
    this.completedAttempts.clear()
    this.highestTaskId = 0
    Object.assign(this.totals, emptyTotals())
    this.window.reset()
    this.lastLiveTps = undefined
    this.lastLiveBasis = undefined
    this.firstContentAt = undefined
    this.ttftMs = undefined
    this.phase = 'decoding'
    this.segmentSeq = 0
  }

  private ensureSegment(
    event: Exclude<ConversationStreamEvent, { kind: 'request_start' }>,
    held: Segment | undefined,
  ): Segment {
    if (held && held.attempt === event.attempt) return held
    if (this.active) {
      if (held && this.active === held) this.active = undefined
      else if (this.active.taskId !== event.taskId || this.active.attempt !== event.attempt) this.closeActive()
    }
    const seg: Segment = {
      id: ++this.segmentSeq,
      taskId: event.taskId,
      attempt: event.attempt,
      closed: false,
      chars: 0,
      cjkChars: 0,
      providerOutput: event.kind !== 'response_end' ? (event.usageOutput ?? 0) : 0,
      tokens: 0,
      usedEstimate: false,
      usedProvider: false,
      hasTokenDelta: false,
      midStream: true,
      rateExcluded: false,
    }
    this.window.reset()
    this.pending.set(seg.taskId, seg)
    this.active = seg
    return seg
  }

  private applyChunkTokens(
    seg: Segment,
    deltaChars: number,
    deltaCjk: number,
    usageOutput: number | undefined,
    at: number,
  ): void {
    const prevChars = seg.chars
    const prevCjk = seg.cjkChars
    const nextChars = prevChars + Math.max(0, deltaChars)
    const nextCjk = prevCjk + Math.min(Math.max(0, deltaCjk), Math.max(0, deltaChars))
    seg.chars = nextChars
    seg.cjkChars = nextCjk

    const prevTokens = seg.tokens
    let deltaTokens = 0
    if (usageOutput !== undefined && usageOutput > seg.providerOutput) {
      if (seg.midStream) {
        deltaTokens = usageOutput - seg.providerOutput
        seg.tokens += deltaTokens
      } else {
        deltaTokens = Math.max(0, usageOutput - prevTokens)
        seg.tokens = usageOutput
      }
      seg.providerOutput = usageOutput
      seg.usedProvider = true
    } else if (nextChars > prevChars) {
      const estTotal = estimateTokensOf(nextChars, nextCjk)
      if (seg.midStream) {
        deltaTokens = estTotal - estimateTokensOf(prevChars, prevCjk)
        if (deltaTokens > 0) {
          seg.tokens += deltaTokens
          seg.usedEstimate = true
        }
      } else {
        const targetTokens = Math.max(seg.providerOutput, estTotal)
        if (targetTokens > prevTokens) {
          deltaTokens = targetTokens - prevTokens
          seg.tokens = targetTokens
          seg.usedEstimate = true
        }
      }
    }

    if (deltaTokens > 0) {
      seg.hasTokenDelta = true
      this.recordWindow(at, deltaTokens, seg.id)
    }
  }

  private finishSegment(
    seg: Segment,
    event: Extract<ConversationStreamEvent, { kind: 'response_end' }>,
  ): void {
    this.pending.delete(event.taskId)
    this.completedAttempts.set(event.taskId, seg.attempt)
    if (this.completedAttempts.size > MAX_TRACKED) {
      const oldestTask = this.completedAttempts.keys().next().value
      if (oldestTask !== undefined) this.completedAttempts.delete(oldestTask)
    }
    if (this.active === seg) this.active = undefined

    if (event.stopReason === 'error' || event.stopReason === 'aborted' || event.stopReason === 'deferred') {
      this.window.reset()
      this.restoreBaselineAfterDiscard()
      return
    }

    if (event.usageOutput !== undefined && event.usageOutput > 0) {
      if (seg.midStream) seg.rateExcluded = true
      seg.tokens = event.usageOutput
      seg.providerOutput = event.usageOutput
      seg.usedProvider = true
      seg.usedEstimate = false
    }
    if (
      seg.tokens > 0 &&
      !seg.midStream &&
      this.firstContentAt === undefined &&
      seg.requestStartedAt !== undefined &&
      event.at >= seg.requestStartedAt
    ) {
      const hasPrior = this.totals.count > 0 || this.pending.size > 0
      if (!hasPrior) this.ttftMs = event.at - seg.requestStartedAt
      this.firstContentAt = event.at
    }

    this.foldSegment(seg, event.at)
    if (event.stopReason === 'toolUse') {
      this.phase = 'tools'
    }
  }

  private restoreBaselineAfterDiscard(): void {
    if (this.totals.count === 0 && this.pending.size === 0) {
      this.lastLiveTps = undefined
      this.lastLiveBasis = undefined
      this.firstContentAt = undefined
      this.ttftMs = undefined
      return
    }
    this.syncLiveBaselineFromTotals()
  }

  private syncLiveBaselineFromTotals(): void {
    if (this.totals.rateTokens > 0 && this.totals.rateDecodeMs > 0) {
      this.lastLiveTps = (this.totals.rateTokens / this.totals.rateDecodeMs) * 1000
      this.lastLiveBasis = 'decode'
      return
    }
    if (
      this.totals.bufferedTokens >= MIN_BUFFERED_TOKENS &&
      this.totals.bufferedRequestMs >= MIN_BUFFERED_REQUEST_MS
    ) {
      this.lastLiveTps = (this.totals.bufferedTokens / this.totals.bufferedRequestMs) * 1000
      this.lastLiveBasis = 'end_to_end'
      return
    }
    this.lastLiveTps = undefined
    this.lastLiveBasis = undefined
  }

  private recordWindow(now: number, tokens: number, segId: number): void {
    if (tokens <= 0) return
    this.window.record(now, tokens, segId)
    const tps = this.window.getTps(now)
    if (tps > 0) {
      this.lastLiveTps = tps
      this.lastLiveBasis = 'decode'
    }
  }

  private captureFirstContent(seg: Segment, at: number): void {
    if (this.firstContentAt !== undefined) return
    if (seg.midStream) {
      this.firstContentAt = -1
      return
    }
    const hasPrior = this.totals.count > 0 || [...this.pending.values()].some((s) => s !== seg)
    if (!hasPrior && seg.requestStartedAt !== undefined && at >= seg.requestStartedAt) {
      this.ttftMs = at - seg.requestStartedAt
    }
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

    if (
      !seg.rateExcluded &&
      seg.tokens >= MIN_BUFFERED_TOKENS &&
      seg.requestStartedAt !== undefined &&
      endedAt > seg.requestStartedAt
    ) {
      const reqMs = endedAt - seg.requestStartedAt
      if (reqMs >= MIN_BUFFERED_REQUEST_MS) {
        this.totals.bufferedTokens += seg.tokens
        this.totals.bufferedRequestMs += reqMs
      }
    }
    this.syncLiveBaselineFromTotals()
  }

  private closeActive(): void {
    if (this.active) {
      this.active.closed = true
      this.active = undefined
    }
  }

  private buildStatus(phase: TokenSpeedStatus['phase'], now: number): TokenSpeedStatus | undefined {
    let { tokens, decodeMs, provider, estimate } = this.totals
    for (const s of this.pending.values()) {
      tokens += s.tokens
      decodeMs += spanOf(s)
      provider ||= s.usedProvider
      estimate ||= s.usedEstimate
    }
    if (tokens <= 0) return undefined
    const source: TokenSpeedSource = provider && estimate ? 'mixed' : provider ? 'provider' : 'estimate'
    return {
      phase,
      outputTokens: tokens,
      decodeMs,
      source,
      ...(this.ttftMs !== undefined ? { ttftMs: this.ttftMs } : {}),
      windowMs: this.windowMs,
      updatedAt: now,
    }
  }
}
