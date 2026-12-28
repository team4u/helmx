import { useMemo } from 'react'
import type { GroupActivityProps, GroupAttentionItem } from '@helmx/plugin-client'
import { useConversations, useHelmxSelector, usePlugins, useProfilesSlice } from '../lib/store-context.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import { collectAttentionTrees, projectAttentionTree } from '../shell/attention-model.js'
import { compareAttention, treeAttention, type AttentionItem } from './tree-attention.js'
import { useConversationGrouping } from './use-conversation-grouping.js'
import { useConversationTracking } from './use-conversation-tracking.js'

export function GroupActivityHost({ pluginId, directoryDoc, groupId, attentionLimit = 0, children }: GroupActivityProps & { pluginId: string }) {
  const { scope, directories, includeRoot } = useConversationGrouping('status', `groups:${pluginId}/${directoryDoc}/${groupId}`)
  const live = useConversations()
  const liveById = useHelmxSelector(s => s.summaryById)
  const plugins = usePlugins()
  const { profiles } = useProfilesSlice()
  const background = useHelmxSelector(s => s.conversationBackground.snapshot.byConversation)
  const asks = useHelmxSelector(s => s.pendingAsksByConv)
  const retainedIds = useMemo(() => {
    const ids = new Set<number>()
    if (!scope?.group) return ids
    // Sparse snapshots can omit a parent, and an ask can arrive before its conversation.
    for (const { parentConversationId } of live) {
      if (parentConversationId !== undefined && !liveById.has(parentConversationId)) ids.add(parentConversationId)
    }
    for (const [id, requests] of asks) if (requests.some(ask => ask.status === 'pending')) ids.add(id)
    return ids
  }, [scope, live, liveById, asks])
  const { summaries } = useRetainedConversationSummaries(retainedIds, 'parents')
  const cold = useMemo(() => new Map(summaries.filter(c => !liveById.has(c.id)).map(c => [c.id, c])), [summaries, liveById])
  const conversations = useMemo(() => cold.size ? [...live, ...cold.values()] : live, [live, cold])
  const { attention, failures } = useConversationTracking(directories, scope, cold)
  const trees = useMemo(() => collectAttentionTrees({ conversations, plugins, profiles, background }), [conversations, plugins, profiles, background])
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
