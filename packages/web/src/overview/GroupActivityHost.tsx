import { useMemo } from 'react'
import type { GroupActivityProps, GroupAttentionItem } from '@helmx/plugin-client'
import { useHelmxSelector } from '../lib/store-context.js'
import { useAttentionTrees } from '../shell/use-attention-indicator.js'
import { overviewTreeBucket } from './overview-model.js'
import { compareAttention, treeAttention, type AttentionItem } from './tree-attention.js'
import { useConversationGrouping } from './use-conversation-grouping.js'
import { useConversationTracking } from './use-conversation-tracking.js'

export function GroupActivityHost({ pluginId, directoryDoc, groupId, attentionLimit = 0, children }: GroupActivityProps & { pluginId: string }) {
  const { scope, directories, includeRoot } = useConversationGrouping('status', `groups:${pluginId}/${directoryDoc}/${groupId}`)
  const { attention } = useConversationTracking(directories, scope)
  const trees = useAttentionTrees()
  const asks = useHelmxSelector(s => s.pendingAsksByConv)
  const counts = useMemo(() => {
    if (!scope?.group || !includeRoot) return
    const preview: { item: AttentionItem; row: GroupAttentionItem }[] = []
    let needsAttention = 0, running = 0
    for (const tree of trees) {
      const { root } = tree
      if (!includeRoot(root)) continue
      if (attentionLimit <= 0) {
        if (overviewTreeBucket(tree, attention) === 'needs_attention' || (asks.size && tree.members.some(c => asks.get(c.id)?.some(a => a.status === 'pending' && a.conversationId === c.id)))) needsAttention++
        else if (tree.hasMachineActive) running++
        continue
      }
      const item = treeAttention(tree, asks, attention)[0]
      if (!item) {
        if (tree.hasMachineActive) running++
        continue
      }
      needsAttention++
      const at = preview.findIndex(p => compareAttention(item, p.item) < 0)
      if (at === -1 && preview.length >= attentionLimit) continue
      const row = { root, target: item.source, askId: item.ask?.id, tracked: attention.has(root.id) }
      preview.splice(at === -1 ? preview.length : at, 0, { item, row })
      if (preview.length > attentionLimit) preview.pop()
    }
    return { needsAttention, running, attention: preview.map(p => p.row) }
  }, [trees, scope, includeRoot, attention, attentionLimit, asks])
  return children(counts)
}
