import type { ConversationSummary } from './conversation.js'

// Display order only. A running tree still takes precedence over an unread result.
export const CONVERSATION_ACTIVITY_BUCKETS = ['needs_attention', 'unread_done', 'running', 'idle'] as const
export const CONVERSATION_SIGNAL_BUCKETS = CONVERSATION_ACTIVITY_BUCKETS.filter(bucket => bucket !== 'idle')
export const CONVERSATION_TREE_BUCKETS = [...CONVERSATION_ACTIVITY_BUCKETS, 'archived'] as const
export const CONVERSATION_TREE_DEFAULT_LIMIT = 50
export const CONVERSATION_TREE_MAX_LIMIT = 100
export const CONVERSATION_TREE_MAX_QUERY_LENGTH = 512
export const CONVERSATION_TREE_MAX_ANCESTORS = 32

export function conversationActivityBucket(
  facts: { hasWaiting: boolean; hasError: boolean; hasMachineActive: boolean }, unread: boolean, needsAttention = false,
): (typeof CONVERSATION_ACTIVITY_BUCKETS)[number] {
  if (facts.hasWaiting || facts.hasError || needsAttention) return 'needs_attention'
  if (facts.hasMachineActive) return 'running'
  return unread ? 'unread_done' : 'idle'
}

/** Quiet suppresses the content of a turn, never its execution signal. */
export function isConversationRunning(conversation: Pick<ConversationSummary, 'status'>): boolean {
  return conversation.status === 'working'
}

export function hasUnreadConversationResult(root: Pick<ConversationSummary, 'status' | 'unread'>): boolean {
  return root.status === 'done' && root.unread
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
