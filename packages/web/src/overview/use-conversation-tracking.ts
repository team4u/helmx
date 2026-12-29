import { conversationTrackingCandidates, OVERVIEW_CARD_META_SLOT, projectConversationTracking } from '@helmx/protocol/browser'
import { useEffect, useMemo } from 'react'
import { useAuthenticated, useGroupedUi, useHelmxExternalStore, useHelmxSelector, usePluginDocsSubset, usePlugins, useStoreActions } from '../lib/store-context.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import type { HelmxZustandState } from '../lib/helmx-store.js'
import { directorySources, useConversationGrouping, useDirectoryMembers } from './use-conversation-grouping.js'
import { readConversationDirectory, withTrackedGroupMemberships, type TrackedGroupMemberships, type ConversationDirectory, type ConversationScope } from './conversation-groups.js'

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

export function useConversationTracking(directories: readonly ConversationDirectory[], scope?: ConversationScope) {
  const { docs, ready } = useConversationTrackingDocs()
  const resolved = useTrackedGroupDirectories(directories)
  const trackingScope = useMemo(() => scope && { ...scope, directory: resolved.find(directory => directory.key === scope.directory.key) ?? scope.directory }, [scope, resolved])
  return useMemo(() => ({
    ...projectConversationTracking({ docs: Object.values(docs), directories: resolved, scope: trackingScope }),
    trackingDocs: docs, ready,
  }), [docs, resolved, trackingScope, ready])
}

// Keep pending requests visible even before the summary or project directory arrives.
export function tabAttention(state: HelmxZustandState) {
  const { groupedUi, live, auth, prefs, pendingAsksByConv } = state
  const signals = new Map<number, 'blocked' | 'failed'>()
  for (const [id, asks] of pendingAsksByConv) if (asks.length) signals.set(id, 'blocked')
  const sources = trackingSources(groupedUi.pluginSlots, live.plugins)
  if (sources.size) {
    const groups = directorySources(groupedUi.sidebarItems, live.plugins)
    const directories = groups.flatMap(({ item, key }) => readConversationDirectory(item, live.pluginDocs[key], prefs.locale) ?? [])
    if (directories.length === groups.length) {
      const { attention, failures } = projectConversationTracking({
        docs: Array.from(sources.keys(), key => live.pluginDocs[key]),
        directories: directories.map(d => withTrackedGroupMemberships(d, auth.sseConnected ? state.trackedGroupMemberships : undefined)),
      })
      for (const id of attention) signals.set(id, failures.has(id) ? 'failed' : 'blocked')
    }
  }
  if (!signals.size) return
  const previous = state.workspaceTabs.trackedAttention
  return previous?.size === signals.size && [...signals].every(([id, tone]) => previous.get(id) === tone) ? previous : signals
}
