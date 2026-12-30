import { compareConversationRecency, type ConversationSummary } from '@helmx/protocol'
import type { ConversationTreeSource } from '../runtime/conversation-tree-query.js'

export function conversationTreeFixture(rows: readonly ConversationSummary[]): ConversationTreeSource {
  const byId = new Map(rows.map(row => [row.id, row]))
  const read = (id: number) => byId.get(id)!
  return {
    ordered: [...rows].sort(compareConversationRecency),
    parents: rows.flatMap(({ id, parentConversationId }) => parentConversationId === undefined ? [] : [{ id, parentConversationId }])
      .sort((a, b) => b.id - a.id),
    read, meta: id => byId.get(id),
    hasActivity: ({ id }) => {
      const row = read(id)
      return row.status !== (row.unread ? 'done' : 'idle') || row.pendingAskCount > 0 || !!row.contextUsage?.compacting
    },
  }
}
