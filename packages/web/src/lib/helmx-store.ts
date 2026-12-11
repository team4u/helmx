/**
 * Thin Zustand-backed external store facade for `@helmx/web`:
 * coordinates auth, preferences, catalog, live/plugin projections, bounded
 * conversation cache retention, navigation state, workspace tabs, notice timers,
 * and atomic batched commits over a single vanilla Zustand `StoreApi`.
 */
import {
  UiStateStore,
  type ScreenBeforeTabCloseHandler,
  type ScreenTabMetaUpdate,
} from '@helmx/ui'
import type {
  ActionManifest,
  ArtifactMetadata,
  AskSpec,
  ConversationDetail,
  ConversationLive,
  ConversationSummary,
  CredentialSummary,
  HelmxLocale,
  HostModelsSlice,
  HostNodesSlice,
  HostProfilesSlice,
  LocalizedText,
  NodeInfo,
  PluginConfigCatalogEntry,
  PluginSummary,
  PromptTemplate,
  ProviderConfig,
  SkillSummary,
  SidebarViewsPreference,
  UiPreferences,
  UsePluginsResult,
} from '@helmx/protocol/browser'
import {
  cloneUiPreferences,
  createDefaultUiPreferences,
  resolveLocalizedText,
} from '@helmx/protocol/browser'
import { createWebTranslator, type WebMessageKey } from '../i18n/catalog.js'
import { resetStandbyDrafts } from '../conversation/standby-model.js'
import { resetRecoverableDrafts } from '../conversation/composer-send/recoverable-draft.js'
import type { WorkspaceConversationNode } from '../conversation/workspace-file-url.js'
import { ESC_ABORT_WINDOW_MS } from '../shell/shortcuts-model.js'
import {
  loadCachedUiPreferences,
  saveCachedUiPreferences,
} from '../shell/rail-views-preference.js'
import type { WorkspaceTabsControllerState } from '../shell/workspace-tabs-model.js'
import {
  authApi,
  preferencesApi,
  setStoredToken,
  type ModelCatalogDefaults,
  type ModelDescriptor,
} from './api.js'
import { requestBrowserNotificationPermission } from './browser-notification.js'
import { errorText } from './error-text.js'
import { DEFAULT_WORKBENCH_TAB, EMPTY_RIGHT_STAGE, type RightStageState } from './right-stage-model.js'
import { clearPendingEntries, emptyLiveState, type LiveState, type SseCursor } from './live-state.js'
import { resetPluginClientCache } from './plugin-client.js'
import { StoreRequestManager } from './request-manager.js'
import { getSessionDocState, resetSessionDocSubscriptions, retainSessionDoc, retrySessionDoc, subscribeSessionDoc } from './session-docs.js'
import {
  applyDocumentLocale,
  applyDocumentTheme,
  nextThemePreference,
  persistLocalePreference,
  persistQuietNotify,
  persistThemePreference,
  resolveBrowserLocale,
  resolveLocale,
  resolveTheme,
} from './theme-preferences.js'
import {
  isInlineRightStageViewport,
  type ActiveModal,
  type FocusedPanel,
  type GroupedUiSpecs,
  type HelmxStoreValue,
  type LocalePreference,
  type ResolvedTarget,
  type SearchFocusAnchor,
  type ThemeMode,
  type ThemePreference,
  type ToastNotice,
} from './types.js'
import { parseLocationHash, type WorkspaceLocationState } from './url-hash-model.js'
import { loadWorkspaceScene, resolveBootSceneFromUrl } from './workspace-scene-model.js'
import { StoreCacheRetentionController } from './store/cache-retention.js'
import { applyUpdater, ESC_ABORT_NOTICE_ID } from './store/helpers.js'
import { createStoreNavActions, type StoreNavActions } from './store/nav-actions.js'
import { createStoreRequestActions, type StoreRequestActions } from './store/requests-actions.js'
import { StoreWorkspaceTabsController } from './store/workspace-tabs-controller.js'
import {
  collectSecondaryNavConversationIds,
  createHelmxZustandStore,
  deriveNextAuthPatch,
  deriveNextCatalogPatch,
  deriveNextLivePatch,
  deriveNextNavPatch,
  deriveNextPrefsPatch,
  EMPTY_PENDING_ASKS,
  EMPTY_TREE_WORKSPACES,
  type HelmxZustandState,
  type HelmxZustandStore,
} from './store/zustand-state.js'
import type {
  AuthSlice,
  CatalogSlice,
  ConversationBackgroundSlice,
  HelmxStoreActions,
  LocationTargetsSlice,
  NavSlice,
  PluginsUiSlice,
  PrefsSlice,
  ProfilesSlice,
  StoreBootLocation,
  StoreDomainKey,
  StoreListener,
  StoreUpdater,
  WorkbenchParamsState,
  WorkbenchSlice,
} from './store/types.js'

export type {
  AuthSlice,
  CatalogSlice,
  ConversationBackgroundSlice,
  HelmxStoreActions,
  HelmxZustandState,
  HelmxZustandStore,
  LocationTargetsSlice,
  NavSlice,
  PluginsUiSlice,
  PrefsSlice,
  ProfilesSlice,
  StoreBootLocation,
  StoreDomainKey,
  StoreListener,
  StoreUpdater,
  WorkbenchParamsState,
  WorkbenchSlice,
}

const INFO_NOTICE_DURATION_MS = 6000
const NOTICE_RESUME_GRACE_MS = 800
const MISSING_PLUGIN_DOC = Symbol('missing-plugin-doc')

interface NoticeTimerEntry {
  timer: ReturnType<typeof setTimeout> | null
  remainingMs: number
  startedAt: number | null
}

const DOMAIN_SELECTORS: Record<StoreDomainKey, (s: HelmxZustandState) => unknown> = {
  all: (s) => s,
  auth: (s) => s.auth,
  authenticated: (s) => s.auth.authenticated,
  sseConnected: (s) => s.auth.sseConnected,
  prefs: (s) => s.prefs,
  locale: (s) => s.prefs,
  theme: (s) => s.prefs,
  quietNotify: (s) => s.prefs.quietNotifyEnabled,
  catalog: (s) => s.catalog,
  profiles: (s) => s.profilesSlice,
  hostProfiles: (s) => s.hostProfilesSlice,
  models: (s) => s.catalog,
  hostModels: (s) => s.hostModelsSlice,
  providers: (s) => s.catalog.providers,
  credentials: (s) => s.catalog.credentials,
  skills: (s) => s.catalog.skills,
  actions: (s) => s.catalog.actions,
  pluginConfigCatalog: (s) => s.catalog.pluginConfigCatalog,
  templates: (s) => s.catalog.templates,
  conversations: (s) => s.live.conversations,
  workspaceTopology: (s) => s.treeWorkspacesByConv,
  conversationDetailsMap: (s) => s.live.conversationDetails,
  conversationLivesMap: (s) => s.live.conversationLives,
  conversationArtifactsMap: (s) => s.conversationArtifacts,
  pendingAsks: (s) => s.live.pendingAsks,
  asks: (s) => s.live.pendingAsks,
  plugins: (s) => s.live.plugins,
  groupedUi: (s) => s.groupedUi,
  pluginsUi: (s) => s.pluginsUiSlice,
  pluginDocsMap: (s) => s.live.pluginDocs,
  nodes: (s) => s.live.nodes,
  hostNodes: (s) => s.hostNodesSlice,
  loadErrorsMap: (s) => s.loadErrors,
  nav: (s) => s.nav,
  locationTargets: (s) => s.locationTargets,
  primaryTarget: (s) => s.nav.primaryTarget,
  rightTarget: (s) => s.nav.rightTarget,
  focusedPanel: (s) => s.nav.focusedPanel,
  sidebarCollapsed: (s) => s.nav.sidebarCollapsed,
  pendingEscAbort: (s) => s.nav.pendingEscAbortConversationId,
  rightStage: (s) => s.nav,
  rightMaximized: (s) => s.nav.rightMaximized,
  rightLocked: (s) => s.nav.rightLocked,
  workspaceTabs: (s) => s.workspaceTabs,
  workbench: (s) => s.workbench,
  activeModal: (s) => s.nav.activeModal,
  locationState: (s) => s.locationState,
  conversationBackground: (s) => s.conversationBackground,
  highlightedEntry: (s) => s.nav.highlightedEntry,
  searchFocusAnchor: (s) => s.nav.searchFocusAnchor,
  homeLanding: (s) => s.homeLandingPending,
  notices: (s) => s.notices,
}

export class HelmxExternalStore {
  readonly uiState: UiStateStore
  readonly zustand: HelmxZustandStore
  readonly requests = new StoreRequestManager()
  private readonly bootInitialLocation: WorkspaceLocationState
  private readonly bootNeedsHomeLanding: boolean
  private readonly infoNoticeDurationMs: number
  private readonly cache: StoreCacheRetentionController
  private readonly workspaceTabs: StoreWorkspaceTabsController
  private readonly detailListenerCounts = new Map<number, number>()
  private readonly artifactListenerCounts = new Map<number, number>()
  private readonly noticeTimers = new Map<string, NoticeTimerEntry>()
  private noticeSequence = 0
  private authCheckEpoch = 0
  private authCheckController: AbortController | null = null
  private serverUiPreferences: UiPreferences
  private uiPrefsInFlight = false
  private uiPrefsPendingNext: UiPreferences | null = null
  private uiPrefsEpoch = 0
  private disposed = false

  sseCursor: SseCursor | null = null
  lastSyncedLocation: WorkspaceLocationState
  pendingHistoryMode: 'push' | 'replace' | null = null
  private sidebarWorkingSetIds: readonly number[] = []

  // Single-slot React 19 `useSyncExternalStore` memoization for `getSnapshot()`
  private snapshotSourceState: HelmxZustandState | null = null
  private snapshotCache: HelmxStoreValue | null = null

  // Staged atomic transaction buffer for `runInBatch`
  private batchDepth = 0
  private batchStartState: HelmxZustandState | null = null
  private pendingBatchState: HelmxZustandState | null = null

  readonly requestActions: StoreRequestActions
  readonly navActions: StoreNavActions
  readonly actions: HelmxStoreActions

  constructor(
    bootLocation: WorkspaceLocationState,
    options?: {
      needsHomeLanding?: boolean
      escAbortWindowMs?: number
      infoNoticeDurationMs?: number
      uiState?: UiStateStore
    },
  ) {
    this.uiState = options?.uiState ?? new UiStateStore()
    this.bootInitialLocation = bootLocation
    this.bootNeedsHomeLanding = options?.needsHomeLanding ?? false
    this.infoNoticeDurationMs = options?.infoNoticeDurationMs ?? INFO_NOTICE_DURATION_MS

    const bootScene = loadWorkspaceScene(this.uiState)
    const initialUiPreferences = loadCachedUiPreferences(this.uiState)
    this.serverUiPreferences = cloneUiPreferences(initialUiPreferences)
    const bootResolution = this.bootNeedsHomeLanding
      ? undefined
      : resolveBootSceneFromUrl(bootLocation, bootScene, {
          inlineDesktop: isInlineRightStageViewport(),
        })

    this.zustand = createHelmxZustandStore({
      bootLocation,
      needsHomeLanding: this.bootNeedsHomeLanding,
      initialUiPreferences,
      ...(bootResolution !== undefined
        ? {
            initialRightStage: bootResolution.rightStage,
            initialRightCollapsed: bootResolution.rightCollapsed,
            initialRightMaximized: bootResolution.rightMaximized,
            initialRightLocked: bootResolution.rightLocked,
          }
        : {}),
    })
    this.lastSyncedLocation = this.zustand.getState().locationState

    this.requests.onDetailLoadCleared = (id) => {
      if (!this.disposed) this.updateLive((state) => clearPendingEntries(state, id))
    }

    this.cache = new StoreCacheRetentionController({
      getState: this.getState,
      commitPatch: this.commit,
      updateLive: this.updateLive,
      runInBatch: this.runInBatch,
      hasConversationDetailListeners: (id) => (this.detailListenerCounts.get(id) ?? 0) > 0,
      hasConversationArtifactListeners: (id) => (this.artifactListenerCounts.get(id) ?? 0) > 0,
      requests: this.requests,
      isDisposed: () => this.disposed,
    })

    this.requestActions = createStoreRequestActions({
      requests: this.requests,
      getLiveState: this.getLiveState,
      getConversationSummary: this.getConversationSummary,
      getConversationArtifactsMap: this.getConversationArtifactsMap,
      getLoadErrorsMap: this.getLoadErrorsMap,
      tt: (key, params) => this.tt(key, params),
      runInBatch: this.runInBatch,
      patchCatalog: (patch) => this.patchCatalog(patch),
      updateLive: this.updateLive,
      setConversationArtifacts: this.setConversationArtifacts,
      setLoadErrors: this.setLoadErrors,
      reportLoad: this.reportLoad,
      pushNotice: this.pushNotice,
    })

    this.workspaceTabs = new StoreWorkspaceTabsController({
      uiState: this.uiState,
      bootScene,
      ...(bootResolution !== undefined ? { bootResolution } : {}),
      getWorkspaceTabs: this.getWorkspaceTabs,
      setWorkspaceTabs: (next) => this.commit({ workspaceTabs: next }),
      getAuthenticated: this.getAuthenticated,
      getKernelBootId: () => this.getState().auth.kernelBootId,
      getHomeLandingPending: this.getHomeLandingPending,
      getPrimaryTarget: this.getPrimaryTarget,
      getNavSlice: this.getNavSlice,
      patchNav: (patch) => this.patchNav(patch),
      getConversations: this.getConversations,
      getConversationBackgroundSlice: this.getConversationBackgroundSlice,
      getPlugins: this.getPlugins,
      getGroupedUi: this.getGroupedUi,
      getUiPreferences: () => this.getState().prefs.uiPreferences,
      getPluginDocsMap: this.getPluginDocsMap,
      ensurePluginDoc: (pluginId, docName) => {
        void this.requestActions.ensurePluginDoc(pluginId, docName)
      },
      getProfilesSlice: this.getProfilesSlice,
      getLoadErrorsMap: this.getLoadErrorsMap,
      pushNotice: this.pushNotice,
      getLocale: this.getLocale,
      openTarget: (target, opts) => this.navActions.openTarget(target, opts),
      runInBatch: this.runInBatch,
    })

    this.navActions = createStoreNavActions(
      {
        requests: this.requests,
        setLastSyncedLocation: (value) => { this.lastSyncedLocation = value },
        setPendingHistoryMode: (value) => { this.pendingHistoryMode = value },
        pinWorkspaceTab: (key) => this.workspaceTabs.pinTab(key),
        openPrimary: this.workspaceTabs.openPrimary,
        pruneConversationFromRightStages: this.workspaceTabs.pruneConversationFromRightStages,
        getOpenTargetsByMru: this.workspaceTabs.getOpenTargetsByMru,
        resolveHomeLandingCandidate: this.workspaceTabs.resolveHomeLandingCandidate,
        getNavSlice: this.getNavSlice,
        getLocationState: this.getLocationState,
        getLiveState: this.getLiveState,
        getCatalogSlice: this.getCatalogSlice,
        getGroupedUi: this.getGroupedUi,
        getUiPreferences: () => this.getState().prefs.uiPreferences,
        getConversationSummary: this.getConversationSummary,
        getLoadErrorsMap: this.getLoadErrorsMap,
        getNotices: this.getNotices,
        translate: this.translate,
        tt: (key, params) => this.tt(key, params),
        runInBatch: this.runInBatch,
        patchNav: (patch) => this.patchNav(patch),
        setNotices: this.setNotices,
        pushNotice: this.pushNotice,
        loadEarlierEntries: this.requestActions.loadEarlierEntries,
      },
      { escAbortWindowMs: options?.escAbortWindowMs ?? ESC_ABORT_WINDOW_MS },
    )

    if (bootLocation.primaryTarget.kind === 'conversation') {
      this.cache.touchDetailAccessOrder(bootLocation.primaryTarget.conversationId)
    }

    this.actions = {
      setTheme: this.setTheme,
      setThemePreference: this.setThemePreference,
      toggleTheme: this.toggleTheme,
      setLocale: this.setLocale,
      setLocalePreference: this.setLocalePreference,
      setQuietNotify: this.setQuietNotify,
      updateSidebarViewsPreference: this.updateSidebarViewsPreference,
      resetSidebarViewsPreference: this.resetSidebarViewsPreference,
      checkAuth: this.checkAuth,
      onAuthenticated: this.onAuthenticated,
      refreshAssets: this.requestActions.refreshAssets,
      syncPlugins: this.requestActions.syncPlugins,
      refreshNodes: this.requestActions.refreshNodes,
      loadConversationDetail: this.requestActions.loadConversationDetail,
      loadEarlierEntries: this.requestActions.loadEarlierEntries,
      backfillConversationEntry: this.requestActions.backfillConversationEntry,
      loadConversationArtifacts: this.requestActions.loadConversationArtifacts,
      ensurePluginDoc: this.requestActions.ensurePluginDoc,
      retryPluginDoc: this.requestActions.retryPluginDoc,
      subscribeSessionDoc,
      retainSessionDoc,
      getSessionDocState,
      getPluginSessionDoc: this.requestActions.getPluginSessionDoc,
      retrySessionDoc,
      openTarget: this.navActions.openTarget,
      closeTarget: this.workspaceTabs.closeTarget,
      activateWorkspaceTab: this.workspaceTabs.activateTab,
      pinWorkspaceTab: this.workspaceTabs.pinTab,
      reorderWorkspaceTab: this.workspaceTabs.reorderTab,
      closeWorkspaceTab: this.workspaceTabs.closeTab,
      closeOtherWorkspaceTabs: this.workspaceTabs.closeOtherTabs,
      closeWorkspaceTabsToRight: this.workspaceTabs.closeTabsToRight,
      closeAllWorkspaceTabs: this.workspaceTabs.closeAllTabs,
      closeWorkspaceTabGroup: this.workspaceTabs.closeGroupTabs,
      reopenClosedWorkspaceTab: (key: string) => this.workspaceTabs.reopenClosedTab(key),
      reopenLastClosedWorkspaceTab: this.workspaceTabs.reopenLastClosedTab,
      moveWorkspaceTabToRightStage: this.workspaceTabs.moveTabToRightStage,
      setFocusedPanel: this.navActions.setFocusedPanel,
      setSidebarCollapsed: this.navActions.setSidebarCollapsed,
      toggleSidebarCollapsed: this.navActions.toggleSidebarCollapsed,
      setScreenParams: this.navActions.setScreenParams,
      setWorkbenchOpen: this.navActions.setWorkbenchOpen,
      setWorkbenchTab: this.navActions.setWorkbenchTab,
      openRightConversation: this.navActions.openRightConversation,
      openRightWorkbench: this.navActions.openRightWorkbench,
      collapseRightStage: this.navActions.collapseRightStage,
      expandRightStage: this.navActions.expandRightStage,
      activateRightTab: this.navActions.activateRightTab,
      pinRightTab: this.navActions.pinRightTab,
      reorderRightTab: this.navActions.reorderRightTab,
      closeRightTab: this.navActions.closeRightTab,
      closeOtherRightTabs: this.navActions.closeOtherRightTabs,
      closeRightTabsToRight: this.navActions.closeRightTabsToRight,
      promoteRightTargetToPrimary: this.navActions.promoteRightTargetToPrimary,
      openFilePreview: this.navActions.openFilePreview,
      openArtifactPreview: this.navActions.openArtifactPreview,
      closeRightStage: this.navActions.closeRightStage,
      setRightMaximized: this.navActions.setRightMaximized,
      toggleRightMaximized: this.navActions.toggleRightMaximized,
      setRightLocked: this.navActions.setRightLocked,
      toggleRightLocked: this.navActions.toggleRightLocked,
      openSpace: this.navActions.openSpace,
      setActiveModal: this.navActions.setActiveModal,
      setSidebarWorkingSet: this.setSidebarWorkingSet,
      focusSearchAnchor: this.navActions.focusSearchAnchor,
      clearSearchFocusAnchor: this.navActions.clearSearchFocusAnchor,
      dismissNotice: this.dismissNotice,
      pauseNoticeTimer: this.pauseNoticeTimer,
      resumeNoticeTimer: this.resumeNoticeTimer,
      pushNotice: this.pushNotice,
      invokePluginAction: this.requestActions.invokePluginAction,
    }
  }

  private getState = (): HelmxZustandState => this.pendingBatchState ?? this.zustand.getState()

  private commit = (patch: Partial<HelmxZustandState> | null): void => {
    if (patch === null) return
    if (this.batchDepth > 0) {
      this.pendingBatchState = { ...this.getState(), ...patch }
      return
    }
    this.runInBatch(() => {
      this.pendingBatchState = { ...this.getState(), ...patch }
    })
  }

  private flushBatch(): void {
    const startState = this.batchStartState
    if (startState === null || this.pendingBatchState === null) {
      this.batchStartState = null
      this.pendingBatchState = null
      return
    }
    if (this.pendingBatchState === startState) {
      this.batchStartState = null
      this.pendingBatchState = null
      return
    }

    let finalState = this.pendingBatchState
    this.batchDepth = 1
    try {
      this.navActions.reconcileEscAbort()
      // Catalog reconciliation lands any fallback navigation for a vanished active tab in this same pass,
      // so the strip, scene and nav settle before the single Zustand commit.
      this.workspaceTabs.reconcileFromStates(startState, this.pendingBatchState)
      finalState = this.pendingBatchState
    } finally {
      this.batchDepth = 0
      this.batchStartState = null
      this.pendingBatchState = null
    }
    if (finalState !== startState) {
      this.zustand.setState(finalState, true)
    }
  }

  /** Coalesce all synchronous store mutations within `fn` into a single atomic Zustand commit. */
  runInBatch = <T>(fn: () => T): T => {
    if (this.batchDepth === 0) {
      this.batchStartState = this.zustand.getState()
      this.pendingBatchState = this.batchStartState
    }
    this.batchDepth += 1
    try {
      return fn()
    } finally {
      this.batchDepth -= 1
      if (this.batchDepth === 0) {
        this.flushBatch()
      }
    }
  }

  dispose(): void {
    this.disposed = true
    this.workspaceTabs.dispose()
    this.cache.dispose()
    this.cancelInFlightAuthCheck()
    this.navActions.clearEscTimer()
    this.clearAllNoticeTimers()
    this.requests.dispose()
    this.uiState.dispose()
  }

  attachWindowStage(token: symbol): void {
    this.cache.attachWindowStage(token)
  }

  detachWindowStage(token: symbol): void {
    this.cache.detachWindowStage(token)
  }

  syncRetainedConversationWindows(token: symbol, ids: readonly number[]): void {
    this.cache.syncRetainedConversationWindows(token, ids)
  }

  setWorkspaceTabDynamicMeta = (key: string, meta: ScreenTabMetaUpdate | null): void => {
    this.workspaceTabs.setTabDynamicMeta(key, meta)
  }

  registerWorkspaceTabCloseGuard = (key: string, handler: ScreenBeforeTabCloseHandler | null): void => {
    this.workspaceTabs.registerTabCloseGuard(key, handler)
  }

  translate = (text: LocalizedText): string => resolveLocalizedText(text, this.getLocale())

  private tt(key: WebMessageKey, params?: Record<string, string | number>): string {
    return createWebTranslator(this.getLocale())(key, params as never)
  }

  // ---- Idle Ref-Counted Conversation Retention & Subscriptions --------------

  /** Acquire one reference on `conversationId` for `counts`; the returned release drops it and schedules the idle prune at zero. */
  private retainRefCounted(counts: Map<number, number>, conversationId: number): () => void {
    counts.set(conversationId, (counts.get(conversationId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (counts.get(conversationId) ?? 1) - 1
      if (next <= 0) {
        counts.delete(conversationId)
        this.cache.scheduleIdleConversationPrune(conversationId)
      } else {
        counts.set(conversationId, next)
      }
    }
  }

  retainConversationDetail = (conversationId: number): (() => void) =>
    this.retainRefCounted(this.detailListenerCounts, conversationId)

  retainConversationArtifacts = (conversationId: number): (() => void) =>
    this.retainRefCounted(this.artifactListenerCounts, conversationId)

  private subscribeKeyedWithRetention = <T>(
    conversationId: number,
    select: (state: HelmxZustandState) => T,
    retain: (id: number) => () => void,
    listener: StoreListener,
  ): (() => void) => {
    const release = retain(conversationId)
    const unsub = this.zustand.subscribe((s) => select(s), () => listener())
    return () => {
      unsub()
      release()
    }
  }

  subscribeDomain = (key: StoreDomainKey, listener: StoreListener): (() => void) => {
    if (key === 'models') {
      return this.zustand.subscribe(
        (s) => s.catalog,
        () => listener(),
        { equalityFn: (a, b) => a.models === b.models && a.modelDefaults === b.modelDefaults },
      )
    }
    if (key === 'theme') {
      return this.zustand.subscribe(
        (s) => s.prefs,
        () => listener(),
        { equalityFn: (a, b) => a.theme === b.theme && a.themePreference === b.themePreference },
      )
    }
    if (key === 'locale') {
      return this.zustand.subscribe(
        (s) => s.prefs,
        () => listener(),
        { equalityFn: (a, b) => a.locale === b.locale && a.localePreference === b.localePreference },
      )
    }
    if (key === 'rightStage') {
      return this.zustand.subscribe(
        (s) => s.nav,
        () => listener(),
        { equalityFn: (a, b) => a.rightStage === b.rightStage && a.rightCollapsed === b.rightCollapsed },
      )
    }
    const selector = DOMAIN_SELECTORS[key]
    return this.zustand.subscribe(selector, () => listener())
  }

  subscribeAll = (listener: StoreListener): (() => void) => this.zustand.subscribe(() => listener())

  subscribeConversationLive = (conversationId: number, listener: StoreListener): (() => void) =>
    this.zustand.subscribe((s) => s.live.conversationLives[conversationId], () => listener())

  subscribeConversationDetail = (conversationId: number, listener: StoreListener): (() => void) =>
    this.subscribeKeyedWithRetention(
      conversationId,
      (s) => s.live.conversationDetails[conversationId],
      this.retainConversationDetail,
      listener,
    )

  subscribeConversationSummary = (conversationId: number, listener: StoreListener): (() => void) =>
    this.zustand.subscribe((s) => s.summaryById.get(conversationId), () => listener())

  subscribeConversationArtifacts = (conversationId: number, listener: StoreListener): (() => void) =>
    this.subscribeKeyedWithRetention(
      conversationId,
      (s) => s.conversationArtifacts[conversationId],
      this.retainConversationArtifacts,
      listener,
    )

  subscribeConversationPendingAsks = (conversationId: number, listener: StoreListener): (() => void) =>
    this.zustand.subscribe((s) => s.pendingAsksByConv.get(conversationId) ?? EMPTY_PENDING_ASKS, () => listener())

  subscribeHighlightForConversation = (conversationId: number, listener: StoreListener): (() => void) =>
    this.zustand.subscribe(
      (s) => (s.nav.highlightedEntry?.conversationId === conversationId ? s.nav.highlightedEntry : null),
      () => listener(),
    )

  subscribeLoadError = (key: string, listener: StoreListener): (() => void) =>
    this.zustand.subscribe((s) => s.loadErrors[key], () => listener())

  subscribePluginDoc = (docKey: string, listener: StoreListener): (() => void) =>
    this.zustand.subscribe(
      (s) => (Object.hasOwn(s.live.pluginDocs, docKey) ? s.live.pluginDocs[docKey] : MISSING_PLUGIN_DOC),
      () => listener(),
    )

  subscribePlugin = (pluginId: string, listener: StoreListener): (() => void) =>
    this.zustand.subscribe((s) => s.pluginById.get(pluginId), () => listener())

  // ---- Cached Snapshot Getters ----------------------------------------------

  getAuthSlice = (): AuthSlice => this.getState().auth
  getAuthenticated = (): boolean => this.getState().auth.authenticated
  getSseConnected = (): boolean => this.getState().auth.sseConnected
  getPrefsSlice = (): PrefsSlice => this.getState().prefs
  getTheme = (): ThemeMode => this.getState().prefs.theme
  getLocale = (): HelmxLocale => this.getState().prefs.locale
  getCatalogSlice = (): CatalogSlice => this.getState().catalog
  getProfilesSlice = (): ProfilesSlice => this.getState().profilesSlice
  getModels = (): ModelDescriptor[] => this.getState().catalog.models
  getModelDefaults = (): ModelCatalogDefaults => this.getState().catalog.modelDefaults
  getHostModelsSlice = (): HostModelsSlice | undefined => this.getState().hostModelsSlice
  getHostNodesSlice = (): HostNodesSlice | undefined => this.getState().hostNodesSlice
  getHostProfilesSlice = (): HostProfilesSlice | undefined => this.getState().hostProfilesSlice
  getProviders = (): ProviderConfig[] => this.getState().catalog.providers
  getCredentials = (): CredentialSummary[] => this.getState().catalog.credentials
  getSkills = (): SkillSummary[] => this.getState().catalog.skills
  getActionsList = (): ActionManifest[] => this.getState().catalog.actions
  getPluginConfigCatalog = (): PluginConfigCatalogEntry[] => this.getState().catalog.pluginConfigCatalog
  getTemplates = (): PromptTemplate[] => this.getState().catalog.templates
  getLiveState = (): LiveState => this.getState().live
  getConversations = (): ConversationSummary[] => this.getState().live.conversations
  getConversationDetailsMap = (): Record<number, ConversationDetail> => this.getState().live.conversationDetails
  getConversationLivesMap = (): Record<number, ConversationLive> => this.getState().live.conversationLives
  getConversationArtifactsMap = (): Record<number, ArtifactMetadata[]> => this.getState().conversationArtifacts
  getPendingAsks = (): AskSpec[] => this.getState().live.pendingAsks
  getPlugins = (): PluginSummary[] => this.getState().live.plugins
  getPluginSummary = (pluginId: string): PluginSummary | undefined => this.getState().pluginById.get(pluginId)
  getGroupedUi = (): GroupedUiSpecs => this.getState().groupedUi
  getPluginsUiSlice = (): PluginsUiSlice => this.getState().pluginsUiSlice
  getPluginsSnapshot = (): UsePluginsResult => this.getState().pluginsSnapshot
  getPluginDocsMap = (): Record<string, unknown> => this.getState().live.pluginDocs
  getNodes = (): NodeInfo[] => this.getState().live.nodes
  getLoadErrorsMap = (): Record<string, string> => this.getState().loadErrors
  getNavSlice = (): NavSlice => this.getState().nav
  getWorkspaceTabs = (): WorkspaceTabsControllerState => this.getState().workspaceTabs
  pruneDeletedConversation = (conversationId: number): void => {
    this.workspaceTabs.pruneDeletedConversation(conversationId)
  }
  getLocationTargetsSlice = (): LocationTargetsSlice => this.getState().locationTargets
  getPrimaryTarget = (): ResolvedTarget => this.getState().nav.primaryTarget
  setSidebarWorkingSet = (ids: readonly number[]): void => {
    this.sidebarWorkingSetIds = ids
  }
  getSidebarWorkingSet = (): readonly number[] => this.sidebarWorkingSetIds
  getRightStage = (): RightStageState => this.getState().nav.rightStage
  getRightTarget = (): ResolvedTarget | null => this.getState().nav.rightTarget
  getRightOpen = (): boolean => this.getState().nav.rightOpen
  getRightMaximized = (): boolean => this.getState().nav.rightMaximized
  getRightLocked = (): boolean => this.getState().nav.rightLocked
  getFocusedPanel = (): FocusedPanel => this.getState().nav.focusedPanel
  getSidebarCollapsed = (): boolean => this.getState().nav.sidebarCollapsed
  getPendingEscAbort = (): number | null => this.getState().nav.pendingEscAbortConversationId
  getWorkbenchSlice = (): WorkbenchSlice => this.getState().workbench
  getActiveModal = (): ActiveModal => this.getState().nav.activeModal
  getLocationState = (): WorkspaceLocationState => this.getState().locationState
  getConversationBackgroundSlice = (): ConversationBackgroundSlice => this.getState().conversationBackground
  getHighlightedEntry = (): { conversationId: number; entryId: string } | null => this.getState().nav.highlightedEntry
  getSearchFocusAnchor = (): SearchFocusAnchor | null => this.getState().nav.searchFocusAnchor
  getHomeLandingPending = (): boolean => this.getState().homeLandingPending
  getNotices = (): ToastNotice[] => this.getState().notices

  getConversationLive = (id: number): ConversationLive | undefined => this.getState().live.conversationLives[id]
  getConversationDetail = (id: number): ConversationDetail | undefined => this.getState().live.conversationDetails[id]
  getConversationSummary = (id: number): ConversationSummary | undefined => this.getState().summaryById.get(id)
  getConversationTreeWorkspaces = (id: number): ReadonlyArray<WorkspaceConversationNode> =>
    this.getState().treeWorkspacesByConv.get(id) ?? EMPTY_TREE_WORKSPACES
  getConversationArtifacts = (id: number): ArtifactMetadata[] | undefined => this.getState().conversationArtifacts[id]
  getConversationPendingAsks = (id: number): AskSpec[] =>
    this.getState().pendingAsksByConv.get(id) ?? EMPTY_PENDING_ASKS
  getHighlightedEntryForConversation = (id: number): { conversationId: number; entryId: string } | null => {
    const entry = this.getState().nav.highlightedEntry
    return entry?.conversationId === id ? entry : null
  }
  getLoadError = (key: string): string | undefined => this.getState().loadErrors[key]
  hasPluginDoc = (docKey: string): boolean => Object.hasOwn(this.getState().live.pluginDocs, docKey)
  getPluginDoc = (docKey: string): unknown => {
    const docs = this.getState().live.pluginDocs
    return Object.hasOwn(docs, docKey) ? docs[docKey] : undefined
  }

  getSnapshot = (): HelmxStoreValue => {
    const state = this.getState()
    if (this.snapshotSourceState === state && this.snapshotCache !== null) {
      return this.snapshotCache
    }
    const next: HelmxStoreValue = {
      conversations: state.live.conversations,
      conversationDetails: state.live.conversationDetails,
      conversationLives: state.live.conversationLives,
      pendingAsks: state.live.pendingAsks,
      plugins: state.live.plugins,
      uiContributions: state.live.uiContributions,
      groupedUi: state.groupedUi,
      pluginDocs: state.live.pluginDocs,
      nodes: state.live.nodes,
      nodesLoaded: state.live.nodesLoaded,
      ...state.auth,
      ...state.prefs,
      profiles: state.catalog.profiles,
      profilesLoaded: state.catalog.profilesLoaded,
      assetsLoaded: state.catalog.assetsLoaded,
      models: state.catalog.models,
      providers: state.catalog.providers,
      credentials: state.catalog.credentials,
      skills: state.catalog.skills,
      actions: state.catalog.actions,
      pluginConfigCatalog: state.catalog.pluginConfigCatalog,
      templates: state.catalog.templates,
      conversationArtifacts: state.conversationArtifacts,
      loadErrors: state.loadErrors,
      workspaceTabs: state.workspaceTabs,
      ...state.nav,
      notices: state.notices,
      ...this.actions,
    }
    this.snapshotSourceState = state
    this.snapshotCache = next
    return next
  }

  // ---- Internal Mutators (also form the hydration surface for test/helpers/store.ts) ----

  private patchAuth(patch: Partial<AuthSlice>): void {
    this.commit(deriveNextAuthPatch(this.getState(), patch))
  }

  setSseConnected = (update: StoreUpdater<boolean>): void => {
    this.patchAuth({ sseConnected: applyUpdater(this.getState().auth.sseConnected, update) })
  }

  setConnectionError = (update: StoreUpdater<string | null>): void => {
    this.patchAuth({ connectionError: applyUpdater(this.getState().auth.connectionError, update) })
  }

  setKernelBootId = (update: StoreUpdater<string | null>): void => {
    this.patchAuth({ kernelBootId: applyUpdater(this.getState().auth.kernelBootId, update) })
  }

  private patchPrefs(patch: Partial<PrefsSlice>): void {
    this.commit(deriveNextPrefsPatch(this.getState(), patch))
  }

  private patchCatalog(patch: Partial<CatalogSlice>): void {
    this.commit(deriveNextCatalogPatch(this.getState(), patch))
  }

  private patchNav(patch: Partial<NavSlice>): void {
    const prev = this.getState()
    const derived = deriveNextNavPatch(prev, patch, this.bootInitialLocation, this.bootNeedsHomeLanding)
    if (derived === null || derived.nav === undefined) return
    const prevSecondary = collectSecondaryNavConversationIds(prev.nav)
    const nextNav = derived.nav
    const nextSecondary = collectSecondaryNavConversationIds(nextNav)
    const removedSecondaryIds: number[] = []
    for (const id of prevSecondary) {
      if (!nextSecondary.has(id)) removedSecondaryIds.push(id)
    }
    const primaryChanged = nextNav.primaryTarget !== prev.nav.primaryTarget
    this.runInBatch(() => {
      this.commit(derived)
      this.cache.onNavCommitted({
        primaryChanged,
        nextPrimaryTarget: nextNav.primaryTarget,
        removedSecondaryIds,
      })
    })
  }

  updateLive = (update: (state: LiveState) => LiveState): void => {
    const prev = this.getState()
    const nextLive = update(prev.live)
    const derived = deriveNextLivePatch(prev, nextLive)
    if (derived === null) return
    const prevDetails = prev.live.conversationDetails
    this.runInBatch(() => {
      this.commit(derived)
      this.cache.onLiveDetailsChanged(prevDetails, nextLive.conversationDetails)
    })
  }

  setConversationArtifacts = (update: StoreUpdater<Record<number, ArtifactMetadata[]>>): void => {
    this.cache.setConversationArtifacts(update)
  }

  setLoadErrors = (update: StoreUpdater<Record<string, string>>): void => {
    this.cache.setLoadErrors(update)
  }

  reportLoad = (key: string, error?: unknown): void => {
    this.cache.reportLoad(key, error)
  }

  setNotices = (update: StoreUpdater<ToastNotice[]>): void => {
    const prev = this.getState().notices
    const next = applyUpdater(prev, update)
    if (next === prev) return
    this.commit({ notices: next })
  }

  settleHomeLanding = (): void => {
    if (this.getState().homeLandingSettled) return
    this.runInBatch(() => {
      this.commit({ homeLandingSettled: true, homeLandingPending: false })
      this.navActions.performHomeLanding(this.bootInitialLocation)
    })
  }

  // ---- Preferences Actions --------------------------------------------------

  handleSystemThemeChange = (matchesDark: boolean): void => {
    if (this.getState().prefs.themePreference !== 'system') return
    const next: ThemeMode = matchesDark ? 'dark' : 'light'
    applyDocumentTheme(next)
    this.patchPrefs({ theme: next })
  }

  handleBrowserLanguageChange = (): void => {
    if (this.getState().prefs.localePreference !== 'auto') return
    const next = resolveBrowserLocale()
    applyDocumentLocale(next)
    this.patchPrefs({ locale: next })
  }

  setThemePreference = (pref: ThemePreference): void => {
    const effective = resolveTheme(pref)
    applyDocumentTheme(effective)
    persistThemePreference(pref)
    this.patchPrefs({ themePreference: pref, theme: effective })
  }

  setTheme = (next: ThemeMode): void => {
    this.setThemePreference(next)
  }

  toggleTheme = (): void => {
    this.setThemePreference(nextThemePreference(this.getState().prefs.themePreference))
  }

  setLocalePreference = (next: LocalePreference): void => {
    const effective = resolveLocale(next)
    applyDocumentLocale(effective)
    persistLocalePreference(next)
    this.patchPrefs({ localePreference: next, locale: effective })
  }

  setLocale = (next: HelmxLocale): void => {
    this.setLocalePreference(next)
  }

  setQuietNotify = async (on: boolean): Promise<void> => {
    if (!on) {
      persistQuietNotify(false)
      this.patchPrefs({ quietNotifyEnabled: false })
      return
    }
    const permission = await requestBrowserNotificationPermission()
    if (permission === 'unsupported') {
      this.pushNotice({
        type: 'notification',
        level: 'warning',
        title: this.tt('shell.notify.unsupportedTitle'),
        body: this.tt('shell.notify.unsupportedBody'),
      })
      return
    }
    if (permission !== 'granted') {
      this.pushNotice({
        type: 'notification',
        level: 'warning',
        title: this.tt('shell.notify.permissionDeniedTitle'),
        body: this.tt('shell.notify.permissionDeniedBody'),
      })
      return
    }
    persistQuietNotify(true)
    this.patchPrefs({ quietNotifyEnabled: true })
  }

  /** Apply authoritative server-side UI preferences from SSE `snapshot` / `ui_preferences.changed`. */
  applyServerUiPreferences = (next: UiPreferences): void => {
    const cloned = cloneUiPreferences(next)
    this.serverUiPreferences = cloned
    // Do not clobber in-flight local optimistic edits with stale intermediate SSE echoes.
    if (this.uiPrefsInFlight || this.uiPrefsPendingNext !== null) return
    saveCachedUiPreferences(this.uiState, cloned)
    this.patchPrefs({ uiPreferences: cloned })
  }

  /** Optimistically apply sidebar view pinning/order and persist via single-flight coalescing queue. */
  updateSidebarViewsPreference = (nextSidebarViews: SidebarViewsPreference): void => {
    const nextPrefs = cloneUiPreferences({ sidebarViews: nextSidebarViews })
    saveCachedUiPreferences(this.uiState, nextPrefs)
    this.patchPrefs({ uiPreferences: nextPrefs })
    this.uiPrefsPendingNext = nextPrefs
    if (!this.uiPrefsInFlight) {
      void this.drainUiPreferencesQueue()
    }
  }

  resetSidebarViewsPreference = (): void => {
    this.updateSidebarViewsPreference(createDefaultUiPreferences().sidebarViews)
  }

  private async drainUiPreferencesQueue(): Promise<void> {
    if (this.uiPrefsInFlight) return
    this.uiPrefsInFlight = true
    const epoch = this.uiPrefsEpoch
    try {
      while (this.uiPrefsPendingNext !== null) {
        const target = this.uiPrefsPendingNext
        this.uiPrefsPendingNext = null
        try {
          const saved = await preferencesApi.updateUi(target)
          if (this.disposed || this.uiPrefsEpoch !== epoch) return
          const normalized = cloneUiPreferences(saved)
          this.serverUiPreferences = normalized
          if (this.uiPrefsPendingNext === null) {
            saveCachedUiPreferences(this.uiState, normalized)
            this.patchPrefs({ uiPreferences: normalized })
          }
        } catch (err) {
          if (this.disposed || this.uiPrefsEpoch !== epoch) return
          if (this.uiPrefsPendingNext === null) {
            const rollback = cloneUiPreferences(this.serverUiPreferences)
            saveCachedUiPreferences(this.uiState, rollback)
            this.patchPrefs({ uiPreferences: rollback })
            this.pushNotice({
              type: 'notification',
              level: 'error',
              title: this.tt('shell.sidebar.viewsManageSaveFailed'),
              body: errorText(err),
            })
          }
        }
      }
    } finally {
      if (this.uiPrefsEpoch === epoch) {
        this.uiPrefsInFlight = false
      }
    }
  }

  // ---- Notices & Auth & Logout ----------------------------------------------

  private clearNoticeTimer(id: string): void {
    const entry = this.noticeTimers.get(id)
    if (entry === undefined) return
    if (entry.timer !== null) clearTimeout(entry.timer)
    this.noticeTimers.delete(id)
  }

  private clearAllNoticeTimers(): void {
    for (const entry of this.noticeTimers.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer)
    }
    this.noticeTimers.clear()
  }

  private scheduleNoticeTimer(id: string, delayMs: number): void {
    this.clearNoticeTimer(id)
    const entry: NoticeTimerEntry = { timer: null, remainingMs: delayMs, startedAt: Date.now() }
    const timer = setTimeout(() => {
      this.noticeTimers.delete(id)
      this.dismissNotice(id)
    }, delayMs)
    const timerHandle = timer as unknown as { unref?: () => void }
    timerHandle.unref?.()
    entry.timer = timer
    this.noticeTimers.set(id, entry)
  }

  dismissNotice = (id: string): void => {
    this.clearNoticeTimer(id)
    if (!this.getState().notices.some((item) => item.id === id)) return
    this.setNotices((prev) => prev.filter((notice) => notice.id !== id))
  }

  pauseNoticeTimer = (id: string): void => {
    const entry = this.noticeTimers.get(id)
    if (entry === undefined || entry.timer === null) return
    clearTimeout(entry.timer)
    entry.timer = null
    const elapsed = entry.startedAt !== null ? Math.max(0, Date.now() - entry.startedAt) : 0
    const minGrace = Math.min(this.infoNoticeDurationMs, NOTICE_RESUME_GRACE_MS)
    entry.remainingMs = Math.max(minGrace, entry.remainingMs - elapsed)
    entry.startedAt = null
  }

  resumeNoticeTimer = (id: string): void => {
    const entry = this.noticeTimers.get(id)
    if (entry === undefined || entry.timer !== null) return
    if (!this.getState().notices.some((item) => item.id === id)) {
      this.noticeTimers.delete(id)
      return
    }
    this.scheduleNoticeTimer(id, entry.remainingMs)
  }

  pushNotice = (notice: Omit<ToastNotice, 'id' | 'createdAt'>): void => {
    const id = `notice-${++this.noticeSequence}`
    const isDuplicate = (existing: ToastNotice): boolean =>
      (notice.tag !== undefined && existing.tag === notice.tag) ||
      (existing.title === notice.title && existing.body === notice.body)
    for (const existing of this.getState().notices) {
      if (isDuplicate(existing)) {
        this.clearNoticeTimer(existing.id)
      }
    }
    this.setNotices((prev) => [
      ...prev.filter((item) => !isDuplicate(item)),
      { ...notice, id, createdAt: Date.now() },
    ])
    if (notice.level === 'info') {
      this.scheduleNoticeTimer(id, this.infoNoticeDurationMs)
    }
  }

  private cancelInFlightAuthCheck(): void {
    this.authCheckEpoch += 1
    this.authCheckController?.abort()
    this.authCheckController = null
  }

  checkAuth = async (): Promise<void> => {
    this.cancelInFlightAuthCheck()
    const epoch = this.authCheckEpoch
    const controller = new AbortController()
    this.authCheckController = controller
    this.patchAuth({ authError: null })
    try {
      const status = await authApi.status({ signal: controller.signal })
      if (epoch !== this.authCheckEpoch || controller.signal.aborted) return
      this.patchAuth({ authConfigured: status.configured, authenticated: status.authenticated, authReady: true })
    } catch (error) {
      if (epoch !== this.authCheckEpoch || controller.signal.aborted) return
      this.patchAuth({
        authReady: true,
        authError: this.tt('shell.auth.kernelConnectFailed', { error: errorText(error) }),
      })
    } finally {
      if (this.authCheckController === controller) {
        this.authCheckController = null
      }
    }
  }

  onAuthenticated = async (token: string): Promise<void> => {
    this.cancelInFlightAuthCheck()
    setStoredToken(token)
    this.patchAuth({ authConfigured: true, authError: null, authenticated: true })
  }

  /** Resets non-URL timers and caches before the provider resets window.history. */
  prepareLogoutHistoryReset(): void {
    this.cancelInFlightAuthCheck()
    this.uiPrefsEpoch += 1
    this.uiPrefsInFlight = false
    this.uiPrefsPendingNext = null
    this.serverUiPreferences = createDefaultUiPreferences()
    this.navActions.clearEscTimer()
    this.clearAllNoticeTimers()
    this.requests.resetOnLogout()
    this.cache.clearWindowTracking()
    this.workspaceTabs.resetOnLogoutStorage()
    this.uiState.clearAll()
    this.sseCursor = null
    resetStandbyDrafts()
    resetRecoverableDrafts()
    resetPluginClientCache()
    resetSessionDocSubscriptions()
    setStoredToken(null)
    this.lastSyncedLocation = parseLocationHash('#/settings/profiles')
    this.pendingHistoryMode = null
    this.sidebarWorkingSetIds = []
  }

  /** Clears all reactive store slices in one atomic batch on logout. */
  finishLogoutStateReset(): void {
    this.cancelInFlightAuthCheck()
    this.runInBatch(() => {
      this.patchAuth({ authenticated: false, sseConnected: false, connectionError: null })
      this.patchPrefs({ uiPreferences: createDefaultUiPreferences() })
      this.patchNav({
        activeModal: null,
        rightStage: EMPTY_RIGHT_STAGE,
        rightCollapsed: false,
        rightMaximized: false,
        rightLocked: false,
        focusedPanel: 'primary',
        primaryTarget: { kind: 'profiles' },
        workbenchTab: DEFAULT_WORKBENCH_TAB,
        workbenchParams: null,
        pendingEscAbortConversationId: null,
        highlightedEntry: null,
        searchFocusAnchor: null,
      })
      this.updateLive(emptyLiveState)
      this.cache.clearWindowTracking()
      this.setConversationArtifacts({})
      this.setLoadErrors({})
      if (this.getState().notices.some((item) => item.id === ESC_ABORT_NOTICE_ID)) {
        this.setNotices((prev) => prev.filter((item) => item.id !== ESC_ABORT_NOTICE_ID))
      }
      this.patchCatalog({
        profilesLoaded: false,
        assetsLoaded: false,
        profiles: [],
        models: [],
        modelDefaults: {},
        providers: [],
        credentials: [],
        skills: [],
        actions: [],
        pluginConfigCatalog: [],
        templates: [],
      })
      this.workspaceTabs.resetOnLogoutState()
    })
  }
}
