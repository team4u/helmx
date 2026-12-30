import { isJsonObject, omitUndefined, type ConversationEntry, type ConversationLive, type ExternalTurnTrace } from '@helmx/protocol/browser'
import { isAssistantMessage, isFailedMsg, isSafePositiveInt, nonEmptyString, nonNegativeFinite, readPositiveTs } from './timeline-entries.js'
import type { AssistantSegment, AssistantTurn, ProcessRange, SettledTimelinePrefix, TimelineItem, TurnFailureAttempt } from './timeline-model.js'
import { parseLiveModelIdentity, sameAssistantModelIdentity, type AssistantModelIdentity } from './timeline-model-identity.js'
import type { ToolViewLookup } from './timeline-plugins.js'
import { SegmentWriter, type SegmentFacts } from './timeline-segments.js'
import { turnDurations, TurnTiming } from './timeline-timing.js'
import { liftLiveSteers, resolveSteeredAnchors, type SteeredTimelineItem } from './timeline-trace-order.js'

interface TurnModel { readonly reference?: AssistantModelIdentity; readonly display?: AssistantModelIdentity }

function changesModel(current?: TurnModel, next?: AssistantModelIdentity) {
  return !!current?.reference && !!next && !sameAssistantModelIdentity(current.reference, next)
}

// Missing historical identities suppress the label without changing the split boundary.
function mergeModel(current: TurnModel | undefined, next?: AssistantModelIdentity): TurnModel {
  if (!current) return { reference: next, display: next }
  if (!next) return { reference: current.reference }
  if (current.display?.thinkingLevel && current.display.thinkingLevel !== next.thinkingLevel) {
    const { provider, model } = current.display
    return { reference: current.reference, display: { provider, model } }
  }
  return current
}

interface FailedAttempt {
  readonly at: number
  readonly partial: readonly AssistantSegment[]
  readonly durationMs?: number
  readonly model?: TurnModel
}

interface SettledResponse { taskId?: number; responseId?: string; traceId?: string }

export interface TurnFacts {
  readonly replySource?: ConversationEntry['replySource']
  readonly replyRenderer?: AssistantTurn['replyRenderer']
  readonly entryIds: readonly number[]
  readonly output: SegmentFacts
  readonly model?: TurnModel
  readonly pending?: FailedAttempt
  readonly timing: ReturnType<TurnTiming['snapshot']>
  readonly responses: readonly SettledResponse[]
}

export class HistoryTurn {
  private readonly entryIds: number[] = []
  private readonly output: SegmentWriter
  private readonly timing = new TurnTiming()
  private readonly responses: SettledResponse[] = []
  private model?: TurnModel
  private pending?: FailedAttempt

  constructor(lookup?: ToolViewLookup, private readonly replySource?: ConversationEntry['replySource'], private readonly replyRenderer?: AssistantTurn['replyRenderer']) {
    this.output = new SegmentWriter(lookup)
  }

  close(): TurnFacts {
    return {
      entryIds: this.entryIds, output: this.output.snapshot(), timing: this.timing.snapshot(this.output.segments), model: this.model, pending: this.pending,
      responses: this.responses, replySource: this.replySource, replyRenderer: this.replyRenderer,
    }
  }

  private retry() {
    if (!this.pending) return
    this.timing.retry(this.pending.durationMs)
    this.pending = undefined
  }

  prepareAssistant(next?: AssistantModelIdentity) {
    this.retry()
    return changesModel(this.model, next)
  }

  private failure(attempt: TurnFailureAttempt) {
    const segments = this.output.segments
    const previous = this.output.chunkTail
    if (previous?.kind === 'failure' && previous.attempts.at(-1)?.message?.replace(/\s+/g, ' ') === attempt.message?.replace(/\s+/g, ' ')) {
      previous.attempts.push(attempt)
      return segments.length - 1
    }
    return segments.push({ kind: 'failure', key: attempt.key, attempts: [attempt] }) - 1
  }

  failureEntry(entry: ConversationEntry) {
    if (!isJsonObject(entry.data)) return
    const reason = nonEmptyString(entry.data.reason)
    const taskId = entry.data.taskId
    if (!reason || !isSafePositiveInt(taskId)) return
    this.entryIds.push(entry.id)
    this.retry()
    const detail = nonEmptyString(entry.data.detail)
    const message = detail ? `${reason}: ${detail}` : reason
    const time = readPositiveTs(entry.data.createdAt) ?? readPositiveTs(entry.createdAt)
    this.timing.advance(time)
    const at = this.failure(omitUndefined({ key: `failure:${entry.id}`, entryId: entry.id, taskId, message, time }))
    this.pending = { at, partial: [] }
  }

  process(range: ProcessRange, shared = false) {
    this.retry()
    if (!shared) this.entryIds.push(range.fromEntryId)
    this.timing.message(range.startedAt)
    this.timing.advance(range.endedAt)
    this.output.segments.push(range)
  }

  results(entry: ConversationEntry) {
    this.entryIds.push(entry.id)
    this.timing.advance(entry.createdAt)
    if (!Array.isArray(entry.model)) return
    for (const [index, message] of entry.model.entries()) {
      if (!isJsonObject(message) || (message.role !== 'toolResult' && message.role !== 'tool')) continue
      this.output.tools.result(entry, index, message)
    }
  }

  assistant(
    entry: ConversationEntry, model: AssistantModelIdentity | undefined, matches: ReadonlyMap<string, ExternalTurnTrace | undefined>,
    deferred: Map<number, SteeredTimelineItem>, times: ReadonlyMap<number, number>,
  ) {
    this.entryIds.push(entry.id)
    const createdAt = readPositiveTs(entry.createdAt)
    const identity = mergeModel(this.model, model)
    if (!Array.isArray(entry.model)) {
      this.model = identity
      this.timing.message(createdAt)
      return
    }
    let sawMessage = false
    for (const [index, msg] of entry.model.entries()) {
      if (!isAssistantMessage(msg)) continue
      sawMessage = true
      this.retry()
      const failed = isFailedMsg(msg)
      const timestamp = readPositiveTs(msg.timestamp) ?? createdAt
      const durationMs = nonNegativeFinite(msg.durationMs)
      this.timing.message(timestamp, durationMs, failed)
      const trace = matches.get(`${entry.id}:${index}`)
      // Failed messages cannot execute calls or claim external events. Keep their provisional
      // output outside the committed stream so retry never has to delete or reindex anything.
      const writer = failed ? this.output.failedAttempt() : this.output
      writer.append({
        source: 'history', entry, index, failed, timestamp, durationMs, stopReason: nonEmptyString(msg.stopReason),
        content: typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : Array.isArray(msg.content) ? msg.content : [],
        trace, steers: resolveSteeredAnchors(trace?.steeredInputs, deferred, times),
      })
      if (failed) {
        const at = msg.stopReason === 'error' ? this.failure(omitUndefined({
          key: `failure:${entry.id}:${index}`, entryId: entry.id, taskId: entry.taskId, message: nonEmptyString(msg.errorMessage)?.trim(),
          model, time: timestamp, durationMs,
        })) : this.output.segments.length
        this.pending = { at, partial: writer.segments, durationMs, model: identity }
        continue
      }
      this.model = identity
      const responseId = nonEmptyString(msg.responseId)?.trim()
      const taskId = Number.isFinite(entry.taskId) ? entry.taskId : trace?.taskId
      if (responseId || trace || taskId !== undefined) this.responses.push({ taskId, responseId, traceId: trace?.turnId })
    }
    if (!sawMessage) this.model = identity
  }
}

interface Projection {
  previousKey?: string
  frame?: SegmentWriter
  model?: TurnModel
  live?: boolean
  retrying?: boolean
}

export function emitTurn(items: TimelineItem[], facts: TurnFacts | null, projection: Projection = {}) {
  const { previousKey, live = false, retrying = live } = projection
  const output = projection.frame ?? facts?.output
  if (!output) return
  const { cuts } = output
  const pending = retrying ? undefined : facts?.pending
  const model = (projection.model ?? pending?.model ?? facts?.model)?.display
  const segments = pending?.partial.length
    ? output.segments.slice(0, pending.at).concat(pending.partial, output.segments.slice(pending.at))
    : output.segments
  const key = () => facts?.replySource ? `turn:reply:${facts.entryIds[0]}` : `turn:${items.at(-1)?.key ?? previousKey ?? 'root'}`
  const turnKey = key()
  let steerEntryId: number | undefined
  let start = 0
  let last: AssistantTurn | undefined
  const emit = (end: number, active: boolean) => {
    if (end <= start) return
    const chunk = segments.slice(start, end)
    if (active) {
      for (const [index, segment] of chunk.entries()) {
        if (segment.kind === 'tool' && segment.tool.status === 'unknown') {
          chunk[index] = { ...segment, tool: { ...segment.tool, status: 'running' } }
        }
      }
    }
    last = {
      kind: 'assistant', key: key(), entryIds: facts?.entryIds.slice() ?? [], segments: chunk, live: active,
      ...(facts?.replySource && { replySource: facts.replySource }), ...(facts?.replyRenderer && { replyRenderer: facts.replyRenderer }),
      ...(cuts.length ? { turnKey, steerEntryId, isFinalChunk: false } : {}), ...(model ? { model } : {}),
    }
    items.push(last)
    start = end
  }
  for (const cut of cuts) {
    emit(cut.at, false)
    items.push(cut.item)
    steerEntryId = cut.item.entryId
  }
  emit(segments.length, live)
  if (!last) return
  // A steer can be the last event. Only the last non-empty chunk owns turn metadata.
  if (cuts.length) last.isFinalChunk = true
  if (facts) Object.assign(last, turnDurations(facts.timing, facts.pending?.durationMs, retrying))
  if (pending) last.endedWithFailure = true
  if (pending?.partial.length) last.interrupted = true
}

function applicableTrace(facts: TurnFacts | null, live?: ConversationLive, trace?: ExternalTurnTrace | null) {
  if (!trace) return
  const generation = live?.generation
  if (generation && trace.taskId !== undefined && generation.taskId !== trace.taskId) return
  if (generation && trace.attempt !== undefined && generation.attempt !== trace.attempt) return
  const taskId = trace.taskId ?? generation?.taskId
  if (facts?.responses.some(response => taskId !== undefined && response.taskId !== undefined
    ? taskId === response.taskId
    : trace.turnId === response.responseId || trace.turnId === response.traceId)) return
  return trace
}

export function projectTail(
  prefix: SettledTimelinePrefix, working: boolean, live?: ConversationLive, external?: ExternalTurnTrace | null,
) {
  const items: TimelineItem[] = []
  let { items: history, tail } = prefix
  const previous = history.at(-1)
  // An archived publication can arrive before the final quiet generation and live trace disappear.
  if (!tail && previous?.kind === 'assistant' && previous.replySource) {
    const task = previous.segments.find(s => s.kind === 'text')?.response.taskId
    if (!working || !live?.generation || task === undefined || task === live.generation.taskId) return { history, items }
  }
  let model = (working ? undefined : tail?.pending?.model) ?? tail?.model
  let frame: SegmentWriter | undefined
  // Failed output is authoritative once idle. A leftover frame has its own ordinals and
  // content offsets, which cannot be interleaved with the failed attempt's partial output.
  const stale = !working && tail?.pending
  if (!stale && (live || (working && external))) {
    const last = tail?.output.last?.response
    const generation = live?.generation
    // A committed final answer supersedes both stale narration and its model, but receipts can still arrive.
    const committed = generation && last?.taskId === generation.taskId && last.state === 'settled' && last.stopReason === 'stop'
    const next = committed ? undefined : parseLiveModelIdentity(live)
    if (tail && changesModel(model, next)) {
      emitTurn(items, tail, { previousKey: history.at(-1)?.key, retrying: working })
      tail = null
      model = undefined
    }
    if (next) model = mergeModel(model, next)
    frame = new SegmentWriter(prefix.lookupToolView, tail?.output)
    if (committed && live) {
      frame.tools.live(live.tools, generation.taskId)
    } else {
      const trace = applicableTrace(tail, live, external)
      const lifted = liftLiveSteers(history, prefix.steerTimes, trace?.steeredInputs)
      history = lifted.history
      frame.append({ source: 'frame', live, working, content: generation?.message?.content ?? [], trace, steers: lifted.steers })
    }
  }
  emitTurn(items, tail, { previousKey: history.at(-1)?.key, frame, model, live: working })
  return { history, items }
}
