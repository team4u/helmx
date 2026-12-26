import {
  isJsonObject, isPlainObject, type ConversationEntry, type ConversationLive, type ExternalTurnToolStep, type ToolResultTruncation,
} from '@helmx/protocol/browser'
import { contentTextOf, nonEmptyString, nonNegativeFinite, readPositiveTs } from './timeline-entries.js'
import type { AssistantSegment, ToolTrace } from './timeline-model.js'
import type { ToolViewLookup } from './timeline-plugins.js'

export function* turnTools(segments: readonly AssistantSegment[]) {
  for (const segment of segments) {
    if (segment.kind === 'tool') yield segment.tool
  }
}

const SPILL_ID_RE = /\[Artifact\]\s+id=([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/
const ART_REF_RE = /\bart_[A-Za-z0-9_-]{1,127}\b/

export function readResultTruncation(message: unknown): ToolResultTruncation | undefined {
  if (!isJsonObject(message) || message['truncated'] !== true) return undefined
  const totalChars = nonNegativeFinite(message['totalChars'])
  const totalLines = nonNegativeFinite(message['totalLines'])
  return { truncated: true, ...(totalChars !== undefined ? { totalChars } : {}), ...(totalLines !== undefined ? { totalLines } : {}) }
}

export const detectArtifactRef = (text: string | undefined): string | undefined =>
  typeof text === 'string' && text !== '' ? (SPILL_ID_RE.exec(text)?.[1] ?? ART_REF_RE.exec(text)?.[0]) : undefined

type ToolFact = Partial<Omit<ToolTrace, 'key' | 'toolView' | 'artifactRef'>> & (
  | { source: 'call' | 'result'; position: string }
  | { source: 'live' | 'external'; callId: string; toolName: string }
)

type ToolIndex = ReadonlyMap<string, readonly number[]>

// Slots point into the writer's own segment array. A frame inherits read-only positions and
// replaces whole segments, so neither a receipt nor late arguments can change the prefix.
export class TurnTools {
  private readonly slots = new Map<string, number[]>()
  private readonly matched = { live: new Set<number>(), external: new Set<number>() }

  constructor(
    private readonly segments: AssistantSegment[],
    private readonly lookup?: ToolViewLookup,
    private readonly history?: ToolIndex,
  ) {}

  get index(): ToolIndex { return this.slots }

  call(block: Record<string, unknown>, entry: ConversationEntry, position: string, startedAt?: number) {
    const input = 'arguments' in block ? block.arguments : block.input
    this.record({
      source: 'call', position, input, startedAt, inputEntryId: entry.id,
      callId: nonEmptyString(block.id) ?? nonEmptyString(block.callId), toolName: nonEmptyString(block.name),
      inputTruncated: isJsonObject(entry.data) && entry.data.truncated === true && isJsonObject(input) && input._truncated === true ? true : undefined,
    })
  }

  result(entry: ConversationEntry, index: number, message: Record<string, unknown>) {
    return this.record({
      source: 'result', position: `${entry.id}:${index}`, callId: nonEmptyString(message.toolCallId), toolName: nonEmptyString(message.toolName),
      status: message.isError === true ? 'error' : 'done', resultText: contentTextOf(message.content),
      resultTruncation: readResultTruncation(message), resultEntryId: entry.id,
      presentationMeta: isPlainObject(message.details) ? message.details : undefined,
      endedAt: readPositiveTs(message.timestamp) ?? readPositiveTs(entry.createdAt), durationMs: nonNegativeFinite(message.durationMs),
    })
  }

  external(step: ExternalTurnToolStep) {
    if (!nonEmptyString(step.callId) || !nonEmptyString(step.toolName)) return
    const isError = step.isError === true || step.status === 'error'
    const status = step.status === 'running' ? 'running' : isError ? 'error' : 'done'
    const startedAt = readPositiveTs(step.startedAt)
    const endedAt = readPositiveTs(step.endedAt)
    const durationMs = nonNegativeFinite(step.durationMs) ?? (status !== 'running' && startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt ? endedAt - startedAt : undefined)
    return this.record({
      source: 'external', callId: step.callId, toolName: step.toolName, input: step.input,
      startedAt, endedAt, durationMs, status, isError,
      resultText: typeof step.resultText === 'string' ? step.resultText : undefined,
      presentationMeta: isPlainObject(step.presentationMeta) ? step.presentationMeta : undefined,
    })
  }

  live(tools: ConversationLive['tools']) {
    for (const tool of tools) {
      if (!nonEmptyString(tool?.callId) || !nonEmptyString(tool.toolName)) continue
      this.record({
        source: 'live', callId: tool.callId, toolName: tool.toolName, status: tool.status, input: tool.input,
        resultText: contentTextOf(tool.result), startedAt: readPositiveTs(tool.startedAt),
      })
    }
  }

  private match(fact: ToolFact, positions: readonly number[]) {
    if (fact.source === 'call') return
    let candidate: { position: number; tool: ToolTrace } | undefined
    for (const position of positions) {
      const segment = this.segments[position]!
      if (segment.kind !== 'tool') continue
      const { tool } = segment
      if (fact.toolName && fact.toolName !== tool.toolName) continue
      // Receipts settle the newest pending call. Snapshots list parallel slots in call order.
      if (fact.source === 'result') {
        if (tool.status === 'unknown') candidate = { position, tool }
      } else if (this.matched[fact.source].has(position)) {
        // A result-only event can finish the preceding running slot in the same snapshot.
        if (tool.status !== 'running' || fact.status === 'running' || fact.input !== undefined) continue
        if (fact.startedAt !== undefined && tool.startedAt !== undefined && fact.startedAt !== tool.startedAt) continue
        candidate = { position, tool }
      } else if (tool.status === 'running' || tool.status === 'unknown') {
        return { position, tool }
      } else {
        candidate = { position, tool }
      }
    }
    return candidate
  }

  private record(fact: ToolFact): ToolTrace | undefined {
    const { source, callId, input, status = 'unknown', startedAt, resultText, durationMs, endedAt } = fact
    const positions = callId ? this.slots.get(callId) ?? this.history?.get(callId) ?? [] : []
    const match = this.match(fact, positions)
    const position = match?.position ?? this.segments.length
    if (source === 'live' || source === 'external') this.matched[source].add(position)
    const previous = match?.tool
    const fillInput = input !== undefined && previous?.input === undefined
    const complete = previous?.status === 'done' || previous?.status === 'error'
    if (complete && !fillInput) return
    const tool: ToolTrace = previous ? { ...previous } : {
      key: !callId && 'position' in fact ? `anonymous-tool:${fact.position}`
        : positions.length ? `repeated-tool:${positions.length}:${callId}` : `tool:${callId}`,
      toolName: fact.toolName ?? '(unknown tool)', status: 'unknown', isError: false,
    }
    if (!previous && callId) {
      const slots = this.slots.get(callId) ?? [...positions]
      slots.push(position)
      this.slots.set(callId, slots)
      tool.callId = callId
    }
    if (fact.inputEntryId !== undefined) tool.inputEntryId = fact.inputEntryId
    if (fact.inputTruncated) tool.inputTruncated = true
    if (fillInput) tool.input = input
    if (fillInput || !tool.toolView) {
      const view = this.lookup?.(tool.toolName, tool.input)
      if (view) tool.toolView = view
    }
    this.segments[position] = { kind: 'tool', key: tool.key, tool }
    if (complete) return
    tool.status = status
    tool.isError = status === 'error' || fact.isError === true
    if (startedAt !== undefined) tool.startedAt = startedAt
    if (resultText) {
      tool.resultText = resultText
      tool.artifactRef = detectArtifactRef(resultText)
    }
    if (fact.presentationMeta) tool.presentationMeta = fact.presentationMeta
    if (fact.resultTruncation) {
      tool.resultTruncation = fact.resultTruncation
      tool.resultEntryId = fact.resultEntryId
    }
    if (endedAt !== undefined) tool.endedAt = endedAt
    if (durationMs !== undefined) tool.durationMs = durationMs
    return tool
  }
}
