import { useMemo } from 'react'
import type { GroupActivityProps } from '@helmx/plugin-client'
import { useAttentionTrees } from '../shell/use-attention-indicator.js'
import { overviewTreeBucket } from './overview-model.js'
import { useConversationGrouping } from './use-conversation-grouping.js'
import { useConversationTracking } from './use-conversation-tracking.js'

export function GroupActivityHost({ pluginId, directoryDoc, groupId, children }: GroupActivityProps & { pluginId: string }) {
  const { scope, directories, includeRoot } = useConversationGrouping('status', `groups:${pluginId}/${directoryDoc}/${groupId}`)
  const { attention } = useConversationTracking(directories, scope)
  const trees = useAttentionTrees()
  const counts = useMemo(() => {
    if (!scope?.group || !includeRoot) return
    let needsAttention = 0, running = 0
    for (const tree of trees) {
      if (tree.root.ownedBy === 'helmx' || !includeRoot(tree.root)) continue
      const bucket = overviewTreeBucket(tree, attention)
      if (bucket === 'needs_attention') needsAttention++
      if (bucket === 'running') running++
    }
    return { needsAttention, running }
  }, [trees, scope, includeRoot, attention])
  return children(counts)
}
