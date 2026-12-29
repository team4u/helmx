import { useMemo } from 'react'
import type { GroupActivityProps, GroupAttentionItem } from '@helmx/plugin-client'
import { useHelmxSelector, usePlugins, useProfilesSlice } from '../lib/store-context.js'
import { collectAttentionTrees, projectAttentionTree } from '../shell/attention-model.js'
import { useActivityConversations } from '../shell/use-attention-indicator.js'
import { compareAttention, treeAttention, type AttentionItem } from './tree-attention.js'
import { conversationRootFilter, resolveConversationScope } from './conversation-groups.js'
import { useConversationGrouping, useDirectoryMembers } from './use-conversation-grouping.js'

export function GroupActivityHost({ pluginId, directoryDoc, groupId, attentionLimit = 0, children }: GroupActivityProps & { pluginId: string }) {
  const key = `groups:${pluginId}/${directoryDoc}/${groupId}`
  const { scope: catalogScope, all } = useConversationGrouping('status', key)
  const plugins = usePlugins()
  const { profiles } = useProfilesSlice()
  const asks = useHelmxSelector(s => s.pendingAsksByConv)
  const { conversations, background } = useActivityConversations(undefined, !!catalogScope?.group)
  const trees = useMemo(() => collectAttentionTrees({ conversations, plugins, profiles, background }), [conversations, plugins, profiles, background])
  const { directories } = useDirectoryMembers(all, trees.map(tree => tree.root.id))
  const scope = useMemo(() => resolveConversationScope(directories, key), [directories, key])
  const includeRoot = useMemo(() => conversationRootFilter(scope), [scope])
  const counts = useMemo(() => {
    if (!scope?.group || !includeRoot) return
    const preview: { item: AttentionItem; row: GroupAttentionItem }[] = []
    let needsAttention = 0, running = 0
    for (const raw of trees) {
      const { root } = raw
      if (!includeRoot(root)) continue
      const tree = projectAttentionTree(raw, asks)
      if (tree.bucket !== 'needs_attention') {
        if (tree.bucket === 'running') running++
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
    return { needsAttention, running, attention: preview.map(p => p.row) }
  }, [trees, scope, includeRoot, attentionLimit, asks])
  return children(counts)
}
