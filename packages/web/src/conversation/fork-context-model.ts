/** Pure fork-context partitioning and folding policy (zero React/DOM deps). */
import type { ConversationForkSource, ConversationSummary } from '@helmx/protocol/browser'
import { timelineEntryIds } from './timeline-entries.js'
import { isQueuedTimelineItem } from './timeline-input.js'
import type { TimelineItem } from './timeline-model.js'

const POSITIVE_INT_RE = /^[1-9]\d*$/

export interface ForkContextPartition {
  readonly anchorEntryId: number | undefined
  readonly inheritedItems: ReadonlyArray<TimelineItem>
  readonly branchItems: ReadonlyArray<TimelineItem>
}

export interface ForkContextCollapseGuard {
  readonly isWorking: boolean
  readonly sendingPending?: boolean
}

export function parsePositiveEntryId(raw: string | undefined): number | undefined {
  if (raw === undefined || !POSITIVE_INT_RE.test(raw)) return undefined
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

export function resolveForkAnchorEntryId(forkedFrom: ConversationForkSource | undefined): number | undefined {
  const id = forkedFrom?.entryId
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : undefined
}

export function isEntryInInheritedForkContext(entryId: number | undefined, anchorEntryId: number | undefined): boolean {
  return entryId !== undefined && anchorEntryId !== undefined && entryId <= anchorEntryId
}

export function isInheritedTimelineItem(item: TimelineItem, anchorEntryId: number): boolean {
  if (isQueuedTimelineItem(item) || (item.kind === 'assistant' && item.live)) return false
  const ids = timelineEntryIds(item)
  return ids.length > 0 && ids.every(id => id <= anchorEntryId)
}

export function partitionForkTimelineItems(items: ReadonlyArray<TimelineItem>, forkedFrom: ConversationForkSource | undefined): ForkContextPartition {
  const anchorEntryId = resolveForkAnchorEntryId(forkedFrom)
  if (anchorEntryId === undefined || items.length === 0) return { anchorEntryId, inheritedItems: [], branchItems: items }
  let lastInheritedIdx = -1
  for (let i = 0; i < items.length; i++) {
    if (isInheritedTimelineItem(items[i]!, anchorEntryId)) lastInheritedIdx = i
  }
  if (lastInheritedIdx === -1) return { anchorEntryId, inheritedItems: [], branchItems: items }
  return { anchorEntryId, inheritedItems: items.slice(0, lastInheritedIdx + 1), branchItems: items.slice(lastInheritedIdx + 1) }
}

export const defaultForkContextCollapsed = (conversation: Pick<ConversationSummary, 'ownedBy'> | undefined): boolean =>
  conversation?.ownedBy === 'helmx'

export const canCollapseForkContext = (partition: ForkContextPartition, guard: ForkContextCollapseGuard): boolean =>
  partition.anchorEntryId !== undefined &&
  partition.inheritedItems.length > 0 &&
  (partition.branchItems.length > 0 || guard.isWorking || guard.sendingPending === true)
