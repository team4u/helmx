import { createContext, useContext, useEffect, useRef } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { createStore, type StoreApi } from 'zustand/vanilla'
import type {
  ActionManifest, ArtifactMetadata, AskSpec, ConversationDetail, ConversationLive, ConversationSummary,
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
import { isPluginSummaryActive } from './live-state.js'
import type { SessionDocKey } from './session-docs.js'
import { EMPTY_TREE_WORKSPACES } from './store/zustand-state.js'
import type { ActiveModal, FocusedPanel, GroupedUiSpecs, HelmxStoreValue, ResolvedTarget, RightStageState, SearchFocusAnchor, ToastNotice } from './types.js'
import type { WorkspaceLocationState } from './url-hash-model.js'

export const HelmxExternalStoreContext = createContext<HelmxExternalStore | null>(null)

const UNSET = Symbol('helmx-store-unset')
const INERT_STORE = createStore<typeof UNSET>(() => UNSET)
const EMPTY_ACTIONS_LIST: ActionManifest[] = []
const EMPTY_PLUGIN_DOCS_SUBSET: Readonly<Record<string, unknown>> = Object.freeze({})
const EMPTY_LOAD_ERRORS_SUBSET: Readonly<Record<string, string>> = Object.freeze({})

export function useHelmxSelector<T>(selector: (state: HelmxZustandState) => T, fallback?: () => T): T {
  const external = useContext(HelmxExternalStoreContext)
  const store = (external ? external.zustand : INERT_STORE) as StoreApi<HelmxZustandState | typeof UNSET>
  const value = useStore(store, (state) => (state === UNSET ? UNSET : selector(state)))
  if (value !== UNSET) return value
  if (fallback !== undefined) return fallback()
  throw new Error('useHelmxStore must be called inside <HelmxStoreProvider>')
}

function useSubsetMap<T>(
  selectMap: (state: HelmxZustandState) => Readonly<Record<string, T>>,
  keys: ReadonlyArray<string>,
  emptyMap: Readonly<Record<string, T>>,
): Readonly<Record<string, T>> {
  const external = useContext(HelmxExternalStoreContext)
  const store = (external && keys.length > 0 ? external.zustand : INERT_STORE) as StoreApi<HelmxZustandState | typeof UNSET>
  const selector = useShallow((state: HelmxZustandState | typeof UNSET): Readonly<Record<string, T>> | typeof UNSET => {
    if (!external) return UNSET
    if (keys.length === 0 || state === UNSET) return emptyMap
    const src = selectMap(state)
    const next: Record<string, T> = {}
    for (const k of keys) if (Object.hasOwn(src, k) && src[k] !== undefined) next[k] = src[k]!
    return next
  })
  const value = useStore(store, selector)
  if (value !== UNSET) return value
  throw new Error('useHelmxStore must be called inside <HelmxStoreProvider>')
}

export function useHelmxStore(): HelmxStoreValue {
  const external = useContext(HelmxExternalStoreContext)
  const store = (external ? external.zustand : INERT_STORE) as StoreApi<HelmxZustandState | typeof UNSET>
  const value = useStore(store, (state) => (state === UNSET || !external ? UNSET : external.getSnapshot()))
  if (value !== UNSET) return value
  throw new Error('useHelmxStore must be called inside <HelmxStoreProvider>')
}

export function useStoreActions(): HelmxStoreActions {
  const external = useContext(HelmxExternalStoreContext)
  if (external) return external.actions
  throw new Error('useStoreActions must be called inside <HelmxStoreProvider>')
}

export const useOptionalStoreActions = (): HelmxStoreActions | null => useContext(HelmxExternalStoreContext)?.actions ?? null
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
export const useConversations = (): ConversationSummary[] => useHelmxSelector((s) => s.live.conversations)
export const useOptionalConversations = (): ConversationSummary[] | undefined => useHelmxSelector((s) => s.live.conversations, () => undefined)
export const usePendingAsks = (): AskSpec[] => useHelmxSelector((s) => s.live.pendingAsks)
export const usePlugins = (): PluginSummary[] => useHelmxSelector((s) => s.live.plugins)
export const useOptionalPlugins = (): PluginSummary[] | undefined => useHelmxSelector((s) => s.live.plugins, () => undefined)
export const usePluginCatalogReady = (): boolean => useHelmxSelector((s) => s.auth.kernelBootId !== null || s.live.plugins.length > 0, () => false)
export const useGroupedUi = (): GroupedUiSpecs => useHelmxSelector((s) => s.groupedUi)
export const useOptionalGroupedUi = (): GroupedUiSpecs | undefined => useHelmxSelector((s) => s.groupedUi, () => undefined)
export const usePluginsUi = (): PluginsUiSlice => useHelmxSelector((s) => s.pluginsUiSlice)
export const useNodes = (): NodeInfo[] => useHelmxSelector((s) => s.live.nodes)
export const useOptionalNodes = (): NodeInfo[] | undefined => useHelmxSelector((s) => s.live.nodes, () => undefined)
export const usePluginDocsSubset = (docKeys: ReadonlyArray<string>): Readonly<Record<string, unknown>> => useSubsetMap((s) => s.live.pluginDocs, docKeys, EMPTY_PLUGIN_DOCS_SUBSET)
export const useLoadErrorsSubset = (errorKeys: ReadonlyArray<string>): Readonly<Record<string, string>> => useSubsetMap((s) => s.loadErrors, errorKeys, EMPTY_LOAD_ERRORS_SUBSET)
export const useLocationTargets = (): LocationTargetsSlice => useHelmxSelector((s) => s.locationTargets)
export const useFocusedPanel = (): FocusedPanel => useHelmxSelector((s) => s.nav.focusedPanel)
export const usePrimaryTarget = (): ResolvedTarget => useHelmxSelector((s) => s.nav.primaryTarget)
export const useWorkspaceTabs = (): WorkspaceTabsControllerState => useHelmxSelector((s) => s.workspaceTabs)
export const useHasWorkspaceTabs = (): boolean => useHelmxSelector((s) => s.workspaceTabs.strip.tabs.length > 0)
export const useRightTarget = (): ResolvedTarget | null => useHelmxSelector((s) => s.nav.rightTarget)
export const useSidebarCollapsed = (): boolean => useHelmxSelector((s) => s.nav.sidebarCollapsed)
export const useFocusMode = (): boolean => useHelmxSelector((s) => s.nav.focusMode)
export const useRightStage = (): RightStageState => useHelmxSelector((s) => s.nav.rightStage)
export const useRememberedRightDrafts = () => useHelmxSelector((s) => s.rememberedRightDrafts)
export const useRememberedRightConversationIds = (): ReadonlyArray<number> => useHelmxSelector((s) => s.rememberedRightConversationIds)
export const useHasRememberedRightConversations = (): boolean => useHelmxSelector((s) => s.rememberedRightConversationIds.length > 0)
export const useRightMaximized = (): boolean => useHelmxSelector((s) => s.nav.rightMaximized)
export const useRightLocked = (): boolean => useHelmxSelector((s) => s.nav.rightLocked)
export const useWorkbenchState = (): WorkbenchSlice => useHelmxSelector((s) => s.workbench)
export const useActiveModal = (): ActiveModal => useHelmxSelector((s) => s.nav.activeModal)
export const useLocationState = (): WorkspaceLocationState => useHelmxSelector((s) => s.locationState)
export const useHighlightedEntry = (): { conversationId: number; entryId: string } | null => useHelmxSelector((s) => s.nav.highlightedEntry)
export const useOptionalSearchFocusAnchor = (): SearchFocusAnchor | null => useHelmxSelector((s) => s.nav.searchFocusAnchor, () => null)
export const useHomeLandingPending = (): boolean => useHelmxSelector((s) => s.homeLandingPending)
export const useNotices = (): ToastNotice[] => useHelmxSelector((s) => s.notices)
export const useConversationBackgroundSlice = (): ConversationBackgroundSlice => useHelmxSelector((s) => s.conversationBackground)
export const useConversationSummary = (id: number | undefined): ConversationSummary | undefined => useHelmxSelector((s) => (id !== undefined ? s.summaryById.get(id) : undefined))
export const useOptionalConversationSummary = (id: number | undefined): ConversationSummary | undefined => useHelmxSelector((s) => (id !== undefined ? s.summaryById.get(id) : undefined), () => undefined)
export const useConversationTreeWorkspaces = (id: number | undefined): ReadonlyArray<WorkspaceConversationNode> =>
  useHelmxSelector((s) => (id !== undefined ? (s.treeWorkspacesByConv.get(id) ?? EMPTY_TREE_WORKSPACES) : EMPTY_TREE_WORKSPACES))
export const useHighlightedEntryForConversation = (id: number | undefined): { conversationId: number; entryId: string } | null =>
  useHelmxSelector((s) => (id !== undefined && s.nav.highlightedEntry?.conversationId === id ? s.nav.highlightedEntry : null))
export const useLoadError = (key: string | undefined): string | undefined => useHelmxSelector((s) => (key !== undefined ? s.loadErrors[key] : undefined))

export function useCatalogActions(enabled = true): ActionManifest[] {
  const external = useContext(HelmxExternalStoreContext)
  const store = (external && enabled ? external.zustand : INERT_STORE) as StoreApi<HelmxZustandState | typeof UNSET>
  const value = useStore(store, (state) => {
    if (!external) return UNSET
    if (!enabled) return EMPTY_ACTIONS_LIST
    return state === UNSET ? external.zustand.getState().catalog.actions : state.catalog.actions
  })
  if (value !== UNSET) return value
  throw new Error('useHelmxStore must be called inside <HelmxStoreProvider>')
}

export function useConversationLive(conversationId: number | undefined, active = true): ConversationLive | undefined {
  const external = useContext(HelmxExternalStoreContext)
  const frozenRef = useRef<{ id: number | undefined; live: ConversationLive | undefined }>({
    id: conversationId,
    live: external && conversationId !== undefined ? external.getConversationLive(conversationId) : undefined,
  })
  const store = (external && active && conversationId !== undefined ? external.zustand : INERT_STORE) as StoreApi<HelmxZustandState | typeof UNSET>
  const value = useStore(store, (state) => {
    if (!external) return UNSET
    if (conversationId === undefined) return undefined
    if (!active && frozenRef.current.id === conversationId) return frozenRef.current.live
    const cur = state === UNSET ? external.getConversationLive(conversationId) : state.live.conversationLives[conversationId]
    frozenRef.current = { id: conversationId, live: cur }
    return cur
  })
  if (value !== UNSET) return value
  throw new Error('useHelmxStore must be called inside <HelmxStoreProvider>')
}

export function useConversationDetail(conversationId: number | undefined): ConversationDetail | undefined {
  const external = useContext(HelmxExternalStoreContext)
  useEffect(() => (external && conversationId !== undefined ? external.retainConversationDetail(conversationId) : undefined), [external, conversationId])
  return useHelmxSelector((s) => (conversationId !== undefined ? s.live.conversationDetails[conversationId] : undefined))
}

export function useConversationArtifacts(conversationId: number | undefined): ArtifactMetadata[] | undefined {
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
