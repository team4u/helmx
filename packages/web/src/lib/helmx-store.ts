/**
 * Domain-sliced external store facade for `@helmx/web`: coordinates auth,
 * preferences, catalog, live/plugin indexes, bounded conversation cache
 * retention, navigation state, request actions, and atomic batched dispatch
 * across focused controllers in `./store/`.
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
  UsePluginsResult,
} from '@helmx/protocol/browser'
import { resolveLocalizedText } from '@helmx/protocol/browser'
import { createWebTranslator, type WebMessageKey } from '../i18n/catalog.js'
import { resetStandbyDrafts } from '../conversation/standby-model.js'
import { resetRecoverableDrafts } from '../conversation/composer-send/recoverable-draft.js'
import type { WorkspaceConversationNode } from '../conversation/workspace-file-url.js'
import { ESC_ABORT_WINDOW_MS } from '../shell/shortcuts-model.js'
import type { WorkspaceTabsControllerState } from '../shell/workspace-tabs-model.js'
import { setStoredToken, type ModelCatalogDefaults, type ModelDescriptor } from './api.js'
import type { RightStageState } from './right-stage-model.js'
import { clearPendingEntries, emptyLiveState, type LiveState, type SseCursor } from './live-state.js'
import { resetPluginClientCache } from './plugin-client.js'
import { StoreRequestManager } from './request-manager.js'
import { getSessionDocState, resetSessionDocSubscriptions, retrySessionDoc, subscribeSessionDoc } from './session-docs.js'
import {
  isInlineRightStageViewport,
  type ActiveModal,
  type FocusedPanel,
  type GroupedUiSpecs,
  type HelmxStoreValue,
  type LocalePreference,
  type ResolvedTarget,
  type SearchFocusAnchor,
  type SpaceMemoryKey,
  type ThemeMode,
  type ThemePreference,
  type ToastNotice,
} from './types.js'
import { parseLocationHash, type WorkspaceLocationState } from './url-hash-model.js'
import {
  loadWorkspaceScene,
  resolveBootSceneFromUrl,
} from './workspace-scene-model.js'
import { StoreAuthController } from './store/auth-controller.js'
import { StoreCacheRetentionController } from './store/cache-retention.js'
import { StoreCatalogController } from './store/catalog-controller.js'
import { emptyPlan, hasNotifyChanges, mergeNotifyPlan } from './store/helpers.js'
import { StoreLiveController } from './store/live-index.js'
import { createStoreNavActions, type StoreNavActions } from './store/nav-actions.js'
import { StoreNavStateController } from './store/nav-state-controller.js'
import { StoreNoticeController } from './store/notice-timers.js'
import { StorePrefsController } from './store/prefs-controller.js'
import { createStoreRequestActions, type StoreRequestActions } from './store/requests-actions.js'
import { StoreSubscriptionBus } from './store/subscriptions.js'
import { StoreWorkspaceTabsController } from './store/workspace-tabs-controller.js'
import type {
  AuthSlice,
  CatalogSlice,
  ConversationBackgroundSlice,
  HelmxStoreActions,
  LocationTargetsSlice,
  NavSlice,
  NotifyPlan,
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

export class HelmxExternalStore {
  readonly uiState: UiStateStore
  readonly requests = new StoreRequestManager()
  private readonly bus: StoreSubscriptionBus
  private readonly notices: StoreNoticeController
  private readonly prefs: StorePrefsController
  private readonly auth: StoreAuthController
  private readonly catalog: StoreCatalogController
  private readonly live: StoreLiveController
  private readonly nav: StoreNavStateController
  private readonly cache: StoreCacheRetentionController
  private readonly workspaceTabs: StoreWorkspaceTabsController
  private disposed = false

  sseCursor: SseCursor | null = null
  lastSyncedLocation: WorkspaceLocationState
  pendingHistoryMode: 'push' | 'replace' | null = null
  /**
   * Display order of the sidebar working set (root conversation ids), published by
   * `SidebarConversationList` for the Alt+ArrowUp / ArrowDown prev/next conversation
   * shortcuts. Deliberately non-reactive: it is only read at keydown time.
   */
  private sidebarWorkingSetIds: readonly number[] = []

  private fullSnapshotCache: HelmxStoreValue | null = null
  private batchDepth = 0
  private batchPlan: NotifyPlan | null = null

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
    const needsHomeLanding = options?.needsHomeLanding ?? false
    const bootScene = loadWorkspaceScene(this.uiState)
    const bootResolution = needsHomeLanding
      ? undefined
      : resolveBootSceneFromUrl(bootLocation, bootScene, {
          inlineDesktop: isInlineRightStageViewport(),
        })

    this.bus = new StoreSubscriptionBus({
      onConversationDetailIdle: (id) => this.cache.scheduleIdleConversationPrune(id),
      onConversationArtifactsIdle: (id) => this.cache.scheduleIdleConversationPrune(id),
    })
    this.requests.onDetailLoadCleared = (id) => {
      if (!this.disposed) this.updateLive((state) => clearPendingEntries(state, id))
    }

    this.notices = new StoreNoticeController({
      infoNoticeDurationMs: options?.infoNoticeDurationMs ?? INFO_NOTICE_DURATION_MS,
      onEmit: this.emit,
    })
    this.prefs = new StorePrefsController({
      onEmit: this.emit,
      onLocaleChanged: (plan) => this.live.recomputeBackground(plan, { panelsOrConversations: false, locale: true }),
      pushNotice: this.pushNotice,
      tt: (key, params) => this.tt(key, params),
    })
    this.auth = new StoreAuthController({
      onEmit: this.emit,
      tt: (key, params) => this.tt(key, params),
    })
    this.catalog = new StoreCatalogController({
      onEmit: this.emit,
    })
    this.live = new StoreLiveController({
      onEmit: this.emit,
      getLocale: () => this.prefs.getLocale(),
    })
    this.nav = new StoreNavStateController({
      bootLocation,
      needsHomeLanding,
      ...(bootResolution !== undefined
        ? {
            initialRightStage: bootResolution.rightStage,
            initialRightCollapsed: bootResolution.rightCollapsed,
            initialRightMaximized: bootResolution.rightMaximized,
          }
        : {}),
      onEmit: this.emit,
      onNavCommitted: (info) => this.cache.onNavCommitted(info),
    })
    this.cache = new StoreCacheRetentionController({
      live: this.live,
      bus: this.bus,
      requests: this.requests,
      getNavSlice: () => this.nav.getNavSlice(),
      isDisposed: () => this.disposed,
      onEmit: this.emit,
    })
    this.lastSyncedLocation = this.nav.getLocationState()

    this.requestActions = createStoreRequestActions({
      requests: this.requests,
      getLiveState: this.getLiveState,
      getConversationSummary: this.getConversationSummary,
      getConversationArtifactsMap: this.getConversationArtifactsMap,
      getLoadErrorsMap: this.getLoadErrorsMap,
      translate: this.translate,
      tt: (key, params) => this.tt(key, params),
      emit: this.emit,
      patchCatalog: (patch, plan, deferEmit) => this.patchCatalog(patch, plan, deferEmit),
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
      getAuthenticated: this.getAuthenticated,
      getKernelBootId: () => this.auth.getAuthSlice().kernelBootId,
      getHomeLandingPending: this.getHomeLandingPending,
      getPrimaryTarget: this.getPrimaryTarget,
      getNavSlice: this.getNavSlice,
      patchNav: (patch, plan, deferEmit) => this.patchNav(patch, plan, deferEmit),
      getConversations: this.getConversations,
      getConversationBackgroundSlice: this.getConversationBackgroundSlice,
      getPlugins: this.getPlugins,
      getGroupedUi: this.getGroupedUi,
      getProfilesSlice: this.getProfilesSlice,
      getLocale: this.getLocale,
      openTarget: (target, opts) => this.navActions.openTarget(target, opts),
      runInBatch: this.runInBatch,
      emit: this.emit,
    })

    this.navActions = createStoreNavActions(
      {
        requests: this.requests,
        setLastSyncedLocation: (value) => { this.lastSyncedLocation = value },
        setPendingHistoryMode: (value) => { this.pendingHistoryMode = value },
        preparePrimaryTabOpen: (opts) => this.workspaceTabs.preparePrimaryTabOpen(opts),
        pinWorkspaceTab: (key) => this.workspaceTabs.pinTab(key),
        getTabRightStage: this.workspaceTabs.getTabRightStage,
        setTabRightStage: this.workspaceTabs.setTabRightStage,
        clearTabRightStage: this.workspaceTabs.clearTabRightStage,
        pruneConversationFromTabRightMemory: this.workspaceTabs.pruneConversationFromTabRightMemory,
        getSpaceMemory: this.workspaceTabs.getSpaceMemory,
        rememberSpaceMemory: this.workspaceTabs.rememberSpaceTarget,
        deleteSpaceMemory: this.workspaceTabs.deleteSpaceMemory,
        resetSpaceMemory: this.workspaceTabs.resetSpaceMemory,
        resolveHomeLandingCandidate: this.workspaceTabs.resolveHomeLandingCandidate,
        getNavSlice: this.getNavSlice,
        getLocationState: this.getLocationState,
        getLiveState: this.getLiveState,
        getCatalogSlice: this.getCatalogSlice,
        getGroupedUi: this.getGroupedUi,
        getConversationSummary: this.getConversationSummary,
        getLoadErrorsMap: this.getLoadErrorsMap,
        getNotices: this.getNotices,
        translate: this.translate,
        tt: (key, params) => this.tt(key, params),
        emit: this.emit,
        patchNav: (patch, plan, deferEmit) => this.patchNav(patch, plan, deferEmit),
        setNotices: this.setNotices,
        pushNotice: this.pushNotice,
        loadEarlierEntries: this.requestActions.loadEarlierEntries,
      },
      { escAbortWindowMs: options?.escAbortWindowMs ?? ESC_ABORT_WINDOW_MS },
    )

    if (!needsHomeLanding) {
      this.navActions.rememberSpaceTarget(bootLocation.primaryTarget)
    }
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
      checkAuth: this.checkAuth,
      onAuthenticated: this.onAuthenticated,
      logout: this.logout,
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
      getSessionDocState,
      getPluginSessionDoc: this.requestActions.getPluginSessionDoc,
      retrySessionDoc,
      openTarget: this.navActions.openTarget,
      closeTarget: this.workspaceTabs.closeTarget,
      activateWorkspaceTab: this.workspaceTabs.activateTab,
      pinWorkspaceTab: this.workspaceTabs.pinTab,
      closeWorkspaceTab: this.workspaceTabs.closeTab,
      closeOtherWorkspaceTabs: this.workspaceTabs.closeOtherTabs,
      closeWorkspaceTabsToRight: this.workspaceTabs.closeTabsToRight,
      closeAllWorkspaceTabs: this.workspaceTabs.closeAllTabs,
      reopenLastClosedWorkspaceTab: this.workspaceTabs.reopenLastClosedTab,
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
      closeRightTab: this.navActions.closeRightTab,
      closeOtherRightTabs: this.navActions.closeOtherRightTabs,
      closeRightTabsToRight: this.navActions.closeRightTabsToRight,
      promoteRightTargetToPrimary: this.navActions.promoteRightTargetToPrimary,
      openFilePreview: this.navActions.openFilePreview,
      openArtifactPreview: this.navActions.openArtifactPreview,
      closeRightStage: this.navActions.closeRightStage,
      setRightMaximized: this.navActions.setRightMaximized,
      toggleRightMaximized: this.navActions.toggleRightMaximized,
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

  bindLogout(fn: () => void): () => void {
    return this.auth.bindLogout(fn)
  }

  dispose(): void {
    this.disposed = true
    this.workspaceTabs.dispose()
    this.cache.dispose()
    this.auth.cancelInFlightAuthCheck()
    this.navActions.clearEscTimer()
    this.notices.clearAllTimers()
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

  registerWorkspaceTabCloseGuard = (
    key: string,
    handler: ScreenBeforeTabCloseHandler | null,
  ): void => {
    this.workspaceTabs.registerTabCloseGuard(key, handler)
  }

  translate = (text: LocalizedText): string => resolveLocalizedText(text, this.prefs.getLocale())

  private tt(key: WebMessageKey, params?: Record<string, string | number>): string {
    return createWebTranslator(this.prefs.getLocale())(key, params as never)
  }

  // ---- Subscriptions --------------------------------------------------------

  subscribeDomain = (key: StoreDomainKey, listener: StoreListener): (() => void) =>
    this.bus.subscribeDomain(key, listener)

  subscribeAll = (listener: StoreListener): (() => void) => this.bus.subscribeDomain('all', listener)

  subscribeConversationLive = (conversationId: number, listener: StoreListener): (() => void) =>
    this.bus.subscribeConversationLive(conversationId, listener)

  subscribeConversationDetail = (conversationId: number, listener: StoreListener): (() => void) =>
    this.bus.subscribeConversationDetail(conversationId, listener)

  subscribeConversationSummary = (conversationId: number, listener: StoreListener): (() => void) =>
    this.bus.subscribeConversationSummary(conversationId, listener)

  subscribeConversationArtifacts = (conversationId: number, listener: StoreListener): (() => void) =>
    this.bus.subscribeConversationArtifacts(conversationId, listener)

  subscribeConversationPendingAsks = (conversationId: number, listener: StoreListener): (() => void) =>
    this.bus.subscribeConversationPendingAsks(conversationId, listener)

  subscribeHighlightForConversation = (conversationId: number, listener: StoreListener): (() => void) =>
    this.bus.subscribeHighlightForConversation(conversationId, listener)

  subscribeLoadError = (key: string, listener: StoreListener): (() => void) =>
    this.bus.subscribeLoadError(key, listener)

  subscribePluginDoc = (docKey: string, listener: StoreListener): (() => void) =>
    this.bus.subscribePluginDoc(docKey, listener)

  subscribePlugin = (pluginId: string, listener: StoreListener): (() => void) =>
    this.bus.subscribePlugin(pluginId, listener)

  // ---- Cached Snapshot Getters ----------------------------------------------

  getAuthSlice = (): AuthSlice => this.auth.getAuthSlice()
  getAuthenticated = (): boolean => this.auth.getAuthenticated()
  getSseConnected = (): boolean => this.auth.getSseConnected()
  getPrefsSlice = (): PrefsSlice => this.prefs.getPrefsSlice()
  getTheme = (): ThemeMode => this.prefs.getTheme()
  getLocale = (): HelmxLocale => this.prefs.getLocale()
  getCatalogSlice = (): CatalogSlice => this.catalog.getCatalogSlice()
  getProfilesSlice = (): ProfilesSlice => this.catalog.getProfilesSlice()
  getModels = (): ModelDescriptor[] => this.catalog.getModels()
  getModelDefaults = (): ModelCatalogDefaults => this.catalog.getModelDefaults()
  getHostModelsSlice = (): HostModelsSlice | undefined => this.catalog.getHostModelsSlice()
  getHostNodesSlice = (): HostNodesSlice | undefined => this.live.getHostNodesSlice()
  getHostProfilesSlice = (): HostProfilesSlice | undefined => this.catalog.getHostProfilesSlice()
  getProviders = (): ProviderConfig[] => this.catalog.getProviders()
  getCredentials = (): CredentialSummary[] => this.catalog.getCredentials()
  getSkills = (): SkillSummary[] => this.catalog.getSkills()
  getActionsList = (): ActionManifest[] => this.catalog.getActionsList()
  getPluginConfigCatalog = (): PluginConfigCatalogEntry[] => this.catalog.getPluginConfigCatalog()
  getTemplates = (): PromptTemplate[] => this.catalog.getTemplates()
  getLiveState = (): LiveState => this.live.getLiveState()
  getConversations = (): ConversationSummary[] => this.live.getConversations()
  getConversationDetailsMap = (): Record<number, ConversationDetail> => this.live.getConversationDetailsMap()
  getConversationLivesMap = (): Record<number, ConversationLive> => this.live.getConversationLivesMap()
  getConversationArtifactsMap = (): Record<number, ArtifactMetadata[]> => this.cache.getConversationArtifactsMap()
  getPendingAsks = (): AskSpec[] => this.live.getPendingAsks()
  getPlugins = (): PluginSummary[] => this.live.getPlugins()
  getPluginSummary = (pluginId: string): PluginSummary | undefined => this.live.getPluginSummary(pluginId)
  getGroupedUi = (): GroupedUiSpecs => this.live.getGroupedUi()
  getPluginsUiSlice = (): PluginsUiSlice => this.live.getPluginsUiSlice()
  getPluginsSnapshot = (): UsePluginsResult => this.live.getPluginsSnapshot()
  getPluginDocsMap = (): Record<string, unknown> => this.live.getPluginDocsMap()
  getNodes = (): NodeInfo[] => this.live.getNodes()
  getLoadErrorsMap = (): Record<string, string> => this.cache.getLoadErrorsMap()
  getNavSlice = (): NavSlice => this.nav.getNavSlice()
  getWorkspaceTabs = (): WorkspaceTabsControllerState => this.workspaceTabs.getState()
  getSpaceMemory = (): Readonly<Partial<Record<SpaceMemoryKey, ResolvedTarget>>> =>
    this.workspaceTabs.getSpaceMemory()
  pruneDeletedConversation = (conversationId: number): void => {
    this.workspaceTabs.pruneDeletedConversation(conversationId)
  }
  getLocationTargetsSlice = (): LocationTargetsSlice => this.nav.getLocationTargetsSlice()
  getPrimaryTarget = (): ResolvedTarget => this.nav.getPrimaryTarget()
  setSidebarWorkingSet = (ids: readonly number[]): void => {
    this.sidebarWorkingSetIds = ids
  }
  getSidebarWorkingSet = (): readonly number[] => this.sidebarWorkingSetIds
  getRightStage = (): RightStageState => this.nav.getRightStage()
  getRightTarget = (): ResolvedTarget | null => this.nav.getRightTarget()
  getRightOpen = (): boolean => this.nav.getRightOpen()
  getRightMaximized = (): boolean => this.nav.getRightMaximized()
  getFocusedPanel = (): FocusedPanel => this.nav.getFocusedPanel()
  getSidebarCollapsed = (): boolean => this.nav.getSidebarCollapsed()
  getPendingEscAbort = (): number | null => this.nav.getPendingEscAbort()
  getWorkbenchSlice = (): WorkbenchSlice => this.nav.getWorkbenchSlice()
  getActiveModal = (): ActiveModal => this.nav.getActiveModal()
  getLocationState = (): WorkspaceLocationState => this.nav.getLocationState()
  getConversationBackgroundSlice = (): ConversationBackgroundSlice => this.live.getConversationBackgroundSlice()
  getHighlightedEntry = (): { conversationId: number; entryId: string } | null => this.nav.getHighlightedEntry()
  getSearchFocusAnchor = (): SearchFocusAnchor | null => this.nav.getSearchFocusAnchor()
  getHomeLandingPending = (): boolean => this.nav.getHomeLandingPending()
  getNotices = (): ToastNotice[] => this.notices.getNotices()

  getConversationLive = (id: number): ConversationLive | undefined => this.live.getConversationLive(id)
  getConversationDetail = (id: number): ConversationDetail | undefined => this.live.getConversationDetail(id)
  getConversationSummary = (id: number): ConversationSummary | undefined => this.live.getConversationSummary(id)
  getConversationTreeWorkspaces = (id: number): ReadonlyArray<WorkspaceConversationNode> =>
    this.live.getConversationTreeWorkspaces(id)
  getConversationArtifacts = (id: number): ArtifactMetadata[] | undefined => this.cache.getConversationArtifacts(id)
  getConversationPendingAsks = (id: number): AskSpec[] => this.live.getConversationPendingAsks(id)
  getHighlightedEntryForConversation = (id: number): { conversationId: number; entryId: string } | null =>
    this.nav.getHighlightedEntryForConversation(id)
  getLoadError = (key: string): string | undefined => this.cache.getLoadError(key)
  hasPluginDoc = (docKey: string): boolean => this.live.hasPluginDoc(docKey)
  getPluginDoc = (docKey: string): unknown => this.live.getPluginDoc(docKey)

  getSnapshot = (): HelmxStoreValue => {
    if (this.fullSnapshotCache !== null) return this.fullSnapshotCache
    const catalog = this.catalog.getCatalogSlice()
    const next: HelmxStoreValue = {
      ...this.live.getLiveSnapshotFields(),
      ...this.auth.getAuthSlice(),
      ...this.prefs.getPrefsSlice(),
      profiles: catalog.profiles,
      profilesLoaded: catalog.profilesLoaded,
      assetsLoaded: catalog.assetsLoaded,
      models: catalog.models,
      providers: catalog.providers,
      credentials: catalog.credentials,
      skills: catalog.skills,
      actions: catalog.actions,
      pluginConfigCatalog: catalog.pluginConfigCatalog,
      templates: catalog.templates,
      conversationArtifacts: this.cache.getConversationArtifactsMap(),
      loadErrors: this.cache.getLoadErrorsMap(),
      workspaceTabs: this.workspaceTabs.getState(),
      ...this.nav.getNavSlice(),
      notices: this.notices.getNotices(),
      ...this.actions,
    }
    this.fullSnapshotCache = next
    return next
  }

  // ---- Atomic Commit / Notification Engine ----------------------------------

  private emit = (plan: NotifyPlan): void => {
    if (!hasNotifyChanges(plan)) return
    this.fullSnapshotCache = null
    this.navActions.reconcileEscAbort(plan)
    if (this.batchDepth > 0 && this.batchPlan !== null) {
      mergeNotifyPlan(this.batchPlan, plan)
      return
    }
    this.flushPlan(plan)
  }

  private flushPlan(plan: NotifyPlan): void {
    let safety = 0
    while (safety < 4) {
      safety += 1
      const fallbackTarget = this.workspaceTabs.reconcileFromPlan(plan)
      this.fullSnapshotCache = null
      if (fallbackTarget === null) break
      this.batchDepth += 1
      this.batchPlan = plan
      try {
        this.navActions.openTarget(fallbackTarget, { history: 'replace', focus: false })
      } finally {
        this.batchDepth -= 1
        this.batchPlan = null
      }
    }
    this.bus.dispatch(plan)
  }

  /** Coalesce all synchronous store mutations within `fn` into a single deduplicated listener flush. */
  runInBatch = <T>(fn: () => T): T => {
    this.batchDepth += 1
    if (this.batchPlan === null) {
      this.batchPlan = emptyPlan()
    }
    try {
      return fn()
    } finally {
      this.batchDepth -= 1
      if (this.batchDepth === 0 && this.batchPlan !== null) {
        const accumulated = this.batchPlan
        this.batchPlan = null
        if (hasNotifyChanges(accumulated)) {
          this.flushPlan(accumulated)
        }
      }
    }
  }

  // ---- Internal Mutators (also form the hydration surface for test/helpers/store.ts) ----

  private patchAuth(patch: Partial<AuthSlice>, plan = emptyPlan(), deferEmit = false): void {
    this.auth.patchAuth(patch, plan, deferEmit)
  }

  setSseConnected = (update: StoreUpdater<boolean>): void => {
    this.auth.setSseConnected(update)
  }

  setConnectionError = (update: StoreUpdater<string | null>): void => {
    this.auth.setConnectionError(update)
  }

  setKernelBootId = (update: StoreUpdater<string | null>): void => {
    this.auth.setKernelBootId(update)
  }

  private patchPrefs(patch: Partial<PrefsSlice>, plan = emptyPlan()): void {
    this.prefs.patchPrefs(patch, plan)
  }

  handleSystemThemeChange = (matchesDark: boolean): void => {
    this.prefs.handleSystemThemeChange(matchesDark)
  }

  handleBrowserLanguageChange = (): void => {
    this.prefs.handleBrowserLanguageChange()
  }

  private patchCatalog(patch: Partial<CatalogSlice>, plan = emptyPlan(), deferEmit = false): void {
    this.catalog.patchCatalog(patch, plan, deferEmit)
  }

  updateLive = (update: (state: LiveState) => LiveState, plan = emptyPlan(), deferEmit = false): void => {
    const prevDetails = this.live.getConversationDetailsMap()
    this.live.updateLive(update, plan, true)
    this.cache.onLiveDetailsChanged(prevDetails, this.live.getConversationDetailsMap(), plan)
    if (!deferEmit) this.emit(plan)
  }

  setConversationArtifacts = (
    update: StoreUpdater<Record<number, ArtifactMetadata[]>>,
    plan = emptyPlan(),
    deferEmit = false,
  ): void => {
    this.cache.setConversationArtifacts(update, plan, deferEmit)
  }

  setLoadErrors = (
    update: StoreUpdater<Record<string, string>>,
    plan = emptyPlan(),
    deferEmit = false,
  ): void => {
    this.cache.setLoadErrors(update, plan, deferEmit)
  }

  reportLoad = (key: string, error?: unknown): void => {
    this.cache.reportLoad(key, error)
  }

  setNotices = (
    update: StoreUpdater<ToastNotice[]>,
    plan = emptyPlan(),
    deferEmit = false,
  ): void => {
    this.notices.setNotices(update, plan, deferEmit)
  }

  settleHomeLanding = (): void => {
    if (this.nav.isHomeLandingSettled()) return
    this.runInBatch(() => {
      this.nav.markHomeLandingSettled()
      this.navActions.performHomeLanding(this.nav.bootInitialLocation)
    })
  }

  private patchNav(patch: Partial<NavSlice>, plan = emptyPlan(), deferEmit = false): void {
    this.nav.patchNav(patch, plan, deferEmit)
  }

  // ---- Preferences Actions --------------------------------------------------

  setThemePreference = (pref: ThemePreference): void => {
    this.prefs.setThemePreference(pref)
  }

  setTheme = (next: ThemeMode): void => {
    this.prefs.setTheme(next)
  }

  toggleTheme = (): void => {
    this.prefs.toggleTheme()
  }

  setLocalePreference = (next: LocalePreference): void => {
    this.prefs.setLocalePreference(next)
  }

  setLocale = (next: HelmxLocale): void => {
    this.prefs.setLocale(next)
  }

  setQuietNotify = (on: boolean): Promise<void> => this.prefs.setQuietNotify(on)

  // ---- Notices & Auth & Logout ----------------------------------------------

  dismissNotice = (id: string): void => {
    this.notices.dismissNotice(id)
  }

  pauseNoticeTimer = (id: string): void => {
    this.notices.pauseNoticeTimer(id)
  }

  resumeNoticeTimer = (id: string): void => {
    this.notices.resumeNoticeTimer(id)
  }

  pushNotice = (notice: Omit<ToastNotice, 'id' | 'createdAt'>): void => {
    this.notices.pushNotice(notice)
  }

  checkAuth = (): Promise<void> => this.auth.checkAuth()

  onAuthenticated = (token: string): Promise<void> => this.auth.onAuthenticated(token)

  logout = (): void => {
    this.auth.logout(() => {
      this.prepareLogoutHistoryReset()
      this.finishLogoutStateReset()
    })
  }

  /** Resets non-URL timers and caches before the provider resets window.history. */
  prepareLogoutHistoryReset(): void {
    this.auth.cancelInFlightAuthCheck()
    this.navActions.clearEscTimer()
    this.notices.clearAllTimers()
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
    this.auth.cancelInFlightAuthCheck()
    const plan = emptyPlan()
    this.patchAuth({ authenticated: false, sseConnected: false, connectionError: null }, plan, true)
    this.nav.resetOnLogout(plan, true)
    this.updateLive(emptyLiveState, plan, true)
    this.cache.clearWindowTracking()
    this.setConversationArtifacts({}, plan, true)
    this.setLoadErrors({}, plan, true)
    this.notices.clearEscAbortNotice(plan, true)
    this.catalog.resetOnLogout(plan, true)
    this.workspaceTabs.resetOnLogoutState(plan, true)
    this.emit(plan)
  }
}
