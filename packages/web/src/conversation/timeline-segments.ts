import { isJsonObject, type ConversationEntry, type ConversationLive, type ExternalTurnTrace } from '@helmx/protocol/browser'
import { contentTextOf, nonEmptyString } from './timeline-entries.js'
import type { AssistantResponse, AssistantSegment, ThinkingTrace } from './timeline-model.js'
import type { ToolViewLookup } from './timeline-plugins.js'
import { TurnTools } from './timeline-tools.js'
import { scheduleTrace, type ResolvedSteeredAnchor, type SteeredTimelineItem } from './timeline-trace-order.js'

type Message = {
  content: readonly unknown[]
  trace?: ExternalTurnTrace
  steers: readonly ResolvedSteeredAnchor[]
} & (
  | { source: 'history'; entry: ConversationEntry; index: number; failed: boolean; stopReason?: string; timestamp?: number; durationMs?: number }
  | { source: 'frame'; live?: ConversationLive; working: boolean }
)

interface ResponseContent { response: AssistantResponse; text: string; thinking: string }
interface Cut { readonly at: number; readonly item: SteeredTimelineItem }
interface Cursor { text: number; thinking: number }

export interface SegmentFacts {
  readonly segments: readonly AssistantSegment[]
  readonly cuts: readonly Cut[]
  readonly cursor: Readonly<Cursor>
  readonly last?: ResponseContent
  readonly slots: TurnTools['index']
}

function overlaps(last: ResponseContent | undefined, response: AssistantResponse): ResponseContent | undefined {
  if (!last || last.response.state !== (response.state === 'tool' ? 'tool' : 'settled')) return
  const taskId = last.response.taskId
  if (taskId !== undefined && response.taskId !== undefined && taskId !== response.taskId) return
  return last
}

// Both sources write final segments. Cuts don't occupy a segment slot, so receipts can
// replace a tool even when it precedes several steers. Ordinals restart at each cut.
export class SegmentWriter {
  readonly segments: AssistantSegment[]
  readonly cuts: Cut[]
  readonly tools: TurnTools
  private cursor: Cursor
  private last?: ResponseContent

  constructor(lookup?: ToolViewLookup, base?: SegmentFacts) {
    this.segments = base?.segments.slice() ?? []
    this.cuts = base?.cuts.slice() ?? []
    this.cursor = base ? { ...base.cursor } : { text: 0, thinking: 0 }
    this.last = base?.last
    this.tools = new TurnTools(this.segments, lookup, base?.slots)
  }

  snapshot(): SegmentFacts {
    return { segments: this.segments, cuts: this.cuts, cursor: this.cursor, last: this.last, slots: this.tools.index }
  }

  get chunkTail() {
    return this.cuts.at(-1)?.at === this.segments.length ? undefined : this.segments.at(-1)
  }

  failedAttempt() {
    const writer = new SegmentWriter()
    writer.cursor = { ...this.cursor }
    return writer
  }

  append(message: Message) {
    const { content, trace, steers } = message
    const history = message.source === 'history' ? message : undefined
    const live = message.source === 'frame' ? message.live : undefined
    const working = message.source === 'frame' && message.working
    const taskId = history?.entry.taskId ?? live?.generation?.taskId ?? trace?.taskId
    const steps = trace?.toolSteps ?? []
    const events = steps.length || steers.length ? scheduleTrace(content.length, steps, steers, step => this.tools.external(step, taskId, history?.entry.id), item => {
      this.cuts.push({ at: this.segments.length, item })
      this.cursor = { text: 0, thinking: 0 }
    }) : undefined

    // A native tool block classifies the whole message, even while arguments are still
    // being drafted. External steps only mark positions in the content stream.
    const stopReason = history?.stopReason
    const nativeCall = content.some(part => isJsonObject(part) && (part.type === 'toolCall' || part.type === 'tool_use'))
    const callsTool = stopReason === 'toolUse' || nativeCall
    const response: AssistantResponse = {
      state: history?.failed ? 'failed' : callsTool ? 'tool' : history ? 'settled' : 'streaming',
      stopReason, taskId,
      ...(content.some(block => isJsonObject(block) && block.type === 'text' && block.truncated === true) ? { truncated: true } : {}),
    }
    const overlap = !history ? overlaps(this.last, response) : undefined
    const frameText = overlap && (contentTextOf(content) || live?.text)
    const repeat = !!frameText && overlap?.text.startsWith(frameText)
    const current = { response, text: '', thinking: '' }
    const addText = (text: string) => {
      current.text += text
      if (repeat) return
      const tail = this.chunkTail
      if (tail?.kind === 'text' && tail.response === response) tail.text += text
      else this.segments.push({ kind: 'text', key: `text:${this.cursor.text++}`, text, response, entryId: history?.entry.id })
    }
    let firstThought: ThinkingTrace | undefined
    let replayOffset = 0
    const addThinking = (text: string, active: boolean) => {
      if (history) current.thinking += text
      const key = `think:${this.cursor.thinking++}`
      const thinking = { key, text, active }
      firstThought ??= thinking
      this.segments.push({ kind: 'thinking', key, thinking, entryId: history?.entry.id })
    }
    const flatThinking = nonEmptyString(live?.thinking)
    const useFlat = flatThinking && !content.some(part => isJsonObject(part) && part.type === 'thinking' && nonEmptyString(part.thinking))
    if (useFlat && !overlap?.thinking.startsWith(flatThinking)) addThinking(flatThinking, false)
    for (const [index, block] of content.entries()) {
      events?.emit(index)
      if (!isJsonObject(block)) continue
      if (block.type === 'thinking') {
        const text = nonEmptyString(block.thinking)
        if (!text) continue
        // A reconnect can contain only the last few blocks. Match each prior occurrence once.
        const matchedAt = overlap?.thinking.indexOf(text, replayOffset) ?? -1
        if (matchedAt >= 0) replayOffset = matchedAt + text.length
        else addThinking(text, working && index === content.length - 1 && !events?.hasTrailing)
      } else if (block.type === 'text') {
        if (typeof block.text === 'string' && block.text) addText(block.text)
      } else if (history && !history.failed && (block.type === 'toolCall' || block.type === 'tool_use')) {
        const { entry, timestamp, durationMs } = history
        this.tools.call(block, entry, `${entry.id}:${history.index}:${index}`,
          timestamp !== undefined && durationMs !== undefined ? timestamp + durationMs : entry.createdAt)
      }
    }
    events?.finish()
    if (live) this.tools.live(live.tools, taskId)
    const flatText = !current.text && nonEmptyString(live?.text)
    if (flatText) addText(flatText)
    if (firstThought && nativeCall && !current.text && history?.durationMs) firstThought.responseDurationMs = history.durationMs
    if (working && useFlat && firstThought && this.chunkTail?.kind === 'thinking') {
      firstThought.active = !this.segments.some(s => s.kind === 'tool' && (s.tool.status === 'running' || s.tool.status === 'unknown'))
    }
    // A pure thought leaves the previous reply eligible for reconnect deduplication.
    if (history && !history.failed && (callsTool || current.text || !this.last)) this.last = current
  }
}
