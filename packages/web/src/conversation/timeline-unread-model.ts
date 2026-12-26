/** Pure tail-message counting for ConversationTimeline unread updates. */
import type { ConversationEntry } from '@helmx/protocol/browser'
import type { TimelineItem } from './timeline-model.js'

const messageEntryIds = (item: Exclude<TimelineItem, { kind: 'divider' }>): ReadonlyArray<number> =>
  item.kind === 'assistant' ? item.entryIds : item.kind === 'plugin-card' && item.entries !== undefined ? item.entries.map((e) => e.id) : item.entryId === undefined ? [] : [item.entryId]

export function newTimelineMessages(
  prevItems: ReadonlyArray<TimelineItem>,
  nextItems: ReadonlyArray<TimelineItem>,
  prevEntries: ReadonlyArray<ConversationEntry> = [],
  nextEntries: ReadonlyArray<ConversationEntry> = [],
): TimelineItem[] {
  // Streaming normally replaces just the last turn. Avoid rebuilding the history index on each frame.
  if (prevItems === nextItems || (prevEntries === nextEntries && prevItems.length === nextItems.length &&
    nextItems.every((item, i) => item.key === prevItems[i]!.key))) return []
  const knownEntryIds = new Set(prevEntries.map((e) => e.id))
  const lastShared = nextEntries.findLastIndex((e) => knownEntryIds.has(e.id))
  for (let i = 0; i < lastShared; i++) knownEntryIds.add(nextEntries[i]!.id)

  const seenAssistantIds = new Set<number>()
  const seenKeys = new Set<string>()
  const seenMessageIds = new Set<number>()
  for (const item of prevItems) {
    if (item.kind === 'divider') continue
    seenKeys.add(item.kind === 'assistant' ? (item.turnKey ?? item.key) : item.key)
    const seen = item.kind === 'assistant' ? seenAssistantIds : seenMessageIds
    for (const id of messageEntryIds(item)) seen.add(id)
  }
  const added: TimelineItem[] = []
  for (const item of nextItems) {
    if (item.kind === 'divider') continue
    const ids = messageEntryIds(item)
    const seen = item.kind === 'assistant' ? seenAssistantIds : seenMessageIds
    const key = item.kind === 'assistant' ? (item.turnKey ?? item.key) : item.key
    const existed = seenKeys.has(key) || ids.some((id) => seen.has(id))
    const hasNewEntry = ids.length === 0 || ids.some((id) => !knownEntryIds.has(id))
    if (!existed && hasNewEntry) added.push(item)
    for (const id of ids) seen.add(id)
    seenKeys.add(key)
  }
  return added
}

export function countNewTimelineMessages(...args: Parameters<typeof newTimelineMessages>): number {
  return newTimelineMessages(...args).length
}
