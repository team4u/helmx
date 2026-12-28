import { useMemo } from 'react'
import type { GroupActivityProps, GroupAttentionItem } from '@helmx/plugin-client'
import { conversationTrackingCandidates } from '@helmx/protocol/browser'
import { conversationIndex } from '../lib/conversation-index.js'
import { useGroupedUi, useHelmxSelector, usePlugins, useProfilesSlice } from '../lib/store-context.js'
import { collectAttentionTrees, projectAttentionTree } from '../shell/attention-model.js'
import { useActivityConversations, useActivityDocs } from '../shell/use-attention-indicator.js'
import { compareAttention, treeAttention, type AttentionItem } from './tree-attention.js'
import { conversationRootFilter, resolveConversationScope } from './conversation-groups.js'
import { useConversationGrouping, useDirectoryMembers } from './use-conversation-grouping.js'
import { trackingSources, useConversationTracking } from './use-conversation-tracking.js'

export function GroupActivityHost({ pluginId, directoryDoc, groupId, attentionLimit = 0, children }: GroupActivityProps & { pluginId: string }) {
  const key = `groups:${pluginId}/${directoryDoc}/${groupId}`
  const { scope: catalogScope, all } = useConversationGrouping('status', key)
  const plugins = usePlugins()
  const { pluginSlots } = useGroupedUi()
  const { profiles } = useProfilesSlice()
  const asks = useHelmxSelector(s => s.pendingAsksByConv)
  const sources = useMemo(() => [...trackingSources(pluginSlots, plugins).values()], [pluginSlots, plugins])
  const docs = useActivityDocs(sources, !!catalogScope?.group)
  const retainedIds = useMemo(() => new Set(conversationTrackingCandidates(Object.values(docs))), [docs])
  const { conversations, background } = useActivityConversations(retainedIds, !!catalogScope?.group)
  const trees = useMemo(() => collectAttentionTrees({ conversations, plugins, profiles, background }), [conversations, plugins, profiles, background])
  const { directories } = useDirectoryMembers(all, trees.map(tree => tree.root.id))
  const scope = useMemo(() => resolveConversationScope(directories, key), [directories, key])
  const includeRoot = useMemo(() => conversationRootFilter(scope), [scope])
  const { attention, failures } = useConversationTracking(directories, scope, conversationIndex(conversations))
  const counts = useMemo(() => {
    if (!scope?.group || !includeRoot) return
    const preview: { item: AttentionItem; row: GroupAttentionItem }[] = []
    let needsAttention = 0, running = 0
    for (const raw of trees) {
      const { root } = raw
      if (!includeRoot(root)) continue
      const tree = projectAttentionTree(raw, { attention, failures, asks })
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
      const row = { root, target: item.source, askId: item.ask?.id, tracked: attention.has(root.id) }
      preview.splice(at === -1 ? preview.length : at, 0, { item, row })
      if (preview.length > attentionLimit) preview.pop()
    }
    return { needsAttention, running, attention: preview.map(p => p.row) }
  }, [trees, scope, includeRoot, attention, failures, attentionLimit, asks])
  return children(counts)
}
