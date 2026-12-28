import type { ConversationSummary } from '@helmx/protocol/browser'

export { CONVERSATION_TREE_MAX_ANCESTORS as MAX_ANCESTRY_DEPTH } from '@helmx/protocol/browser'

export function collectSubtreeIds(conversations: ConversationSummary[], conversationId: number): Set<number> {
  const childrenOf = new Map<number, number[]>()
  for (const conv of conversations) {
    if (conv.parentConversationId === undefined) continue
    const list = childrenOf.get(conv.parentConversationId)
    if (list === undefined) childrenOf.set(conv.parentConversationId, [conv.id])
    else list.push(conv.id)
  }
  const subtree = new Set<number>([conversationId])
  const queue = [conversationId]
  for (let i = 0; i < queue.length; i++) {
    for (const child of childrenOf.get(queue[i]!) ?? []) {
      if (!subtree.has(child)) { subtree.add(child); queue.push(child) }
    }
  }
  return subtree
}
