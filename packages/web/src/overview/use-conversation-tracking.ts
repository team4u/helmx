import { isPlainObject, OVERVIEW_CARD_META_SLOT, type ConversationSummary, type ConversationTracking } from '@helmx/protocol/browser'
import { useEffect, useMemo } from 'react'
import { useAuthenticated, useGroupedUi, useHelmxSelector, usePluginDocsSubset, usePlugins, useStoreActions } from '../lib/store-context.js'
import { useActivityCopy } from '../assistant/activity-copy.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { needsWorkAttention, openWork, type Work } from './tracking-doc.js'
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

export function useConversationTracking(directories: readonly ConversationDirectory[], scope?: ConversationScope, queryRoots?: ReadonlyMap<number, ConversationSummary>) {
  const { phases, attention: attentionLabel } = useActivityCopy()
  const { pluginSlots } = useGroupedUi()
  const plugins = usePlugins()
  const authenticated = useAuthenticated()
  const { ensurePluginDoc } = useStoreActions()
  const sources = useMemo(() => trackingSources(pluginSlots, plugins), [pluginSlots, plugins])
  const docs = usePluginDocsSubset([...sources.keys()])
  const hasWork = useMemo(() => Object.values(docs).some(doc => isPlainObject(doc) && Array.isArray(doc.work) && doc.work.length), [docs])
  const byId = useHelmxSelector(s => hasWork && s.auth.sseConnected && s.auth.authenticated ? s.summaryById : undefined)
  useEffect(() => {
    if (!authenticated) return
    for (const [key, { pluginId, doc }] of sources) {
      if (!Object.hasOwn(docs, key)) void ensurePluginDoc(pluginId, doc)
    }
  }, [authenticated, sources, docs, ensurePluginDoc])
  const followUps = useMemo(() => readFollowUps(docs, directories, scope), [docs, directories, scope])
  return useMemo(() => {
    const failures = new Set<number>()
    const workLabels = new Map<number, string>()
    const lookup: SummaryLookup | undefined = byId && queryRoots?.size ? {
      get: id => byId.get(id) ?? queryRoots.get(id),
      has: id => byId.has(id) || queryRoots.has(id),
    } : byId
    const attention = workAttention(followUps.attention, docs, directories, lookup, scope, (id, work) => {
      if (work.executionFailed) failures.add(id)
      else if (failures.has(id)) return
      workLabels.set(id, work.requiresUser || work.executionFailed ? work.summary || attentionLabel : phases.review!)
    })
    return { tracking: followUps.tracking, attention, failures, workLabels, trackingDocs: docs, ready: Object.keys(docs).length === sources.size }
  }, [docs, directories, scope, followUps, byId, phases, attentionLabel, sources, queryRoots])
}

type Docs = Readonly<Record<string, unknown>>
function readFollowUps(docs: Docs, directories: readonly ConversationDirectory[], scope?: ConversationScope) {
  const tracking = new Map<number, ConversationTracking>()
  const attention = new Set<number>()
  for (const doc of Object.values(docs)) {
    if (!isPlainObject(doc) || !isPlainObject(doc.byConversation)) continue
    const scopes = isPlainObject(doc.attentionScopes) ? doc.attentionScopes : undefined
    for (const [key, value] of Object.entries(doc.byConversation)) {
      const id = Number(key)
      if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== key) continue
      // A conversation stays open while any contributing provider still follows it.
      if (value === 'open' || (value === 'resolved' && !tracking.has(id))) tracking.set(id, value)
      const requests = scopes?.[key]
      if (value !== 'open' || !Array.isArray(requests)) continue
      if (requests.some(request => {
        if (request === null) return !scope?.group
        if (!isPlainObject(request) || typeof request.id !== 'string') return false
        if (scope && scope.group?.id !== request.id) return false
        return directories.some(d => (!scope || d === scope.directory) && d.pluginId === request.pluginId && d.byConversation.get(id)?.id === request.id)
      })) attention.add(id)
    }
  }
  return { tracking, attention }
}

function workAttention(initial: Set<number>, docs: Docs, directories: readonly ConversationDirectory[],
  byId: SummaryLookup | undefined, scope?: ConversationScope, label?: (id: number, work: Work) => void) {
  const attention = new Set(initial)
  if (byId) for (const doc of Object.values(docs)) {
    if (!isPlainObject(doc) || !isPlainObject(doc.byConversation)) continue
    for (const work of openWork(doc, directories, byId)) {
      const { targetConversationId: id, phase } = work
      if (work.ask || !byId.has(id) || doc.byConversation[id] === 'resolved') continue
      const target = work.scope ?? work.targetScope
      if (scope && (target?.id !== scope.group?.id || (target && target.pluginId !== scope.directory.pluginId))) continue
      if (work.executionFailed || needsWorkAttention(work)) {
        attention.add(id)
        label?.(id, work)
      } else if (phase === 'review' && !attention.has(id)) label?.(id, work)
    }
  }
  return attention
}

// Both tab strips observe the same unscoped tracking and execution trees, even with the sidebar closed.
export function tabAttention(state: HelmxZustandState): ReadonlySet<number> | undefined {
  const { groupedUi, live, auth, prefs, profilesSlice, conversationBackground } = state
  const sources = trackingSources(groupedUi.pluginSlots, live.plugins)
  if (!sources.size) return
  const groups = directorySources(groupedUi.sidebarItems, live.plugins)
  const directories = groups.flatMap(({ item, key }) => readConversationDirectory(item, live.pluginDocs[key], prefs.locale) ?? [])
  if (directories.length !== groups.length) return
  const docs = Object.fromEntries([...sources.keys()].map(key => [key, live.pluginDocs[key]]))
  const byId = auth.authenticated && auth.sseConnected ? state.summaryById : undefined
  const attention = workAttention(readFollowUps(docs, directories).attention, docs, directories, byId)
  if (!attention.size) return
  const trees = collectAttentionTrees({ conversations: live.conversations, plugins: live.plugins,
    profiles: profilesSlice.profiles, background: conversationBackground.snapshot.byConversation })
  const ids = new Set<number>()
  for (const tree of trees) if (hasTrackedAttention(tree, attention)) ids.add(tree.root.id)
  if (!ids.size) return
  const previous = state.workspaceTabs.trackedAttention
  return previous?.size === ids.size && [...ids].every(id => previous.has(id)) ? previous : ids
}
