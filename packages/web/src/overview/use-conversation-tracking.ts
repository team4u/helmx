import { conversationTrackingCandidates, isPlainObject, OVERVIEW_CARD_META_SLOT, projectConversationTracking, type ConversationSummary } from '@helmx/protocol/browser'
import { useEffect, useMemo } from 'react'
import { useAuthenticated, useGroupedUi, useHelmxExternalStore, useHelmxSelector, usePluginDocsSubset, usePlugins, useStoreActions } from '../lib/store-context.js'
import { useActivityCopy } from '../assistant/activity-copy.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import type { HelmxZustandState } from '../lib/helmx-store.js'
import { treeStatusAggregate, type StatusAggregateCounts, type TreeStatusIndex } from '../shell/background-activity-model.js'
import { collectAttentionTrees, projectAttentionTree } from '../shell/attention-model.js'
import { directorySources, useConversationGrouping, useDirectoryMembers } from './use-conversation-grouping.js'
import { readConversationDirectory, withTrackedGroupMemberships, type TrackedGroupMemberships, type ConversationDirectory, type ConversationScope } from './conversation-groups.js'

type SummaryLookup = Pick<ReadonlyMap<number, ConversationSummary>, 'get' | 'has'>

export function trackingSources(pluginSlots: ReturnType<typeof useGroupedUi>['pluginSlots'], plugins: ReturnType<typeof usePlugins>) {
  const active = collectEnabledPluginIds(plugins)
  const refs = new Map<string, { pluginId: string; doc: string }>()
  for (const { pluginId, spec } of pluginSlots) {
    if (spec.target !== OVERVIEW_CARD_META_SLOT || !spec.trackingDoc || !active.has(pluginId)) continue
    refs.set(`${pluginId}/${spec.trackingDoc}`, { pluginId, doc: spec.trackingDoc })
  }
  return refs
}

export function useConversationTrackingDocs() {
  const { pluginSlots } = useGroupedUi()
  const plugins = usePlugins()
  const authenticated = useAuthenticated()
  const { ensurePluginDoc } = useStoreActions()
  const sources = useMemo(() => trackingSources(pluginSlots, plugins), [pluginSlots, plugins])
  const docs = usePluginDocsSubset([...sources.keys()])
  useEffect(() => {
    if (!authenticated) return
    for (const [key, { pluginId, doc }] of sources) {
      if (!Object.hasOwn(docs, key)) void ensurePluginDoc(pluginId, doc)
    }
  }, [authenticated, sources, docs, ensurePluginDoc])
  return { docs, ready: Object.keys(docs).length === sources.size }
}

/** Close over the active tracking projection only. Tab badges can render with the sidebar closed. */
export function useTrackGroupMemberships() {
  const store = useHelmxExternalStore()
  const { docs } = useConversationTrackingDocs()
  const { all } = useConversationGrouping('status')
  const ids = useMemo(() => [...conversationTrackingCandidates(Object.values(docs))], [docs])
  const { directories } = useDirectoryMembers(all, ids)
  const tracked = useMemo<TrackedGroupMemberships | undefined>(() => {
    const values = directories.flatMap(({ membership }) => membership?.values ? [[membership.snapshot, membership.values] as const] : [])
    return values.length ? new Map(values) : undefined
  }, [directories])
  useEffect(() => { store?.commit({ trackedGroupMemberships: tracked }) }, [store, tracked])
}

export function useTrackedGroupDirectories(directories: readonly ConversationDirectory[]) {
  const tracked = useHelmxSelector(state => state.auth.sseConnected ? state.trackedGroupMemberships : undefined)
  return useMemo(() => tracked ? directories.map(directory => directory.membership?.values ? directory
    : withTrackedGroupMemberships(directory, tracked)) : directories, [directories, tracked])
}

export function useConversationTracking(directories: readonly ConversationDirectory[], scope?: ConversationScope, queryRoots?: ReadonlyMap<number, ConversationSummary>) {
  const { phases, attention: attentionLabel } = useActivityCopy()
  const { docs, ready } = useConversationTrackingDocs()
  const resolved = useTrackedGroupDirectories(directories)
  const trackingScope = useMemo(() => scope && { ...scope, directory: resolved.find(directory => directory.key === scope.directory.key) ?? scope.directory }, [scope, resolved])
  const hasWork = useMemo(() => Object.values(docs).some(doc => isPlainObject(doc) && Array.isArray(doc.work) && doc.work.length), [docs])
  const byId = useHelmxSelector(s => hasWork && s.auth.sseConnected && s.auth.authenticated ? s.summaryById : undefined)
  return useMemo(() => {
    const workLabels = new Map<number, string>()
    const lookup: SummaryLookup | undefined = byId && queryRoots?.size ? {
      get: id => byId.get(id) ?? queryRoots.get(id),
      has: id => byId.has(id) || queryRoots.has(id),
    } : byId
    const { tracking, attention, failures } = projectConversationTracking({
      docs: Object.values(docs), directories: resolved, byId: lookup, scope: trackingScope,
      onWork(id, work, failed) {
        if (failed && !work.executionFailed) return
        workLabels.set(id, work.requiresUser || work.executionFailed ? work.summary || attentionLabel : phases.review!)
      },
    })
    return { tracking, attention, failures, workLabels, trackingDocs: docs, ready }
  }, [docs, resolved, trackingScope, byId, phases, attentionLabel, ready, queryRoots])
}

// Both tab strips observe the same unscoped tracking and execution trees, even with the sidebar closed.
export function tabAttention(state: HelmxZustandState): TreeStatusIndex | undefined {
  const { groupedUi, live, auth, prefs, profilesSlice, conversationBackground } = state
  if (!live.conversations.length) return
  const sources = trackingSources(groupedUi.pluginSlots, live.plugins)
  const groups = sources.size ? directorySources(groupedUi.sidebarItems, live.plugins) : []
  const directories = groups.flatMap(({ item, key }) => readConversationDirectory(item, live.pluginDocs[key], prefs.locale) ?? [])
  const docs = directories.length === groups.length ? Array.from(sources.keys(), key => live.pluginDocs[key]) : []
  const byId = auth.authenticated && auth.sseConnected ? state.summaryById : undefined
  const { attention, failures } = projectConversationTracking({ docs, directories: directories.map(d => withTrackedGroupMemberships(d, auth.sseConnected ? state.trackedGroupMemberships : undefined)), byId })
  const trees = collectAttentionTrees({ conversations: live.conversations, plugins: live.plugins,
    profiles: profilesSlice.profiles, background: conversationBackground.snapshot.byConversation })
  const signals = new Map<number, StatusAggregateCounts>()
  const scope = { attention, failures, asks: state.pendingAsksByConv }
  for (const tree of trees) {
    const aggregate = treeStatusAggregate(projectAttentionTree(tree, scope))
    if (aggregate) signals.set(tree.root.id, aggregate)
  }
  if (!signals.size) return
  const previous = state.workspaceTabs.trackedAttention
  return previous?.size === signals.size && [...signals].every(([id, signal]) => previous.get(id) === signal) ? previous : signals
}
