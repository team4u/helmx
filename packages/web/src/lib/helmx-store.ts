import { PreviewMemory } from './preview-model.js'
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
  HelmxSnapshot,
  LocalizedText,
  PluginSummary,
  SidebarViewsPreference,
  UiPreferences,
  UsePluginsResult,
} from '@helmx/protocol/browser'
import { areUiPreferencesEqual, cloneUiPreferences, createDefaultUiPreferences, parseUiPreferencesOrNull, resolveLocalizedText } from '@helmx/protocol/browser'
import { ArchiveUndoHistory } from '../conversation/archive-model.js'
import { AskDrafts } from '../conversation/ask-dock/ask-drafts.js'
import { clearPendingComposerInserts } from '../conversation/composer-inserts.js'
import { resetRecoverableDrafts } from '../conversation/composer-recovery.js'
import { restoreTopicSession, watchTopicSession } from '../conversation/agent-standby/standby-session.js'
import type { AgentTarget } from './target-path-model.js'
import { getStandbyDraft, registerTopic, resetStandbyDrafts, standbyDirtyDraftKeys } from '../conversation/agent-standby/standby-drafts.js'
import { getComposerDirtySummary } from '../conversation/composer-dirty.js'
import { createWebTranslator, type WebMessageKey } from '../i18n/catalog.js'
import { loadCachedUiPreferences, saveCachedUiPreferences } from '../shell/rail-views-preference.js'
import { ESC_ABORT_WINDOW_MS } from '../shell/shortcuts-model.js'
import { targetToWorkspaceTabKey, type WorkspaceTabsControllerState } from '../shell/workspace-tabs-model.js'
import { ApiClientError, authApi, coreRpc, setStoredToken } from './api.js'
import { requestBrowserNotificationPermission } from './browser-notification.js'
import { allowsLocalComposerInput, protectsComposerInput } from './content-protection.js'
import { errorText } from './error-text.js'
import { clearPendingEntries, emptyLiveState, retainConversationWorkingSet, type LiveState, type SseCursor } from './live-state.js'
import { resetPluginClientCache } from './plugin-client.js'
import { StoreRequestManager } from './request-manager.js'
import { DEFAULT_WORKBENCH_TAB, EMPTY_RIGHT_STAGE, type RightStageState } from './right-stage-model.js'
import { getSessionDocState, resetSessionDocSubscriptions, retainSessionDoc, retrySessionDoc, subscribeSessionDoc } from './session-docs.js'
import { StoreCacheRetentionController, type WindowStageKind } from './store/cache-retention.js'
import { conversationQueryLiveChanged } from './store/conversation-query-version.js'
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
  emptyCatalog,
  EMPTY_PENDING_ASKS,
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
import { isBriefNotice, isTransientNotice, shouldReplaceNotice } from './toast-notice-model.js'
import { parseResolvedTargetToken, parseRightFrameToken, parseLocationHash, type WorkspaceLocationState } from './url-hash-model.js'
import { loadWorkspaceScene, resolveBootSceneFromUrl } from './workspace-scene-model.js'
import { rightStageOwnerKey } from './workspace-transition.js'

export type {
  AuthSlice, CatalogSlice, ConversationBackgroundSlice, HelmxStoreActions, HelmxZustandState, HelmxZustandStore,
  LocationTargetsSlice, NavSlice, PluginsUiSlice, PrefsSlice, ProfilesSlice, StoreBootLocation, StoreListener,
  StoreUpdater, WorkbenchParamsState, WorkbenchSlice,
}

const INFO_NOTICE_DURATION_MS = 6000
const BRIEF_NOTICE_DURATION_MS = 2500
const NOTICE_RESUME_GRACE_MS = 800
const MISSING_PLUGIN_DOC = Symbol('missing-plugin-doc')
const CONVERSATION_DELETION_EVIDENCE_LIMIT = 4096

interface NoticeTimerEntry {
  timer: ReturnType<typeof setTimeout> | null
  remainingMs: number
  startedAt: number | null
}

export class HelmxExternalStore {
  readonly previews = new PreviewMemory()
  readonly archiveUndoHistory = new ArchiveUndoHistory()
  readonly askDrafts = new AskDrafts()
  readonly uiState: UiStateStore
  readonly zustand: HelmxZustandStore
  readonly requests = new StoreRequestManager()
  private readonly bootInitialLocation: WorkspaceLocationState
  private readonly bootNeedsHomeLanding: boolean
  private readonly infoNoticeDurationMs: number
  private readonly briefNoticeDurationMs: number
  private readonly cache: StoreCacheRetentionController
  private readonly workspaceTabs: StoreWorkspaceTabsController
  private readonly timelineReaders = new Map<() => boolean, number>()
  private readonly detailListenerCounts = new Map<number, number>()
  private readonly artifactListenerCounts = new Map<number, number>()
  private readonly noticeTimers = new Map<string, NoticeTimerEntry>()
  private noticeSequence = 0
  private authCheckController: AbortController | null = null
  private serverUiPreferences: UiPreferences
  private uiPrefsInFlight = false
  private uiPrefsPendingNext: UiPreferences | null = null
  private uiPrefsEpoch = 0
  private sseWakeupCallback: ((opts?: { force?: boolean }) => void) | null = null
  private disposed = false
  private composerPersistenceEpoch = 0
  private readonly topicSession: ReturnType<typeof watchTopicSession>

  sseCursor: SseCursor | null = null
  private conversationSnapshot?: { cursor: SseCursor; completeIds?: ReadonlySet<number> }
  private readonly conversationDeletions = new Map<number, number>()
  // In-flight edits can outlive both their editor and the bounded query tombstone cache.
  private readonly draftChecks = new Map<number, WeakRef<() => boolean>>()
  private conversationQueryFloor = -1
  private conversationQueryEvidenceVersion = 0

  getConversationQueryEvidenceVersion = (): number => this.conversationQueryEvidenceVersion
  getConversationSnapshotCursor = (): SseCursor | undefined => this.conversationSnapshot?.cursor
  hasSparseConversationSnapshot = (): boolean => this.conversationSnapshot !== undefined && this.conversationSnapshot.completeIds === undefined

  observeConversationSnapshot(
    { bootId, seq, conversationCoverage }: SseCursor & Pick<HelmxSnapshot, 'conversationCoverage'>,
    summaries: readonly ConversationSummary[],
  ): void {
    const complete = conversationCoverage !== 'sparse'
    if (complete || this.conversationSnapshot?.cursor.bootId !== bootId) this.resetConversationDeletionEvidence()
    this.conversationSnapshot = {
      cursor: { bootId, seq },
      ...(complete && { completeIds: new Set(summaries.map(summary => summary.id)) }),
    }
    for (const [id, check] of this.draftChecks) {
      if (!check.deref() || this.conversationSnapshot.completeIds?.has(id) === false) this.draftChecks.delete(id)
    }
    this.archiveUndoHistory.observeSnapshot(this.conversationSnapshot.completeIds)
    this.recordConversationQueryEvidence()
  }

  observeConversationDeletion(id: number, seq: number): void {
    this.requestActions.conversationSummaries.observeFrame(id, seq, true)
    this.draftChecks.delete(id)
    this.archiveUndoHistory.forget(id)
    const deletedAt = Math.max(seq, this.conversationDeletions.get(id) ?? -1)
    this.conversationDeletions.delete(id)
    this.conversationDeletions.set(id, deletedAt)
    if (this.conversationDeletions.size > CONVERSATION_DELETION_EVIDENCE_LIMIT) {
      const oldest = this.conversationDeletions.entries().next().value!
      this.conversationDeletions.delete(oldest[0])
      // A dropped tombstone invalidates older queries, without claiming that any individual ID was deleted.
      this.conversationQueryFloor = Math.max(this.conversationQueryFloor, oldest[1])
    }
    this.recordConversationQueryEvidence()
  }

  observeConversationUpsert(id: number, seq: number): void {
    this.requestActions.conversationSummaries.observeFrame(id, seq, false)
    this.navActions.observeConversationUpsert(id)
    const deletedAt = this.conversationDeletions.get(id)
    if (deletedAt !== undefined && seq > deletedAt) {
      this.conversationDeletions.delete(id)
      this.recordConversationQueryEvidence()
    }
  }

  private recordConversationQueryEvidence(): void {
    this.conversationQueryEvidenceVersion++
    // A sparse snapshot or deletion may leave every retained summary untouched.
    this.commitInternal({ conversationQueryVersion: this.zustand.getState().conversationQueryVersion + 1 })
  }

  private resetConversationDeletionEvidence(): void {
    this.conversationDeletions.clear()
    this.conversationQueryFloor = -1
  }

  conversationDeletionCheck(id: number): () => boolean {
    if (this.isConversationKnownDeleted(id)) return () => true
    const active = this.draftChecks.get(id)?.deref()
    if (active) return active
    for (const [key, ref] of this.draftChecks) if (!ref.deref()) this.draftChecks.delete(key)
    const deleted = (): boolean => this.draftChecks.get(id)?.deref() !== deleted
    this.draftChecks.set(id, new WeakRef(deleted))
    return deleted
  }

  isConversationKnownDeleted(id: number): boolean {
    return this.conversationDeletions.has(id)
  }

  isConversationQueryRowObsolete(id: number, { bootId, seq }: SseCursor): boolean {
    const snapshot = this.conversationSnapshot
    return snapshot?.cursor.bootId === bootId && (
      seq < this.conversationQueryFloor || (this.conversationDeletions.get(id) ?? -1) >= seq ||
      (snapshot.cursor.seq >= seq && snapshot.completeIds?.has(id) === false)
    )
  }
  lastSyncedLocation: WorkspaceLocationState
  pendingHistoryMode: 'push' | 'replace' | null = null
  private sidebarWorkingSetIds: readonly number[] = []
  private readonly snapshots = new WeakMap<HelmxZustandState, HelmxStoreValue>()
  private pendingBatchState: HelmxZustandState | null = null

  readonly requestActions: StoreRequestActions
  readonly navActions: StoreNavActions
  readonly actions

  constructor(
    bootLocation: WorkspaceLocationState,
    options?: { needsHomeLanding?: boolean; escAbortWindowMs?: number; infoNoticeDurationMs?: number; uiState?: UiStateStore },
  ) {
    this.uiState = options?.uiState ?? new UiStateStore()
    bootLocation = restoreTopicSession(this.uiState, bootLocation)
    this.bootInitialLocation = bootLocation
    this.bootNeedsHomeLanding = options?.needsHomeLanding ?? false
    this.infoNoticeDurationMs = options?.infoNoticeDurationMs ?? INFO_NOTICE_DURATION_MS
    this.briefNoticeDurationMs = options?.infoNoticeDurationMs ?? BRIEF_NOTICE_DURATION_MS

    const bootScene = loadWorkspaceScene(this.uiState)
    for (const entry of bootScene?.tabs ?? []) {
      const target = parseResolvedTargetToken(entry.targetToken)
      if (target?.kind === 'agent') registerTopic(target)
      for (const token of entry.right?.tabs ?? []) {
        const frame = parseRightFrameToken(token)
        if (frame?.kind === 'agent') registerTopic(frame)
      }
    }
    // A reload still owns its empty right stage when browser storage is unavailable.
    const navigation = globalThis.performance?.getEntriesByType?.('navigation')[0]
    const restored = navigation && 'type' in navigation && (navigation.type === 'reload' || navigation.type === 'back_forward')
    const bootKey = targetToWorkspaceTabKey(bootLocation.primaryTarget)
    const initialUiPreferences = loadCachedUiPreferences(this.uiState)
    this.serverUiPreferences = cloneUiPreferences(initialUiPreferences)
    const bootResolution = this.bootNeedsHomeLanding ? undefined : resolveBootSceneFromUrl(bootLocation, bootScene, { inlineDesktop: isInlineRightStageViewport() })

    this.zustand = createHelmxZustandStore({
      bootLocation,
      needsHomeLanding: this.bootNeedsHomeLanding,
      restoredRightStage: restored || bootScene?.tabs.some(tab => tab.key === bootKey),
      initialUiPreferences,
      ...(bootResolution ? { initialRightStage: bootResolution.rightStage, initialRightCollapsed: bootResolution.rightCollapsed, initialRightMaximized: bootResolution.rightMaximized, initialRightLockKey: bootResolution.rightLockKey } : {}),
    })
    if (!restored) {
      const { activeModal, rightFrame } = bootLocation
      if (activeModal?.kind === 'workspace-file') this.previews.locate(activeModal)
      if (rightFrame?.kind === 'file') this.previews.locate({ ...rightFrame, kind: 'workspace-file' }, this.getRightStageOwnerKey())
    }
    this.lastSyncedLocation = this.zustand.getState().locationState
    this.requests.onDetailLoadCleared = (id) => { if (!this.disposed) this.updateLive((s) => clearPendingEntries(s, id)) }

    this.cache = new StoreCacheRetentionController(this)
    this.requestActions = createStoreRequestActions(this)
    this.workspaceTabs = new StoreWorkspaceTabsController(this, bootScene, bootResolution)
    this.topicSession = watchTopicSession(this.uiState, () => {
      const state = this.getStateInternal()
      if (!state.auth.authenticated || protectsComposerInput(state)) return 'protected'
      return state.auth.sseConnected ? 'save' : 'offline'
    })
    const remembered = this.workspaceTabs.getRememberedRightFrames()
    if (remembered.rememberedRightConversationIds.length > 0) this.zustand.setState(remembered)

    const { navActions, publicNavActions } = createStoreNavActions(this, this.workspaceTabs, { escAbortWindowMs: options?.escAbortWindowMs ?? ESC_ABORT_WINDOW_MS })
    this.navActions = navActions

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
  collectConversationSnapshotTargets(live = this.getLiveState()): Set<number> {
    const ids = this.workspaceTabs.collectRetainedConversationIds()
    for (const [id, check] of this.draftChecks) if (check.deref()) ids.add(id)
    for (const id of this.detailListenerCounts.keys()) ids.add(id)
    for (const id of this.artifactListenerCounts.keys()) ids.add(id)
    for (const id of getComposerDirtySummary().conversationIds) ids.add(id)
    for (const key of standbyDirtyDraftKeys()) {
      const draft = getStandbyDraft(key)
      if (!draft.sending && draft.conversationId !== undefined) ids.add(draft.conversationId)
    }
    const { conversationArtifacts, loadErrors } = this.getStateInternal()
    for (const ask of live.pendingAsks) ids.add(ask.conversationId)
    for (const id of Object.keys(live.conversationLives)) ids.add(Number(id))
    for (const id of Object.keys(live.conversationDetails)) ids.add(Number(id))
    for (const id of Object.keys(conversationArtifacts)) ids.add(Number(id))
    for (const key of Object.keys(loadErrors)) {
      const match = /^(?:conversation|history|artifacts):(\d+)$/.exec(key)
      if (match) ids.add(Number(match[1]))
    }
    return ids
  }

  /** @internal */ hasDetailListeners = (id: number): boolean => (this.detailListenerCounts.get(id) ?? 0) > 0
  /** @internal */ hasArtifactListeners = (id: number): boolean => (this.artifactListenerCounts.get(id) ?? 0) > 0
  /** @internal */ getStateInternal = (): HelmxZustandState => this.pendingBatchState ?? this.zustand.getState()
  /** @internal */ getState = this.getStateInternal
  /** @internal */ getComposerPersistenceEpoch = (): number | undefined =>
    !this.disposed && allowsLocalComposerInput(this.getStateInternal()) ? this.composerPersistenceEpoch : undefined
  /** @internal */ ttInternal = (key: WebMessageKey, params?: Record<string, string | number>): string => createWebTranslator(this.getLocale())(key, params as never)

  /** @internal */
  commitInternal = (patch: Partial<HelmxZustandState> | null): void => {
    if (!patch) return
    const previous = this.pendingBatchState
    if (!previous) return this.runInBatch(() => this.commitInternal(patch))
    const next = { ...previous, ...patch }
    // Automatic changes share one increment per publication, including nested SSE batches.
    const published = this.zustand.getState().conversationQueryVersion
    if (next.catalog.profiles !== previous.catalog.profiles || next.auth.authenticated !== previous.auth.authenticated ||
      next.auth.kernelBootId !== previous.auth.kernelBootId || (next.auth.sseConnected && !previous.auth.sseConnected)) {
      next.conversationQueryVersion = published + 1
    }
    next.conversationQueryVersion = Math.max(previous.conversationQueryVersion, next.conversationQueryVersion)
    if ((previous.auth !== next.auth || previous.live.plugins !== next.live.plugins) &&
      allowsLocalComposerInput(previous) !== allowsLocalComposerInput(next)) this.composerPersistenceEpoch += 1
    if (previous.auth.kernelBootId !== next.auth.kernelBootId || !next.auth.sseConnected) next.trackedGroupMemberships = undefined
    this.pendingBatchState = next
  }
  /** @internal */ commit = this.commitInternal

  runInBatch = <T>(fn: () => T): T => {
    if (this.pendingBatchState) return fn()
    const start = this.zustand.getState()
    this.pendingBatchState = start
    try { return fn() }
    finally { this.flushBatch(start) }
  }

  private flushBatch(start: HelmxZustandState): void {
    let finalState: HelmxZustandState
    try {
      if (this.getStateInternal() !== start) {
        this.navActions.reconcileEscAbort()
        this.workspaceTabs.reconcileFromStates(start, this.getStateInternal())
      }
      this.workspaceTabs.syncRememberedRightFrames(start)
      this.workspaceTabs.persistSceneAfterBatch(start)
      finalState = this.getStateInternal()
    } finally {
      // A subscriber may synchronously start another batch during publication.
      this.pendingBatchState = null
    }
    if (finalState !== start) {
      if (finalState.live.plugins !== start.live.plugins && protectsComposerInput(finalState)) this.topicSession.protect()
      if (start.live.pendingAsks !== finalState.live.pendingAsks) this.askDrafts.retain(finalState.live.pendingAsks)
      this.zustand.setState(finalState, true)
      if (!start.auth.sseConnected && allowsLocalComposerInput(finalState)) this.topicSession.reconnect()
    }
  }

  dispose(): void {
    this.disposed = true
    this.askDrafts.clear()
    this.topicSession.dispose()
    this.workspaceTabs.dispose()
    this.cache.dispose()
    this.timelineReaders.clear()
    this.cancelInFlightAuthCheck()
    this.navActions.clearEscTimer()
    this.clearAllNoticeTimers()
    this.requests.dispose()
    this.uiState.dispose()
  }

  watchTimeline(id: number, reading: () => boolean) {
    this.timelineReaders.set(reading, id)
    return () => { this.timelineReaders.delete(reading) }
  }
  isReadingTimeline(id: number) {
    for (const [reading, conversationId] of this.timelineReaders) if (id === conversationId && reading()) return true
    return false
  }

  attachWindowStage(token: symbol, kind: WindowStageKind = 'primary'): void { this.cache.attachWindowStage(token, kind) }
  detachWindowStage(token: symbol): void { this.cache.detachWindowStage(token) }
  syncRetainedConversationWindows(token: symbol, ids: readonly number[]): void { this.cache.syncRetainedConversationWindows(token, ids) }
  setWorkspaceTabDynamicMeta = (key: string, meta: ScreenTabMetaUpdate | null, panel: FocusedPanel = 'primary'): void => this.workspaceTabs.setTabDynamicMeta(key, meta, panel)
  registerConversationEditor = (id: number, panel: FocusedPanel, isDirty: () => boolean): (() => void) => this.workspaceTabs.registerConversationEditor(id, panel, isDirty)
  getConversationDraftPanel = (id: number): FocusedPanel | undefined => this.workspaceTabs.getConversationDraftPanel(id)
  registerWorkspaceTabCloseGuard = (key: string, handler: ScreenBeforeTabCloseHandler | null, panel: FocusedPanel = 'primary'): void => this.workspaceTabs.registerTabCloseGuard(key, handler, panel)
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
  getLiveState = (): LiveState => this.getStateInternal().live
  getConversationWorkingSet = (): ConversationSummary[] => this.getStateInternal().live.conversations
  getConversationArtifactsMap = (): Record<number, PublicArtifactMetadata[]> => this.getStateInternal().conversationArtifacts
  getPlugins = (): PluginSummary[] => this.getStateInternal().live.plugins
  getGroupedUi = (): GroupedUiSpecs => this.getStateInternal().groupedUi
  getRightStageOwnerKey = (): string => rightStageOwnerKey(this.getNavSlice(), this.getGroupedUi().screens)
  getPluginsSnapshot = (): UsePluginsResult => this.getStateInternal().pluginsSnapshot
  getLoadErrorsMap = (): Record<string, string> => this.getStateInternal().loadErrors
  getNavSlice = (): NavSlice => this.getStateInternal().nav
  updateTopicTargets = (target: AgentTarget) => this.workspaceTabs.updateTopicTargets(target)
  settleTopicTab = (target: AgentTarget, id: number) => this.workspaceTabs.settleTopicTab(target, id)
  getWorkspaceTabs = (): WorkspaceTabsControllerState => this.getStateInternal().workspaceTabs
  pruneDeletedConversation = (id: number): void => this.workspaceTabs.pruneDeletedConversation(id)
  getPrimaryTarget = (): ResolvedTarget => this.getStateInternal().nav.primaryTarget
  setSidebarWorkingSet = (ids: readonly number[]): void => { this.sidebarWorkingSetIds = ids }
  getSidebarWorkingSet = (): readonly number[] => this.sidebarWorkingSetIds
  getRightStage = (): RightStageState => this.getStateInternal().nav.rightStage
  getRightTarget = (): NavSlice['rightTarget'] => this.getStateInternal().nav.rightTarget
  getRightOpen = (): boolean => this.getStateInternal().nav.rightOpen
  getRightMaximized = (): boolean => this.getStateInternal().nav.rightMaximized
  getFocusedPanel = (): FocusedPanel => this.getStateInternal().nav.focusedPanel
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
    const cached = this.snapshots.get(s)
    if (cached) return cached
    const { seq: _seq, pendingEntries: _pending, pendingEntryOverflow: _overflow, ...live } = s.live
    const { modelDefaults: _defaults, ...catalog } = s.catalog
    const next: HelmxStoreValue = {
      ...live, ...catalog, ...s.auth, ...s.prefs, ...s.nav, ...this.actions,
      groupedUi: s.groupedUi, conversationArtifacts: s.conversationArtifacts, loadErrors: s.loadErrors,
      workspaceTabs: s.workspaceTabs, notices: s.notices,
    }
    this.snapshots.set(s, next)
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
    const next = update(prev.live)
    const nextLive = this.hasSparseConversationSnapshot() && next.conversations !== prev.live.conversations
      ? retainConversationWorkingSet(next, this.collectConversationSnapshotTargets(next)) : next
    const derived = deriveNextLivePatch(prev, nextLive)
    if (!derived) return
    // Compare the incoming summaries before working-set eviction discards their delta.
    const published = this.zustand.getState().conversationQueryVersion
    if (prev.conversationQueryVersion === published && conversationQueryLiveChanged(prev, next)) {
      derived.conversationQueryVersion = published + 1
    }
    const prevDetails = prev.live.conversationDetails
    if (derived.summaryById) this.archiveUndoHistory.observeSummaries(derived.summaryById)
    this.runInBatch(() => { this.commitInternal(derived); this.cache.onLiveDetailsChanged(prevDetails, nextLive.conversationDetails) })
  }

  setConversationArtifacts = (u: StoreUpdater<Record<number, PublicArtifactMetadata[]>>): void => this.cache.setConversationArtifacts(u)
  setLoadErrors = (u: StoreUpdater<Record<string, string>>): void => this.cache.setLoadErrors(u)
  reportLoad = (key: string, error?: unknown): void => this.cache.reportLoad(key, error)
  setNotices = (u: StoreUpdater<ToastNotice[]>): void => {
    const prev = this.getStateInternal().notices
    const next = applyUpdater(prev, u)
    if (next === prev) return
    const retainedIds = new Set(next.map((notice) => notice.id))
    for (const id of this.noticeTimers.keys()) {
      if (!retainedIds.has(id)) this.clearNoticeTimer(id)
    }
    this.commitInternal({ notices: next })
  }

  settleHomeLanding = (bareRoot: boolean): void => {
    if (this.getStateInternal().homeLandingSettled) return
    this.runInBatch(() => {
      this.commitInternal({ homeLandingSettled: true, homeLandingPending: false })
      this.navActions.performHomeLanding(this.bootInitialLocation, bareRoot)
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
    const perm = on ? await requestBrowserNotificationPermission() : undefined
    if (on && perm !== 'granted') {
      const k = perm === 'unsupported' ? ['shell.notify.unsupportedTitle', 'shell.notify.unsupportedBody'] as const : ['shell.notify.permissionDeniedTitle', 'shell.notify.permissionDeniedBody'] as const
      this.pushNotice({ type: 'notification', level: 'warning', title: this.ttInternal(k[0]), body: this.ttInternal(k[1]) })
      return
    }
    persistQuietNotify(on)
    this.patchPrefs({ quietNotifyEnabled: on })
  }

  private commitUiPreferences(uiPreferences: UiPreferences): void {
    saveCachedUiPreferences(this.uiState, uiPreferences)
    this.patchPrefs({ uiPreferences })
  }

  applyServerUiPreferences = (next: UiPreferences): void => {
    const cloned = cloneUiPreferences(next)
    this.serverUiPreferences = cloned
    if (this.uiPrefsInFlight || this.uiPrefsPendingNext !== null) return
    this.commitUiPreferences(cloned)
  }

  updateSidebarViewsPreference = (sidebarViews: SidebarViewsPreference): void => {
    const nextPrefs = cloneUiPreferences({ sidebarViews })
    this.commitUiPreferences(nextPrefs)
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
        const expected = this.serverUiPreferences
        this.uiPrefsPendingNext = null
        try {
          const saved = cloneUiPreferences(await coreRpc.call('preferences.ui_update', { ...target, expected }))
          if (this.disposed || this.uiPrefsEpoch !== epoch) return
          // Another device can commit after this PUT and reach us via SSE before its HTTP response.
          if (expected !== this.serverUiPreferences && !areUiPreferencesEqual(this.serverUiPreferences, saved)) {
            if (this.uiPrefsPendingNext !== null) {
              this.uiPrefsPendingNext = null
              this.pushNotice({ type: 'notification', level: 'warning', title: this.ttInternal('shell.preferences.changed') })
            }
            this.commitUiPreferences(cloneUiPreferences(this.serverUiPreferences))
            continue
          }
          this.serverUiPreferences = saved
          if (this.uiPrefsPendingNext === null) this.commitUiPreferences(saved)
        } catch (err) {
          if (this.disposed || this.uiPrefsEpoch !== epoch) return
          const conflict = err instanceof ApiClientError && err.code === 'ui_preferences_conflict'
          if (conflict || !areUiPreferencesEqual(expected, this.serverUiPreferences)) {
            // A queued edit was based on the same stale snapshot. Reapplying it would overwrite a different device's choice.
            this.uiPrefsPendingNext = null
            if (conflict && expected === this.serverUiPreferences) {
              const current = parseUiPreferencesOrNull(err.details?.current)
              if (current) this.serverUiPreferences = current
            }
          }
          if (this.uiPrefsPendingNext === null) {
            this.commitUiPreferences(cloneUiPreferences(this.serverUiPreferences))
            this.pushNotice({ type: 'notification', level: 'error', title: this.ttInternal('shell.preferences.saveFailed'), body: errorText(err) })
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
  dismissNotice = (id: string): void => {
    if (this.getNotices().some((notice) => notice.id === id)) {
      this.setNotices((prev) => prev.filter((notice) => notice.id !== id))
    }
  }
  dismissMatchingNotice(notice: Omit<ToastNotice, 'id' | 'createdAt'>): void {
    const existing = this.getNotices().find((item) => shouldReplaceNotice(item, notice))
    if (existing !== undefined) this.dismissNotice(existing.id)
  }
  pauseNoticeTimer = (id: string): void => {
    const entry = this.noticeTimers.get(id)
    if (entry?.timer == null || entry.startedAt === null) return
    clearTimeout(entry.timer)
    const elapsed = Math.max(0, Date.now() - entry.startedAt)
    entry.remainingMs = Math.max(Math.min(entry.remainingMs, NOTICE_RESUME_GRACE_MS), entry.remainingMs - elapsed)
    entry.startedAt = null
    entry.timer = null
  }
  resumeNoticeTimer = (id: string): void => {
    const entry = this.noticeTimers.get(id)
    if (entry === undefined || entry.timer !== null) return
    entry.startedAt = Date.now()
    entry.timer = setTimeout(() => this.dismissNotice(id), entry.remainingMs)
    ;(entry.timer as unknown as { unref?: () => void }).unref?.()
  }
  pushNotice = (notice: Omit<ToastNotice, 'id' | 'createdAt'>): void => {
    const id = `notice-${++this.noticeSequence}`
    if (isTransientNotice(notice)) {
      const duration = isBriefNotice(notice) ? this.briefNoticeDurationMs : this.infoNoticeDurationMs
      this.noticeTimers.set(id, { timer: null, remainingMs: notice.durationMs ?? duration, startedAt: null })
    }
    this.setNotices((prev) => [
      ...prev.filter((existing) => !shouldReplaceNotice(existing, notice)),
      { ...notice, id, createdAt: Date.now() },
    ])
  }

  // Auth & Logout
  private cancelInFlightAuthCheck(): void {
    this.authCheckController?.abort()
    this.authCheckController = null
  }
  checkAuth = async (): Promise<void> => {
    this.cancelInFlightAuthCheck()
    const controller = new AbortController()
    this.authCheckController = controller
    this.patchAuth({ authError: null })
    try {
      const status = await authApi.status({ signal: controller.signal })
      if (controller.signal.aborted) return
      this.patchAuth({ authConfigured: status.configured, authenticated: status.authenticated, authReady: true })
    } catch (error) {
      if (controller.signal.aborted) return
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
    this.composerPersistenceEpoch += 1
    this.previews.clear()
    this.archiveUndoHistory.clear()
    this.askDrafts.clear()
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
    this.conversationSnapshot = undefined
    this.draftChecks.clear()
    this.resetConversationDeletionEvidence()
    this.conversationQueryEvidenceVersion++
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
      this.patchAuth({ authenticated: false, sseConnected: false, ssePhase: 'disconnected', sseReconnectAttempt: 0, connectionError: null, kernelBootId: null })
      this.patchPrefs({ uiPreferences: createDefaultUiPreferences() })
      this.patchNav({
        activeModal: null, rightStage: EMPTY_RIGHT_STAGE, rightCollapsed: false, rightMaximized: false, rightLockKey: null,
        focusedPanel: 'primary', primaryTarget: { kind: 'profiles' },
        workbenchTab: DEFAULT_WORKBENCH_TAB, workbenchParams: null, pendingEscAbortConversationId: null, highlightedEntry: null, searchFocusAnchor: null, requestedAsk: undefined,
      })
      this.updateLive(emptyLiveState)
      this.cache.clearWindowTracking()
      this.setConversationArtifacts({})
      this.setLoadErrors({})
      this.setNotices([])
      this.patchCatalog(emptyCatalog())
      this.workspaceTabs.resetOnLogoutState()
    })
  }
}
