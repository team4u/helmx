import { isPlainObject, OVERVIEW_CARD_META_SLOT, projectConversationTracking, type ConversationSummary } from '@helmx/protocol/browser'
import { useEffect, useMemo } from 'react'
import { useAuthenticated, useGroupedUi, useHelmxSelector, usePluginDocsSubset, usePlugins, useStoreActions } from '../lib/store-context.js'
import { useActivityCopy } from '../assistant/activity-copy.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import type { HelmxZustandState } from '../lib/helmx-store.js'
import { collectAttentionTrees, hasTrackedAttention } from '../shell/attention-model.js'
import { directorySources } from './use-conversation-grouping.js'
import { readConversationDirectory, type ConversationDirectory, type ConversationScope } from './conversation-groups.js'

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

export function useConversationTracking(directories: readonly ConversationDirectory[], scope?: ConversationScope, queryRoots?: ReadonlyMap<number, ConversationSummary>) {
  const { phases, attention: attentionLabel } = useActivityCopy()
  const { docs, ready } = useConversationTrackingDocs()
  const hasWork = useMemo(() => Object.values(docs).some(doc => isPlainObject(doc) && Array.isArray(doc.work) && doc.work.length), [docs])
  const byId = useHelmxSelector(s => hasWork && s.auth.sseConnected && s.auth.authenticated ? s.summaryById : undefined)
  return useMemo(() => {
    const workLabels = new Map<number, string>()
    const lookup: SummaryLookup | undefined = byId && queryRoots?.size ? {
      get: id => byId.get(id) ?? queryRoots.get(id),
      has: id => byId.has(id) || queryRoots.has(id),
    } : byId
    const { tracking, attention, failures } = projectConversationTracking({
      docs: Object.values(docs), directories, byId: lookup, scope,
      onWork(id, work, failed) {
        if (failed && !work.executionFailed) return
        workLabels.set(id, work.requiresUser || work.executionFailed ? work.summary || attentionLabel : phases.review!)
      },
    })
    return { tracking, attention, failures, workLabels, trackingDocs: docs, ready }
  }, [docs, directories, scope, byId, phases, attentionLabel, ready, queryRoots])
}

// Both tab strips observe the same unscoped tracking and execution trees, even with the sidebar closed.
export function tabAttention(state: HelmxZustandState): ReadonlySet<number> | undefined {
  const { groupedUi, live, auth, prefs, profilesSlice, conversationBackground } = state
  const sources = trackingSources(groupedUi.pluginSlots, live.plugins)
  if (!sources.size) return
  const groups = directorySources(groupedUi.sidebarItems, live.plugins)
  const directories = groups.flatMap(({ item, key }) => readConversationDirectory(item, live.pluginDocs[key], prefs.locale) ?? [])
  if (directories.length !== groups.length) return
  const docs = Array.from(sources.keys(), key => live.pluginDocs[key])
  const byId = auth.authenticated && auth.sseConnected ? state.summaryById : undefined
  const { attention } = projectConversationTracking({ docs, directories, byId })
  if (!attention.size) return
  const trees = collectAttentionTrees({ conversations: live.conversations, plugins: live.plugins,
    profiles: profilesSlice.profiles, background: conversationBackground.snapshot.byConversation })
  const ids = new Set<number>()
  for (const tree of trees) if (hasTrackedAttention(tree, attention)) ids.add(tree.root.id)
  if (!ids.size) return
  const previous = state.workspaceTabs.trackedAttention
  return previous?.size === ids.size && [...ids].every(id => previous.has(id)) ? previous : ids
}
