import { useMemo } from 'react'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { collectChanges } from './activity-model.js'

export function useActivity(activity: ConversationActivity, related?: ReadonlySet<number>, completed?: ReadonlyMap<number, number>) {
  const { global, directoryIssue, trees, directories, pending, background, tracking, viewed, asks } = activity
  // Keep the actual reading target for receipts. Only the changes list spans all trees.
  const scope = useMemo(() => related && activity.scope ? { ...activity.scope, project: undefined } : global ? undefined : activity.scope,
    [related, global, activity.scope])
  const items = useMemo(() => scope && directoryIssue ? [] : collectChanges({ trees, directories, scope, pending, background, tracking, related, completed, viewed, asks }),
    [scope, directoryIssue, trees, directories, pending, background, tracking, viewed, asks, related, completed])
  const count = items.reduce((n, item) => item.kind === 'running' || item.kind === 'following' ? n : n + 1, 0)
  return { items, count, scope, directoryIssue }
}
