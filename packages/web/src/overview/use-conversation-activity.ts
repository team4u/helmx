import { createContext, useMemo } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { useConversationSummaryState, useConversationWorkingSet, useHelmxSelector, usePlugins, useProfilesSlice } from '../lib/store-context.js'
import { collectAttentionTrees, projectAttentionTree } from '../shell/attention-model.js'
import { mergeActivityConversations, useActivityBackground, useReadingTargets, useViewedConversations } from '../shell/use-attention-indicator.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import { projectOf } from './conversation-groups.js'
import { useConversationGrouping, useDirectoryMembers } from './use-conversation-grouping.js'
import { canUseAssistant } from '../assistant/personal.js'
import { treeAttention } from './tree-attention.js'

export function useConversationActivity(conversationId?: number, peers?: readonly ConversationSummary[]) {
  const { all: catalog, directoryIssue: catalogIssue } = useConversationGrouping('status')
  const live = useConversationWorkingSet()
  const plugins = usePlugins()
  const { profiles } = useProfilesSlice()
  const { background, pendingBadgeDocs } = useActivityBackground()
  // A pane opened from a query can have a detail but no working-set summary.
  const conversation = useConversationSummaryState(conversationId)?.summary
  const conversations = useMemo(() => {
    const rows = peers ? mergeActivityConversations(live, peers) : live
    return conversation ? mergeActivityConversations(rows, [conversation]) : rows
  }, [live, peers, conversation])
  const raw = useMemo(() => collectAttentionTrees({ conversations, plugins, profiles, background }), [conversations, plugins, profiles, background])
  const rootId = useHelmxSelector(s => conversationId === undefined ? undefined : resolveNotificationRootId(s.summaryById, conversationId))
  const asks = useHelmxSelector(s => s.pendingAsksByConv)
  const membership = useDirectoryMembers(catalog, [...raw.map(tree => tree.root.id), ...(rootId === undefined ? [] : [rootId])])
  const directories = membership.directories
  const directoryIssue = useMemo(() => catalogIssue ?? (membership.error ? { status: 'error' as const, retry: membership.retry }
    : membership.pending ? { status: 'loading' as const } : undefined), [catalogIssue, membership.error, membership.pending, membership.retry])
  const viewed = useViewedConversations(useReadingTargets())
  const project = useMemo(() => rootId === undefined ? undefined : projectOf(directories, rootId), [directories, rootId])
  const scope = useMemo(() => conversationId === undefined || rootId === undefined ? undefined : { id: conversationId, rootId, project, conversation },
    [conversationId, rootId, project, conversation])
  const trees = useMemo(() => asks.size ? raw.map(tree => projectAttentionTree(tree, asks)) : raw, [raw, asks])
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
