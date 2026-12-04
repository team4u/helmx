/**
 * Pure fork-context partitioning and folding policy for ConversationTimeline & ConversationPane
 * (plain .ts, zero React/DOM deps, directly unit-testable).
 *
 * Uses the universal `conversation.forkedFrom.entryId` contract (zero plugin-ID special cases):
 * - Entries with numeric IDs `<= forkedFrom.entryId` belong to the inherited parent prefix;
 * - Entries strictly after `forkedFrom.entryId`, queued inputs, and live turns belong to this branch;
 * - Non-human forks (`ownedBy === 'helmx'`: `/btw`, forked subagents, forked swarm/worktree workers)
 *   default to collapsed once the branch has content or is actively running;
 * - Human manual forks (`ownedBy !== 'helmx'`) default to expanded with a clear fork boundary and
 *   optional manual collapse once the branch has content.
 */
import type { ConversationForkSource, ConversationSummary } from '@helmx/protocol/browser'
import type { TimelineItem } from './timeline-types.js'

const POSITIVE_INT_RE = /^[1-9]\d*$/

export interface ForkContextPartition {
  /** Validated positive numeric fork anchor entry ID; undefined when conversation has no usable anchor. */
  readonly anchorEntryId: number | undefined
  /** Contiguous prefix of timeline items inherited from the fork source (`entryId <= anchorEntryId`). */
  readonly inheritedItems: ReadonlyArray<TimelineItem>
  /** Timeline items belonging strictly to this branch (`entryId > anchorEntryId`, queued, or live). */
  readonly branchItems: ReadonlyArray<TimelineItem>
}

export interface ForkContextCollapseGuard {
  readonly isWorking: boolean
  readonly sendingPending?: boolean
}

/** Parse a positive safe integer entry ID from a timeline string ID (rejects `queued:*`, `live:*`, etc.). */
export function parsePositiveEntryId(raw: string | undefined): number | undefined {
  if (raw === undefined || !POSITIVE_INT_RE.test(raw)) return undefined
  const numeric = Number(raw)
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : undefined
}

/** Validate `forkedFrom.entryId` as a usable positive safe integer anchor. */
export function resolveForkAnchorEntryId(forkedFrom: ConversationForkSource | undefined): number | undefined {
  const entryId = forkedFrom?.entryId
  return typeof entryId === 'number' && Number.isSafeInteger(entryId) && entryId > 0 ? entryId : undefined
}

/** True when a single entry ID string belongs to the inherited prefix (`<= anchorEntryId`). */
export function isEntryInInheritedForkContext(
  entryId: string | undefined,
  anchorEntryId: number | undefined,
): boolean {
  if (anchorEntryId === undefined) return false
  const numeric = parsePositiveEntryId(entryId)
  return numeric !== undefined && numeric <= anchorEntryId
}

/** True when a normalized timeline item lies strictly within the inherited fork prefix (`<= anchorEntryId`). */
export function isInheritedTimelineItem(item: TimelineItem, anchorEntryId: number): boolean {
  if (item.kind === 'human') {
    if (item.queuedMode !== undefined) return false
    return isEntryInInheritedForkContext(item.entryId, anchorEntryId)
  }
  if (item.kind === 'divider') {
    return isEntryInInheritedForkContext(item.entryId, anchorEntryId)
  }
  if (item.kind === 'plugin-card') {
    if (item.queuedMode !== undefined) return false
    if (item.entries !== undefined && item.entries.length > 0) {
      let sawNumeric = false
      for (const entry of item.entries) {
        const numeric = parsePositiveEntryId(entry.id)
        if (numeric === undefined) return false
        sawNumeric = true
        if (numeric > anchorEntryId) return false
      }
      return sawNumeric
    }
    return isEntryInInheritedForkContext(item.entryId, anchorEntryId)
  }
  if (item.live) return false
  let maxId = 0
  for (const rawId of item.entryIds) {
    const numeric = parsePositiveEntryId(rawId)
    if (numeric !== undefined && numeric > maxId) {
      maxId = numeric
    }
  }
  return maxId > 0 && maxId <= anchorEntryId
}

/**
 * Partition chronological `TimelineItem[]` into inherited parent prefix vs branch suffix.
 * Preserves the input `items` array reference in `branchItems` when no inherited items are present.
 */
export function partitionForkTimelineItems(
  items: ReadonlyArray<TimelineItem>,
  forkedFrom: ConversationForkSource | undefined,
): ForkContextPartition {
  const anchorEntryId = resolveForkAnchorEntryId(forkedFrom)
  if (anchorEntryId === undefined || items.length === 0) {
    return { anchorEntryId, inheritedItems: [], branchItems: items }
  }
  let lastInheritedIdx = -1
  for (let i = 0; i < items.length; i++) {
    if (isInheritedTimelineItem(items[i]!, anchorEntryId)) {
      lastInheritedIdx = i
    }
  }
  if (lastInheritedIdx === -1) {
    return { anchorEntryId, inheritedItems: [], branchItems: items }
  }
  return {
    anchorEntryId,
    inheritedItems: items.slice(0, lastInheritedIdx + 1),
    branchItems: items.slice(lastInheritedIdx + 1),
  }
}

/**
 * Initial per-conversation collapse preference (evaluated once per conversation mount/switch so
 * in-place ownership promotion such as `/btw` "Save as chat" never unexpectedly explodes history).
 */
export function defaultForkContextCollapsed(
  conversation: Pick<ConversationSummary, 'ownedBy'> | undefined,
): boolean {
  return conversation?.ownedBy === 'helmx'
}

/**
 * Collapsing is permitted only when there is inherited history AND the branch itself has visible
 * content (or is actively running / sending), preventing a freshly forked conversation from
 * collapsing into an empty viewport.
 */
export function canCollapseForkContext(
  partition: ForkContextPartition,
  guard: ForkContextCollapseGuard,
): boolean {
  if (partition.anchorEntryId === undefined || partition.inheritedItems.length === 0) {
    return false
  }
  return partition.branchItems.length > 0 || guard.isWorking || guard.sendingPending === true
}
