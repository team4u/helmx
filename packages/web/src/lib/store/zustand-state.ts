/**
 * Single Zustand vanilla store backing `HelmxExternalStore`:
 * - Uses `subscribeWithSelector` so domain hooks, keyed per-conversation hooks,
 *   and `PluginClientHostPort` all share one atomic state commit engine with zero
 *   hand-rolled `StoreSubscriptionBus` / `NotifyPlan` boilerplate;
 * - Keeps all derived slices (`profilesSlice`, `hostModelsSlice`, `hostNodesSlice`,
 *   `hostProfilesSlice`, `locationTargets`, `workbench`, `locationState`,
 *   `pluginsUiSlice`, `pluginsSnapshot`, `conversationBackground`, `summaryById`,
 *   `pluginById`, `pendingAsksByConv`, `treeWorkspacesByConv`) referentially stable
 *   so `useStore` + `Object.is` never triggers spurious re-renders.
 */
import { createStore, type StoreApi } from 'zustand/vanilla'
import { subscribeWithSelector } from 'zustand/middleware'
import {
  areUiPreferencesEqual,
  createDefaultUiPreferences,
  type ArtifactMetadata,
  type AskSpec,
  type ConversationSummary,
  type HostModelsSlice,
  type HostNodesSlice,
  type HostProfilesSlice,
  type PluginSummary,
  type UiPreferences,
  type UsePluginsResult,
} from '@helmx/protocol/browser'
import { buildSameTreeWorkspacesMap, type WorkspaceConversationNode } from '../../conversation/workspace-file-url.js'
import { getStoredSidebarCollapsed } from '../../shell/shortcuts-model.js'
import {
  createEmptyWorkspaceTabsState,
  type WorkspaceTabsControllerState,
} from '../../shell/workspace-tabs-model.js'
import { emptyLiveState, type LiveState } from '../live-state.js'
import {
  activeRightStageFrame,
  activeRightWorkbenchTab,
  collectRightStageConversationIds,
  DEFAULT_WORKBENCH_TAB,
  EMPTY_RIGHT_STAGE,
  isActiveRightWorkbench,
  isSameRightStageFrame,
  isSameRightStageState,
  openRightStageTab,
  rightStageActiveAsResolvedTarget,
  type RightStageState,
} from '../right-stage-model.js'
import {
  getStoredLocalePreference,
  getStoredPreference,
  getStoredQuietNotify,
  resolveLocale,
  resolveTheme,
} from '../theme-preferences.js'
import {
  groupUiContributions,
  isSameResolvedTarget,
  modalConversationId,
  type GroupedUiSpecs,
  type ToastNotice,
} from '../types.js'
import { isSameLocationState, type WorkspaceLocationState } from '../url-hash-model.js'
import { recomputeConversationBackgroundSlice } from './background-slice.js'
import {
  EMPTY_BACKGROUND_INDEX,
  EMPTY_BADGE_DOCS,
  EMPTY_PENDING_ASKS,
  EMPTY_PENDING_BADGE_DOCS,
  isSameAskArray,
  shallowEqualAuth,
} from './helpers.js'
import type {
  AuthSlice,
  CatalogSlice,
  ConversationBackgroundSlice,
  LocationTargetsSlice,
  NavSlice,
  PluginsUiSlice,
  PrefsSlice,
  ProfilesSlice,
  WorkbenchSlice,
} from './types.js'

const EMPTY_TREE_WORKSPACES: ReadonlyArray<WorkspaceConversationNode> = Object.freeze([])
const EMPTY_REMEMBERED_RIGHT_CONVERSATION_IDS: ReadonlyArray<number> = Object.freeze([])

export interface HelmxZustandState {
  // Primary slices
  auth: AuthSlice
  prefs: PrefsSlice
  catalog: CatalogSlice
  modelsLoaded: boolean
  live: LiveState
  nav: NavSlice
  workspaceTabs: WorkspaceTabsControllerState
  /** Sorted unique `kind === 'conversation'` IDs kept in non-active workspace tabs' `rightMemory`. */
  rememberedRightConversationIds: ReadonlyArray<number>
  conversationArtifacts: Record<number, ArtifactMetadata[]>
  loadErrors: Record<string, string>
  notices: ToastNotice[]
  homeLandingSettled: boolean

  // Referentially-stable derived projections
  profilesSlice: ProfilesSlice
  hostProfilesSlice: HostProfilesSlice | undefined
  hostModelsSlice: HostModelsSlice | undefined
  hostNodesSlice: HostNodesSlice | undefined
  groupedUi: GroupedUiSpecs
  pluginsUiSlice: PluginsUiSlice
  pluginsSnapshot: UsePluginsResult
  summaryById: ReadonlyMap<number, ConversationSummary>
  workspaceNodesById: ReadonlyMap<number, WorkspaceConversationNode>
  treeWorkspacesByConv: ReadonlyMap<number, ReadonlyArray<WorkspaceConversationNode>>
  pluginById: ReadonlyMap<string, PluginSummary>
  pendingAsksByConv: ReadonlyMap<number, AskSpec[]>
  backgroundBadgeDocKeys: Set<string>
  conversationBackground: ConversationBackgroundSlice
  locationTargets: LocationTargetsSlice
  workbench: WorkbenchSlice
  locationState: WorkspaceLocationState
  homeLandingPending: boolean
}

export type HelmxZustandStore = StoreApi<HelmxZustandState> & {
  subscribe: {
    (listener: (state: HelmxZustandState, prevState: HelmxZustandState) => void): () => void
    <U>(
      selector: (state: HelmxZustandState) => U,
      listener: (selectedState: U, previousSelectedState: U) => void,
      options?: { equalityFn?: (a: U, b: U) => boolean; fireImmediately?: boolean },
    ): () => void
  }
}

export function createInitialZustandState(options: {
  readonly bootLocation: WorkspaceLocationState
  readonly needsHomeLanding: boolean
  readonly initialRightStage?: RightStageState
  readonly initialRightCollapsed?: boolean
  readonly initialRightMaximized?: boolean
  readonly initialRightLocked?: boolean
  readonly initialUiPreferences?: UiPreferences
}): HelmxZustandState {
  const themePreference = getStoredPreference()
  const localePreference = getStoredLocalePreference()
  const locale = resolveLocale(localePreference)
  const initialRightStage =
    options.initialRightStage ??
    (options.bootLocation.rightFrame !== null
      ? openRightStageTab(EMPTY_RIGHT_STAGE, options.bootLocation.rightFrame, { mode: 'pinned' })
      : EMPTY_RIGHT_STAGE)
  const initialRightCollapsed = initialRightStage.tabs.length > 0 && options.initialRightCollapsed === true
  const initialRightOpen = initialRightStage.tabs.length > 0 && !initialRightCollapsed
  const initialRightMaximized = initialRightOpen && options.initialRightMaximized === true
  const initialRightLocked = initialRightStage.tabs.length > 0 && options.initialRightLocked === true
  const initialRightTarget = initialRightOpen ? rightStageActiveAsResolvedTarget(initialRightStage) : null
  const initialWbOpen = initialRightOpen && isActiveRightWorkbench(initialRightStage)
  const initialWbTab =
    (initialRightOpen ? activeRightWorkbenchTab(initialRightStage) : undefined) ?? DEFAULT_WORKBENCH_TAB

  const live = emptyLiveState()
  const groupedUi = groupUiContributions([])
  const nav: NavSlice = {
    primaryTarget: options.bootLocation.primaryTarget,
    rightStage: initialRightStage,
    rightTarget: initialRightTarget,
    rightOpen: initialRightOpen,
    rightCollapsed: initialRightCollapsed,
    rightMaximized: initialRightMaximized,
    rightLocked: initialRightLocked,
    focusedPanel: initialRightMaximized ? 'split' : 'primary',
    sidebarCollapsed: getStoredSidebarCollapsed(),
    focusMode: false,
    focusModeSnapshot: null,
    pendingEscAbortConversationId: null,
    workbenchOpen: initialWbOpen,
    workbenchTab: initialWbTab,
    workbenchParams: null,
    activeModal: options.bootLocation.activeModal,
    highlightedEntry: null,
    searchFocusAnchor: null,
  }
  const locationState: WorkspaceLocationState = {
    primaryTarget: nav.primaryTarget,
    rightFrame: initialRightOpen ? (activeRightStageFrame(nav.rightStage) ?? null) : null,
    activeModal: nav.activeModal,
  }

  return {
    auth: {
      authReady: false,
      authConfigured: false,
      authenticated: false,
      authError: null,
      sseConnected: false,
      ssePhase: 'disconnected',
      sseReconnectAttempt: 0,
      connectionError: null,
      kernelBootId: null,
    },
    prefs: {
      themePreference,
      theme: resolveTheme(themePreference),
      localePreference,
      locale,
      quietNotifyEnabled: getStoredQuietNotify(),
      uiPreferences: options.initialUiPreferences ?? createDefaultUiPreferences(),
    },
    catalog: {
      profiles: [],
      profilesLoaded: false,
      assetsLoaded: false,
      models: [],
      modelDefaults: {},
      providers: [],
      credentials: [],
      skills: [],
      actions: [],
      pluginConfigCatalog: [],
      templates: [],
    },
    modelsLoaded: false,
    live,
    nav,
    workspaceTabs: createEmptyWorkspaceTabsState(),
    rememberedRightConversationIds: EMPTY_REMEMBERED_RIGHT_CONVERSATION_IDS,
    conversationArtifacts: {},
    loadErrors: {},
    notices: [],
    homeLandingSettled: !options.needsHomeLanding,
    profilesSlice: { profiles: [], profilesLoaded: false, assetsLoaded: false },
    hostProfilesSlice: undefined,
    hostModelsSlice: undefined,
    hostNodesSlice: undefined,
    groupedUi,
    pluginsUiSlice: { plugins: live.plugins, uiContributions: live.uiContributions, groupedUi },
    pluginsSnapshot: { plugins: live.plugins, screens: groupedUi.screens },
    summaryById: new Map(),
    workspaceNodesById: new Map(),
    treeWorkspacesByConv: new Map(),
    pluginById: new Map(),
    pendingAsksByConv: new Map(),
    backgroundBadgeDocKeys: new Set(),
    conversationBackground: {
      badgeDocs: EMPTY_BADGE_DOCS,
      pendingBadgeDocs: EMPTY_PENDING_BADGE_DOCS,
      snapshot: { unknown: false, byConversation: EMPTY_BACKGROUND_INDEX },
    },
    locationTargets: {
      primaryTarget: nav.primaryTarget,
      rightTarget: nav.rightTarget,
      rightOpen: nav.rightOpen,
      rightCollapsed: nav.rightCollapsed,
      rightMaximized: nav.rightMaximized,
      rightLocked: nav.rightLocked,
      focusedPanel: nav.focusedPanel,
    },
    workbench: {
      workbenchOpen: nav.workbenchOpen,
      workbenchTab: nav.workbenchTab,
      workbenchParams: null,
    },
    locationState,
    homeLandingPending: options.needsHomeLanding,
  }
}

export function createHelmxZustandStore(options: {
  readonly bootLocation: WorkspaceLocationState
  readonly needsHomeLanding: boolean
  readonly initialRightStage?: RightStageState
  readonly initialRightCollapsed?: boolean
  readonly initialRightMaximized?: boolean
  readonly initialRightLocked?: boolean
  readonly initialUiPreferences?: UiPreferences
}): HelmxZustandStore {
  const store = createStore<HelmxZustandState>()(
    subscribeWithSelector(() => createInitialZustandState(options)),
  ) as HelmxZustandStore
  // Match `useSyncExternalStore(sub, getSnapshot, getSnapshot)` so SSR `renderToString`
  // renders hydrated store state (e.g. `makeTestStore(...)`) instead of pre-hydration defaults.
  store.getInitialState = store.getState
  return store
}

export function deriveNextAuthPatch(
  prev: HelmxZustandState,
  patch: Partial<AuthSlice>,
): Partial<HelmxZustandState> | null {
  const next: AuthSlice = { ...prev.auth, ...patch }
  return shallowEqualAuth(prev.auth, next) ? null : { auth: next }
}

export function deriveNextPrefsPatch(
  prev: HelmxZustandState,
  patch: Partial<PrefsSlice>,
): Partial<HelmxZustandState> | null {
  const prevPrefs = prev.prefs
  const next: PrefsSlice = { ...prevPrefs, ...patch }
  if (
    prevPrefs.theme === next.theme &&
    prevPrefs.themePreference === next.themePreference &&
    prevPrefs.locale === next.locale &&
    prevPrefs.localePreference === next.localePreference &&
    prevPrefs.quietNotifyEnabled === next.quietNotifyEnabled &&
    areUiPreferencesEqual(prevPrefs.uiPreferences, next.uiPreferences)
  ) {
    return null
  }
  const out: Partial<HelmxZustandState> = { prefs: next }
  if (next.locale !== prevPrefs.locale) {
    const bg = recomputeConversationBackgroundSlice({
      prevSlice: prev.conversationBackground,
      prevBadgeDocKeys: prev.backgroundBadgeDocKeys,
      workbenchPanels: prev.groupedUi.workbenchPanels,
      conversations: prev.live.conversations,
      pluginDocs: prev.live.pluginDocs,
      locale: next.locale,
      triggers: { panelsOrConversations: false, locale: true },
    })
    out.backgroundBadgeDocKeys = bg.badgeDocKeys
    if (bg.changed) out.conversationBackground = bg.slice
  }
  return out
}

/** Pure helper computing derived `CatalogSlice` + three-state `HostProfilesSlice` / `HostModelsSlice` projections for Zustand `setState`. */
export function deriveNextCatalogPatch(
  prev: HelmxZustandState,
  patch: Partial<CatalogSlice>,
): Partial<HelmxZustandState> | null {
  const prevCat = prev.catalog
  const next: CatalogSlice = { ...prevCat, ...patch }
  const out: Partial<HelmxZustandState> = {}
  let changed = false

  if (
    next.profiles !== prevCat.profiles ||
    next.profilesLoaded !== prevCat.profilesLoaded ||
    next.assetsLoaded !== prevCat.assetsLoaded
  ) {
    out.profilesSlice = {
      profiles: next.profiles,
      profilesLoaded: next.profilesLoaded,
      assetsLoaded: next.assetsLoaded,
    }
    changed = true
  }
  if (next.profilesLoaded !== prevCat.profilesLoaded || (next.profilesLoaded && next.profiles !== prevCat.profiles)) {
    out.hostProfilesSlice = next.profilesLoaded ? next.profiles : undefined
    changed = true
  }
  const nextModelsLoaded =
    patch.assetsLoaded === false ? false : patch.models !== undefined ? true : prev.modelsLoaded
  if (nextModelsLoaded !== prev.modelsLoaded) {
    out.modelsLoaded = nextModelsLoaded
    changed = true
  }
  const prevReady = prevCat.assetsLoaded && prev.modelsLoaded
  const nextReady = next.assetsLoaded && nextModelsLoaded
  if (
    nextReady !== prevReady ||
    (nextReady && (next.models !== prevCat.models || next.modelDefaults !== prevCat.modelDefaults))
  ) {
    out.hostModelsSlice = nextReady ? { models: next.models, ...next.modelDefaults } : undefined
    changed = true
  }
  if (
    next.models !== prevCat.models ||
    next.modelDefaults !== prevCat.modelDefaults ||
    next.providers !== prevCat.providers ||
    next.credentials !== prevCat.credentials ||
    next.skills !== prevCat.skills ||
    next.actions !== prevCat.actions ||
    next.pluginConfigCatalog !== prevCat.pluginConfigCatalog ||
    next.templates !== prevCat.templates
  ) {
    changed = true
  }
  if (!changed) return null
  out.catalog = next
  return out
}

export function collectSecondaryNavConversationIds(
  nav: Pick<NavSlice, 'rightStage' | 'activeModal' | 'highlightedEntry'>,
): Set<number> {
  const ids = new Set<number>(collectRightStageConversationIds(nav.rightStage))
  const modalConvId = modalConversationId(nav.activeModal)
  if (modalConvId !== undefined) ids.add(modalConvId)
  if (nav.highlightedEntry !== null) ids.add(nav.highlightedEntry.conversationId)
  return ids
}

function isSameWorkspaceNodeList(
  prev: ReadonlyArray<WorkspaceConversationNode>,
  next: ReadonlyArray<WorkspaceConversationNode>,
): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!
    const b = next[i]!
    if (a.id !== b.id || a.nodeId !== b.nodeId || a.cwd !== b.cwd) return false
  }
  return true
}

/** Pure helper computing normalized NavSlice + derived location/workbench projections for Zustand `setState`. */
export function deriveNextNavPatch(
  prev: HelmxZustandState,
  patch: Partial<NavSlice>,
  bootLocation: WorkspaceLocationState,
  bootNeedsHomeLanding: boolean,
): Partial<HelmxZustandState> | null {
  const prevNav = prev.nav
  const next: NavSlice = { ...prevNav, ...patch }
  const rightStageChanged = !isSameRightStageState(prevNav.rightStage, next.rightStage)
  if (!rightStageChanged) next.rightStage = prevNav.rightStage
  if (next.rightStage.tabs.length === 0) {
    next.rightCollapsed = false
    next.rightLocked = false
  }
  next.rightOpen = next.rightStage.tabs.length > 0 && !next.rightCollapsed
  if (!next.rightOpen) {
    if (next.focusedPanel !== 'primary') next.focusedPanel = 'primary'
    if (next.rightMaximized) next.rightMaximized = false
  } else if (next.rightMaximized && next.focusedPanel !== 'split') {
    next.focusedPanel = 'split'
  }
  const derivedRightTarget = next.rightOpen ? rightStageActiveAsResolvedTarget(next.rightStage) : null
  const rightTargetChanged = !isSameResolvedTarget(prevNav.rightTarget, derivedRightTarget)
  next.rightTarget = rightTargetChanged ? derivedRightTarget : prevNav.rightTarget
  const activeWbTab = next.rightOpen ? activeRightWorkbenchTab(next.rightStage) : undefined
  next.workbenchOpen = activeWbTab !== undefined
  if (activeWbTab !== undefined) next.workbenchTab = activeWbTab
  if (!next.workbenchOpen || (next.workbenchParams !== null && next.workbenchParams.tab !== next.workbenchTab)) {
    next.workbenchParams = null
  }
  const changed =
    next.primaryTarget !== prevNav.primaryTarget ||
    rightStageChanged ||
    rightTargetChanged ||
    next.rightOpen !== prevNav.rightOpen ||
    next.rightCollapsed !== prevNav.rightCollapsed ||
    next.rightMaximized !== prevNav.rightMaximized ||
    next.rightLocked !== prevNav.rightLocked ||
    next.focusedPanel !== prevNav.focusedPanel ||
    next.sidebarCollapsed !== prevNav.sidebarCollapsed ||
    next.focusMode !== prevNav.focusMode ||
    next.focusModeSnapshot !== prevNav.focusModeSnapshot ||
    next.pendingEscAbortConversationId !== prevNav.pendingEscAbortConversationId ||
    next.workbenchOpen !== prevNav.workbenchOpen ||
    next.workbenchTab !== prevNav.workbenchTab ||
    next.workbenchParams !== prevNav.workbenchParams ||
    next.activeModal !== prevNav.activeModal ||
    next.highlightedEntry !== prevNav.highlightedEntry ||
    next.searchFocusAnchor !== prevNav.searchFocusAnchor
  if (!changed) return null

  const out: Partial<HelmxZustandState> = { nav: next }
  if (
    next.primaryTarget !== prevNav.primaryTarget ||
    rightTargetChanged ||
    next.rightOpen !== prevNav.rightOpen ||
    next.rightCollapsed !== prevNav.rightCollapsed ||
    next.rightMaximized !== prevNav.rightMaximized ||
    next.rightLocked !== prevNav.rightLocked ||
    next.focusedPanel !== prevNav.focusedPanel
  ) {
    out.locationTargets = {
      primaryTarget: next.primaryTarget,
      rightTarget: next.rightTarget,
      rightOpen: next.rightOpen,
      rightCollapsed: next.rightCollapsed,
      rightMaximized: next.rightMaximized,
      rightLocked: next.rightLocked,
      focusedPanel: next.focusedPanel,
    }
  }
  if (
    next.workbenchOpen !== prevNav.workbenchOpen ||
    next.workbenchTab !== prevNav.workbenchTab ||
    next.workbenchParams !== prevNav.workbenchParams
  ) {
    out.workbench = {
      workbenchOpen: next.workbenchOpen,
      workbenchTab: next.workbenchTab,
      workbenchParams: next.workbenchParams,
    }
  }
  const prevRightFrame = prev.locationState.rightFrame
  const nextRightFrame = next.rightOpen ? (activeRightStageFrame(next.rightStage) ?? null) : null
  const rightFrameChanged =
    (prevRightFrame === null) !== (nextRightFrame === null) ||
    (prevRightFrame !== null && nextRightFrame !== null && !isSameRightStageFrame(prevRightFrame, nextRightFrame))
  if (next.primaryTarget !== prevNav.primaryTarget || rightFrameChanged || next.activeModal !== prevNav.activeModal) {
    const locationState: WorkspaceLocationState = {
      primaryTarget: next.primaryTarget,
      rightFrame: nextRightFrame,
      activeModal: next.activeModal,
    }
    out.locationState = locationState
    out.homeLandingPending =
      !prev.homeLandingSettled && bootNeedsHomeLanding && isSameLocationState(locationState, bootLocation)
  }
  return out
}

/** Pure helper computing derived live indexes + plugin UI + background activity for Zustand `setState`. */
export function deriveNextLivePatch(prev: HelmxZustandState, nextLive: LiveState): Partial<HelmxZustandState> | null {
  if (nextLive === prev.live) return null
  const out: Partial<HelmxZustandState> = { live: nextLive }
  const conversationsChanged = nextLive.conversations !== prev.live.conversations
  if (conversationsChanged) {
    const summaryById = new Map<number, ConversationSummary>()
    for (const c of nextLive.conversations) summaryById.set(c.id, c)
    out.summaryById = summaryById

    let topologyChanged = nextLive.conversations.length !== prev.workspaceNodesById.size
    if (!topologyChanged) {
      for (const c of nextLive.conversations) {
        const old = prev.workspaceNodesById.get(c.id)
        if (
          old === undefined ||
          old.nodeId !== (c.nodeId ?? 'local') ||
          old.cwd !== (typeof c.cwd === 'string' ? c.cwd : '') ||
          old.parentConversationId !== c.parentConversationId
        ) {
          topologyChanged = true
          break
        }
      }
    }
    if (topologyChanged) {
      const nextNodesById = new Map<number, WorkspaceConversationNode>()
      const nextNodes: WorkspaceConversationNode[] = []
      for (const c of nextLive.conversations) {
        const node: WorkspaceConversationNode = {
          id: c.id,
          nodeId: c.nodeId ?? 'local',
          cwd: typeof c.cwd === 'string' ? c.cwd : '',
          ...(c.parentConversationId !== undefined ? { parentConversationId: c.parentConversationId } : {}),
        }
        nextNodesById.set(c.id, node)
        nextNodes.push(node)
      }
      const nextTreeMap = buildSameTreeWorkspacesMap(nextNodes)
      const groupCache = new Map<
        ReadonlyArray<WorkspaceConversationNode>,
        ReadonlyArray<WorkspaceConversationNode>
      >()
      for (const [id, list] of nextTreeMap) {
        if (list.length === 0) {
          nextTreeMap.set(id, EMPTY_TREE_WORKSPACES)
          continue
        }
        let stable = groupCache.get(list)
        if (stable === undefined) {
          const prevList = prev.treeWorkspacesByConv.get(id)
          stable = prevList !== undefined && isSameWorkspaceNodeList(prevList, list) ? prevList : list
          groupCache.set(list, stable)
        }
        if (stable !== list) nextTreeMap.set(id, stable)
      }
      out.workspaceNodesById = nextNodesById
      out.treeWorkspacesByConv = nextTreeMap
    }
  }
  if (nextLive.pendingAsks !== prev.live.pendingAsks) {
    const byConv = new Map<number, AskSpec[]>()
    for (const ask of nextLive.pendingAsks) {
      const arr = byConv.get(ask.conversationId)
      if (arr === undefined) byConv.set(ask.conversationId, [ask])
      else arr.push(ask)
    }
    for (const [convId, prevArr] of prev.pendingAsksByConv) {
      const nextArr = byConv.get(convId)
      if (nextArr !== undefined && isSameAskArray(prevArr, nextArr)) byConv.set(convId, prevArr)
    }
    out.pendingAsksByConv = byConv
  }
  if (nextLive.plugins !== prev.live.plugins) {
    const pluginById = new Map<string, PluginSummary>()
    for (const p of nextLive.plugins) pluginById.set(p.id, p)
    out.pluginById = pluginById
  }
  const uiChanged = nextLive.uiContributions !== prev.live.uiContributions
  const groupedUi = uiChanged ? groupUiContributions(nextLive.uiContributions) : prev.groupedUi
  if (uiChanged) out.groupedUi = groupedUi
  if (nextLive.plugins !== prev.live.plugins || uiChanged) {
    out.pluginsUiSlice = { plugins: nextLive.plugins, uiContributions: nextLive.uiContributions, groupedUi }
    out.pluginsSnapshot = { plugins: nextLive.plugins, screens: groupedUi.screens }
  }
  if (conversationsChanged || uiChanged || nextLive.pluginDocs !== prev.live.pluginDocs) {
    const changedDocKeys = new Set<string>()
    if (nextLive.pluginDocs !== prev.live.pluginDocs) {
      for (const k of Object.keys(prev.live.pluginDocs)) {
        if (!Object.hasOwn(nextLive.pluginDocs, k) || prev.live.pluginDocs[k] !== nextLive.pluginDocs[k]) {
          changedDocKeys.add(k)
        }
      }
      for (const k of Object.keys(nextLive.pluginDocs)) {
        if (!Object.hasOwn(prev.live.pluginDocs, k) || prev.live.pluginDocs[k] !== nextLive.pluginDocs[k]) {
          changedDocKeys.add(k)
        }
      }
    }
    const bg = recomputeConversationBackgroundSlice({
      prevSlice: prev.conversationBackground,
      prevBadgeDocKeys: prev.backgroundBadgeDocKeys,
      workbenchPanels: groupedUi.workbenchPanels,
      conversations: nextLive.conversations,
      pluginDocs: nextLive.pluginDocs,
      locale: prev.prefs.locale,
      triggers: { panelsOrConversations: conversationsChanged || uiChanged, locale: false, changedDocKeys },
    })
    out.backgroundBadgeDocKeys = bg.badgeDocKeys
    if (bg.changed) out.conversationBackground = bg.slice
  }
  if (
    nextLive.nodesLoaded !== prev.live.nodesLoaded ||
    (nextLive.nodesLoaded && nextLive.nodes !== prev.live.nodes)
  ) {
    out.hostNodesSlice = nextLive.nodesLoaded ? nextLive.nodes : undefined
  }
  return out
}

export { EMPTY_PENDING_ASKS, EMPTY_TREE_WORKSPACES }
