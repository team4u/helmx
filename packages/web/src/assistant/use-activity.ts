import { useMemo } from 'react'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { collectChanges } from './activity-model.js'

export function useActivity(activity: ConversationActivity, related?: ReadonlySet<number>, completed?: ReadonlyMap<number, number>, changeIds?: ReadonlySet<number>) {
  const { global, directoryIssue, trees, directories, pending, background, viewed, asks } = activity
  // Keep the actual reading target for receipts. Only the changes list spans all trees.
  const scope = useMemo(() => related && activity.scope ? { ...activity.scope, project: undefined } : global ? undefined : activity.scope,
    [related, global, activity.scope])
  const items = useMemo(() => scope && directoryIssue ? [] : collectChanges({ trees, directories, scope, pending, background, related, completed, viewed, asks }),
    [scope, directoryIssue, trees, directories, pending, background, viewed, asks, related, completed])
  const count = useMemo(() => {
    // Keep each pending decision addressable, but count a peer's message receipts only once.
    const extra = new Set(changeIds)
    let changes = 0
    for (const item of items) {
      if (item.kind === 'running') continue
      extra.delete(item.root.id)
      changes++
    }
    return changes + extra.size
  }, [items, changeIds])
  return { items, count, scope, directoryIssue }
}
