import { useMemo } from 'react'
import type { GroupActivityProps, GroupAttentionItem } from '@helmx/plugin-client'
import { useAttentionTrees } from '../shell/use-attention-indicator.js'
import { byRecency, overviewTreeBucket } from './overview-model.js'
import { useConversationGrouping } from './use-conversation-grouping.js'
import { useConversationTracking } from './use-conversation-tracking.js'

export function GroupActivityHost({ pluginId, directoryDoc, groupId, attentionLimit = 0, children }: GroupActivityProps & { pluginId: string }) {
  const { scope, directories, includeRoot } = useConversationGrouping('status', `groups:${pluginId}/${directoryDoc}/${groupId}`)
  const { attention } = useConversationTracking(directories, scope)
  const trees = useAttentionTrees()
  const counts = useMemo(() => {
    if (!scope?.group || !includeRoot) return
    const preview: GroupAttentionItem[] = []
    let needsAttention = 0, running = 0
    for (const tree of trees) {
      if (!includeRoot(tree.root)) continue
      const bucket = overviewTreeBucket(tree, attention)
      if (bucket === 'running') running++
      if (bucket !== 'needs_attention') continue
      needsAttention++
      if (attentionLimit <= 0) continue
      const { root, members, targetConversationId } = tree
      const at = preview.findIndex(row => byRecency(root, row.root) < 0)
      if (at === -1 && preview.length >= attentionLimit) continue
      const target = tree.hasWaiting ? members.find(c => c.id === targetConversationId)!
        : tree.hasError ? tree.representative : root
      preview.splice(at === -1 ? preview.length : at, 0, { root, target, tracked: attention.has(root.id) })
      if (preview.length > attentionLimit) preview.pop()
    }
    return { needsAttention, running, attention: preview }
  }, [trees, scope, includeRoot, attention, attentionLimit])
  return children(counts)
}
