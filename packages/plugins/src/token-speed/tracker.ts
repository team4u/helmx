import type { ConversationStreamEvent } from '@helmx/protocol'
import {
  MIN_BUFFERED_REQUEST_MS, MIN_BUFFERED_TOKENS, MIN_SETTLED_DECODE_MS,
  type TokenSpeedBasis, type TokenSpeedRate, type TokenSpeedSource, type TokenSpeedStatus,
} from './contracts.js'

type BlockEvent = Extract<ConversationStreamEvent, { blockType: string }>
type EndEvent = Extract<ConversationStreamEvent, { kind: 'response_end' }>
type RateSample = Omit<TokenSpeedRate, 'tps' | 'basis'>

const MAX_DECODE_TPS = 10_000
const SHORT_BURST_MS = 1_000
const WAIT_TO_BURST_RATIO = 4
const followsLongWait = (start: number, end: number, requestStart: number | undefined) =>
  requestStart !== undefined && end - start < SHORT_BURST_MS && start - requestStart > WAIT_TO_BURST_RATIO * (end - start)

/** CJK/fullwidth ~0.7 tok/char, other characters ~0.25 tok/char. */
export const estimateTokensOf = (chars: number, cjkChars = 0): number => {
  if (chars <= 0) return 0
  const cjk = Math.min(Math.max(0, cjkChars), chars)
  return Math.max(1, Math.ceil(cjk * 0.7 + (chars - cjk) * 0.25))
}

const sourceOf = (provider: boolean, estimate: boolean): TokenSpeedSource =>
  provider ? (estimate ? 'mixed' : 'provider') : 'estimate'

const rateOf = (sample: RateSample, basis: TokenSpeedBasis): TokenSpeedRate | undefined => {
  const tps = 1000 * sample.tokens / sample.ms
  if (!(tps > 0 && Number.isFinite(tps)) || basis === 'decode' && tps > MAX_DECODE_TPS) return undefined
  return { ...sample, basis, tps }
}

/** Weighted timing distribution of actual content. Spread rejects a long span inflated by a few stray characters. */
class ContentFlow {
  first?: number
  last = 0
  private chars = 0
  private meanOffset = 0
  private squaredDeviation = 0

  record(at: number, chars: number): void {
    this.first ??= at
    this.last = Math.max(this.last, at)
    this.chars += chars
    const offset = at - this.first
    const delta = offset - this.meanOffset
    this.meanOffset += delta * chars / this.chars
    this.squaredDeviation += chars * delta * (offset - this.meanOffset)
  }

  get measured(): boolean {
    if (this.first === undefined) return false
    const span = this.last - this.first
    return span >= MIN_SETTLED_DECODE_MS && this.squaredDeviation / this.chars >= (span / 4) ** 2
  }
}

interface WindowEvent { time: number; provider: number; estimate: number }

export class SlidingWindow {
  private readonly events: WindowEvent[] = []
  private start = 0
  constructor(private windowMs: number, private readonly minSpanMs: number) {}

  get durationMs() { return this.windowMs }
  setWindowMs(windowMs: number): boolean {
    if (windowMs === this.windowMs) return false
    if (windowMs > this.windowMs) this.start = 0
    this.windowMs = windowMs
    return true
  }
  reset(): void { this.events.length = 0; this.start = 0 }

  record(time: number, tokens: number, source: 'provider' | 'estimate'): void {
    let last = this.events.at(-1)
    if (!last || last.time < time) {
      last = { time, provider: 0, estimate: 0 }
      this.events.push(last)
    }
    last[source] += tokens
    if (this.start >= 5000) { this.events.splice(0, this.start); this.start = 0 }
  }

  sample(now: number): RateSample | undefined {
    const cutoff = now - this.windowMs
    while (this.start < this.events.length && this.events[this.start]!.time < cutoff) this.start += 1
    const first = this.events[this.start]
    const last = this.events.at(-1)
    if (!first || !last) return undefined
    const ms = last.time - first.time
    if (ms < Math.min(this.minSpanMs, this.windowMs / 2)) return undefined
    // The first arrival anchors the interval. Its tokens arrived before any measurable time elapsed.
    let provider = 0, estimate = 0
    const flow = new ContentFlow()
    if (first.provider + first.estimate > 0) flow.record(first.time, first.provider + first.estimate)
    for (let i = this.start + 1; i < this.events.length; i += 1) {
      const event = this.events[i]!
      provider += event.provider
      estimate += event.estimate
      if (event.provider + event.estimate > 0) flow.record(event.time, event.provider + event.estimate)
    }
    if (!flow.measured) return undefined
    return { tokens: provider + estimate, ms, source: sourceOf(provider > 0, estimate > 0) }
  }
}

interface Segment {
  attempt: number
  requestStartedAt?: number
  answer: ContentFlow
  thinking: ContentFlow
  openThinking?: { at: number; hasContent: boolean }
  timedThinkingStart?: number
  timedThinkingEnd?: number
  thinkingUsage: boolean
  chars: number
  cjkChars: number
  providerOutput: number
  unmeteredContent: boolean
  tokens: number
  usedEstimate: boolean
  usedProvider: boolean
}

const firstOf = (...values: (number | undefined)[]): number | undefined => {
  const first = Math.min(...values.map((at) => at ?? Infinity))
  return Number.isFinite(first) ? first : undefined
}

const mergeSample = (a: RateSample | undefined, b: RateSample): RateSample => a === undefined ? b : ({
  tokens: a.tokens + b.tokens, ms: a.ms + b.ms,
  source: a.source === b.source ? a.source : 'mixed',
  ...(a.excludesUnobservedReasoning || b.excludesUnobservedReasoning ? { excludesUnobservedReasoning: true } : {}),
})

export class ConversationTokenSpeedTracker {
  private active?: { taskId: number; segment: Segment }
  private completedAttempt = 0
  private highestTaskId = 0
  private readonly window: SlidingWindow
  private liveRate?: TokenSpeedRate
  private lastRate?: TokenSpeedRate
  private priorRate?: TokenSpeedRate
  private lastPhase: 'decoding' | 'tools' = 'decoding'
  private count = 0
  private tokens = 0
  private usedProvider = false
  private usedEstimate = false
  private ttftMs?: number
  private decoded?: RateSample
  private buffered?: RateSample

  constructor(options: { windowMs: number; minSpanMs: number; priorRate?: TokenSpeedRate }) {
    this.window = new SlidingWindow(options.windowMs, options.minSpanMs)
    this.priorRate = options.priorRate
  }

  setWindowMs(windowMs: number): boolean {
    if (!this.window.setWindowMs(windowMs)) return false
    this.liveRate = undefined
    return true
  }

  observeStream(event: ConversationStreamEvent): void {
    if (event.taskId < this.highestTaskId || event.taskId === this.highestTaskId && event.attempt <= this.completedAttempt) return
    const held = this.active?.taskId === event.taskId ? this.active.segment : undefined
    if (held && event.attempt < held.attempt) return
    if (event.taskId > this.highestTaskId) this.completedAttempt = 0
    this.highestTaskId = event.taskId

    if (event.kind === 'request_start') {
      if (held?.attempt !== event.attempt) this.startSegment(event.taskId, event.attempt, event.at, 0)
      return
    }
    const seg = held?.attempt === event.attempt ? held : this.startSegment(
      event.taskId, event.attempt, undefined, event.kind === 'response_end' ? 0 : event.usageOutput ?? 0,
    )
    if (event.kind === 'response_end') this.finishSegment(seg, event)
    else this.observeBlock(seg, event)
  }

  liveStatus(now: number): TokenSpeedStatus | undefined {
    const seg = this.active?.segment
    if (!seg) return this.status(this.lastPhase, now, this.lastPhase === 'tools' ? this.lastRate : undefined)
    const first = firstOf(seg.answer.first, seg.thinking.first, seg.timedThinkingStart)
    const last = Math.max(seg.answer.last, seg.thinking.last, seg.timedThinkingEnd ?? 0)
    if (first !== undefined && !followsLongWait(first, last, seg.requestStartedAt)) {
      const sample = this.window.sample(now)
      const rate = sample && rateOf(sample, 'decode')
      if (rate) this.liveRate = rate
    }
    return this.status('decoding', now, this.liveRate, seg)
  }

  settle(now: number, interrupted = false): TokenSpeedStatus | undefined {
    this.active = undefined
    if (interrupted) {
      const previousRate = this.lastRate ?? this.priorRate
      return previousRate && {
        phase: 'settled', previousRate, outputTokens: 0, source: previousRate.source,
        windowMs: this.window.durationMs, updatedAt: now,
      }
    }
    const rate = this.decoded ? rateOf(this.decoded, 'decode') : this.buffered && rateOf(this.buffered, 'end_to_end')
    return this.status('settled', now, rate)
  }

  private startSegment(taskId: number, attempt: number, requestStartedAt: number | undefined, providerOutput: number): Segment {
    const segment: Segment = {
      attempt, requestStartedAt, answer: new ContentFlow(), thinking: new ContentFlow(), thinkingUsage: false,
      chars: 0, cjkChars: 0, providerOutput, unmeteredContent: false, tokens: 0, usedEstimate: false, usedProvider: false,
    }
    this.window.reset()
    this.liveRate = undefined
    this.priorRate = this.lastRate ?? this.priorRate
    this.lastRate = undefined
    this.lastPhase = 'decoding'
    this.active = { taskId, segment }
    return segment
  }

  private observeBlock(seg: Segment, event: BlockEvent): void {
    const { at, blockType, usageOutput } = event
    const chars = event.kind === 'block_end' ? 0 : event.chars ?? 0
    const isThinking = blockType === 'thinking'
    if (isThinking && event.kind === 'block_start') seg.openThinking = { at, hasContent: false }
    const open = seg.openThinking
    if (isThinking && open && !open.hasContent && (chars > 0 || event.kind === 'block_end')) {
      if (at - open.at >= MIN_SETTLED_DECODE_MS) {
        seg.timedThinkingStart ??= open.at
        seg.timedThinkingEnd = at
      }
      if (chars > 0) open.hasContent = true
    }
    if (isThinking && event.kind === 'block_end') seg.openThinking = undefined
    if (chars > 0) (isThinking ? seg.thinking : seg.answer).record(at, chars)

    const previous = seg.tokens
    const previousEstimate = estimateTokensOf(seg.chars, seg.cjkChars)
    seg.chars += chars
    if (event.kind !== 'block_end') seg.cjkChars += event.cjkChars ?? 0
    const estimate = estimateTokensOf(seg.chars, seg.cjkChars)
    const provider = usageOutput !== undefined && usageOutput > seg.providerOutput
    const usageDelta = provider ? usageOutput - seg.providerOutput : 0
    // A usage update can cover earlier chunks. Use it for live timing only when it belongs to this interval.
    const providerSample = provider && seg.providerOutput > 0 && !seg.unmeteredContent
    if (provider) {
      seg.tokens = seg.requestStartedAt === undefined ? previous + usageDelta : usageOutput
      seg.providerOutput = usageOutput
      seg.usedProvider = true
      if (isThinking && event.kind !== 'block_start') seg.thinkingUsage = true
    } else if (chars > 0) {
      seg.tokens = seg.requestStartedAt === undefined ? previous + estimate - previousEstimate : Math.max(previous, estimate)
      if (seg.tokens > previous) seg.usedEstimate = true
    }
    if (provider || chars > 0) seg.unmeteredContent = !provider
    if (chars > 0) this.window.record(at, providerSample ? usageDelta : estimate - previousEstimate, providerSample ? 'provider' : 'estimate')
  }

  private finishSegment(seg: Segment, event: EndEvent): void {
    this.completedAttempt = seg.attempt
    this.active = undefined
    this.liveRate = undefined
    if (event.stopReason === 'error' || event.stopReason === 'aborted' || event.stopReason === 'deferred') return

    if (event.usageOutput !== undefined) {
      seg.tokens = event.usageOutput
      seg.usedProvider = true
      seg.usedEstimate = false
    }
    if (this.count === 0) this.ttftMs = this.firstTokenMs(seg)
    this.count += 1
    this.tokens += seg.tokens
    this.usedProvider ||= seg.usedProvider
    this.usedEstimate ||= seg.usedEstimate
    this.lastPhase = event.stopReason === 'toolUse' ? 'tools' : 'decoding'
    if (seg.requestStartedAt === undefined || seg.tokens <= 0) return

    const source = sourceOf(seg.usedProvider, seg.usedEstimate)
    const sample = this.decodeSample(seg, source, event.usageReasoning)
    const rate = sample && rateOf(sample, 'decode')
    if (sample && rate) {
      this.decoded = mergeSample(this.decoded, sample)
      this.lastRate = rate
      return
    }
    const ms = event.at - seg.requestStartedAt
    if (seg.tokens >= MIN_BUFFERED_TOKENS && ms >= MIN_BUFFERED_REQUEST_MS) {
      const buffered = { tokens: seg.tokens, ms, source }
      this.buffered = mergeSample(this.buffered, buffered)
      this.lastRate = rateOf(buffered, 'end_to_end')
    }
  }

  private decodeSample(seg: Segment, source: TokenSpeedSource, usageReasoning?: number): RateSample | undefined {
    const { answer, thinking } = seg
    const timedThinking = thinking.measured || seg.timedThinkingStart !== undefined && (
      thinking.first !== undefined || (usageReasoning ?? 0) > 0 || seg.thinkingUsage
    )
    const thinkingStart = timedThinking ? seg.timedThinkingStart ?? thinking.first : undefined
    const untimedReasoning = timedThinking ? 0 : usageReasoning ?? 0
    if (!timedThinking && thinking.first !== undefined) {
      if (usageReasoning === undefined || untimedReasoning > 0 && answer.first !== undefined &&
          thinking.first > answer.first && thinking.first < answer.last) return undefined
    }
    if (answer.first !== undefined && !answer.measured) return undefined
    const first = firstOf(answer.first, thinkingStart)
    if (first === undefined) return undefined
    const last = Math.max(answer.last, timedThinking ? Math.max(thinking.last, seg.timedThinkingEnd ?? 0) : 0)
    if (followsLongWait(first, last, seg.requestStartedAt)) return undefined
    return {
      tokens: seg.tokens - untimedReasoning, ms: last - first, source,
      ...(untimedReasoning > 0 ? { excludesUnobservedReasoning: true } : {}),
    }
  }

  private firstTokenMs(seg: Segment): number | undefined {
    const first = firstOf(seg.answer.first, seg.thinking.first, seg.timedThinkingStart)
    return first !== undefined && seg.requestStartedAt !== undefined && first >= seg.requestStartedAt ? first - seg.requestStartedAt : undefined
  }

  private status(phase: TokenSpeedStatus['phase'], now: number, rate?: TokenSpeedRate, seg?: Segment): TokenSpeedStatus | undefined {
    const previousRate = this.lastRate ?? this.priorRate
    if (!seg && this.count === 0 && !previousRate) return undefined
    const outputTokens = this.tokens + (seg?.tokens ?? 0)
    const ttftMs = seg && this.count === 0 ? this.firstTokenMs(seg) : this.ttftMs
    return {
      phase, outputTokens, source: sourceOf(this.usedProvider || !!seg?.usedProvider, this.usedEstimate || !!seg?.usedEstimate),
      ...(rate ? { rate } : previousRate ? { previousRate } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}), windowMs: this.window.durationMs, updatedAt: now,
    }
  }
}
