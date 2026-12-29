import { useMemo } from 'react'
import type { GroupActivityProps, GroupAttentionItem } from '@helmx/plugin-client'
import { resolveViewedAttentionBucket } from '../shell/attention-model.js'
import { useActivityTrees, useReadingTargets, useViewedConversations } from '../shell/use-attention-indicator.js'
import { compareAttention, treeAttention, type AttentionItem } from './tree-attention.js'
import { conversationRootFilter, resolveConversationScope } from './conversation-groups.js'
import { useConversationGrouping, useDirectoryMembers } from './use-conversation-grouping.js'

export function GroupActivityHost({ pluginId, directoryDoc, groupId, attentionLimit = 0, children }: GroupActivityProps & { pluginId: string }) {
  const key = `groups:${pluginId}/${directoryDoc}/${groupId}`
  const { scope: catalogScope, all } = useConversationGrouping('status', key)
  const viewed = useViewedConversations(useReadingTargets())
  const { trees, asks } = useActivityTrees(undefined, !!catalogScope?.group)
  const { directories } = useDirectoryMembers(all, trees.map(tree => tree.root.id))
  const scope = useMemo(() => resolveConversationScope(directories, key), [directories, key])
  const includeRoot = useMemo(() => conversationRootFilter(scope), [scope])
  const counts = useMemo(() => {
    if (!scope?.group || !includeRoot) return
    const preview: { item: AttentionItem; row: GroupAttentionItem }[] = []
    let needsAttention = 0, unreadDone = 0, running = 0
    for (const tree of trees) {
      const { root } = tree
      if (!includeRoot(root)) continue
      const bucket = resolveViewedAttentionBucket(tree, viewed)
      if (bucket !== 'needs_attention') {
        if (bucket === 'unread_done') unreadDone++
        if (bucket === 'running') running++
        continue
      }
      needsAttention++
      if (attentionLimit <= 0) continue
      const item = treeAttention(tree, asks)[0]
      if (!item) continue
      const at = preview.findIndex(p => compareAttention(item, p.item) < 0)
      if (at === -1 && preview.length >= attentionLimit) continue
      const row = { root, target: item.source, askId: item.ask?.id }
      preview.splice(at === -1 ? preview.length : at, 0, { item, row })
      if (preview.length > attentionLimit) preview.pop()
    }
    return { needsAttention, unreadDone, running, attention: preview.map(p => p.row) }
  }, [trees, viewed, scope, includeRoot, attentionLimit, asks])
  return children(counts)
}
