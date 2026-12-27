import { isJsonObject, type ConversationEntry, type ExternalTurnSteeredInput, type ExternalTurnToolStep, type ExternalTurnTrace } from '@helmx/protocol/browser'
import { inputItem, parseHelmxInputData } from './timeline-input.js'
import type { HumanInputItem, PluginCardItem, TimelineItem } from './timeline-model.js'
import { isAssistantMessage, isFailedMsg, readPositiveTs } from './timeline-entries.js'

const EXTERNAL_TRACE_TIMESTAMP_TOLERANCE_MS = 5_000

export type SteeredTimelineItem = HumanInputItem | PluginCardItem
export interface ResolvedSteeredAnchor { readonly afterContentIndex: number; readonly item: SteeredTimelineItem; readonly placementTs?: number }

// The entry time orders a steer relative to tools. Its input time can be much earlier.
export function steerPlacementTime(entry: ConversationEntry) {
  const user = entry.model?.find(message => isJsonObject(message) && message.role === 'user')
  return readPositiveTs(isJsonObject(user) ? user.timestamp : undefined) ?? readPositiveTs(entry.createdAt)
}

export function resolveSteeredAnchors(
  steered: readonly ExternalTurnSteeredInput[] | undefined,
  available: Map<number, SteeredTimelineItem>,
  times: ReadonlyMap<number, number>,
): ResolvedSteeredAnchor[] {
  if (!steered?.length || !available.size) return []
  const out: ResolvedSteeredAnchor[] = []
  for (const raw of steered) {
    const entryId = raw?.entryId
    const idx = raw?.afterContentIndex
    if (!entryId || typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0) continue
    const item = available.get(entryId)
    if (!item) continue
    available.delete(entryId)
    const placementTs = times.get(entryId)
    out.push({ afterContentIndex: idx, item, placementTs })
  }
  if (out.length > 1) out.sort((a, b) => a.afterContentIndex - b.afterContentIndex)
  return out
}

interface TraceCandidate {
  key: string
  responseId?: string
  taskId?: number
  timestamp?: number
  eligible?: ReadonlySet<number>
}

// Drivers may restart their turn IDs for each task. Reserve actual traces, strongest
// evidence first, so a nearby timestamp cannot consume another message's exact match.
export function indexSettledTraces(entries: readonly ConversationEntry[], traces?: readonly ExternalTurnTrace[]) {
  const matches = new Map<string, ExternalTurnTrace | undefined>()
  const used = new Set<ExternalTurnTrace>(), claimed = new Set<number>()
  if (!traces?.length) return { matches, claimed, used }
  const responses: TraceCandidate[] = []
  let eligible = new Set<number>()
  for (const entry of entries) {
    if (entry.kind === 'pi.reset' || entry.kind === 'pi.compaction') { eligible = new Set(); continue }
    if (entry.kind === 'helmx.input' || entry.kind === 'pi.user') { eligible.add(entry.id); continue }
    if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) continue
    const before = responses.length
    for (const [index, msg] of entry.model.entries()) {
      if (!isAssistantMessage(msg) || isFailedMsg(msg)) continue
      responses.push({
        key: `${entry.id}:${index}`, eligible: entry.quiet || entry.replySource ? undefined : eligible,
        responseId: typeof msg.responseId === 'string' ? msg.responseId.trim() : undefined,
        taskId: Number.isFinite(entry.taskId) ? entry.taskId : undefined,
        timestamp: readPositiveTs(msg.timestamp) ?? readPositiveTs(entry.createdAt),
      })
    }
    if (responses.length !== before) eligible = new Set()
  }

  function claim(response: TraceCandidate, trace: ExternalTurnTrace) {
    used.add(trace)
    // Reserve the private trace so it cannot migrate to a nearby answer. Only the result is public.
    matches.set(response.key, response.eligible ? trace : undefined)
    if (!response.eligible) return
    for (const steer of trace.steeredInputs ?? []) {
      if (steer && response.eligible.has(steer.entryId) && Number.isSafeInteger(steer.afterContentIndex) && steer.afterContentIndex >= 0) claimed.add(steer.entryId)
    }
  }

  for (const scoped of [true, false]) {
    for (const response of responses) {
      if (!response.responseId || matches.has(response.key)) continue
      const exact = traces.find(trace => !used.has(trace) && trace.turnId === response.responseId && (scoped
        ? response.taskId !== undefined && response.taskId === trace.taskId
        : response.taskId === undefined || trace.taskId === undefined))
      if (exact) claim(response, exact)
    }
  }
  for (const response of responses) {
    if (response.taskId === undefined || matches.has(response.key)) continue
    let latest: ExternalTurnTrace | undefined
    for (const trace of traces) {
      if (used.has(trace) || response.taskId !== trace.taskId) continue
      if (!latest || (trace.attempt ?? 0) >= (latest.attempt ?? 0)) latest = trace
    }
    if (latest) claim(response, latest)
  }
  for (const response of responses) {
    if (response.timestamp === undefined || matches.has(response.key)) continue
    let nearest: ExternalTurnTrace | undefined, bestDelta = Infinity
    for (const trace of traces) {
      if (used.has(trace) || (response.taskId !== undefined && trace.taskId !== undefined)) continue
      const time = readPositiveTs(trace.assistantTimestamp)
      if (time === undefined) continue
      const delta = Math.abs(time - response.timestamp)
      if (delta <= EXTERNAL_TRACE_TIMESTAMP_TOLERANCE_MS && delta < bestDelta) {
        nearest = trace
        bestDelta = delta
      }
    }
    if (nearest) claim(response, nearest)
  }
  return { matches, claimed, used }
}

export function liftLiveSteers(items: TimelineItem[], times: ReadonlyMap<number, number>, steered?: readonly ExternalTurnSteeredInput[]) {
  if (!steered?.length) return { history: items, steers: [] }
  const available = new Map<number, SteeredTimelineItem>()
  const requested = new Set(steered.map(s => s?.entryId))
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'assistant' || item.kind === 'divider') break
    if (item.kind === 'plugin-card' && item.entries) {
      // The live anchor can arrive after adjacent plugin inputs were coalesced.
      if (!item.entries.some(entry => requested.has(entry.id))) continue
      for (const entry of item.entries) {
        const data = entry.kind === 'helmx.input' ? parseHelmxInputData(entry.data) : undefined
        available.set(entry.id, inputItem(entry, data, item.renderer))
      }
    } else if (item.entryId !== undefined) available.set(item.entryId, item)
  }
  const steers = resolveSteeredAnchors(steered, available, times)
  if (!steers.length) return { history: items, steers }
  const lifted = new Set(steers.map(anchor => anchor.item.entryId))
  const history: TimelineItem[] = []
  for (const item of items) {
    const group = item.kind === 'plugin-card' && item.entries
    if (!group || !group.some(entry => lifted.has(entry.id))) {
      if (item.kind === 'assistant' || item.kind === 'divider' || !lifted.has(item.entryId)) history.push(item)
      continue
    }
    const remaining = group.filter(entry => !lifted.has(entry.id))
    if (!remaining.length) continue
    const first = available.get(remaining[0]!.id)!
    if (first.kind === 'plugin-card' && remaining.length > 1) first.entries = remaining
    history.push(first)
  }
  return { history, steers }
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
