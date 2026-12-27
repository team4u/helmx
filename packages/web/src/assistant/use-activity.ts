import { useCallback, useMemo } from 'react'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { collectChanges } from './activity-model.js'

export function useActivity(activity: ConversationActivity, related?: ReadonlySet<number>, completed?: ReadonlyMap<number, number>) {
  const { global, directoryIssue, trees, directories, pending, background, tracking, work, unavailable, viewed, asks } = activity
  // Keep the actual reading target for receipts. Only the changes list spans all trees.
  const conversationId = activity.scope?.id
  const scope = useMemo(() => related && activity.scope ? { ...activity.scope, project: undefined } : global ? undefined : activity.scope,
    [related, global, activity.scope])
  const direct = useCallback((row: { ownerConversationId?: number; targetConversationId: number; sourceConversationId: number }) =>
    conversationId === row.ownerConversationId || conversationId === row.targetConversationId || conversationId === row.sourceConversationId, [conversationId])
  const items = useMemo(() => scope && directoryIssue ? [] : collectChanges({ trees, directories, scope, pending, background, tracking, related, completed, viewed, asks,
    work: related ? work.filter(row => direct({ ...row, targetConversationId: row.target.id })) : work }),
    [scope, directoryIssue, trees, directories, pending, background, tracking, work, viewed, asks, related, completed, direct])
  const missing = related ? unavailable.filter(direct) : unavailable
  const count = items.reduce((n, item) => item.kind === 'running' || item.kind === 'following' ? n : n + 1, missing.length)
  return { items, unavailable: missing, count, scope, directoryIssue }
}

export type Activity = ReturnType<typeof useActivity>
