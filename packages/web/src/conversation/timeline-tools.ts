import {
  isJsonObject, isPlainObject, sameJsonValue, type ConversationEntry, type ConversationLive, type ExternalTurnToolStep, type ToolResultTruncation,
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

type ToolFact = Partial<Omit<ToolTrace, 'key' | 'toolView' | 'artifactRef'>> & { taskId?: number } & (
  | { source: 'call' | 'result'; position: string }
  | { source: 'live' | 'external'; callId: string; toolName: string }
)

interface ToolSlot { readonly position: number; readonly taskId?: number }
type ToolIndex = ReadonlyMap<string, readonly ToolSlot[]>

// Slots point into the writer's own segment array. A frame inherits read-only positions and
// replaces whole segments, so neither a receipt nor late arguments can change the prefix.
export class TurnTools {
  private readonly slots = new Map<string, ToolSlot[]>()
  private readonly observed = { live: new Map<number, ToolFact>(), external: new Map<number, ToolFact>() }

  constructor(
    private readonly segments: AssistantSegment[],
    private readonly lookup?: ToolViewLookup,
    private readonly history?: ToolIndex,
  ) {}

  get index(): ToolIndex { return this.slots }

  call(block: Record<string, unknown>, entry: ConversationEntry, position: string, startedAt?: number) {
    const input = 'arguments' in block ? block.arguments : block.input
    this.record({
      source: 'call', position, input, startedAt, inputEntryId: entry.id, taskId: entry.taskId,
      callId: nonEmptyString(block.id) ?? nonEmptyString(block.callId), toolName: nonEmptyString(block.name),
      inputTruncated: isJsonObject(entry.data) && entry.data.truncated === true && isJsonObject(input) && input._truncated === true ? true : undefined,
    })
  }

  result(entry: ConversationEntry, index: number, message: Record<string, unknown>) {
    this.record({
      source: 'result', position: `${entry.id}:${index}`, callId: nonEmptyString(message.toolCallId), toolName: nonEmptyString(message.toolName),
      status: message.isError === true ? 'error' : 'done', resultText: contentTextOf(message.content),
      resultTruncation: readResultTruncation(message), resultEntryId: entry.id,
      presentationMeta: isPlainObject(message.details) ? message.details : undefined,
      endedAt: readPositiveTs(message.timestamp) ?? readPositiveTs(entry.createdAt), durationMs: nonNegativeFinite(message.durationMs),
    })
  }

  external(step: ExternalTurnToolStep, taskId?: number, traceEntryId?: number) {
    if (!nonEmptyString(step.callId) || !nonEmptyString(step.toolName)) return
    const isError = step.isError === true || step.status === 'error'
    const status = step.status === 'running' ? 'running' : isError ? 'error' : 'done'
    const startedAt = readPositiveTs(step.startedAt)
    const endedAt = readPositiveTs(step.endedAt)
    this.record({
      source: 'external', taskId, traceEntryId, callId: step.callId, toolName: step.toolName, input: step.input,
      startedAt, endedAt, durationMs: nonNegativeFinite(step.durationMs), status, isError,
      resultText: typeof step.resultText === 'string' ? step.resultText : undefined,
      presentationMeta: isPlainObject(step.presentationMeta) ? step.presentationMeta : undefined,
    })
  }

  live(tools: ConversationLive['tools'], taskId?: number) {
    for (const tool of tools) {
      if (!nonEmptyString(tool?.callId) || !nonEmptyString(tool.toolName)) continue
      this.record({
        source: 'live', taskId, callId: tool.callId, toolName: tool.toolName, status: tool.status, input: tool.input,
        resultText: contentTextOf(tool.result), startedAt: readPositiveTs(tool.startedAt),
      })
    }
  }

  private match(fact: ToolFact, slots: readonly ToolSlot[]) {
    if (fact.source === 'call') return
    let candidate: { position: number; tool: ToolTrace } | undefined
    let best = -Infinity
    for (const { position, taskId } of slots) {
      if (taskId !== undefined && fact.taskId !== undefined && fact.taskId !== taskId) continue
      const segment = this.segments[position]!
      if (segment.kind !== 'tool') continue
      const { tool } = segment
      if (fact.toolName && fact.toolName !== tool.toolName) continue
      if (fact.source === 'result') {
        // Native receipts have no arguments or start time. Settle the newest pending call.
        if (tool.status === 'unknown') candidate = { position, tool }
        continue
      }
      // A stale running observation can target an already committed row. Its terminal
      // observation still belongs there, even though the stored status never changed.
      const prior = this.observed[fact.source].get(position)
      if (prior && (prior.status !== 'running' || fact.status === 'running')) continue
      const input = prior?.input !== undefined ? prior.input : tool.input
      const start = prior?.startedAt ?? tool.startedAt
      const sameInput = input !== undefined && fact.input !== undefined ? sameJsonValue(input, fact.input) : undefined
      const sameStart = start !== undefined && fact.startedAt !== undefined ? start === fact.startedAt : undefined
      if (prior && (sameInput === false || sameStart === false)) continue
      // Partial snapshots can skip siblings. Prefer explicit identity, then unclaimed
      // slots in call order. A result-only transition can consume a running slot again.
      const matches = Number(sameInput === true) + Number(sameStart === true)
      const conflicts = Number(sameInput === false) + Number(sameStart === false)
      const rank = 2 * (matches - conflicts) + (prior ? 0 : 1)
      if (rank > best) {
        candidate = { position, tool }
        best = rank
      }
    }
    return candidate
  }

  private record(fact: ToolFact) {
    const { source, callId, input, status = 'unknown', startedAt, resultText, durationMs, endedAt } = fact
    const bucket = callId ? this.slots.get(callId) ?? this.history?.get(callId) ?? [] : []
    const match = this.match(fact, bucket)
    const position = match?.position ?? this.segments.length
    if (source === 'live' || source === 'external') this.observed[source].set(position, fact)
    const previous = match?.tool
    const fillInput = input !== undefined && previous?.input === undefined
    const complete = previous?.status === 'done' || previous?.status === 'error'
    if (complete && !fillInput) return
    const tool: ToolTrace = previous ? { ...previous } : {
      key: !callId && 'position' in fact ? `anonymous-tool:${fact.position}`
        : bucket.length ? `repeated-tool:${bucket.length}:${callId}` : `tool:${callId}`,
      toolName: fact.toolName ?? '(unknown tool)', status: 'unknown', isError: false,
    }
    if (!previous && callId) {
      const slots = this.slots.get(callId) ?? [...bucket]
      slots.push({ position, taskId: fact.taskId })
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
    if (fact.resultTruncation) tool.resultTruncation = fact.resultTruncation
    if (fact.resultEntryId !== undefined) tool.resultEntryId = fact.resultEntryId
    if (fact.traceEntryId !== undefined) tool.traceEntryId = fact.traceEntryId
    if (endedAt !== undefined) tool.endedAt = endedAt
    if (durationMs !== undefined) tool.durationMs = durationMs
    else if (source === 'external' && status !== 'running' && endedAt !== undefined && tool.startedAt !== undefined && endedAt >= tool.startedAt) {
      tool.durationMs = endedAt - tool.startedAt
    }
  }
}
