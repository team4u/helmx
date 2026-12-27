import { useEffect, useMemo } from 'react'
import { useConversationGrouping } from '../overview/use-conversation-grouping.js'
import { useConversationTracking } from '../overview/use-conversation-tracking.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useActiveModal,
  useAuthenticated,
  useConversationBackgroundSlice,
  usePlugins,
  useHelmxSelector,
  useGroupedUi,
  useLocationTargets,
  usePluginDocsSubset,
  useRightStage,
  useStoreActions,
  useUiPreferences,
} from '../lib/store-context.js'
import type { HelmxZustandState } from '../lib/helmx-store.js'
import {
  collectAttentionTrees,
  hasTrackedAttention,
  summarizeAttentionTrees,
  buildScreenEntriesAttention,
  collectMobileNavAttentionDocs,
  collectViewedConversationIds,
  mergeConversationAndScreenAttention,
  type GlobalAttentionIndicator,
  type MobileNavAttentionIndicator,
  type MobileNavScreenEntry,
  type ScreenEntriesAttentionIndicator,
} from './attention-model.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'
import { collectViewedScreenTargets, type ScreenActivityDocRef } from './screen-status-model.js'
import { extractRailQuickEntries, extractSidebarViews } from './sidebar-model.js'
import { buildCanonicalScreenSidebarEntries, partitionSidebarViewEntries } from './rail-views-preference.js'

export interface GlobalAttentionValue {
  indicator: GlobalAttentionIndicator
  viewedConversationIds: ReadonlySet<number>
  background: ConversationBackgroundIndex
}

export function selectAttentionTrees(state: HelmxZustandState): ReturnType<typeof collectAttentionTrees> {
  const { conversations, plugins } = state.live
  const { profiles } = state.profilesSlice
  const background = state.conversationBackground.snapshot.byConversation
  return collectAttentionTrees({ conversations, plugins, profiles, background })
}

// Scoped panels apply their own tracking filter to the same raw execution trees.
export function useAttentionTrees() {
  const trees = useHelmxSelector(selectAttentionTrees)
  const { all, directoryIssue } = useConversationGrouping('status')
  const { attention, workLabels } = useConversationTracking(all)
  return useMemo(() => directoryIssue || (!attention.size && !workLabels.size) ? trees : trees.map(tree => {
    if (tree.bucket === 'needs_attention' || tree.bucket === 'running') return tree
    const workLabel = workLabels.get(tree.root.id)
    if (hasTrackedAttention(tree, attention)) return { ...tree, bucket: 'needs_attention' as const, trackedAttention: true as const, workLabel }
    return workLabel ? { ...tree, workLabel } : tree
  }), [trees, attention, workLabels, directoryIssue])
}

type Trees = ReturnType<typeof collectAttentionTrees>
const globalByTrees = new WeakMap<Trees, { active: Trees; last?: GlobalAttentionValue }>()

// The rail, sidebar and mobile controls observe the same store. Navigation only
// affects non-quiet trees and never changes the global activity list itself.
function globalIndicator(trees: Trees, background: ConversationBackgroundIndex, viewedConversationIds: ReadonlySet<number>) {
  let entry = globalByTrees.get(trees)
  if (!entry) globalByTrees.set(trees, entry = { active: trees.filter(tree => tree.bucket !== null) })
  const last = entry.last
  if (last?.background === background && last.viewedConversationIds.size === viewedConversationIds.size &&
      [...viewedConversationIds].every(id => last.viewedConversationIds.has(id))) return last.indicator
  const indicator = summarizeAttentionTrees(entry.active, background, viewedConversationIds)
  entry.last = { indicator, background, viewedConversationIds }
  return indicator
}

export function useActivityDocs(refs: readonly ScreenActivityDocRef[], enabled = true) {
  const authenticated = useAuthenticated()
  const { ensurePluginDoc } = useStoreActions()
  const keys = useMemo(() => refs.map(({ pluginId, doc }) => `${pluginId}/${doc}`), [refs])
  const docs = usePluginDocsSubset(keys)
  useEffect(() => {
    if (!authenticated || !enabled) return
    for (const { pluginId, doc } of refs) if (!Object.hasOwn(docs, `${pluginId}/${doc}`)) void ensurePluginDoc(pluginId, doc)
  }, [refs, docs, authenticated, enabled, ensurePluginDoc])
  return docs
}

export function useActivityBackground() {
  const authenticated = useAuthenticated()
  const { ensurePluginDoc } = useStoreActions()
  const { badgeDocs, pendingBadgeDocs, snapshot } = useConversationBackgroundSlice()
  useEffect(() => {
    if (!authenticated) return
    for (const { pluginId, doc } of badgeDocs) if (pendingBadgeDocs.has(`${pluginId}/${doc}`)) void ensurePluginDoc(pluginId, doc)
  }, [badgeDocs, pendingBadgeDocs, authenticated, ensurePluginDoc])
  return { background: snapshot.byConversation, pendingBadgeDocs }
}

export function useReadingTargets(includeCollapsed = false) {
  const { primaryTarget, rightTarget, rightOpen } = useLocationTargets()
  const stage = useRightStage()
  const rightStage = includeCollapsed || rightOpen ? stage : undefined
  return useMemo(() => ({ primaryTarget, rightTarget, rightStage }), [primaryTarget, rightTarget, rightStage])
}

export function useViewedConversations(targets: ReturnType<typeof useReadingTargets>) {
  const activeModal = useActiveModal()
  return useMemo(() => collectViewedConversationIds({ ...targets, activeModal }), [targets, activeModal])
}

export function useGlobalAttention() {
  const trees = useAttentionTrees()
  const { background } = useActivityBackground()
  const viewedConversationIds = useViewedConversations(useReadingTargets(true))
  const indicator = useMemo(
    () => globalIndicator(trees, background, viewedConversationIds),
    [trees, background, viewedConversationIds],
  )
  return { indicator, background, viewedConversationIds, trees }
}

// Only conversation aliases depend on the live conversation list. Screen targets are static.
export function useScreenCatalog() {
  const { sidebarItems, screens } = useGroupedUi()
  const plugins = usePlugins()
  const { locale } = useWebLocale()
  return useMemo(() => buildCanonicalScreenSidebarEntries({ sidebarItems, screens, locale, plugins, conversations: [] }),
    [sidebarItems, screens, locale, plugins])
}

export function useSidebarViews() {
  const entries = useScreenCatalog()
  const { sidebarViews } = useUiPreferences()
  return useMemo(() => ({ entries, ...partitionSidebarViewEntries(entries, sidebarViews) }), [entries, sidebarViews])
}

export function useScreenEntriesAttention(entries: ReadonlyArray<MobileNavScreenEntry>): ScreenEntriesAttentionIndicator {
  const groupedUi = useGroupedUi()
  const { locale } = useWebLocale()
  const targets = useReadingTargets()
  const viewedScreenTargets = useMemo(() => collectViewedScreenTargets(targets), [targets])
  const docRefs = useMemo(() => collectMobileNavAttentionDocs(entries, groupedUi.screens), [entries, groupedUi.screens])
  const pluginDocs = useActivityDocs(docRefs)
  return useMemo(
    () => buildScreenEntriesAttention({ entries, screens: groupedUi.screens, pluginDocs, viewedScreenTargets, locale }),
    [entries, groupedUi.screens, pluginDocs, viewedScreenTargets, locale],
  )
}

// The directory keeps non-pinned aliases. The rail and app menu show a single entry per screen.
export function useDirectoryViews(includeQuickEntries = false) {
  const { sidebarItems, screens } = useGroupedUi()
  const { locale } = useWebLocale()
  const { sidebarViews } = useUiPreferences()
  return useMemo(() => {
    const views = extractSidebarViews(sidebarItems, [], locale, screens, sidebarViews)
    return includeQuickEntries ? [...extractRailQuickEntries(sidebarItems, screens, [], locale, sidebarViews), ...views] : views
  }, [sidebarItems, screens, locale, sidebarViews, includeQuickEntries])
}

export const useAllScreenEntriesAttention = () => useScreenEntriesAttention(useDirectoryViews(true))

export function useMobileNavAttention(): MobileNavAttentionIndicator {
  const { t } = useWebLocale()
  const { indicator } = useGlobalAttention()
  const screenAttention = useAllScreenEntriesAttention()
  return useMemo(() => mergeConversationAndScreenAttention(indicator, screenAttention, t), [indicator, screenAttention, t])
}
