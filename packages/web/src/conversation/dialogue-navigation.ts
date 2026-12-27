import type { ConversationEntry } from '@helmx/protocol/browser'
import { timelineAnchorId } from './timeline-entries.js'
import type { TimelineItem } from './timeline-model.js'

/** Only the first user message in an answered group is a navigation stop. */
export function dialogueNavigation(items: readonly TimelineItem[], entries: readonly ConversationEntry[]) {
  const groups = new Map(entries.map(entry => [entry.id, entry.readingTurnId]))
  const stops: number[] = []
  const positions = new Map<string, number>()
  let lastGroup: number | undefined
  for (const item of items) {
    if (item.kind === 'human' && item.origin === 'human' && item.entryId && !item.queuedMode) {
      const group = groups.get(item.entryId) ?? item.entryId
      if (group !== lastGroup) stops.push(item.entryId)
      lastGroup = group
    }
    positions.set(timelineAnchorId(item), stops.length - 1)
  }
  return {
    first: stops[0],
    previous(anchor?: string) {
      const index = anchor === undefined ? undefined : positions.get(anchor)
      return stops[(index ?? (stops.length - 1)) - 1]
    },
  }
}
