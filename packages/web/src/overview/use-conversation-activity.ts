import { createContext, useMemo } from 'react'
import { useConversationSummary, useHelmxSelector } from '../lib/store-context.js'
import { useActivityBackground, useAttentionTrees, useReadingTargets, useViewedConversations } from '../shell/use-attention-indicator.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import type { ConversationDirectory, ConversationScope } from './conversation-groups.js'
import { useConversationGrouping } from './use-conversation-grouping.js'
import { useConversationTracking } from './use-conversation-tracking.js'
import { treeAttention } from './tree-attention.js'

export function projectOf(directories: readonly ConversationDirectory[], rootId: number): ConversationScope | undefined {
  for (const directory of directories) {
    const group = directory.byConversation.get(rootId)
    if (group) return { directory, group }
  }
}

export function useConversationActivity(conversationId?: number) {
  const { all: directories, directoryIssue } = useConversationGrouping('status')
  const trees = useAttentionTrees()
  const conversation = useConversationSummary(conversationId)
  const rootId = useHelmxSelector(s => conversationId === undefined ? undefined : resolveNotificationRootId(s.summaryById, conversationId))
  const asks = useHelmxSelector(s => s.pendingAsksByConv)
  const { background, pendingBadgeDocs } = useActivityBackground()
  const viewed = useViewedConversations(useReadingTargets())
  const project = useMemo(() => rootId === undefined ? undefined : projectOf(directories, rootId), [directories, rootId])
  const scope = useMemo(() => conversationId === undefined || rootId === undefined ? undefined : { id: conversationId, rootId, project, conversation },
    [conversationId, rootId, project, conversation])
  const { tracking, attention, ready } = useConversationTracking(directories, project)
  const pending = useMemo(() => {
    const cache = new WeakMap<object, ReturnType<typeof treeAttention>>()
    return (tree: typeof trees[number], members = tree.members) => {
      if (members !== tree.members) return treeAttention(tree, asks, attention, members)
      const cached = cache.get(tree)
      if (cached) return cached
      const items = treeAttention(tree, asks, attention)
      cache.set(tree, items)
      return items
    }
  }, [asks, attention])
  return useMemo(() => ({ scope, directories, directoryIssue, trees, pending, background, tracking, viewed, ready: ready && !pendingBadgeDocs.size }),
    [scope, directories, directoryIssue, trees, pending, background, tracking, viewed, ready, pendingBadgeDocs])
}

export type ConversationActivity = ReturnType<typeof useConversationActivity>
export const ConversationActivityContext = createContext<ConversationActivity | undefined>(undefined)
