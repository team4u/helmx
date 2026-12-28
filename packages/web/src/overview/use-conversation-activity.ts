import { createContext, useMemo } from 'react'
import { useAuthenticated, useConversationSummary, useHelmxExternalStore, useHelmxSelector, usePlugins, useSseConnected } from '../lib/store-context.js'
import { projectAttentionTree } from '../shell/attention-model.js'
import { useActivityBackground, selectAttentionTrees, useReadingTargets, useViewedConversations } from '../shell/use-attention-indicator.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import { projectOf } from './conversation-groups.js'
import { useConversationGrouping, useDirectoryMembers } from './use-conversation-grouping.js'
import { useConversationTracking, useTrackedGroupDirectories } from './use-conversation-tracking.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { globalWork, trackedWork } from './tracked-work.js'
import { treeAttention } from './tree-attention.js'

export function useConversationActivity(conversationId?: number) {
  const { all: catalog, directoryIssue: catalogIssue } = useConversationGrouping('status')
  const raw = useHelmxSelector(selectAttentionTrees)
  const conversation = useConversationSummary(conversationId)
  const rootId = useHelmxSelector(s => conversationId === undefined ? undefined : resolveNotificationRootId(s.summaryById, conversationId))
  const asks = useHelmxSelector(s => s.pendingAsksByConv)
  const membership = useDirectoryMembers(catalog, [...raw.map(tree => tree.root.id), ...(rootId === undefined ? [] : [rootId])])
  const directories = membership.directories
  const directoryIssue = useMemo(() => catalogIssue ?? (membership.error ? { status: 'error' as const, retry: membership.retry }
    : membership.pending ? { status: 'loading' as const } : undefined), [catalogIssue, membership.error, membership.pending, membership.retry])
  const { background, pendingBadgeDocs } = useActivityBackground()
  const viewed = useViewedConversations(useReadingTargets(true))
  const project = useMemo(() => rootId === undefined ? undefined : projectOf(directories, rootId), [directories, rootId])
  const scope = useMemo(() => conversationId === undefined || rootId === undefined ? undefined : { id: conversationId, rootId, project, conversation },
    [conversationId, rootId, project, conversation])
  const workDirectories = useTrackedGroupDirectories(directories)
  const { tracking, attention, failures, workLabels, trackingDocs, ready } = useConversationTracking(directories, project)
  const trees = useMemo(() => !attention.size && !failures.size && !asks.size ? raw
    : raw.map(tree => projectAttentionTree(tree, { attention, failures, asks })), [raw, attention, failures, asks])
  const byRoot = useMemo(() => new Map(trees.map(tree => [tree.root.id, tree])), [trees])
  const store = useHelmxExternalStore()
  const authenticated = useAuthenticated()
  const connected = useSseConnected()
  const plugins = usePlugins()
  const global = useHelmxSelector(s => globalWork(s, conversationId))
  const { work, unavailable } = useMemo(() => !store || !authenticated || !connected || directoryIssue ? { work: [], unavailable: [] } : trackedWork(store, {
    docs: trackingDocs, byRoot, directories: workDirectories, asks, conversationId, global, active: collectEnabledPluginIds(plugins),
  }), [store, authenticated, connected, directoryIssue, trackingDocs, byRoot, workDirectories, asks, conversationId, global, plugins])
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
  return useMemo(() => ({ scope, global, directories, directoryIssue, trees, byRoot, asks, pending, background, tracking, trackingDocs, workLabels, work, unavailable, viewed, ready: ready && !pendingBadgeDocs.size }),
    [scope, global, directories, directoryIssue, trees, byRoot, asks, pending, background, tracking, trackingDocs, workLabels, work, unavailable, viewed, ready, pendingBadgeDocs])
}

export type ConversationActivity = ReturnType<typeof useConversationActivity>
export const ConversationActivityContext = createContext<ConversationActivity | undefined>(undefined)
