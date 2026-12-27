import { isJsonObject, type ConversationEntry } from '@helmx/protocol/browser'
import type { QualifiedToolView } from './timeline-plugins.js'
import type { AssistantTurn, ProcessRange, TimelineItem } from './timeline-model.js'

export const isSafePositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
export const nonEmptyString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)
export const nonNegativeFinite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
export const readPositiveTs = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)
export const isAssistantMessage = (m: unknown): m is Record<string, unknown> => isJsonObject(m) && m.role === 'assistant'
const FAILED_STOP_REASONS: ReadonlySet<string> = new Set(['error', 'aborted', 'deferred'])
export const isFailedMsg = (m: Record<string, unknown>): boolean => typeof m.stopReason === 'string' && FAILED_STOP_REASONS.has(m.stopReason)

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function parseProcessRange(entry: ConversationEntry, toolViews?: readonly QualifiedToolView[]): ProcessRange {
  const { id } = entry
  const data = entry.kind === 'helmx.process' ? entry.data : entry.process
  if (!isSafePositiveInt(id) || !isJsonObject(data) || !isSafePositiveInt(data.throughEntryId) || data.throughEntryId < id ||
      !isCount(data.toolCount) || !isCount(data.thinkingCount)) throw new Error(`Invalid process summary at entry ${id}`)
  return {
    kind: 'range', key: `process:${id}`, fromEntryId: id, throughEntryId: data.throughEntryId, toolViews,
    toolCount: data.toolCount, thinkingCount: data.thinkingCount,
    startedAt: readPositiveTs(data.startedAt), endedAt: readPositiveTs(data.endedAt),
  }
}

export function inProcessRange(range: Pick<ProcessRange, 'fromEntryId' | 'throughEntryId'>, entryId: number) {
  return entryId >= range.fromEntryId && entryId <= range.throughEntryId
}

export function containsProcessEntry(turn: AssistantTurn, entryId: number): boolean {
  return isSafePositiveInt(entryId) && turn.segments.some(segment => segment.kind === 'range' && inProcessRange(segment, entryId))
}

export function contentTextOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const b of content) if (isJsonObject(b) && b.type === 'text' && typeof b.text === 'string') text += b.text
  return text
}

export function filterRewoundEntries(entries: ReadonlyArray<ConversationEntry>): ConversationEntry[] {
  const rewindIds = new Set<number>()
  const ranges: Array<readonly [number, number]> = []
  for (const entry of entries) {
    if (entry.kind !== 'helmx.rewind') continue
    rewindIds.add(entry.id)
    const data = isJsonObject(entry.data) ? entry.data : undefined
    const markerId = entry.id
    const fromId = Number(data?.fromEntryId)
    const throughId = Number(data?.throughEntryId)
    if (isSafePositiveInt(fromId) && isSafePositiveInt(throughId) && throughId >= fromId && isSafePositiveInt(markerId) && markerId > throughId) {
      ranges.push([fromId, throughId])
    }
  }
  if (rewindIds.size === 0) return [...entries]
  return entries.filter((e) => {
    if (rewindIds.has(e.id)) return false
    if (ranges.length === 0) return true
    const id = e.id
    return !Number.isFinite(id) || !ranges.some(([from, through]) => id >= from && id <= through)
  })
}

export const buildActiveEntryIndex = (entries: ReadonlyArray<ConversationEntry>): Map<number, ConversationEntry> =>
  new Map(filterRewoundEntries(entries).map((e) => [e.id, e]))

export function resolveAssistantAnchorEntry(entryIds: ReadonlyArray<number>, entriesById: ReadonlyMap<number, ConversationEntry>): ConversationEntry | undefined {
  let lastAssistant: ConversationEntry | undefined
  let lastTextEntry: ConversationEntry | undefined
  for (const id of entryIds) {
    const entry = entriesById.get(id)
    if (entry?.kind !== 'pi.assistant') continue
    lastAssistant = entry
    if (Array.isArray(entry.model) && entry.model.some(m => isAssistantMessage(m) && contentTextOf(m.content))) lastTextEntry = entry
  }
  return lastTextEntry ?? lastAssistant
}

// Steered fragments share the same persisted entries. The preceding input gives each its own stable key.
export const timelineAnchorId = (item: TimelineItem): string =>
  item.kind === 'assistant' && item.turnKey ? item.key : String((item.kind === 'assistant' ? item.entryIds[0] : item.entryId) ?? item.key)

/** One rendered message may represent several durable entries, or none while queued. */
export function timelineEntryIds(item: TimelineItem): readonly number[] {
  if (item.kind === 'assistant') return item.entryIds
  if (item.kind === 'plugin-card' && item.entries?.length) return item.entries.map(entry => entry.id)
  return item.entryId === undefined ? [] : [item.entryId]
}

/** A persisted response may straddle several steers. Its final chunk owns the searchable answer. */
export function entryAnchorId(items: readonly TimelineItem[], entryId: number) {
  const target = items.find(item => item.kind === 'assistant' && containsProcessEntry(item, entryId))
    ?? items.findLast(item => timelineEntryIds(item).includes(entryId))
  return target && timelineAnchorId(target)
}
