import { CONVERSATION_TREE_DEFAULT_LIMIT, type ConversationSummary, type ConversationTreeRow } from '@helmx/protocol/browser'

export const OVERVIEW_HOT_ROW_BUDGET = 5 * CONVERSATION_TREE_DEFAULT_LIMIT

// These are the fields required for eligibility and versioned batch mutations.
export type OverviewMutationRoot = Pick<ConversationSummary, 'id' | 'ownedBy' | 'status' | 'parentConversationId' | 'pinned' | 'unread' | 'tags' | 'stateChangeSeq'>
export type OverviewSelectionRoot = Pick<ConversationTreeRow, 'bucket' | 'subtreeRevision' | 'descendantCount'> & {
  root: OverviewMutationRoot
  groupKey: string
  projectionRevision?: string
  seq: number
}

export function mutationRoot({ id, ownedBy, status, parentConversationId, pinned, unread, tags, stateChangeSeq }: OverviewMutationRoot): OverviewMutationRoot {
  return { id, ownedBy, status, parentConversationId, pinned, unread, tags, stateChangeSeq }
}

export function selectionRoot(row: ConversationTreeRow, seq: number, groupKey: string, projectionRevision?: string): OverviewSelectionRoot | undefined {
  if (row.childMatch || row.rowId !== row.root.id || row.root.parentConversationId !== undefined) return
  return { root: mutationRoot(row.root), bucket: row.bucket, subtreeRevision: row.subtreeRevision, descendantCount: row.descendantCount, seq, groupKey, projectionRevision }
}

export interface OverviewSlot {
  id: number
  estimate: number
  selection?: OverviewSelectionRoot
}

export interface OverviewPosition {
  groupKey: string
  index: number
  id?: number
}

type AnchorCandidate = OverviewPosition & { id: number }

export interface OverviewAnchor extends AnchorCandidate {
  offset: number
  neighbors?: readonly AnchorCandidate[]
}

export function overviewCardHeight(bucket: ConversationTreeRow['bucket'], child: boolean): number {
  return child ? 90 : bucket === 'needs_attention' ? 170 : bucket === 'running' ? 145 : bucket === 'unread_done' ? 120 : 90
}
