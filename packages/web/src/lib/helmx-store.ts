/**
 * Thin Zustand-backed external store facade for `@helmx/web`:
 * keeps atomic `runInBatch()` SSE batch commits, `UiStateStore` (`conv:<id>` GC),
 * `StoreCacheRetentionController`, and `NoticeTimerEntry` pause/resume.
 */
import { UiStateStore, type ScreenBeforeTabCloseHandler, type ScreenTabMetaUpdate } from '@helmx/ui'
import type {
  PublicArtifactMetadata,
  AskSpec,
  ConversationDetail,
  ConversationLive,
  ConversationSummary,
  HelmxLocale,
  HostModelsSlice,
  HostNodesSlice,
  HostProfilesSlice,
  LocalizedText,
  PluginSummary,
  SidebarViewsPreference,
  UiPreferences,
  UsePluginsResult,
} from '@helmx/protocol/browser'
import { cloneUiPreferences, createDefaultUiPreferences, resolveLocalizedText } from '@helmx/protocol/browser'
import { clearPendingComposerInserts } from '../conversation/composer-insert-bridge.js'
import { resetRecoverableDrafts } from '../conversation/composer-send/recoverable-draft.js'
import { resetStandbyDrafts } from '../conversation/standby-model.js'
import { createWebTranslator, type WebMessageKey } from '../i18n/catalog.js'
import { loadCachedUiPreferences, saveCachedUiPreferences } from '../shell/rail-views-preference.js'
import { ESC_ABORT_WINDOW_MS } from '../shell/shortcuts-model.js'
import type { WorkspaceTabsControllerState } from '../shell/workspace-tabs-model.js'
import { authApi, coreRpc, setStoredToken } from './api.js'
import { requestBrowserNotificationPermission } from './browser-notification.js'
import { errorText } from './error-text.js'
import { clearPendingEntries, emptyLiveState, type LiveState, type SseCursor } from './live-state.js'
import { resetPluginClientCache } from './plugin-client.js'
import { StoreRequestManager } from './request-manager.js'
import { DEFAULT_WORKBENCH_TAB, EMPTY_RIGHT_STAGE, type RightStageState } from './right-stage-model.js'
import { getSessionDocState, resetSessionDocSubscriptions, retainSessionDoc, retrySessionDoc, subscribeSessionDoc } from './session-docs.js'
import { StoreCacheRetentionController, type WindowStageKind } from './store/cache-retention.js'
import { createStoreNavActions, type StoreNavActions } from './store/nav-actions.js'
import { createStoreRequestActions, type StoreRequestActions } from './store/requests-actions.js'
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
  StoreListener,
  StoreUpdater,
  WorkbenchParamsState,
  WorkbenchSlice,
} from './store/types.js'
import { StoreWorkspaceTabsController } from './store/workspace-tabs-controller.js'
import {
  applyUpdater,
  collectSecondaryNavConversationIds,
  createHelmxZustandStore,
  deriveNextAuthPatch,
  deriveNextCatalogPatch,
  deriveNextLivePatch,
  deriveNextNavPatch,
  deriveNextPrefsPatch,
  EMPTY_PENDING_ASKS,
  ESC_ABORT_NOTICE_ID,
  type HelmxZustandState,
  type HelmxZustandStore,
} from './store/zustand-state.js'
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
  type SseConnectionPhase,
  type ThemeMode,
  type ThemePreference,
  type ToastNotice,
} from './types.js'
import { parseLocationHash, type WorkspaceLocationState } from './url-hash-model.js'
import { loadWorkspaceScene, resolveBootSceneFromUrl } from './workspace-scene-model.js'

export type {
  AuthSlice, CatalogSlice, ConversationBackgroundSlice, HelmxStoreActions, HelmxZustandState, HelmxZustandStore,
  LocationTargetsSlice, NavSlice, PluginsUiSlice, PrefsSlice, ProfilesSlice, StoreBootLocation, StoreListener,
  StoreUpdater, WorkbenchParamsState, WorkbenchSlice,
}

const INFO_NOTICE_DURATION_MS = 6000
const NOTICE_RESUME_GRACE_MS = 800
const MISSING_PLUGIN_DOC = Symbol('missing-plugin-doc')

interface NoticeTimerEntry {
  timer: ReturnType<typeof setTimeout> | null
  remainingMs: number
  startedAt: number | null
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
  private sseWakeupCallback: ((opts?: { force?: boolean }) => void) | null = null
  private disposed = false

  sseCursor: SseCursor | null = null
  lastSyncedLocation: WorkspaceLocationState
  pendingHistoryMode: 'push' | 'replace' | null = null
  private sidebarWorkingSetIds: readonly number[] = []
  private snapshotSourceState: HelmxZustandState | null = null
  private snapshotCache: HelmxStoreValue | null = null
  private batchDepth = 0
  private batchStartState: HelmxZustandState | null = null
  private pendingBatchState: HelmxZustandState | null = null

  readonly requestActions: StoreRequestActions
  readonly navActions: StoreNavActions
  readonly actions: HelmxStoreActions

  constructor(
    bootLocation: WorkspaceLocationState,
    options?: { needsHomeLanding?: boolean; escAbortWindowMs?: number; infoNoticeDurationMs?: number; uiState?: UiStateStore },
  ) {
    this.uiState = options?.uiState ?? new UiStateStore()
    this.bootInitialLocation = bootLocation
    this.bootNeedsHomeLanding = options?.needsHomeLanding ?? false
    this.infoNoticeDurationMs = options?.infoNoticeDurationMs ?? INFO_NOTICE_DURATION_MS

    const bootScene = loadWorkspaceScene(this.uiState)
    const initialUiPreferences = loadCachedUiPreferences(this.uiState)
    this.serverUiPreferences = cloneUiPreferences(initialUiPreferences)
    const bootResolution = this.bootNeedsHomeLanding ? undefined : resolveBootSceneFromUrl(bootLocation, bootScene, { inlineDesktop: isInlineRightStageViewport() })

    this.zustand = createHelmxZustandStore({
      bootLocation,
      needsHomeLanding: this.bootNeedsHomeLanding,
      initialUiPreferences,
      ...(bootResolution ? { initialRightStage: bootResolution.rightStage, initialRightCollapsed: bootResolution.rightCollapsed, initialRightMaximized: bootResolution.rightMaximized, initialRightLocked: bootResolution.rightLocked } : {}),
    })
    this.lastSyncedLocation = this.zustand.getState().locationState
    this.requests.onDetailLoadCleared = (id) => { if (!this.disposed) this.updateLive((s) => clearPendingEntries(s, id)) }

    this.cache = new StoreCacheRetentionController(this)
    this.requestActions = createStoreRequestActions(this)
    this.workspaceTabs = new StoreWorkspaceTabsController(this, bootScene, bootResolution)
    const initialRemembered = this.workspaceTabs.collectRememberedRightConversationIds()
    if (initialRemembered.length > 0) this.zustand.setState({ rememberedRightConversationIds: initialRemembered })

    const { navActions, publicNavActions } = createStoreNavActions(this, this.workspaceTabs, { escAbortWindowMs: options?.escAbortWindowMs ?? ESC_ABORT_WINDOW_MS })
    this.navActions = navActions
    if (bootLocation.primaryTarget.kind === 'conversation') this.cache.touchDetailAccessOrder(bootLocation.primaryTarget.conversationId)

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
      ...this.requestActions,
      subscribeSessionDoc,
      retainSessionDoc,
      getSessionDocState,
      retrySessionDoc,
      ...this.workspaceTabs.publicActions,
      ...publicNavActions,
      setSidebarWorkingSet: this.setSidebarWorkingSet,
      dismissNotice: this.dismissNotice,
      pauseNoticeTimer: this.pauseNoticeTimer,
      resumeNoticeTimer: this.resumeNoticeTimer,
      pushNotice: this.pushNotice,
      reconnectLive: this.reconnectLive,
    }
  }

  /** @internal */ isDisposed = (): boolean => this.disposed
  /** @internal */ hasDetailListeners = (id: number): boolean => (this.detailListenerCounts.get(id) ?? 0) > 0
  /** @internal */ hasArtifactListeners = (id: number): boolean => (this.artifactListenerCounts.get(id) ?? 0) > 0
  /** @internal */ getStateInternal = (): HelmxZustandState => this.pendingBatchState ?? this.zustand.getState()
  /** @internal */ getState = (): HelmxZustandState => this.getStateInternal()
  /** @internal */ ttInternal = (key: WebMessageKey, params?: Record<string, string | number>): string => createWebTranslator(this.getLocale())(key, params as never)

  /** @internal */
  commitInternal = (patch: Partial<HelmxZustandState> | null): void => {
    if (!patch) return
    if (this.batchDepth > 0) { this.pendingBatchState = { ...this.getStateInternal(), ...patch }; return }
    this.runInBatch(() => { this.pendingBatchState = { ...this.getStateInternal(), ...patch } })
  }
  /** @internal */ commit = (patch: Partial<HelmxZustandState> | null): void => this.commitInternal(patch)

  private flushBatch(): void {
    const start = this.batchStartState
    if (!start || !this.pendingBatchState || this.pendingBatchState === start) {
      this.batchStartState = this.pendingBatchState = null
      return
    }
    let finalState = this.pendingBatchState
    this.batchDepth = 1
    try {
      this.navActions.reconcileEscAbort()
      this.workspaceTabs.reconcileFromStates(start, this.pendingBatchState)
      const prevDrafts = this.getStateInternal().rememberedRightDrafts
      const nextDrafts = this.workspaceTabs.collectRememberedRightDrafts()
      if (prevDrafts.length !== nextDrafts.length || prevDrafts.some((frame, i) => frame !== nextDrafts[i])) {
        this.commitInternal({ rememberedRightDrafts: nextDrafts })
      }
      const prevIds = this.getStateInternal().rememberedRightConversationIds
      const nextIds = this.workspaceTabs.collectRememberedRightConversationIds()
      if (prevIds.length !== nextIds.length || prevIds.some((id, i) => id !== nextIds[i])) {
        this.commitInternal({ rememberedRightConversationIds: nextIds })
      }
      finalState = this.pendingBatchState
    } finally {
      this.batchDepth = 0
      this.batchStartState = this.pendingBatchState = null
    }
    if (finalState !== start) this.zustand.setState(finalState, true)
  }

  runInBatch = <T>(fn: () => T): T => {
    if (this.batchDepth === 0) this.pendingBatchState = this.batchStartState = this.zustand.getState()
    this.batchDepth += 1
    try { return fn() } finally {
      this.batchDepth -= 1
      if (this.batchDepth === 0) this.flushBatch()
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

  attachWindowStage(token: symbol, kind: WindowStageKind = 'primary'): void { this.cache.attachWindowStage(token, kind) }
  detachWindowStage(token: symbol): void { this.cache.detachWindowStage(token) }
  syncRetainedConversationWindows(token: symbol, ids: readonly number[]): void { this.cache.syncRetainedConversationWindows(token, ids) }
  setWorkspaceTabDynamicMeta = (key: string, meta: ScreenTabMetaUpdate | null): void => this.workspaceTabs.setTabDynamicMeta(key, meta)
  registerWorkspaceTabCloseGuard = (key: string, handler: ScreenBeforeTabCloseHandler | null): void => this.workspaceTabs.registerTabCloseGuard(key, handler)
  registerRightStageTabCloseGuard = (frameKey: string, handler: ScreenBeforeTabCloseHandler | null): void => this.workspaceTabs.registerRightStageTabCloseGuard(frameKey, handler)
  pinDirtyRightStagePreview = (frameKey: string): void => this.workspaceTabs.pinDirtyRightStagePreview(frameKey)
  translate = (text: LocalizedText): string => resolveLocalizedText(text, this.getLocale())

  private retainRefCounted(counts: Map<number, number>, id: number): () => void {
    counts.set(id, (counts.get(id) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (counts.get(id) ?? 1) - 1
      if (next <= 0) { counts.delete(id); this.cache.scheduleIdleConversationPrune(id) }
      else counts.set(id, next)
    }
  }

  retainConversationDetail = (id: number): (() => void) => this.retainRefCounted(this.detailListenerCounts, id)
  retainConversationArtifacts = (id: number): (() => void) => this.retainRefCounted(this.artifactListenerCounts, id)
  subscribeConversationLive = (id: number, listener: StoreListener): (() => void) => this.zustand.subscribe((s) => s.live.conversationLives[id], () => listener())
  subscribeConversationDetail = (id: number, listener: StoreListener): (() => void) => {
    const release = this.retainConversationDetail(id)
    const unsub = this.zustand.subscribe((s) => s.live.conversationDetails[id], () => listener())
    return () => { unsub(); release() }
  }
  subscribeConversationSummary = (id: number, listener: StoreListener): (() => void) => this.zustand.subscribe((s) => s.summaryById.get(id), () => listener())
  subscribeConversationPendingAsks = (id: number, listener: StoreListener): (() => void) => this.zustand.subscribe((s) => s.pendingAsksByConv.get(id) ?? EMPTY_PENDING_ASKS, () => listener())
  subscribeLoadError = (key: string, listener: StoreListener): (() => void) => this.zustand.subscribe((s) => s.loadErrors[key], () => listener())
  subscribePluginDoc = (docKey: string, listener: StoreListener): (() => void) =>
    this.zustand.subscribe((s) => (Object.hasOwn(s.live.pluginDocs, docKey) ? s.live.pluginDocs[docKey] : MISSING_PLUGIN_DOC), () => listener())

  // Getters
  getAuthSlice = (): AuthSlice => this.getStateInternal().auth
  getAuthenticated = (): boolean => this.getStateInternal().auth.authenticated
  getPrefsSlice = (): PrefsSlice => this.getStateInternal().prefs
  getTheme = (): ThemeMode => this.getStateInternal().prefs.theme
  getLocale = (): HelmxLocale => this.getStateInternal().prefs.locale
  getCatalogSlice = (): CatalogSlice => this.getStateInternal().catalog
  getProfilesSlice = (): ProfilesSlice => this.getStateInternal().profilesSlice
  getHostModelsSlice = (): HostModelsSlice | undefined => this.getStateInternal().hostModelsSlice
  getHostNodesSlice = (): HostNodesSlice | undefined => this.getStateInternal().hostNodesSlice
  getHostProfilesSlice = (): HostProfilesSlice | undefined => this.getStateInternal().hostProfilesSlice
  getLiveState = (): LiveState => this.getStateInternal().live
  getConversations = (): ConversationSummary[] => this.getStateInternal().live.conversations
  getConversationArtifactsMap = (): Record<number, PublicArtifactMetadata[]> => this.getStateInternal().conversationArtifacts
  getPlugins = (): PluginSummary[] => this.getStateInternal().live.plugins
  getGroupedUi = (): GroupedUiSpecs => this.getStateInternal().groupedUi
  getPluginsSnapshot = (): UsePluginsResult => this.getStateInternal().pluginsSnapshot
  getPluginDocsMap = (): Record<string, unknown> => this.getStateInternal().live.pluginDocs
  getLoadErrorsMap = (): Record<string, string> => this.getStateInternal().loadErrors
  getNavSlice = (): NavSlice => this.getStateInternal().nav
  getWorkspaceTabs = (): WorkspaceTabsControllerState => this.getStateInternal().workspaceTabs
  pruneDeletedConversation = (id: number): void => { clearPendingComposerInserts(id); this.workspaceTabs.pruneDeletedConversation(id) }
  getPrimaryTarget = (): ResolvedTarget => this.getStateInternal().nav.primaryTarget
  setSidebarWorkingSet = (ids: readonly number[]): void => { this.sidebarWorkingSetIds = ids }
  getSidebarWorkingSet = (): readonly number[] => this.sidebarWorkingSetIds
  getRightStage = (): RightStageState => this.getStateInternal().nav.rightStage
  getRightTarget = (): ResolvedTarget | null => this.getStateInternal().nav.rightTarget
  getRightOpen = (): boolean => this.getStateInternal().nav.rightOpen
  getRightMaximized = (): boolean => this.getStateInternal().nav.rightMaximized
  getFocusedPanel = (): FocusedPanel => this.getStateInternal().nav.focusedPanel
  getFocusMode = (): boolean => this.getStateInternal().nav.focusMode
  getActiveModal = (): ActiveModal => this.getStateInternal().nav.activeModal
  getLocationState = (): WorkspaceLocationState => this.getStateInternal().locationState
  getConversationBackgroundSlice = (): ConversationBackgroundSlice => this.getStateInternal().conversationBackground
  getHomeLandingPending = (): boolean => this.getStateInternal().homeLandingPending
  getNotices = (): ToastNotice[] => this.getStateInternal().notices
  getConversationLive = (id: number): ConversationLive | undefined => this.getStateInternal().live.conversationLives[id]
  getConversationDetail = (id: number): ConversationDetail | undefined => this.getStateInternal().live.conversationDetails[id]
  getConversationSummary = (id: number): ConversationSummary | undefined => this.getStateInternal().summaryById.get(id)
  getConversationPendingAsks = (id: number): AskSpec[] => this.getStateInternal().pendingAsksByConv.get(id) ?? EMPTY_PENDING_ASKS
  getLoadError = (key: string): string | undefined => this.getStateInternal().loadErrors[key]
  hasPluginDoc = (docKey: string): boolean => Object.hasOwn(this.getStateInternal().live.pluginDocs, docKey)
  getPluginDoc = (docKey: string): unknown => { const d = this.getStateInternal().live.pluginDocs; return Object.hasOwn(d, docKey) ? d[docKey] : undefined }

  getSnapshot = (): HelmxStoreValue => {
    const s = this.getStateInternal()
    if (this.snapshotSourceState === s && this.snapshotCache !== null) return this.snapshotCache
    const next: HelmxStoreValue = {
      conversations: s.live.conversations, conversationDetails: s.live.conversationDetails, conversationLives: s.live.conversationLives,
      pendingAsks: s.live.pendingAsks, plugins: s.live.plugins, uiContributions: s.live.uiContributions, groupedUi: s.groupedUi,
      pluginDocs: s.live.pluginDocs, nodes: s.live.nodes, nodesLoaded: s.live.nodesLoaded,
      ...s.auth, ...s.prefs,
      profiles: s.catalog.profiles, profilesLoaded: s.catalog.profilesLoaded, assetsLoaded: s.catalog.assetsLoaded,
      models: s.catalog.models, providers: s.catalog.providers, credentials: s.catalog.credentials, skills: s.catalog.skills,
      actions: s.catalog.actions, pluginConfigCatalog: s.catalog.pluginConfigCatalog, templates: s.catalog.templates,
      conversationArtifacts: s.conversationArtifacts, loadErrors: s.loadErrors, workspaceTabs: s.workspaceTabs,
      ...s.nav, notices: s.notices, ...this.actions,
    }
    this.snapshotSourceState = s
    this.snapshotCache = next
    return next
  }

  // Mutators
  private patchAuth = (patch: Partial<AuthSlice>): void => this.commitInternal(deriveNextAuthPatch(this.getStateInternal(), patch))
  private patchPrefs = (patch: Partial<PrefsSlice>): void => this.commitInternal(deriveNextPrefsPatch(this.getStateInternal(), patch))
  /** @internal */ patchCatalog = (patch: Partial<CatalogSlice>): void => this.commitInternal(deriveNextCatalogPatch(this.getStateInternal(), patch))

  setSseConnected = (u: StoreUpdater<boolean>): void => this.patchAuth({ sseConnected: applyUpdater(this.getStateInternal().auth.sseConnected, u) })
  setConnectionError = (u: StoreUpdater<string | null>): void => this.patchAuth({ connectionError: applyUpdater(this.getStateInternal().auth.connectionError, u) })
  setSseConnectionMeta = (meta: { ssePhase?: SseConnectionPhase; sseReconnectAttempt?: number }): void => this.patchAuth(meta)
  registerSseWakeup = (cb: ((opts?: { force?: boolean }) => void) | null): void => { this.sseWakeupCallback = cb }
  reconnectLive = (): void => { if (!this.getStateInternal().auth.sseConnected) this.sseWakeupCallback?.({ force: true }) }
  setKernelBootId = (u: StoreUpdater<string | null>): void => this.patchAuth({ kernelBootId: applyUpdater(this.getStateInternal().auth.kernelBootId, u) })

  /** @internal */
  patchNav = (patch: Partial<NavSlice>): void => {
    const prev = this.getStateInternal()
    const derived = deriveNextNavPatch(prev, patch, this.bootInitialLocation, this.bootNeedsHomeLanding)
    if (!derived?.nav) return
    const prevSec = collectSecondaryNavConversationIds(prev.nav)
    const nextSec = collectSecondaryNavConversationIds(derived.nav)
    const removedSecondaryIds = [...prevSec].filter((id) => !nextSec.has(id))
    const primaryChanged = derived.nav.primaryTarget !== prev.nav.primaryTarget
    this.runInBatch(() => {
      this.commitInternal(derived)
      this.cache.onNavCommitted({ primaryChanged, nextPrimaryTarget: derived.nav!.primaryTarget, removedSecondaryIds })
    })
  }

  updateLive = (update: (state: LiveState) => LiveState): void => {
    const prev = this.getStateInternal()
    const nextLive = update(prev.live)
    const derived = deriveNextLivePatch(prev, nextLive)
    if (!derived) return
    const prevDetails = prev.live.conversationDetails
    this.runInBatch(() => { this.commitInternal(derived); this.cache.onLiveDetailsChanged(prevDetails, nextLive.conversationDetails) })
  }

  setConversationArtifacts = (u: StoreUpdater<Record<number, PublicArtifactMetadata[]>>): void => this.cache.setConversationArtifacts(u)
  setLoadErrors = (u: StoreUpdater<Record<string, string>>): void => this.cache.setLoadErrors(u)
  reportLoad = (key: string, error?: unknown): void => this.cache.reportLoad(key, error)
  setNotices = (u: StoreUpdater<ToastNotice[]>): void => {
    const prev = this.getStateInternal().notices
    const next = applyUpdater(prev, u)
    if (next !== prev) this.commitInternal({ notices: next })
  }

  settleHomeLanding = (): void => {
    if (this.getStateInternal().homeLandingSettled) return
    this.runInBatch(() => {
      this.commitInternal({ homeLandingSettled: true, homeLandingPending: false })
      this.navActions.performHomeLanding(this.bootInitialLocation)
    })
  }

  // Preferences
  handleSystemThemeChange = (matchesDark: boolean): void => {
    if (this.getStateInternal().prefs.themePreference !== 'system') return
    const theme: ThemeMode = matchesDark ? 'dark' : 'light'
    applyDocumentTheme(theme)
    this.patchPrefs({ theme })
  }
  handleBrowserLanguageChange = (): void => {
    if (this.getStateInternal().prefs.localePreference !== 'auto') return
    const locale = resolveBrowserLocale()
    applyDocumentLocale(locale)
    this.patchPrefs({ locale })
  }
  setThemePreference = (pref: ThemePreference): void => {
    const theme = resolveTheme(pref)
    applyDocumentTheme(theme)
    persistThemePreference(pref)
    this.patchPrefs({ themePreference: pref, theme })
  }
  setTheme = (next: ThemeMode): void => this.setThemePreference(next)
  toggleTheme = (): void => this.setThemePreference(nextThemePreference(this.getStateInternal().prefs.themePreference))
  setLocalePreference = (next: LocalePreference): void => {
    const locale = resolveLocale(next)
    applyDocumentLocale(locale)
    persistLocalePreference(next)
    this.patchPrefs({ localePreference: next, locale })
  }
  setLocale = (next: HelmxLocale): void => this.setLocalePreference(next)

  setQuietNotify = async (on: boolean): Promise<void> => {
    if (!on) { persistQuietNotify(false); this.patchPrefs({ quietNotifyEnabled: false }); return }
    const perm = await requestBrowserNotificationPermission()
    if (perm === 'unsupported' || perm !== 'granted') {
      const k = perm === 'unsupported' ? ['shell.notify.unsupportedTitle', 'shell.notify.unsupportedBody'] as const : ['shell.notify.permissionDeniedTitle', 'shell.notify.permissionDeniedBody'] as const
      this.pushNotice({ type: 'notification', level: 'warning', title: this.ttInternal(k[0]), body: this.ttInternal(k[1]) })
      return
    }
    persistQuietNotify(true)
    this.patchPrefs({ quietNotifyEnabled: true })
  }

  applyServerUiPreferences = (next: UiPreferences): void => {
    const cloned = cloneUiPreferences(next)
    this.serverUiPreferences = cloned
    if (this.uiPrefsInFlight || this.uiPrefsPendingNext !== null) return
    saveCachedUiPreferences(this.uiState, cloned)
    this.patchPrefs({ uiPreferences: cloned })
  }

  updateSidebarViewsPreference = (nextSidebarViews: SidebarViewsPreference): void => {
    const nextPrefs = cloneUiPreferences({ sidebarViews: nextSidebarViews })
    saveCachedUiPreferences(this.uiState, nextPrefs)
    this.patchPrefs({ uiPreferences: nextPrefs })
    this.uiPrefsPendingNext = nextPrefs
    if (!this.uiPrefsInFlight) void this.drainUiPreferencesQueue()
  }

  resetSidebarViewsPreference = (): void => this.updateSidebarViewsPreference(createDefaultUiPreferences().sidebarViews)

  private async drainUiPreferencesQueue(): Promise<void> {
    if (this.uiPrefsInFlight) return
    this.uiPrefsInFlight = true
    const epoch = this.uiPrefsEpoch
    try {
      while (this.uiPrefsPendingNext !== null) {
        const target = this.uiPrefsPendingNext
        this.uiPrefsPendingNext = null
        try {
          const saved = cloneUiPreferences(await coreRpc.call('preferences.ui_update', target))
          if (this.disposed || this.uiPrefsEpoch !== epoch) return
          this.serverUiPreferences = saved
          if (this.uiPrefsPendingNext === null) { saveCachedUiPreferences(this.uiState, saved); this.patchPrefs({ uiPreferences: saved }) }
        } catch (err) {
          if (this.disposed || this.uiPrefsEpoch !== epoch) return
          if (this.uiPrefsPendingNext === null) {
            const rollback = cloneUiPreferences(this.serverUiPreferences)
            saveCachedUiPreferences(this.uiState, rollback)
            this.patchPrefs({ uiPreferences: rollback })
            this.pushNotice({ type: 'notification', level: 'error', title: this.ttInternal('shell.sidebar.viewsManageSaveFailed'), body: errorText(err) })
          }
        }
      }
    } finally {
      if (this.uiPrefsEpoch === epoch) this.uiPrefsInFlight = false
    }
  }

  // Notices with pause/resume timers
  private clearNoticeTimer(id: string): void {
    const e = this.noticeTimers.get(id)
    if (e?.timer) clearTimeout(e.timer)
    this.noticeTimers.delete(id)
  }
  private clearAllNoticeTimers(): void {
    for (const e of this.noticeTimers.values()) if (e.timer) clearTimeout(e.timer)
    this.noticeTimers.clear()
  }
  private scheduleNoticeTimer(id: string, delayMs: number): void {
    this.clearNoticeTimer(id)
    const entry: NoticeTimerEntry = { timer: null, remainingMs: delayMs, startedAt: Date.now() }
    const timer = setTimeout(() => { this.noticeTimers.delete(id); this.dismissNotice(id) }, delayMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    entry.timer = timer
    this.noticeTimers.set(id, entry)
  }
  dismissNotice = (id: string): void => {
    this.clearNoticeTimer(id)
    if (this.getStateInternal().notices.some((n) => n.id === id)) this.setNotices((prev) => prev.filter((n) => n.id !== id))
  }
  pauseNoticeTimer = (id: string): void => {
    const entry = this.noticeTimers.get(id)
    if (!entry?.timer) return
    clearTimeout(entry.timer)
    entry.timer = null
    const elapsed = entry.startedAt !== null ? Math.max(0, Date.now() - entry.startedAt) : 0
    entry.remainingMs = Math.max(Math.min(this.infoNoticeDurationMs, NOTICE_RESUME_GRACE_MS), entry.remainingMs - elapsed)
    entry.startedAt = null
  }
  resumeNoticeTimer = (id: string): void => {
    const entry = this.noticeTimers.get(id)
    if (!entry || entry.timer !== null) return
    if (!this.getStateInternal().notices.some((n) => n.id === id)) { this.noticeTimers.delete(id); return }
    this.scheduleNoticeTimer(id, entry.remainingMs)
  }
  pushNotice = (notice: Omit<ToastNotice, 'id' | 'createdAt'>): void => {
    const id = `notice-${++this.noticeSequence}`
    const isDup = (e: ToastNotice): boolean => (notice.tag !== undefined && e.tag === notice.tag) || (e.title === notice.title && e.body === notice.body)
    for (const existing of this.getStateInternal().notices) if (isDup(existing)) this.clearNoticeTimer(existing.id)
    this.setNotices((prev) => [...prev.filter((item) => !isDup(item)), { ...notice, id, createdAt: Date.now() }])
    if (notice.level === 'info') this.scheduleNoticeTimer(id, notice.durationMs ?? this.infoNoticeDurationMs)
  }

  // Auth & Logout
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
      this.patchAuth({ authReady: true, authError: this.ttInternal('shell.auth.kernelConnectFailed', { error: errorText(error) }) })
    } finally {
      if (this.authCheckController === controller) this.authCheckController = null
    }
  }
  onAuthenticated = async (token: string): Promise<void> => {
    this.cancelInFlightAuthCheck()
    setStoredToken(token)
    this.patchAuth({ authConfigured: true, authError: null, authenticated: true })
  }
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
    clearPendingComposerInserts()
    resetPluginClientCache()
    resetSessionDocSubscriptions()
    setStoredToken(null)
    this.lastSyncedLocation = parseLocationHash('#/settings/profiles')
    this.pendingHistoryMode = null
    this.sidebarWorkingSetIds = []
  }
  finishLogoutStateReset(): void {
    this.cancelInFlightAuthCheck()
    this.runInBatch(() => {
      this.sseWakeupCallback = null
      this.patchAuth({ authenticated: false, sseConnected: false, ssePhase: 'disconnected', sseReconnectAttempt: 0, connectionError: null })
      this.patchPrefs({ uiPreferences: createDefaultUiPreferences() })
      this.patchNav({
        activeModal: null, rightStage: EMPTY_RIGHT_STAGE, rightCollapsed: false, rightMaximized: false, rightLocked: false,
        focusedPanel: 'primary', focusMode: false, focusModeSnapshot: null, primaryTarget: { kind: 'profiles' },
        workbenchTab: DEFAULT_WORKBENCH_TAB, workbenchParams: null, pendingEscAbortConversationId: null, highlightedEntry: null, searchFocusAnchor: null,
      })
      this.updateLive(emptyLiveState)
      this.cache.clearWindowTracking()
      this.setConversationArtifacts({})
      this.setLoadErrors({})
      if (this.getStateInternal().notices.some((i) => i.id === ESC_ABORT_NOTICE_ID)) {
        this.setNotices((prev) => prev.filter((i) => i.id !== ESC_ABORT_NOTICE_ID))
      }
      this.patchCatalog({
        profilesLoaded: false, assetsLoaded: false, profiles: [], models: [], modelDefaults: {},
        providers: [], credentials: [], skills: [], actions: [], pluginConfigCatalog: [], templates: [],
      })
      this.workspaceTabs.resetOnLogoutState()
    })
  }
}
