import { collectBackgroundBadgeConversationIds, collectBackgroundBadgeDocs, isPlainObject, projectConversationTracking, type ConversationSummary } from '@helmx/protocol/browser'
import { useEffect, useMemo } from 'react'
import { useConversationGrouping } from '../overview/use-conversation-grouping.js'
import { trackingSources, useConversationTracking, useTrackedGroupDirectories } from '../overview/use-conversation-tracking.js'
import { compareSummaries, conversationIndex } from '../lib/conversation-index.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useActiveModal,
  useAuthenticated,
  useConversationBackgroundSlice,
  useConversationWorkingSet,
  usePlugins,
  useHelmxSelector,
  useGroupedUi,
  useLocationTargets,
  usePluginDocsSubset,
  useProfilesSlice,
  useRightMaximized,
  useRightStage,
  useStoreActions,
  useUiPreferences,
} from '../lib/store-context.js'
import { primaryPaneVisible, RIGHT_STAGE_INLINE_MIN_WIDTH } from '../lib/types.js'
import { useMinWidthMediaQuery } from '../lib/use-media-query.js'
import type { HelmxZustandState } from '../lib/helmx-store.js'
import {
  collectAttentionTrees,
  projectAttentionTree,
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
import { summarizeConversationBackgroundActivity } from './background-activity-model.js'
import { publishBackgroundIndex, type ConversationBackgroundIndex } from './conversation-status-model.js'
import { resolveNotificationRootId } from './quiet-notify-model.js'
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

const NO_CONVERSATION_IDS: ReadonlySet<number> = new Set()

export function mergeActivityConversations(live: readonly ConversationSummary[], retained: readonly ConversationSummary[]) {
  if (!retained.length) return live
  const byId = conversationIndex(live)
  const extra = retained.filter(c => !byId.has(c.id))
  return extra.length ? [...live, ...extra].sort(compareSummaries) : live
}

/** Unscoped live summaries plus retained activity references, with badge state for the same set. */
export function useActivityConversations(referencedIds?: ReadonlySet<number>, enabled = true) {
  const live = useConversationWorkingSet()
  const liveById = conversationIndex(live)
  const asks = useHelmxSelector(s => s.pendingAsksByConv)
  const { workbenchPanels } = useGroupedUi()
  const { locale, t } = useWebLocale()
  const { snapshot: { byConversation: liveBackground }, pendingBadgeDocs: livePending } = useConversationBackgroundSlice()
  // A scope can match only cold IDs. Discover declared docs before we have their summaries.
  const badgeDocs = useMemo(() => enabled ? collectBackgroundBadgeDocs(workbenchPanels) : [], [workbenchPanels, enabled])
  const docs = useActivityDocs(badgeDocs, enabled)
  const badgeIds = useMemo(() => collectBackgroundBadgeConversationIds(workbenchPanels, docs), [workbenchPanels, docs])
  const missingParents = useMemo(() => {
    if (!enabled) return NO_CONVERSATION_IDS
    const ids = new Set<number>()
    for (const c of live) {
      if (c.parentConversationId === undefined || c.status !== 'working' && c.status !== 'blocked' && c.status !== 'error' && !c.pendingAskCount) continue
      const root = liveById.get(resolveNotificationRootId(liveById, c.id))
      if (root?.parentConversationId !== undefined && !liveById.has(root.parentConversationId)) ids.add(root.parentConversationId)
    }
    return ids
  }, [enabled, live, liveById])
  const ids = useMemo(() => {
    if (!enabled) return NO_CONVERSATION_IDS
    const ids = new Set(missingParents)
    const include = (id: number) => {
      if (!liveById.has(id)) ids.add(id)
      else {
        const parent = liveById.get(resolveNotificationRootId(liveById, id))?.parentConversationId
        if (parent !== undefined && !liveById.has(parent)) ids.add(parent)
      }
    }
    if (referencedIds) for (const id of referencedIds) include(id)
    for (const id of asks.keys()) include(id)
    for (const id of badgeIds) include(id)
    for (const [id, activity] of liveBackground) if (activity.active) include(id)
    return ids
  }, [enabled, liveById, missingParents, referencedIds, asks, badgeIds, liveBackground])
  const { summaries, missing } = useRetainedConversationSummaries(ids, 'parents')
  const conversations = useMemo(() => mergeActivityConversations(live, summaries), [live, summaries])
  return useMemo(() => {
    if (conversations === live) return { conversations, background: liveBackground, pendingBadgeDocs: livePending, missing }
    const cold = summaries.filter(c => !liveById.has(c.id))
    const activity = summarizeConversationBackgroundActivity({ panels: workbenchPanels, conversations: cold, pluginDocs: docs, locale, t })
    const pendingBadgeDocs = new Set(livePending)
    for (const { pluginId, doc } of collectBackgroundBadgeDocs(workbenchPanels, cold)) {
      const key = `${pluginId}/${doc}`
      if (!Object.hasOwn(docs, key)) pendingBadgeDocs.add(key)
    }
    return {
      conversations,
      background: activity.size ? publishBackgroundIndex(new Map([...liveBackground, ...activity])) : liveBackground,
      pendingBadgeDocs: pendingBadgeDocs.size === livePending.size ? livePending : pendingBadgeDocs,
      missing,
    }
  }, [conversations, live, liveById, liveBackground, livePending, summaries, missing, workbenchPanels, docs, locale, t])
}

function includeTrackingWorkReferences(docs: Readonly<Record<string, unknown>>, ids: Set<number>) {
  for (const doc of Object.values(docs)) {
    if (!isPlainObject(doc) || !isPlainObject(doc.byConversation) || !Array.isArray(doc.work)) continue
    for (const work of doc.work) {
      if (!isPlainObject(work) || work.ask || work.phase === 'completed' || work.phase === 'cancelled' ||
        !(work.requiresUser === true || work.executionFailed === true || work.phase === 'review')) continue
      if (typeof work.targetConversationId !== 'number') continue
      for (const id of [work.targetConversationId, work.ownerConversationId]) {
        if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ids.add(id)
      }
    }
  }
}

export function useActivityTrees() {
  const plugins = usePlugins()
  const { profiles } = useProfilesSlice()
  const { pluginSlots } = useGroupedUi()
  const { all: catalog, directoryIssue } = useConversationGrouping('status')
  const all = useTrackedGroupDirectories(catalog)
  const directoriesReady = directoryIssue === undefined
  const asks = useHelmxSelector(s => s.pendingAsksByConv)
  const keys = useMemo(() => [...trackingSources(pluginSlots, plugins).keys()], [pluginSlots, plugins])
  const docs = usePluginDocsSubset(keys)
  const referencedIds = useMemo(() => {
    if (!directoriesReady) return NO_CONVERSATION_IDS
    const { attention } = projectConversationTracking({ docs: Object.values(docs), directories: all })
    includeTrackingWorkReferences(docs, attention)
    return attention
  }, [docs, all, directoriesReady])
  const activity = useActivityConversations(referencedIds)
  const { conversations, background } = activity
  const byId = conversationIndex(conversations)
  const { attention, failures, workLabels } = useConversationTracking(all, undefined, byId)
  const trees = useMemo(() => {
    const rawTrees = collectAttentionTrees({ conversations, profiles, plugins, background })
    if (!asks.size && (!directoriesReady || !attention.size && !workLabels.size)) return rawTrees
    return rawTrees.map(raw => {
      const tree = projectAttentionTree(raw, directoriesReady ? { attention, failures, asks } : { asks })
      // An ask upsert can precede the summary. The signal still belongs to the focused child.
      if (!raw.hasWaiting && tree.hasWaiting) {
        const members = tree.members.map(member => member.id === tree.targetConversationId
          ? { ...member, pendingAskCount: asks.get(member.id)!.length } : member)
        return { ...tree, members }
      }
      const workLabel = directoriesReady ? workLabels.get(tree.root.id) : undefined
      return workLabel && !tree.hasWaiting && !tree.hasMachineActive ? { ...tree, workLabel } : tree
    })
  }, [conversations, profiles, plugins, background, attention, failures, asks, workLabels, directoriesReady])
  return { ...activity, trees }
}

export function useAttentionTrees() {
  return useActivityTrees().trees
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

export function useReadingTargets() {
  const { primaryTarget: primary, rightTarget, rightOpen } = useLocationTargets()
  const primaryTarget = primaryPaneVisible(rightOpen, useRightMaximized(), useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH)) ? primary : null
  const stage = useRightStage()
  const rightStage = rightOpen ? stage : undefined
  return useMemo(() => ({ primaryTarget, rightTarget, rightStage }), [primaryTarget, rightTarget, rightStage])
}

export function useViewedConversations(targets: ReturnType<typeof useReadingTargets>) {
  const activeModal = useActiveModal()
  return useMemo(() => collectViewedConversationIds({ ...targets, activeModal }), [targets, activeModal])
}

export function useGlobalAttention() {
  const { trees, background } = useActivityTrees()
  const viewedConversationIds = useViewedConversations(useReadingTargets())
  const indicator = useMemo(
    () => globalIndicator(trees, background, viewedConversationIds),
    [trees, background, viewedConversationIds],
  )
  return { indicator, background, viewedConversationIds }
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
