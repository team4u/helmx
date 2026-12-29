import { CONVERSATION_TREE_DEFAULT_LIMIT, type ConversationTreeRow } from '@helmx/protocol/browser'
import { isConversationBulkSelectable } from '../shell/sidebar-model.js'
export type { QueryPosition as OverviewPosition } from '../lib/store/use-conversation-query.js'

export const OVERVIEW_HOT_ROW_BUDGET = 5 * CONVERSATION_TREE_DEFAULT_LIMIT

export function overviewCardHeight(bucket: ConversationTreeRow['bucket'], child: boolean): number {
  return child ? 90 : bucket === 'needs_attention' ? 170 : bucket === 'running' ? 145 : bucket === 'unread_done' ? 120 : 90
}

export const overviewWindow = {
  budget: OVERVIEW_HOT_ROW_BUDGET,
  // Keyboard navigation must skip disabled cells before their cards have been read again.
  slot: (row: ConversationTreeRow) => ({ id: row.rowId, estimate: overviewCardHeight(row.bucket, !!row.childMatch),
    disabled: !!row.childMatch || !isConversationBulkSelectable(row.root) }),
}
