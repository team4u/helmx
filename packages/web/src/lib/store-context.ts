import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { ConversationPreviewContext } from '@helmx/plugin-client'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { createStore, type StoreApi } from 'zustand/vanilla'
import type {
  ActionManifest, PublicArtifactMetadata, AskSpec, ConversationDetail, ConversationLive, ConversationSummary,
  CredentialSummary, HelmxLocale, NodeInfo, PluginConfigCatalogEntry, PluginSummary, PromptTemplate,
  ProviderConfig, SkillSummary, UiPreferences,
} from '@helmx/protocol/browser'
import type { WorkspaceConversationNode } from '../conversation/workspace-file-url.js'
import type { WorkspaceTabsControllerState } from '../shell/workspace-tabs-model.js'
import type { ModelCatalogDefaults, ModelDescriptor } from './api.js'
import type {
  AuthSlice, ConversationBackgroundSlice, HelmxExternalStore, HelmxStoreActions, HelmxZustandState,
  LocationTargetsSlice, PluginsUiSlice, PrefsSlice, ProfilesSlice, WorkbenchParamsState, WorkbenchSlice,
} from './helmx-store.js'
import { isPluginSummaryActive, type SseCursor } from './live-state.js'
import { conversationIndex } from './conversation-index.js'
import type { SessionDocKey } from './session-docs.js'
import { EMPTY_TREE_WORKSPACES, selectLocationTargets } from './store/zustand-state.js'
import {
  isSameResolvedTarget, resolveTargetString, type ActiveModal, type FocusedPanel, type GroupedUiSpecs,
  type HelmxStoreValue, type ResolvedTarget, type RightStageState, type SearchFocusAnchor, type ToastNotice,
} from './types.js'
import { activeRightStageFrame, resolveRightWorkbenchConversationId } from './right-stage-model.js'
import type { WorkspaceLocationState } from './url-hash-model.js'

export const HelmxExternalStoreContext = createContext<HelmxExternalStore | null>(null)

const UNSET = Symbol('helmx-store-unset')
const INERT_STORE = createStore<typeof UNSET>(() => UNSET)
const EMPTY_ACTIONS_LIST: ActionManifest[] = []
const EMPTY_PLUGIN_DOCS_SUBSET: Readonly<Record<string, unknown>> = Object.freeze({})
const EMPTY_LOAD_ERRORS_SUBSET: Readonly<Record<string, string>> = Object.freeze({})

function useStoreSelection<T>(
  selector: (state: HelmxZustandState, store: HelmxExternalStore) => T,
  fallback?: () => T,
  pausedValue?: (store: HelmxExternalStore) => T,
): T {
  const external = useContext(HelmxExternalStoreContext)
  const store = (external && !pausedValue ? external.zustand : INERT_STORE) as StoreApi<HelmxZustandState | typeof UNSET>
  const value = useStore(store, (state) => state === UNSET || !external ? UNSET : selector(state, external))
  if (value !== UNSET) return value
  if (external && pausedValue) return pausedValue(external)
  if (fallback) return fallback()
  throw new Error('useHelmxStore must be called inside <HelmxStoreProvider>')
}

export function useHelmxSelector<T>(selector: (state: HelmxZustandState) => T, fallback?: () => T): T {
  return useStoreSelection((state) => selector(state), fallback)
}

function useSubsetMap<T>(
  selectMap: (state: HelmxZustandState) => Readonly<Record<string, T>>,
  keys: ReadonlyArray<string>,
  emptyMap: Readonly<Record<string, T>>,
): Readonly<Record<string, T>> {
  const selector = useShallow((state: HelmxZustandState): Readonly<Record<string, T>> => {
    const src = selectMap(state)
    const next: Record<string, T> = {}
    for (const k of keys) if (Object.hasOwn(src, k) && src[k] !== undefined) next[k] = src[k]!
    return next
  })
  return useStoreSelection(selector, undefined, keys.length ? undefined : () => emptyMap)
}

export function useHelmxStore(): HelmxStoreValue {
  return useStoreSelection((_, store) => store.getSnapshot())
}

export function useStoreActions(): HelmxStoreActions {
  const actions = useOptionalStoreActions()
  if (actions) return actions
  throw new Error('useStoreActions must be called inside <HelmxStoreProvider>')
}

/** Only foreground commands issued by this preview participate in its navigation. */
export function useOptionalStoreActions(): HelmxStoreActions | null {
  const store = useContext(HelmxExternalStoreContext)
  const { open, dismiss } = useContext(ConversationPreviewContext)
  return useMemo<HelmxStoreActions | null>(() => {
    if (!store || !dismiss) return store?.actions ?? null
    const { actions } = store
    return {
      ...actions,
      openRightConversation: id => open(id),
      openTarget(target, options) {
        if (options?.focus === false) return actions.openTarget(target, options)
        const resolved = typeof target === 'string' ? resolveTargetString(target, store.getConversationWorkingSet()) : target
        // Embedded panes also use split as their default. Only explicit workspace intents bypass the reader.
        if (resolved?.kind === 'conversation' && !options?.tabMode && !options?.history && !options?.replaceTarget) {
          return open(resolved.conversationId, options?.highlightEntryId ?? resolved.entryId)
        }
        // Store commands return void. Reopening the focused target can succeed without changing nav.
        const before = store.getNavSlice()
        actions.openTarget(target, options)
        const nav = store.getNavSlice()
        const active = nav.focusedPanel === 'split' ? nav.rightTarget : nav.primaryTarget
        if (resolved && (nav !== before || isSameResolvedTarget(active, resolved))) dismiss()
      },
      openRightWorkbench(options) {
        actions.openRightWorkbench(options)
        const nav = store.getNavSlice()
        if (options?.focus === false || !nav.workbenchOpen || nav.focusedPanel !== 'split') return
        const primaryId = nav.primaryTarget.kind === 'conversation' ? nav.primaryTarget.conversationId : undefined
        const owner = resolveRightWorkbenchConversationId(activeRightStageFrame(nav.rightStage), primaryId)
        if (options?.conversationId === undefined || owner === options.conversationId) dismiss()
      },
    }
  }, [store, open, dismiss])
}

export const useHelmxExternalStore = (): HelmxExternalStore | null => useContext(HelmxExternalStoreContext)

// Narrow domain selectors
export const useAuthConnection = (): AuthSlice => useHelmxSelector((s) => s.auth)
export const useAuthenticated = (): boolean => useHelmxSelector((s) => s.auth.authenticated)
export const useSseConnected = (): boolean => useHelmxSelector((s) => s.auth.sseConnected)
export const useThemePreferencesState = (): PrefsSlice => useHelmxSelector((s) => s.prefs)
export const useOptionalThemePreferencesState = (): PrefsSlice | undefined => useHelmxSelector((s) => s.prefs, () => undefined)
export const useUiPreferences = (): UiPreferences => useHelmxSelector((s) => s.prefs.uiPreferences)
export const useOptionalLocale = (): HelmxLocale | undefined => useHelmxSelector((s) => s.prefs.locale, () => undefined)
export const useProfilesSlice = (): ProfilesSlice => useHelmxSelector((s) => s.profilesSlice)
export const useModels = (): ModelDescriptor[] => useHelmxSelector((s) => s.catalog.models)
export const useModelDefaults = (): ModelCatalogDefaults => useHelmxSelector((s) => s.catalog.modelDefaults)
export const useOptionalModels = (): ModelDescriptor[] | undefined => useHelmxSelector((s) => s.catalog.models, () => undefined)
export const useProviders = (): ProviderConfig[] => useHelmxSelector((s) => s.catalog.providers)
export const useCredentials = (): CredentialSummary[] => useHelmxSelector((s) => s.catalog.credentials)
export const useSkills = (): SkillSummary[] => useHelmxSelector((s) => s.catalog.skills)
export const useOptionalSkills = (): SkillSummary[] | undefined => useHelmxSelector((s) => s.catalog.skills, () => undefined)
export const usePluginConfigCatalog = (): PluginConfigCatalogEntry[] => useHelmxSelector((s) => s.catalog.pluginConfigCatalog)
export const useTemplates = (): PromptTemplate[] => useHelmxSelector((s) => s.catalog.templates)
export const useConversationList = () => useHelmxSelector(s => s.conversationList)
export const useConversationListSummary = (id: number | undefined) => useHelmxSelector(s => id === undefined ? undefined : conversationIndex(s.conversationList).get(id))
export const usePendingAsks = (): AskSpec[] => useHelmxSelector((s) => s.live.pendingAsks)
export const usePlugins = (): PluginSummary[] => useHelmxSelector((s) => s.live.plugins)
export const useOptionalPlugins = (): PluginSummary[] | undefined => useHelmxSelector((s) => s.live.plugins, () => undefined)
export const usePluginCatalogReady = (): boolean => useHelmxSelector((s) => s.auth.kernelBootId !== null || s.live.plugins.length > 0, () => false)
export const useGroupedUi = (): GroupedUiSpecs => useHelmxSelector((s) => s.groupedUi)
export const useOptionalGroupedUi = (): GroupedUiSpecs | undefined => useHelmxSelector((s) => s.groupedUi, () => undefined)
export const usePluginsUi = (): PluginsUiSlice => useHelmxSelector(useShallow(({ live, groupedUi }) => ({
  plugins: live.plugins, uiContributions: live.uiContributions, groupedUi,
})))
export const useNodes = (): NodeInfo[] => useHelmxSelector((s) => s.live.nodes)
export const useOptionalNodes = (): NodeInfo[] | undefined => useHelmxSelector((s) => s.live.nodes, () => undefined)
export const usePluginDocsSubset = (docKeys: ReadonlyArray<string>): Readonly<Record<string, unknown>> => useSubsetMap((s) => s.live.pluginDocs, docKeys, EMPTY_PLUGIN_DOCS_SUBSET)
export const useLoadErrorsSubset = (errorKeys: ReadonlyArray<string>): Readonly<Record<string, string>> => useSubsetMap((s) => s.loadErrors, errorKeys, EMPTY_LOAD_ERRORS_SUBSET)
export const useLocationTargets = (): LocationTargetsSlice => useHelmxSelector(useShallow(selectLocationTargets))
export const useFocusedPanel = (): FocusedPanel => useHelmxSelector((s) => s.nav.focusedPanel)
export const usePrimaryTarget = (): ResolvedTarget => useHelmxSelector((s) => s.nav.primaryTarget)
export const useWorkspaceTabs = (): WorkspaceTabsControllerState => useHelmxSelector((s) => s.workspaceTabs)
export const useRightTabMeta = () => useHelmxSelector((state) => state.rightTabMeta)
export const useSidebarCollapsed = (): boolean => useHelmxSelector((s) => s.nav.sidebarCollapsed)
export const useRightOpen = (): boolean => useHelmxSelector((s) => s.nav.rightOpen)
export const useRightStage = (): RightStageState => useHelmxSelector((s) => s.nav.rightStage)
export const useRememberedRightDrafts = () => useHelmxSelector((s) => s.rememberedRightDrafts)
export const useRememberedRightConversationIds = (): ReadonlyArray<number> => useHelmxSelector((s) => s.rememberedRightConversationIds)
export const useHasRememberedRightConversations = (): boolean => useHelmxSelector((s) => s.rememberedRightConversationIds.length > 0)
export const useRightMaximized = (): boolean => useHelmxSelector((s) => s.nav.rightMaximized)
export const useRightLocked = (): boolean => useHelmxSelector((s) => s.nav.rightLocked)
export const useWorkbenchState = (): WorkbenchSlice => useHelmxSelector(useShallow(({ nav }) => ({
  workbenchOpen: nav.workbenchOpen, workbenchTab: nav.workbenchTab, workbenchParams: nav.workbenchParams,
})))
export const useActiveModal = (): ActiveModal => useHelmxSelector((s) => s.nav.activeModal)
export const useLocationState = (): WorkspaceLocationState => useHelmxSelector((s) => s.locationState)
export const useHighlightedEntry = (): { conversationId: number; entryId: number } | null => useHelmxSelector((s) => s.nav.highlightedEntry)
export const useOptionalSearchFocusAnchor = (): SearchFocusAnchor | null => useHelmxSelector((s) => s.nav.searchFocusAnchor, () => null)
export const useHomeLandingPending = (): boolean => useHelmxSelector((s) => s.homeLandingPending)
export const useNotices = (): ToastNotice[] => useHelmxSelector((s) => s.notices)
export const useConversationBackgroundSlice = (): ConversationBackgroundSlice => useHelmxSelector((s) => s.conversationBackground)
export const useConversationSummary = (id: number | undefined): ConversationSummary | undefined => useHelmxSelector((s) => (id !== undefined ? s.summaryById.get(id) : undefined))
export const useOptionalConversationSummary = (id: number | undefined): ConversationSummary | undefined => useHelmxSelector((s) => (id !== undefined ? s.summaryById.get(id) : undefined), () => undefined)

// A list snapshot may omit usage. Never replace a scoped projection with the full live summary.
export function useConversationPluginSummary(summary: ConversationSummary, cursor: SseCursor | undefined, enabled: boolean) {
  const usage = useStoreSelection(s => {
    if (cursor) {
      if (s.live.seq < cursor.seq || (s.auth.kernelBootId !== null && s.auth.kernelBootId !== cursor.bootId)) return summary.contextUsage
    } else if (conversationIndex(s.conversationList).get(summary.id) !== summary) return summary.contextUsage
    const current = s.summaryById.get(summary.id)
    return current?.stateChangeSeq === summary.stateChangeSeq ? current.contextUsage : summary.contextUsage
  }, undefined, enabled ? undefined : () => summary.contextUsage)
  return useMemo(() => usage === summary.contextUsage ? summary : { ...summary, contextUsage: usage }, [summary, usage])
}

export function useConversationSummaryState(id: number | undefined, view: 'full' | 'list' = 'full') {
  const summaries = useHelmxExternalStore()?.requestActions.conversationSummaries
  const cache = view === 'list' ? summaries?.list : summaries
  const subscribe = useCallback((listener: () => void) =>
    cache && id !== undefined ? cache.subscribeConversationSummaryState(id, listener) : () => {}, [cache, id])
  const read = useCallback(() => id === undefined ? undefined : cache?.getConversationSummaryState(id), [cache, id])
  return useSyncExternalStore(subscribe, read, read)
}
export const useConversationTreeWorkspaces = (id: number | undefined): ReadonlyArray<WorkspaceConversationNode> =>
  useHelmxSelector((s) => (id !== undefined ? (s.treeWorkspacesByConv.get(id) ?? EMPTY_TREE_WORKSPACES) : EMPTY_TREE_WORKSPACES))
export const useHighlightedEntryForConversation = (id: number | undefined): { conversationId: number; entryId: number } | null =>
  useHelmxSelector((s) => (id !== undefined && s.nav.highlightedEntry?.conversationId === id ? s.nav.highlightedEntry : null))
export const useLoadError = (key: string | undefined): string | undefined => useHelmxSelector((s) => (key !== undefined ? s.loadErrors[key] : undefined))

export function useCatalogActions(enabled = true): ActionManifest[] {
  return useStoreSelection((s) => s.catalog.actions, undefined, enabled ? undefined : () => EMPTY_ACTIONS_LIST)
}

export function useConversationLive(conversationId: number | undefined, active = true): ConversationLive | undefined {
  const frozen = useRef<{ id: number; live: ConversationLive | undefined } | null>(null)
  const pausedValue = (store: HelmxExternalStore) => {
    if (conversationId === undefined) return undefined
    if (frozen.current?.id !== conversationId) frozen.current = { id: conversationId, live: store.getConversationLive(conversationId) }
    return frozen.current.live
  }
  return useStoreSelection((state) => {
    if (conversationId === undefined) return undefined
    const live = state.live.conversationLives[conversationId]
    frozen.current = { id: conversationId, live }
    return live
  }, undefined, active && conversationId !== undefined ? undefined : pausedValue)
}

export function useConversationDetail(conversationId: number | undefined): ConversationDetail | undefined {
  const external = useContext(HelmxExternalStoreContext)
  useEffect(() => (external && conversationId !== undefined ? external.retainConversationDetail(conversationId) : undefined), [external, conversationId])
  return useHelmxSelector((s) => (conversationId !== undefined ? s.live.conversationDetails[conversationId] : undefined))
}

export function useConversationArtifacts(conversationId: number | undefined): PublicArtifactMetadata[] | undefined {
  const external = useContext(HelmxExternalStoreContext)
  useEffect(() => (external && conversationId !== undefined ? external.retainConversationArtifacts(conversationId) : undefined), [external, conversationId])
  return useHelmxSelector((s) => (conversationId !== undefined ? s.conversationArtifacts[conversationId] : undefined))
}

export function usePluginClientHash(pluginId: string, moduleRef: string | undefined): string | undefined {
  return useHelmxSelector((s) => {
    if (moduleRef === undefined) return undefined
    const plugin = s.pluginById.get(pluginId)
    return plugin && isPluginSummaryActive(plugin) ? plugin.clientHashes?.[moduleRef] : undefined
  })
}

export type {
  AuthSlice, ConversationBackgroundSlice, HelmxExternalStore, HelmxStoreActions, LocationTargetsSlice,
  PluginsUiSlice, PrefsSlice, ProfilesSlice, SessionDocKey, WorkbenchParamsState, WorkbenchSlice,
}
