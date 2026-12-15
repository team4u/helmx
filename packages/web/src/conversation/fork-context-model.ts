/** Pure fork-context partitioning and folding policy (zero React/DOM deps). */
import type { ConversationForkSource, ConversationSummary } from '@helmx/protocol/browser'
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

export function isEntryInInheritedForkContext(entryId: string | undefined, anchorEntryId: number | undefined): boolean {
  if (anchorEntryId === undefined) return false
  const n = parsePositiveEntryId(entryId)
  return n !== undefined && n <= anchorEntryId
}

export function isInheritedTimelineItem(item: TimelineItem, anchorEntryId: number): boolean {
  if (item.kind === 'human') return item.queuedMode === undefined && isEntryInInheritedForkContext(item.entryId, anchorEntryId)
  if (item.kind === 'divider') return isEntryInInheritedForkContext(item.entryId, anchorEntryId)
  if (item.kind === 'plugin-card') {
    if (item.queuedMode !== undefined) return false
    if (item.entries !== undefined && item.entries.length > 0) {
      return item.entries.every((e) => {
        const n = parsePositiveEntryId(e.id)
        return n !== undefined && n <= anchorEntryId
      })
    }
    return isEntryInInheritedForkContext(item.entryId, anchorEntryId)
  }
  if (item.live) return false
  let maxId = 0
  for (const rawId of item.entryIds) {
    const n = parsePositiveEntryId(rawId)
    if (n !== undefined && n > maxId) maxId = n
  }
  return maxId > 0 && maxId <= anchorEntryId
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
