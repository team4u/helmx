import { createContext, useContext, useEffect, useRef } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { createStore, type StoreApi } from 'zustand/vanilla'
import type {
  ActionManifest,
  ArtifactMetadata,
  AskSpec,
  ConversationDetail,
  ConversationLive,
  ConversationSummary,
  CredentialSummary,
  HelmxLocale,
  NodeInfo,
  PluginConfigCatalogEntry,
  PluginSummary,
  PromptTemplate,
  ProviderConfig,
  SkillSummary,
  UiPreferences,
} from '@helmx/protocol/browser'
import type { ModelCatalogDefaults, ModelDescriptor } from './api.js'
import { isPluginSummaryActive } from './live-state.js'
import type {
  AuthSlice,
  ConversationBackgroundSlice,
  HelmxExternalStore,
  HelmxStoreActions,
  HelmxZustandState,
  LocationTargetsSlice,
  PluginsUiSlice,
  PrefsSlice,
  ProfilesSlice,
  WorkbenchParamsState,
  WorkbenchSlice,
} from './helmx-store.js'
import { EMPTY_TREE_WORKSPACES } from './store/zustand-state.js'
import type { SessionDocKey } from './session-docs.js'
import type {
  ActiveModal,
  FocusedPanel,
  GroupedUiSpecs,
  HelmxStoreValue,
  ResolvedTarget,
  RightStageState,
  SearchFocusAnchor,
  ToastNotice,
} from './types.js'
import type { WorkspaceLocationState } from './url-hash-model.js'
import type { WorkspaceConversationNode } from '../conversation/workspace-file-url.js'
import type { WorkspaceTabsControllerState } from '../shell/workspace-tabs-model.js'

export const HelmxExternalStoreContext = createContext<HelmxExternalStore | null>(null)

const UNSET = Symbol('helmx-store-unset')
const INERT_STORE = createStore<typeof UNSET>(() => UNSET)
const EMPTY_ACTIONS_LIST: ActionManifest[] = []
const EMPTY_PLUGIN_DOCS_SUBSET: Readonly<Record<string, unknown>> = Object.freeze({})
const EMPTY_LOAD_ERRORS_SUBSET: Readonly<Record<string, string>> = Object.freeze({})

function useHelmxSelector<T>(
  selector: (state: HelmxZustandState) => T,
  fallback?: () => T,
): T {
  const external = useContext(HelmxExternalStoreContext)
  const store = (external !== null ? external.zustand : INERT_STORE) as StoreApi<HelmxZustandState | typeof UNSET>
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
  const store = (
    external !== null && keys.length > 0 ? external.zustand : INERT_STORE
  ) as StoreApi<HelmxZustandState | typeof UNSET>
  const selector = useShallow(
    (state: HelmxZustandState | typeof UNSET): Readonly<Record<string, T>> | typeof UNSET => {
      if (external === null) return UNSET
      if (keys.length === 0 || state === UNSET) return emptyMap
      const source = selectMap(state)
      const next: Record<string, T> = {}
      for (const key of keys) {
        if (Object.hasOwn(source, key)) {
          const val = source[key]
          if (val !== undefined) next[key] = val
        }
      }
      return next
    },
  )
  const value = useStore(store, selector)
  if (value !== UNSET) return value
  throw new Error('useHelmxStore must be called inside <HelmxStoreProvider>')
}

/**
 * Full store snapshot hook (coarse consumers; subscribes to all domains, so
 * production components should prefer sliced hooks below).
 */
export function useHelmxStore(): HelmxStoreValue {
  const external = useContext(HelmxExternalStoreContext)
  const store = (external !== null ? external.zustand : INERT_STORE) as StoreApi<HelmxZustandState | typeof UNSET>
  const value = useStore(store, (state) => (state === UNSET || external === null ? UNSET : external.getSnapshot()))
  if (value !== UNSET) return value
  throw new Error('useHelmxStore must be called inside <HelmxStoreProvider>')
}

/** Stable store action bundle (never triggers re-renders inside <HelmxStoreProvider>). */
export function useStoreActions(): HelmxStoreActions {
  const external = useContext(HelmxExternalStoreContext)
  if (external !== null) return external.actions
  throw new Error('useStoreActions must be called inside <HelmxStoreProvider>')
}

export function useOptionalStoreActions(): HelmxStoreActions | null {
  return useContext(HelmxExternalStoreContext)?.actions ?? null
}

/** Direct imperative reference to external store (for event handlers that read without subscribing). */
export function useHelmxExternalStore(): HelmxExternalStore | null {
  return useContext(HelmxExternalStoreContext)
}

// ---- Narrow Domain Hooks (Zero-allocation O(1) selectors) -----------------

export function useAuthConnection(): AuthSlice {
  return useHelmxSelector((s) => s.auth)
}

export function useAuthenticated(): boolean {
  return useHelmxSelector((s) => s.auth.authenticated)
}

export function useSseConnected(): boolean {
  return useHelmxSelector((s) => s.auth.sseConnected)
}

export function useThemePreferencesState(): PrefsSlice {
  return useHelmxSelector((s) => s.prefs)
}

export function useOptionalThemePreferencesState(): PrefsSlice | undefined {
  return useHelmxSelector((s) => s.prefs, () => undefined)
}

export function useUiPreferences(): UiPreferences {
  return useHelmxSelector((s) => s.prefs.uiPreferences)
}

export function useOptionalLocale(): HelmxLocale | undefined {
  return useHelmxSelector((s) => s.prefs.locale, () => undefined)
}

export function useProfilesSlice(): ProfilesSlice {
  return useHelmxSelector((s) => s.profilesSlice)
}

export function useModels(): ModelDescriptor[] {
  return useHelmxSelector((s) => s.catalog.models)
}

export function useModelDefaults(): ModelCatalogDefaults {
  return useHelmxSelector((s) => s.catalog.modelDefaults)
}

export function useOptionalModels(): ModelDescriptor[] | undefined {
  return useHelmxSelector((s) => s.catalog.models, () => undefined)
}

export function useProviders(): ProviderConfig[] {
  return useHelmxSelector((s) => s.catalog.providers)
}

export function useCredentials(): CredentialSummary[] {
  return useHelmxSelector((s) => s.catalog.credentials)
}

export function useSkills(): SkillSummary[] {
  return useHelmxSelector((s) => s.catalog.skills)
}

export function useOptionalSkills(): SkillSummary[] | undefined {
  return useHelmxSelector((s) => s.catalog.skills, () => undefined)
}

export function usePluginConfigCatalog(): PluginConfigCatalogEntry[] {
  return useHelmxSelector((s) => s.catalog.pluginConfigCatalog)
}

export function useTemplates(): PromptTemplate[] {
  return useHelmxSelector((s) => s.catalog.templates)
}

export function useCatalogActions(enabled = true): ActionManifest[] {
  const external = useContext(HelmxExternalStoreContext)
  const store = (
    external !== null && enabled ? external.zustand : INERT_STORE
  ) as StoreApi<HelmxZustandState | typeof UNSET>
  const value = useStore(store, (state) => {
    if (external === null) return UNSET
    if (!enabled) return EMPTY_ACTIONS_LIST
    return state === UNSET ? external.zustand.getState().catalog.actions : state.catalog.actions
  })
  if (value !== UNSET) return value
  throw new Error('useHelmxStore must be called inside <HelmxStoreProvider>')
}

export function useConversations(): ConversationSummary[] {
  return useHelmxSelector((s) => s.live.conversations)
}

export function useOptionalConversations(): ConversationSummary[] | undefined {
  return useHelmxSelector((s) => s.live.conversations, () => undefined)
}

export function usePendingAsks(): AskSpec[] {
  return useHelmxSelector((s) => s.live.pendingAsks)
}

export function usePlugins(): PluginSummary[] {
  return useHelmxSelector((s) => s.live.plugins)
}

export function useOptionalPlugins(): PluginSummary[] | undefined {
  return useHelmxSelector((s) => s.live.plugins, () => undefined)
}

/** An empty catalog is authoritative only after the Hub snapshot arrives. */
export function usePluginCatalogReady(): boolean {
  return useHelmxSelector((s) => s.auth.kernelBootId !== null || s.live.plugins.length > 0, () => false)
}

export function useGroupedUi(): GroupedUiSpecs {
  return useHelmxSelector((s) => s.groupedUi)
}

export function useOptionalGroupedUi(): GroupedUiSpecs | undefined {
  return useHelmxSelector((s) => s.groupedUi, () => undefined)
}

export function usePluginsUi(): PluginsUiSlice {
  return useHelmxSelector((s) => s.pluginsUiSlice)
}

export function useNodes(): NodeInfo[] {
  return useHelmxSelector((s) => s.live.nodes)
}

/** Nodes slice for surfaces that also render outside the store provider (SSR/plugin config form): undefined = catalog not provided. */
export function useOptionalNodes(): NodeInfo[] | undefined {
  return useHelmxSelector((s) => s.live.nodes, () => undefined)
}

/**
 * Subscribe only to the specified `pluginId/docName` keys rather than the global `pluginDocs` map.
 * Registers zero store listeners when `docKeys` is empty.
 */
export function usePluginDocsSubset(docKeys: ReadonlyArray<string>): Readonly<Record<string, unknown>> {
  return useSubsetMap((s) => s.live.pluginDocs, docKeys, EMPTY_PLUGIN_DOCS_SUBSET)
}

/**
 * Subscribe only to the specified `loadErrors` keys (e.g. `doc:pluginId/docName`) rather than all load errors.
 * Registers zero store listeners when `errorKeys` is empty.
 */
export function useLoadErrorsSubset(errorKeys: ReadonlyArray<string>): Readonly<Record<string, string>> {
  return useSubsetMap((s) => s.loadErrors, errorKeys, EMPTY_LOAD_ERRORS_SUBSET)
}

export function useLocationTargets(): LocationTargetsSlice {
  return useHelmxSelector((s) => s.locationTargets)
}

export function useFocusedPanel(): FocusedPanel {
  return useHelmxSelector((s) => s.nav.focusedPanel)
}

export function usePrimaryTarget(): ResolvedTarget {
  return useHelmxSelector((s) => s.nav.primaryTarget)
}

export function useWorkspaceTabs(): WorkspaceTabsControllerState {
  return useHelmxSelector((s) => s.workspaceTabs)
}

/** 仅订阅是否存在打开的工作区标签，避免壳层在标签元信息变更时整树重渲染。 */
export function useHasWorkspaceTabs(): boolean {
  return useHelmxSelector((s) => s.workspaceTabs.strip.tabs.length > 0)
}

export function useRightTarget(): ResolvedTarget | null {
  return useHelmxSelector((s) => s.nav.rightTarget)
}

export function useSidebarCollapsed(): boolean {
  return useHelmxSelector((s) => s.nav.sidebarCollapsed)
}

export function useFocusMode(): boolean {
  return useHelmxSelector((s) => s.nav.focusMode)
}

export function useRightStage(): RightStageState {
  return useHelmxSelector((s) => s.nav.rightStage)
}

export function useRememberedRightConversationIds(): ReadonlyArray<number> {
  return useHelmxSelector((s) => s.rememberedRightConversationIds)
}

export function useHasRememberedRightConversations(): boolean {
  return useHelmxSelector((s) => s.rememberedRightConversationIds.length > 0)
}

export function useRightMaximized(): boolean {
  return useHelmxSelector((s) => s.nav.rightMaximized)
}

export function useRightLocked(): boolean {
  return useHelmxSelector((s) => s.nav.rightLocked)
}

export function useWorkbenchState(): WorkbenchSlice {
  return useHelmxSelector((s) => s.workbench)
}

export function useActiveModal(): ActiveModal {
  return useHelmxSelector((s) => s.nav.activeModal)
}

export function useLocationState(): WorkspaceLocationState {
  return useHelmxSelector((s) => s.locationState)
}

export function useHighlightedEntry(): { conversationId: number; entryId: string } | null {
  return useHelmxSelector((s) => s.nav.highlightedEntry)
}

export function useOptionalSearchFocusAnchor(): SearchFocusAnchor | null {
  return useHelmxSelector((s) => s.nav.searchFocusAnchor, () => null)
}

export function useHomeLandingPending(): boolean {
  return useHelmxSelector((s) => s.homeLandingPending)
}

export function useNotices(): ToastNotice[] {
  return useHelmxSelector((s) => s.notices)
}

export function useConversationBackgroundSlice(): ConversationBackgroundSlice {
  return useHelmxSelector((s) => s.conversationBackground)
}

// ---- Per-Key / Per-Conversation Hooks -------------------------------------

export function useConversationLive(
  conversationId: number | undefined,
  active = true,
): ConversationLive | undefined {
  const external = useContext(HelmxExternalStoreContext)
  const frozenRef = useRef<{ id: number | undefined; live: ConversationLive | undefined }>({
    id: conversationId,
    live: external !== null && conversationId !== undefined ? external.getConversationLive(conversationId) : undefined,
  })
  const store = (
    external !== null && active && conversationId !== undefined ? external.zustand : INERT_STORE
  ) as StoreApi<HelmxZustandState | typeof UNSET>
  const value = useStore(store, (state) => {
    if (external === null) return UNSET
    if (conversationId === undefined) return undefined
    if (!active && frozenRef.current.id === conversationId) {
      return frozenRef.current.live
    }
    const current =
      state === UNSET ? external.getConversationLive(conversationId) : state.live.conversationLives[conversationId]
    frozenRef.current = { id: conversationId, live: current }
    return current
  })
  if (value !== UNSET) return value
  throw new Error('useHelmxStore must be called inside <HelmxStoreProvider>')
}

export function useConversationDetail(conversationId: number | undefined): ConversationDetail | undefined {
  const external = useContext(HelmxExternalStoreContext)
  useEffect(() => {
    if (external === null || conversationId === undefined) return
    return external.retainConversationDetail(conversationId)
  }, [external, conversationId])
  return useHelmxSelector((s) =>
    conversationId !== undefined ? s.live.conversationDetails[conversationId] : undefined,
  )
}

export function useConversationSummary(conversationId: number | undefined): ConversationSummary | undefined {
  return useHelmxSelector((s) => (conversationId !== undefined ? s.summaryById.get(conversationId) : undefined))
}

export function useOptionalConversationSummary(conversationId: number | undefined): ConversationSummary | undefined {
  return useHelmxSelector(
    (s) => conversationId !== undefined ? s.summaryById.get(conversationId) : undefined,
    () => undefined,
  )
}

export function useConversationTreeWorkspaces(
  conversationId: number | undefined,
): ReadonlyArray<WorkspaceConversationNode> {
  return useHelmxSelector((s) =>
    conversationId !== undefined
      ? (s.treeWorkspacesByConv.get(conversationId) ?? EMPTY_TREE_WORKSPACES)
      : EMPTY_TREE_WORKSPACES,
  )
}

export function useConversationArtifacts(conversationId: number | undefined): ArtifactMetadata[] | undefined {
  const external = useContext(HelmxExternalStoreContext)
  useEffect(() => {
    if (external === null || conversationId === undefined) return
    return external.retainConversationArtifacts(conversationId)
  }, [external, conversationId])
  return useHelmxSelector((s) =>
    conversationId !== undefined ? s.conversationArtifacts[conversationId] : undefined,
  )
}

export function useHighlightedEntryForConversation(
  conversationId: number | undefined,
): { conversationId: number; entryId: string } | null {
  return useHelmxSelector((s) =>
    conversationId !== undefined && s.nav.highlightedEntry?.conversationId === conversationId
      ? s.nav.highlightedEntry
      : null,
  )
}

export function useLoadError(key: string | undefined): string | undefined {
  return useHelmxSelector((s) => (key !== undefined ? s.loadErrors[key] : undefined))
}

/**
 * Selective subscription to only a single plugin module's active `clientHashes[moduleRef]`:
 * avoids re-rendering mounted plugin views when unrelated plugins update OR when the same
 * plugin changes non-hash metadata (name, publicConfig, etc.).
 */
export function usePluginClientHash(
  pluginId: string,
  moduleRef: string | undefined,
): string | undefined {
  return useHelmxSelector((s) => {
    if (moduleRef === undefined) return undefined
    const plugin = s.pluginById.get(pluginId)
    return plugin !== undefined && isPluginSummaryActive(plugin)
      ? plugin.clientHashes?.[moduleRef]
      : undefined
  })
}

export type { SessionDocKey }
export type {
  AuthSlice,
  ConversationBackgroundSlice,
  HelmxExternalStore,
  HelmxStoreActions,
  LocationTargetsSlice,
  PluginsUiSlice,
  PrefsSlice,
  ProfilesSlice,
  WorkbenchParamsState,
  WorkbenchSlice,
}
