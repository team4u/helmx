import type { ConversationSummary } from './conversation.js'
import type { ConversationTracking } from './ui.js'

export const CONVERSATION_TREE_BUCKETS = ['needs_attention', 'unread_done', 'running', 'quiet', 'archived'] as const
export const CONVERSATION_TREE_DEFAULT_LIMIT = 50
export const CONVERSATION_TREE_MAX_LIMIT = 100
export const CONVERSATION_TREE_MAX_QUERY_LENGTH = 512
export const CONVERSATION_TREE_MAX_ANCESTORS = 32

export const CONVERSATION_TREE_STATUS_GROUPS = CONVERSATION_TREE_BUCKETS.flatMap(bucket =>
  bucket === 'quiet' ? ['following', bucket] as const : bucket)

export function conversationStatusGroup(bucket: (typeof CONVERSATION_TREE_BUCKETS)[number], tracking?: ConversationTracking) {
  return bucket === 'quiet' && tracking === 'open' ? 'following' : bucket
}

/** The host stamp excludes internal runs from the overview's foreground activity. */
export function isVisibleConversationRun(conversation: Pick<ConversationSummary, 'status' | 'quiet'>): boolean {
  return conversation.status === 'working' && conversation.quiet !== true
}

/** A quiet wake can retain an unread answer from a previous turn. */
export function isUnreadConversationResult(c: Pick<ConversationSummary, 'status' | 'quiet'> & { unread?: boolean }): boolean {
  return c.unread === true && (c.status === 'done' || c.status === 'working' && c.quiet === true)
}

/** Follow the same bounded lineage for list rows, notifications and approval targets. */
export function resolveConversationTreeRootId(
  byId: ReadonlyMap<number, Pick<ConversationSummary, 'parentConversationId'>>, conversationId: number,
): number {
  let current = conversationId
  let parent = byId.get(current)?.parentConversationId
  if (parent === undefined) return current
  const visited = new Set([current])
  for (let depth = 0; depth < CONVERSATION_TREE_MAX_ANCESTORS && parent !== undefined; depth++) {
    if (visited.has(parent) || !byId.has(parent)) break
    visited.add(parent)
    current = parent
    parent = byId.get(current)?.parentConversationId
  }
  return current
}
