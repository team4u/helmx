import { useEffect, useMemo } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useActiveModal,
  useAuthConnection,
  useConversationBackgroundSlice,
  useConversations,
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
import { collectViewedScreenTargets } from './screen-status-model.js'
import { extractRailQuickEntries, extractSidebarViews, type SidebarViewItem } from './sidebar-model.js'

export interface GlobalAttentionValue {
  indicator: GlobalAttentionIndicator
  viewedConversationIds: ReadonlySet<number>
  background: ConversationBackgroundIndex
}

type AttentionTreeInput = Parameters<typeof collectAttentionTrees>[0]
const attentionTreesByCatalog = new WeakMap<AttentionTreeInput['conversations'], {
  input: AttentionTreeInput
  trees: ReturnType<typeof collectAttentionTrees>
}>()

function selectAttentionTrees(state: HelmxZustandState): ReturnType<typeof collectAttentionTrees> {
  const { conversations, plugins } = state.live
  const { profiles } = state.profilesSlice
  const background = state.conversationBackground.snapshot.byConversation
  const cached = attentionTreesByCatalog.get(conversations)
  if (cached?.input.background === background && cached.input.profiles === profiles && cached.input.plugins === plugins) return cached.trees
  const input = { conversations, background, profiles, plugins }
  const trees = collectAttentionTrees(input)
  attentionTreesByCatalog.set(conversations, { input, trees })
  return trees
}

export const useAttentionTrees = () => useHelmxSelector(selectAttentionTrees)

export function useGlobalAttention(): GlobalAttentionValue {
  const { authenticated } = useAuthConnection()
  const location = useLocationTargets()
  const reading = useHelmxSelector((s) => s.readingPaneTarget)
  const primaryTarget = reading ?? location.primaryTarget
  const rightTarget = reading ? null : location.rightTarget
  const stage = useRightStage()
  const rightStage = reading ? undefined : stage
  const activeModal = useActiveModal()
  const { badgeDocs, pendingBadgeDocs, snapshot } = useConversationBackgroundSlice()
  const trees = useAttentionTrees()
  const { ensurePluginDoc } = useStoreActions()
  const background = snapshot.byConversation

  useEffect(() => {
    if (!authenticated) return
    for (const ref of badgeDocs) if (pendingBadgeDocs.has(`${ref.pluginId}/${ref.doc}`)) void ensurePluginDoc(ref.pluginId, ref.doc)
  }, [badgeDocs, pendingBadgeDocs, authenticated, ensurePluginDoc])

  const viewedConversationIds = useMemo(
    () => collectViewedConversationIds({ primaryTarget, rightTarget, rightStage, activeModal }),
    [primaryTarget, rightTarget, rightStage, activeModal],
  )
  const indicator = useMemo(
    () => summarizeAttentionTrees(trees, background, viewedConversationIds),
    [trees, background, viewedConversationIds],
  )
  return { indicator, background, viewedConversationIds }
}

const toMobileNavScreenEntries = (items: ReadonlyArray<SidebarViewItem>): MobileNavScreenEntry[] =>
  items.filter((i): i is SidebarViewItem & { target: Extract<SidebarViewItem['target'], { kind: 'screen' }> } => i.target.kind === 'screen')
    .map(({ pluginId, label, target, badge }) => ({ pluginId, label, target, ...(badge !== undefined ? { badge } : {}) }))

function useScreenEntriesAttention(entries: ReadonlyArray<MobileNavScreenEntry>): ScreenEntriesAttentionIndicator {
  const { authenticated } = useAuthConnection()
  const location = useLocationTargets()
  const reading = useHelmxSelector((s) => s.readingPaneTarget)
  const primaryTarget = reading ?? location.primaryTarget
  const rightTarget = reading ? null : location.rightTarget
  const rightOpen = !reading && location.rightOpen
  const rightStage = useRightStage()
  const groupedUi = useGroupedUi()
  const { ensurePluginDoc } = useStoreActions()
  const { locale } = useWebLocale()

  const docRefs = useMemo(() => collectMobileNavAttentionDocs(entries, groupedUi.screens), [entries, groupedUi.screens])
  const docKeys = useMemo(() => docRefs.map((r) => `${r.pluginId}/${r.doc}`), [docRefs])
  const pluginDocs = usePluginDocsSubset(docKeys)

  useEffect(() => {
    if (!authenticated) return
    for (const ref of docRefs) if (!Object.hasOwn(pluginDocs, `${ref.pluginId}/${ref.doc}`)) void ensurePluginDoc(ref.pluginId, ref.doc)
  }, [docRefs, pluginDocs, authenticated, ensurePluginDoc])

  const viewedScreenTargets = useMemo(
    () => collectViewedScreenTargets({ primaryTarget, rightTarget, rightStage: rightOpen ? rightStage : undefined }),
    [primaryTarget, rightTarget, rightOpen, rightStage],
  )
  return useMemo(
    () => buildScreenEntriesAttention({ entries, screens: groupedUi.screens, pluginDocs, viewedScreenTargets, locale }),
    [entries, groupedUi.screens, pluginDocs, viewedScreenTargets, locale],
  )
}

function useDerivedScreenEntries(includeQuickEntries: boolean): MobileNavScreenEntry[] {
  const groupedUi = useGroupedUi()
  const conversations = useConversations()
  const { locale } = useWebLocale()
  const { sidebarViews } = useUiPreferences()
  return useMemo(() => {
    const views = extractSidebarViews(groupedUi.sidebarItems, conversations, locale, groupedUi.screens, sidebarViews)
    if (!includeQuickEntries) return toMobileNavScreenEntries(views)
    const quick = extractRailQuickEntries(groupedUi.sidebarItems, groupedUi.screens, conversations, locale, sidebarViews)
    return toMobileNavScreenEntries([...quick, ...views])
  }, [groupedUi.sidebarItems, groupedUi.screens, conversations, locale, sidebarViews, includeQuickEntries])
}

export const useViewsSpaceAttention = (): ScreenEntriesAttentionIndicator => useScreenEntriesAttention(useDerivedScreenEntries(false))
export const useAllScreenEntriesAttention = (): ScreenEntriesAttentionIndicator => useScreenEntriesAttention(useDerivedScreenEntries(true))

export function useMobileNavAttention(): MobileNavAttentionIndicator {
  const { t } = useWebLocale()
  const { indicator } = useGlobalAttention()
  const screenAttention = useAllScreenEntriesAttention()
  return useMemo(() => mergeConversationAndScreenAttention(indicator, screenAttention, t), [indicator, screenAttention, t])
}
