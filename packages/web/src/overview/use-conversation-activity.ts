import { createContext, useMemo } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { conversationIndex } from '../lib/conversation-index.js'
import { useConversationSummaryState, useHelmxSelector } from '../lib/store-context.js'
import { useActivityTrees, useReadingTargets, useViewedConversations } from '../shell/use-attention-indicator.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import { projectOf } from './conversation-groups.js'
import { useConversationGrouping, useDirectoryMembers } from './use-conversation-grouping.js'
import { canUseAssistant } from '../assistant/personal.js'
import { treeAttention } from './tree-attention.js'

export function useConversationActivity(conversationId?: number, peers?: readonly ConversationSummary[]) {
  const { all: catalog, directoryIssue: catalogIssue } = useConversationGrouping('status')
  // A pane opened from a query can have a detail but no working-set summary.
  const conversation = useConversationSummaryState(conversationId, 'list')?.summary
  const retained = useMemo(() => conversation && !peers?.some(peer => peer.id === conversation.id)
    ? [...(peers ?? []), conversation] : peers, [peers, conversation])
  const { trees, conversations, asks, background, pendingBadgeDocs } = useActivityTrees(retained)
  const rootId = conversationId === undefined ? undefined : resolveNotificationRootId(conversationIndex(conversations), conversationId)
  const membership = useDirectoryMembers(catalog, [...trees.map(tree => tree.root.id), ...(rootId === undefined ? [] : [rootId])])
  const directories = membership.directories
  const directoryIssue = useMemo(() => catalogIssue ?? (membership.error ? { status: 'error' as const, retry: membership.retry }
    : membership.pending ? { status: 'loading' as const } : undefined), [catalogIssue, membership.error, membership.pending, membership.retry])
  const viewed = useViewedConversations(useReadingTargets())
  const project = useMemo(() => rootId === undefined ? undefined : projectOf(directories, rootId), [directories, rootId])
  const scope = useMemo(() => conversationId === undefined || rootId === undefined ? undefined : { id: conversationId, rootId, project, conversation },
    [conversationId, rootId, project, conversation])
  const byRoot = useMemo(() => new Map(trees.map(tree => [tree.root.id, tree])), [trees])
  const global = useHelmxSelector(s => conversationId === undefined || canUseAssistant(s, conversationId, conversation))
  const pending = useMemo(() => {
    const cache = new WeakMap<object, ReturnType<typeof treeAttention>>()
    return (tree: typeof trees[number], members = tree.members) => {
      if (members !== tree.members) return treeAttention(tree, asks, members)
      const cached = cache.get(tree)
      if (cached) return cached
      const items = treeAttention(tree, asks)
      cache.set(tree, items)
      return items
    }
  }, [asks])
  return useMemo(() => ({ scope, global, directories, directoryIssue, trees, byRoot, asks, pending, background, viewed, ready: !pendingBadgeDocs.size }),
    [scope, global, directories, directoryIssue, trees, byRoot, asks, pending, background, viewed, pendingBadgeDocs])
}

export type ConversationActivity = ReturnType<typeof useConversationActivity>
export const ConversationActivityContext = createContext<ConversationActivity | undefined>(undefined)
