import { isJsonObject, type ConversationEntry, type ExternalTurnSteeredInput, type ExternalTurnToolStep, type ExternalTurnTrace } from '@helmx/protocol/browser'
import type { HumanInputItem, PluginCardItem, TimelineItem } from './timeline-model.js'

const FAILED_STOP_REASONS: ReadonlySet<string> = new Set(['error', 'aborted', 'deferred'])
const EXTERNAL_TRACE_TIMESTAMP_TOLERANCE_MS = 5_000
export const readPositiveTs = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)
export const isAssistantMessage = (m: unknown): m is Record<string, unknown> => isJsonObject(m) && m.role === 'assistant'
export const isFailedMsg = (m: Record<string, unknown>): boolean => typeof m.stopReason === 'string' && FAILED_STOP_REASONS.has(m.stopReason)

export type SteeredTimelineItem = HumanInputItem | PluginCardItem
export interface ResolvedSteeredAnchor { readonly afterContentIndex: number; readonly item: SteeredTimelineItem; readonly placementTs?: number }

// The entry time orders a steer relative to tools. Its input time can be much earlier.
const entryCreatedAtByItem = new WeakMap<TimelineItem, number>()

export const recordItemCreatedAt = (item: TimelineItem, entry: ConversationEntry) => {
  const user = entry.model?.find(message => isJsonObject(message) && message.role === 'user')
  const ts = readPositiveTs(isJsonObject(user) ? user.timestamp : undefined) ?? readPositiveTs(entry.createdAt)
  if (ts !== undefined) entryCreatedAtByItem.set(item, ts)
}

export function resolveSteeredAnchors(steered: ReadonlyArray<ExternalTurnSteeredInput> | undefined, available: Map<number, SteeredTimelineItem> | undefined): ResolvedSteeredAnchor[] {
  if (!steered?.length || !available?.size) return []
  const out: ResolvedSteeredAnchor[] = []
  for (const raw of steered) {
    const entryId = raw?.entryId
    const idx = raw?.afterContentIndex
    if (!entryId || typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0) continue
    const item = available.get(entryId)
    if (!item) continue
    available.delete(entryId)
    const placementTs = entryCreatedAtByItem.get(item)
    out.push({ afterContentIndex: idx, item, placementTs })
  }
  if (out.length > 1) out.sort((a, b) => a.afterContentIndex - b.afterContentIndex)
  return out
}

function matchSettledExternalTrace(
  traces: ReadonlyArray<ExternalTurnTrace>,
  used: Set<ExternalTurnTrace>,
  entry: ConversationEntry,
  msg: Record<string, unknown>,
  timestamp: number | undefined,
): ExternalTurnTrace | undefined {
  const responseId = typeof msg.responseId === 'string' ? msg.responseId.trim() : undefined
  const taskId = Number.isFinite(entry.taskId) ? entry.taskId : undefined
  let attempt: ExternalTurnTrace | undefined, nearest: ExternalTurnTrace | undefined
  let bestDelta = Infinity
  for (const trace of traces) {
    if (used.has(trace)) continue
    if (responseId && responseId === trace.turnId) return trace
    if (taskId !== undefined && trace.taskId !== undefined) {
      if (taskId === trace.taskId && (!attempt || (trace.attempt ?? 0) >= (attempt.attempt ?? 0))) attempt = trace
      continue
    }
    const time = readPositiveTs(trace.assistantTimestamp)
    if (timestamp === undefined || time === undefined || attempt) continue
    const delta = Math.abs(time - timestamp)
    if (delta <= EXTERNAL_TRACE_TIMESTAMP_TOLERANCE_MS && delta < bestDelta) {
      nearest = trace
      bestDelta = delta
    }
  }
  return attempt ?? nearest
}

const isLiftablePrefixSteered = (item: TimelineItem): item is SteeredTimelineItem & { entryId: number } =>
  (item.kind === 'human' || (item.kind === 'plugin-card' && (item.entries?.length ?? 0) <= 1)) && item.entryId !== undefined

// Claim inputs before their cards can coalesce. The same match must then supply the tools and anchors.
export function indexSettledTraces(entries: readonly ConversationEntry[], traces?: readonly ExternalTurnTrace[]) {
  const matches = new Map<string, ExternalTurnTrace>()
  const used = new Set<ExternalTurnTrace>(), eligible = new Set<number>(), claimed = new Set<number>()
  if (!traces?.length) return { matches, claimed, used }
  for (const entry of entries) {
    if (entry.kind === 'pi.reset' || entry.kind === 'pi.compaction') { eligible.clear(); continue }
    if (entry.kind === 'helmx.input' || entry.kind === 'pi.user') { eligible.add(entry.id); continue }
    if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) continue
    let hasNonFailed = false
    for (const [index, msg] of entry.model.entries()) {
      if (!isAssistantMessage(msg) || isFailedMsg(msg)) continue
      hasNonFailed = true
      const matched = matchSettledExternalTrace(traces, used, entry, msg, readPositiveTs(msg.timestamp) ?? readPositiveTs(entry.createdAt))
      if (!matched) continue
      used.add(matched)
      matches.set(`${entry.id}:${index}`, matched)
      for (const s of matched.steeredInputs ?? []) {
        const id = s?.entryId
        if (id && typeof s.afterContentIndex === 'number' && Number.isSafeInteger(s.afterContentIndex) && s.afterContentIndex >= 0 && eligible.has(id)) claimed.add(id)
      }
    }
    if (hasNonFailed) eligible.clear()
  }
  return { matches, claimed, used }
}

export function liftLiveSteers(items: TimelineItem[], steered?: readonly ExternalTurnSteeredInput[]) {
  if (!steered?.length) return { history: items, steers: [] }
  const available = new Map<number, SteeredTimelineItem>()
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'assistant' || item.kind === 'divider') break
    if (isLiftablePrefixSteered(item) && !available.has(item.entryId)) available.set(item.entryId, item)
  }
  const steers = resolveSteeredAnchors(steered, available)
  const lifted = new Set<TimelineItem>(steers.map(anchor => anchor.item))
  return { history: lifted.size ? items.filter(item => !lifted.has(item)) : items, steers }
}

/** Schedule each external event once. Same-index tools straddle the whole steer group by start time. */
export function scheduleTrace(
  contentLength: number, steps: readonly ExternalTurnToolStep[], steers: readonly ResolvedSteeredAnchor[],
  tool: (step: ExternalTurnToolStep) => void, input: (item: SteeredTimelineItem) => void,
) {
  const slots = new Map<number, { time: number; early: ExternalTurnToolStep[]; inputs: SteeredTimelineItem[]; late: ExternalTurnToolStep[] }>()
  const slot = (index: number) => {
    if (!slots.has(index)) slots.set(index, { time: Infinity, early: [], inputs: [], late: [] })
    return slots.get(index)!
  }
  for (const steer of steers) {
    const group = slot(steer.afterContentIndex)
    group.inputs.push(steer.item)
    group.time = Math.min(group.time, steer.placementTs ?? Infinity)
  }
  // Past the last content block only steers create boundaries. Unplaced tools keep their source order.
  const trailing = [...slots.keys()].filter(index => index >= contentLength)
  let hasTrailing = trailing.length > 0
  trailing.push(Infinity)
  for (const step of steps) {
    const at = Number.isFinite(step.afterContentIndex) ? step.afterContentIndex! : Infinity
    if (at >= contentLength) hasTrailing = true
    const index = Math.max(0, Math.ceil(at))
    if (index >= contentLength) {
      const boundary = trailing.find(i => i > at || (i === at && (!Number.isFinite(step.startedAt) || step.startedAt! < slot(i).time)))
      slot(boundary ?? Infinity).early.push(step)
    } else {
      const group = slot(index)
      const late = index === at && Number.isFinite(step.startedAt) && step.startedAt! >= group.time
      if (late) group.late.push(step)
      else group.early.push(step)
    }
  }
  const emit = (index: number) => {
    const group = slots.get(index)
    if (!group) return
    for (const step of group.early) tool(step)
    for (const item of group.inputs) input(item)
    for (const step of group.late) tool(step)
  }
  return { emit, finish: () => trailing.forEach(emit), hasTrailing }
}
