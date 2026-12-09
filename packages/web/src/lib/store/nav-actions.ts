/**
 * Navigation, unified right-stage stack, search-highlight, and double-Esc
 * abort state machine for HelmxExternalStore.
 *
 * Delegates all per-tab companion right-stage memory (`tabRightMemory` across all 5 primary
 * tab kinds) and open-tab MRU lookup to the store's single workspace-scene owner
 * (`StoreWorkspaceTabsController`).
 */
import type { ConversationSummary, LocalizedText } from '@helmx/protocol/browser'
import type { WebMessageKey } from '../../i18n/catalog.js'
import {
  isConversationAbortable,
  persistSidebarCollapsed,
} from '../../shell/shortcuts-model.js'
import { activeTargetForPanel, resolveFocusedPanel } from '../panel-focus.js'
import { conversationsApi } from '../api.js'
import { targetToWorkspaceTabKey } from '../../shell/workspace-tabs-model.js'
import { clearStandbyFocusRequest } from '../../conversation/standby-model.js'
import {
  activateRightStageTab,
  activeRightConversationId,
  activeRightStageFrame,
  activeRightWorkbenchTab,
  closeOtherRightStageTabs,
  closeRightStageTab,
  closeRightStageTabsToRight,
  EMPTY_RIGHT_STAGE,
  excludePrimaryTargetFrame,
  isActiveRightWorkbench,
  isDuplicateOfPrimaryTarget,
  isSameRightStageState,
  normalizeWorkbenchTab,
  openRightStageTab,
  pinRightStageTab,
  reorderRightStageTab,
  removeConversationFromRightStage,
  replaceActiveRightWorkbenchTab,
  replaceRightFrameParams,
  replaceRightStageTab,
  rightStageFrameAsResolvedTarget,
  rightStageFrameKey,
  type RememberedTabRightStage,
  type RightStageFrame,
  type RightStageState,
  type RightStageTabMode,
} from '../right-stage-model.js'
import { errorText } from '../error-text.js'
import { entryMatchesReference, type LiveState } from '../live-state.js'
import type { StoreRequestManager } from '../request-manager.js'
import {
  applyScreenParamsPatch,
  defaultSpaceTarget,
  partitionScreenParamsPatch,
  resolveSpaceSwitch,
  type SpaceTargetInput,
} from '../space-navigation.js'
import {
  isInlineRightStageViewport,
  isSameResolvedTarget,
  resolveTargetString,
  type ActiveModal,
  type FocusedPanel,
  type GroupedUiSpecs,
  type ResolvedTarget,
  type SidebarSpace,
  type ToastNotice,
} from '../types.js'
import { isSameLocationState, type WorkspaceLocationState } from '../url-hash-model.js'
import type { HomeLandingSceneCandidate } from '../workspace-scene-model.js'
import { applyUpdater, ESC_ABORT_NOTICE_ID } from './helpers.js'
import type { CatalogSlice, NavSlice, StoreUpdater } from './types.js'

export interface StoreNavHost {
  readonly requests: StoreRequestManager
  setLastSyncedLocation(location: WorkspaceLocationState): void
  setPendingHistoryMode(mode: 'push' | 'replace' | null): void
  preparePrimaryTabOpen(opts: { mode?: 'preview' | 'pinned'; replaceTabKey?: string }): void
  pinWorkspaceTab(key: string): void
  getTabRightStage(tabKey: string): RememberedTabRightStage | undefined
  setTabRightStage(tabKey: string, stage: RightStageState, collapsed?: boolean, maximized?: boolean): void
  clearTabRightStage(tabKey: string): void
  pruneConversationFromTabRightMemory(conversationId: number): void
  getOpenTargetsByMru(): ResolvedTarget[]
  resolveHomeLandingCandidate(spaceInput: SpaceTargetInput, inlineDesktop: boolean): HomeLandingSceneCandidate | null
  getNavSlice(): NavSlice
  getLocationState(): WorkspaceLocationState
  getLiveState(): LiveState
  getCatalogSlice(): CatalogSlice
  getGroupedUi(): GroupedUiSpecs
  getConversationSummary(id: number): ConversationSummary | undefined
  getLoadErrorsMap(): Record<string, string>
  getNotices(): ToastNotice[]
  translate(text: LocalizedText): string
  tt(key: WebMessageKey, params?: Record<string, string | number>): string
  runInBatch<T>(fn: () => T): T
  patchNav(patch: Partial<NavSlice>): void
  setNotices(update: StoreUpdater<ToastNotice[]>): void
  pushNotice(notice: Omit<ToastNotice, 'id' | 'createdAt'>): void
  loadEarlierEntries(id: number, opts?: { quiet?: boolean }): Promise<void>
}

export interface StoreNavActions {
  clearEscTimer: () => void
  reconcileEscAbort: () => void
  applyPrimaryTarget: (target: ResolvedTarget) => void
  setFocusedPanel: (panel: FocusedPanel) => void
  setSidebarCollapsed: (collapsed: boolean) => void
  toggleSidebarCollapsed: () => void
  openRightConversation: (conversationId: number) => void
  openRightWorkbench: (options?: { tab?: string; conversationId?: number; params?: Record<string, unknown> }) => void
  collapseRightStage: () => void
  expandRightStage: () => void
  activateRightTab: (key: string) => void
  pinRightTab: (key: string) => void
  reorderRightTab: (fromKey: string, toIndex: number) => void
  closeRightTab: (key: string) => void
  closeOtherRightTabs: (keepKey: string) => void
  closeRightTabsToRight: (pivotKey: string) => void
  promoteRightTargetToPrimary: (key?: string) => void
  openFilePreview: (options: {
    conversationId: number
    path: string
    startLine?: number
    endLine?: number
    mode?: RightStageTabMode
  }) => void
  openArtifactPreview: (options: {
    artifactId: string
    conversationId?: number
    mode?: RightStageTabMode
  }) => void
  closeRightStage: () => void
  setRightMaximized: (maximized: boolean) => void
  toggleRightMaximized: () => void
  pruneConversationFromRightStage: (conversationId: number) => void
  setWorkbenchOpen: (update: StoreUpdater<boolean>) => void
  setWorkbenchTab: (update: StoreUpdater<string>) => void
  setActiveModal: (update: StoreUpdater<ActiveModal>) => void
  focusSearchAnchor: (anchorId: string) => void
  clearSearchFocusAnchor: () => void
  openTarget: (
    target: string | ResolvedTarget,
    opts?: {
      split?: boolean
      focus?: boolean
      highlightEntryId?: string
      history?: 'push' | 'replace'
      tabMode?: 'preview' | 'pinned'
      replaceTarget?: string | ResolvedTarget
    },
  ) => void
  openSpace: (space: SidebarSpace) => void
  setScreenParams: (
    patch: Record<string, string | undefined>,
    options?: { split?: boolean; push?: boolean },
  ) => void
  applyExternalLocation: (parsed: WorkspaceLocationState) => void
  performHomeLanding: (initialLocation: WorkspaceLocationState) => void
  stepHighlightedEntry: () => void
  clearEscAbortPrompt: () => void
  confirmOrArmEscAbort: (conversationId: number) => void
}

function restoreRightStageForPrimary(
  remembered: RememberedTabRightStage | undefined,
  primaryTarget: ResolvedTarget,
  inlineDesktop: boolean,
): { stage: RightStageState; collapsed: boolean; maximized: boolean } {
  if (remembered === undefined || remembered.stage.tabs.length === 0) {
    return { stage: EMPTY_RIGHT_STAGE, collapsed: false, maximized: false }
  }
  const stage = excludePrimaryTargetFrame(remembered.stage, primaryTarget)
  if (stage.tabs.length === 0) {
    return { stage: EMPTY_RIGHT_STAGE, collapsed: false, maximized: false }
  }
  const collapsed = inlineDesktop ? remembered.collapsed : true
  const maximized = inlineDesktop && !collapsed ? remembered.maximized : false
  return { stage, collapsed, maximized }
}

export function createStoreNavActions(
  host: StoreNavHost,
  options: { escAbortWindowMs: number },
): StoreNavActions {
  let escAbortTimer: ReturnType<typeof setTimeout> | null = null
  let searchFocusSeq = 0

  const clearEscTimer = (): void => {
    if (escAbortTimer !== null) {
      clearTimeout(escAbortTimer)
      escAbortTimer = null
    }
  }

  const tabKeyOf = (target: ResolvedTarget): string =>
    targetToWorkspaceTabKey(target, host.getGroupedUi().screens)

  /**
   * Sync the active primary tab's companion right stage into the single tab-scene memory
   * for ALL 5 primary tab kinds (`c/<id>`, `overview`, `screen:*`, `settings:*`, `agent:*`),
   * regardless of viewport width.
   */
  const syncCurrentTabRightStage = (
    nav: NavSlice,
    nextStage: RightStageState,
    nextCollapsed: boolean,
    nextMaximized = nav.rightMaximized,
  ): void => {
    const tabKey = tabKeyOf(nav.primaryTarget)
    if (nextStage.tabs.length === 0) {
      host.clearTabRightStage(tabKey)
      return
    }
    const effectiveMaximized = nextCollapsed ? false : nextMaximized
    host.setTabRightStage(tabKey, nextStage, nextCollapsed, effectiveMaximized)
  }

  const resolveActiveStageConversationId = (): number | undefined => {
    const nav = host.getNavSlice()
    const focused = resolveFocusedPanel(nav.focusedPanel, nav.rightOpen)
    const activeTarget = activeTargetForPanel(nav.primaryTarget, nav.rightTarget, focused, nav.rightOpen)
    if (activeTarget.kind === 'conversation') return activeTarget.conversationId
    if (nav.rightOpen) {
      const activeRightConvId = activeRightConversationId(nav.rightStage)
      if (activeRightConvId !== undefined) return activeRightConvId
      const fallbackTarget = focused === 'split' ? nav.primaryTarget : nav.rightTarget
      if (fallbackTarget?.kind === 'conversation') return fallbackTarget.conversationId
    }
    return undefined
  }

  const reconcileEscAbort = (): void => {
    const nav = host.getNavSlice()
    const pendingId = nav.pendingEscAbortConversationId
    if (pendingId === null) return
    const activeTarget = activeTargetForPanel(nav.primaryTarget, nav.rightTarget, nav.focusedPanel, nav.rightOpen)
    const targetInvalid = activeTarget.kind !== 'conversation' || activeTarget.conversationId !== pendingId
    const conv = host.getConversationSummary(pendingId) ?? host.getLiveState().conversationDetails[pendingId]
    if (!targetInvalid && isConversationAbortable(conv)) return

    clearEscTimer()
    host.patchNav({ pendingEscAbortConversationId: null })
    if (host.getNotices().some((item) => item.id === ESC_ABORT_NOTICE_ID)) {
      host.setNotices((prev) => prev.filter((item) => item.id !== ESC_ABORT_NOTICE_ID))
    }
  }

  const applyPrimaryTarget = (target: ResolvedTarget): void => {
    host.patchNav({ primaryTarget: target })
  }

  const setFocusedPanel = (panel: FocusedPanel): void => {
    const nav = host.getNavSlice()
    const next = nav.rightMaximized && nav.rightOpen ? 'split' : resolveFocusedPanel(panel, nav.rightOpen)
    host.patchNav({ focusedPanel: next })
  }

  const setSidebarCollapsed = (collapsed: boolean): void => {
    persistSidebarCollapsed(collapsed)
    host.patchNav({ sidebarCollapsed: collapsed })
  }

  const toggleSidebarCollapsed = (): void => {
    const next = !host.getNavSlice().sidebarCollapsed
    persistSidebarCollapsed(next)
    host.patchNav({ sidebarCollapsed: next })
  }

  const revealPrimaryTargetFromSplit = (
    nav: NavSlice,
    shouldFocus = true,
    highlightedEntry?: NavSlice['highlightedEntry'],
  ): void => {
    const patch: Partial<NavSlice> = {}
    if (
      nav.rightStage.tabs.length > 0 &&
      !nav.rightCollapsed &&
      (!isInlineRightStageViewport() || nav.rightMaximized)
    ) {
      syncCurrentTabRightStage(nav, nav.rightStage, true, false)
      patch.rightCollapsed = true
      patch.rightMaximized = false
      patch.workbenchParams = null
    }
    if (shouldFocus || patch.rightCollapsed === true) {
      patch.focusedPanel = 'primary'
    }
    if (highlightedEntry !== undefined) {
      patch.highlightedEntry = highlightedEntry
    }
    if (Object.keys(patch).length > 0) {
      host.patchNav(patch)
    }
  }

  const openRightConversation = (conversationId: number): void => {
    const nav = host.getNavSlice()
    if (isDuplicateOfPrimaryTarget({ kind: 'conversation', conversationId }, nav.primaryTarget)) {
      revealPrimaryTargetFromSplit(nav, true)
      return
    }
    const key = `c:${conversationId}`
    const existing = nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === key)
    const frame: RightStageFrame = existing ?? { kind: 'conversation', conversationId }
    const nextStage = openRightStageTab(nav.rightStage, frame, { mode: 'pinned' })
    syncCurrentTabRightStage(nav, nextStage, false, nav.rightMaximized)
    host.patchNav({ rightStage: nextStage, rightCollapsed: false, focusedPanel: 'split' })
  }

  const openRightWorkbench = (opts?: { tab?: string; conversationId?: number; params?: Record<string, unknown> }): void => {
    const nav = host.getNavSlice()
    const active = activeRightStageFrame(nav.rightStage)
    const tab = normalizeWorkbenchTab(opts?.tab ?? activeRightWorkbenchTab(nav.rightStage) ?? nav.workbenchTab)
    const stageConvId = resolveActiveStageConversationId()
    const underlyingConvId = nav.rightOpen ? activeRightConversationId(nav.rightStage) : undefined
    let frameConversationId: number | undefined
    if (opts?.conversationId !== undefined) {
      frameConversationId =
        underlyingConvId === undefined && opts.conversationId === stageConvId
          ? undefined
          : opts.conversationId
    } else if (underlyingConvId !== undefined) {
      frameConversationId = underlyingConvId
    } else if (active?.kind === 'workbench' && active.conversationId !== undefined) {
      frameConversationId = active.conversationId
    }
    const nextFrame: RightStageFrame =
      frameConversationId !== undefined
        ? { kind: 'workbench', conversationId: frameConversationId, tab }
        : { kind: 'workbench', tab }
    const nextStage = openRightStageTab(nav.rightStage, nextFrame, { mode: 'pinned' })
    const nextParams =
      opts?.params !== undefined
        ? {
            tab,
            ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
            params: Object.freeze({ ...opts.params }),
          }
        : null
    syncCurrentTabRightStage(nav, nextStage, false, nav.rightMaximized)
    host.patchNav({
      rightStage: nextStage,
      rightCollapsed: false,
      workbenchTab: tab,
      workbenchParams: nextParams,
    })
  }

  const applyRightStageUpdate = (
    nav: NavSlice,
    nextStage: RightStageState,
    nextCollapsed = nav.rightCollapsed,
  ): void => {
    const effectiveCollapsed = nextStage.tabs.length === 0 ? false : nextCollapsed
    if (nextStage === nav.rightStage && effectiveCollapsed === nav.rightCollapsed) return
    syncCurrentTabRightStage(
      nav,
      nextStage,
      effectiveCollapsed,
      effectiveCollapsed ? false : nav.rightMaximized,
    )
    const activeWbTab = activeRightWorkbenchTab(nextStage)
    const keepParams = nav.workbenchParams !== null && activeWbTab === nav.workbenchParams.tab
    host.patchNav({
      rightStage: nextStage,
      rightCollapsed: effectiveCollapsed,
      ...(activeWbTab !== undefined ? { workbenchTab: activeWbTab } : {}),
      ...(!keepParams && nav.workbenchParams !== null ? { workbenchParams: null } : {}),
    })
  }

  const activateRightTab = (key: string): void => {
    const nav = host.getNavSlice()
    applyRightStageUpdate(nav, activateRightStageTab(nav.rightStage, key), false)
  }

  const pinRightTab = (key: string): void => {
    const nav = host.getNavSlice()
    const nextStage = pinRightStageTab(nav.rightStage, key)
    if (nextStage === nav.rightStage) return
    syncCurrentTabRightStage(nav, nextStage, nav.rightCollapsed, nav.rightMaximized)
    host.patchNav({ rightStage: nextStage })
  }

  const reorderRightTab = (fromKey: string, toIndex: number): void => {
    const nav = host.getNavSlice()
    const nextStage = reorderRightStageTab(nav.rightStage, fromKey, toIndex)
    if (nextStage === nav.rightStage) return
    syncCurrentTabRightStage(nav, nextStage, nav.rightCollapsed, nav.rightMaximized)
    host.patchNav({ rightStage: nextStage })
  }

  const closeRightTab = (key: string): void => {
    const nav = host.getNavSlice()
    applyRightStageUpdate(nav, closeRightStageTab(nav.rightStage, key))
  }

  const closeOtherRightTabs = (keepKey: string): void => {
    const nav = host.getNavSlice()
    applyRightStageUpdate(nav, closeOtherRightStageTabs(nav.rightStage, keepKey))
  }

  const closeRightTabsToRight = (pivotKey: string): void => {
    const nav = host.getNavSlice()
    applyRightStageUpdate(nav, closeRightStageTabsToRight(nav.rightStage, pivotKey))
  }

  const promoteRightTargetToPrimary = (key?: string): void => {
    const nav = host.getNavSlice()
    const frame =
      key !== undefined
        ? nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === key)
        : activeRightStageFrame(nav.rightStage)
    if (frame === undefined) return
    const nextPrimary = rightStageFrameAsResolvedTarget(frame)
    if (nextPrimary === null) return

    const frameKey = rightStageFrameKey(frame)
    const inlineDesktop = isInlineRightStageViewport()
    const outgoingTabKey = tabKeyOf(nav.primaryTarget)
    const incomingTabKey = tabKeyOf(nextPrimary)
    const sameSlot = outgoingTabKey === incomingTabKey
    const withoutPromoted = closeRightStageTab(nav.rightStage, frameKey)

    if (!sameSlot) {
      if (withoutPromoted.tabs.length > 0) {
        host.setTabRightStage(outgoingTabKey, withoutPromoted, false, false)
      } else {
        host.clearTabRightStage(outgoingTabKey)
      }
    }

    let nextRightStage = EMPTY_RIGHT_STAGE
    let nextRightCollapsed = false
    let nextRightMaximized = false
    if (sameSlot) {
      nextRightStage = withoutPromoted
      nextRightCollapsed = withoutPromoted.tabs.length > 0 ? nav.rightCollapsed : false
      nextRightMaximized = withoutPromoted.tabs.length > 0 && !nextRightCollapsed ? nav.rightMaximized : false
      if (nextRightStage.tabs.length > 0) {
        host.setTabRightStage(incomingTabKey, nextRightStage, nextRightCollapsed, nextRightMaximized)
      } else {
        host.clearTabRightStage(incomingTabKey)
      }
    } else {
      const restored = restoreRightStageForPrimary(
        host.getTabRightStage(incomingTabKey),
        nextPrimary,
        inlineDesktop,
      )
      nextRightStage = restored.stage
      nextRightCollapsed = restored.collapsed
      nextRightMaximized = restored.maximized
    }

    host.patchNav({
      primaryTarget: nextPrimary,
      rightStage: nextRightStage,
      rightCollapsed: nextRightCollapsed,
      rightMaximized: nextRightMaximized,
      focusedPanel: nextRightMaximized ? 'split' : 'primary',
      workbenchParams: null,
    })
  }

  const collapseRightStage = (): void => {
    const nav = host.getNavSlice()
    if (nav.rightStage.tabs.length === 0 || nav.rightCollapsed) return
    syncCurrentTabRightStage(nav, nav.rightStage, true, false)
    host.patchNav({
      rightCollapsed: true,
      rightMaximized: false,
      focusedPanel: 'primary',
      workbenchParams: null,
    })
  }

  const expandRightStage = (): void => {
    const nav = host.getNavSlice()
    if (nav.rightStage.tabs.length === 0) {
      openRightWorkbench()
      return
    }
    if (!nav.rightCollapsed) return
    syncCurrentTabRightStage(nav, nav.rightStage, false, false)
    host.patchNav({ rightCollapsed: false })
  }

  const closeRightStage = (): void => {
    const nav = host.getNavSlice()
    if (
      nav.rightStage.tabs.length === 0 &&
      !nav.rightCollapsed &&
      !nav.rightMaximized &&
      nav.workbenchParams === null
    ) {
      return
    }
    syncCurrentTabRightStage(nav, EMPTY_RIGHT_STAGE, false, false)
    host.patchNav({
      rightStage: EMPTY_RIGHT_STAGE,
      rightCollapsed: false,
      rightMaximized: false,
      focusedPanel: 'primary',
      workbenchParams: null,
    })
  }

  const openFilePreview = (opts: {
    conversationId: number
    path: string
    startLine?: number
    endLine?: number
    mode?: RightStageTabMode
  }): void => {
    if (!isInlineRightStageViewport()) {
      setActiveModal({
        kind: 'workspace-file',
        conversationId: opts.conversationId,
        path: opts.path,
        ...(opts.startLine !== undefined ? { startLine: opts.startLine } : {}),
        ...(opts.endLine !== undefined ? { endLine: opts.endLine } : {}),
      })
      return
    }
    const nav = host.getNavSlice()
    const frame: RightStageFrame = {
      kind: 'file',
      conversationId: opts.conversationId,
      path: opts.path,
      ...(opts.startLine !== undefined ? { startLine: opts.startLine } : {}),
      ...(opts.endLine !== undefined ? { endLine: opts.endLine } : {}),
    }
    const nextStage = openRightStageTab(nav.rightStage, frame, { mode: opts.mode ?? 'preview' })
    syncCurrentTabRightStage(nav, nextStage, false, nav.rightMaximized)
    host.patchNav({ rightStage: nextStage, rightCollapsed: false })
  }

  const openArtifactPreview = (opts: {
    artifactId: string
    conversationId?: number
    mode?: RightStageTabMode
  }): void => {
    if (!isInlineRightStageViewport()) {
      setActiveModal({
        kind: 'artifact-preview',
        artifactId: opts.artifactId,
        ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
      })
      return
    }
    const nav = host.getNavSlice()
    const frame: RightStageFrame = {
      kind: 'artifact',
      artifactId: opts.artifactId,
      ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
    }
    const nextStage = openRightStageTab(nav.rightStage, frame, { mode: opts.mode ?? 'preview' })
    syncCurrentTabRightStage(nav, nextStage, false, nav.rightMaximized)
    host.patchNav({ rightStage: nextStage, rightCollapsed: false })
  }

  const setRightMaximized = (maximized: boolean): void => {
    const nav = host.getNavSlice()
    const next = maximized && nav.rightOpen
    if (next === nav.rightMaximized) return
    syncCurrentTabRightStage(nav, nav.rightStage, nav.rightCollapsed, next)
    host.patchNav({
      rightMaximized: next,
      ...(next ? { focusedPanel: 'split' as const } : {}),
    })
  }

  const toggleRightMaximized = (): void => {
    setRightMaximized(!host.getNavSlice().rightMaximized)
  }

  const pruneConversationFromRightStage = (conversationId: number): void => {
    host.pruneConversationFromTabRightMemory(conversationId)
    const nav = host.getNavSlice()
    const nextStage = removeConversationFromRightStage(nav.rightStage, conversationId)
    if (nextStage !== nav.rightStage) {
      const nextCollapsed = nextStage.tabs.length === 0 ? false : nav.rightCollapsed
      const nextMaximized = nextCollapsed ? false : nav.rightMaximized
      syncCurrentTabRightStage(nav, nextStage, nextCollapsed, nextMaximized)
      host.patchNav({
        rightStage: nextStage,
        rightCollapsed: nextCollapsed,
        rightMaximized: nextMaximized,
      })
    }
  }

  const setWorkbenchOpen = (update: StoreUpdater<boolean>): void => {
    const nav = host.getNavSlice()
    const currentlyOpen = nav.rightOpen && isActiveRightWorkbench(nav.rightStage)
    const next = applyUpdater(currentlyOpen, update)
    if (next === currentlyOpen) return
    if (!next) {
      collapseRightStage()
      return
    }
    if (nav.rightStage.tabs.length > 0 && nav.rightCollapsed) {
      expandRightStage()
      return
    }
    openRightWorkbench()
  }

  const setWorkbenchTab = (update: StoreUpdater<string>): void => {
    const nav = host.getNavSlice()
    const currentTab = activeRightWorkbenchTab(nav.rightStage) ?? nav.workbenchTab
    const nextTab = normalizeWorkbenchTab(applyUpdater(currentTab, update))
    const active = activeRightStageFrame(nav.rightStage)
    let nextStage = nav.rightStage
    if (active?.kind === 'workbench') {
      nextStage = replaceActiveRightWorkbenchTab(nav.rightStage, nextTab)
    }
    if (nextStage !== nav.rightStage) {
      syncCurrentTabRightStage(nav, nextStage, nav.rightCollapsed, nav.rightMaximized)
    }
    const keepParams = nav.workbenchParams !== null && nextTab === nav.workbenchParams.tab
    host.patchNav({
      rightStage: nextStage,
      workbenchTab: nextTab,
      ...(!keepParams && nav.workbenchParams !== null ? { workbenchParams: null } : {}),
    })
  }

  const setActiveModal = (update: StoreUpdater<ActiveModal>): void => {
    const next = applyUpdater(host.getNavSlice().activeModal, update)
    // 顶层预览弹窗（文件/产物/命令面板）与统一右舞台正交：互不覆盖、各自按叠层关闭。
    host.patchNav({ activeModal: next })
  }

  const focusSearchAnchor = (anchorId: string): void => {
    const trimmed = anchorId.trim()
    if (trimmed === '') return
    searchFocusSeq += 1
    host.patchNav({ searchFocusAnchor: { anchorId: trimmed, seq: searchFocusSeq } })
  }

  const clearSearchFocusAnchor = (): void => {
    if (host.getNavSlice().searchFocusAnchor !== null) {
      host.patchNav({ searchFocusAnchor: null })
    }
  }

  const openTarget: StoreNavActions['openTarget'] = (target, opts) => {
    const conversations = host.getLiveState().conversations
    const resolved = typeof target === 'string' ? resolveTargetString(target, conversations) : target
    if (!resolved) {
      host.pushNotice({
        type: 'notification',
        level: 'warning',
        title: host.tt('shell.nav.targetNotReady'),
        body: typeof target === 'string' ? target : host.tt('shell.nav.invalidTarget'),
      })
      return
    }
    if (opts?.history !== undefined) host.setPendingHistoryMode(opts.history)
    if (resolved.kind !== 'agent') clearStandbyFocusRequest()
    const nav = host.getNavSlice()
    const resolvedReplaceTarget =
      opts?.replaceTarget === undefined
        ? undefined
        : typeof opts.replaceTarget === 'string'
          ? (resolveTargetString(opts.replaceTarget, conversations) ?? undefined)
          : opts.replaceTarget
    const patch: Partial<NavSlice> = {}
    if (opts?.split) {
      if (isDuplicateOfPrimaryTarget(resolved, nav.primaryTarget)) {
        if (resolvedReplaceTarget !== undefined) {
          const fromKey = rightStageFrameKey(resolvedReplaceTarget)
          const withoutFrom = closeRightStageTab(nav.rightStage, fromKey)
          if (withoutFrom !== nav.rightStage) {
            const nextCollapsed = withoutFrom.tabs.length === 0 ? false : nav.rightCollapsed
            const nextMaximized = nextCollapsed ? false : nav.rightMaximized
            syncCurrentTabRightStage(nav, withoutFrom, nextCollapsed, nextMaximized)
            const navAfterClose: NavSlice = {
              ...nav,
              rightStage: withoutFrom,
              rightCollapsed: nextCollapsed,
              rightMaximized: nextMaximized,
            }
            const dupPatch: Partial<NavSlice> = {
              rightStage: withoutFrom,
              rightCollapsed: nextCollapsed,
              rightMaximized: nextMaximized,
              focusedPanel: 'primary',
            }
            if (
              navAfterClose.rightStage.tabs.length > 0 &&
              !navAfterClose.rightCollapsed &&
              (!isInlineRightStageViewport() || navAfterClose.rightMaximized)
            ) {
              syncCurrentTabRightStage(navAfterClose, navAfterClose.rightStage, true, false)
              dupPatch.rightCollapsed = true
              dupPatch.rightMaximized = false
              dupPatch.workbenchParams = null
            }
            if (resolved.kind === 'conversation' && opts.highlightEntryId !== undefined) {
              dupPatch.highlightedEntry = {
                conversationId: resolved.conversationId,
                entryId: opts.highlightEntryId,
              }
            }
            host.patchNav(dupPatch)
            return
          }
        }
        revealPrimaryTargetFromSplit(
          nav,
          opts.focus !== false,
          resolved.kind === 'conversation' && opts.highlightEntryId !== undefined
            ? { conversationId: resolved.conversationId, entryId: opts.highlightEntryId }
            : undefined,
        )
        return
      }
      let nextStage: RightStageState
      const targetKey = rightStageFrameKey(resolved)
      const existingConv =
        resolved.kind === 'conversation'
          ? nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === targetKey)
          : undefined
      const frame: RightStageFrame =
        existingConv?.kind === 'conversation' ? existingConv : resolved
      if (resolvedReplaceTarget !== undefined) {
        const fromKey = rightStageFrameKey(resolvedReplaceTarget)
        nextStage = replaceRightStageTab(
          nav.rightStage,
          fromKey,
          frame,
          opts.tabMode !== undefined ? { mode: opts.tabMode } : undefined,
        )
      } else {
        nextStage = openRightStageTab(nav.rightStage, frame, { mode: opts.tabMode ?? 'pinned' })
      }
      patch.rightStage = nextStage
      patch.rightCollapsed = false
      if (opts.focus !== false) {
        patch.focusedPanel = 'split'
      }
      syncCurrentTabRightStage(nav, nextStage, false, nav.rightMaximized)
    } else {
      const primaryChanged = !isSameResolvedTarget(nav.primaryTarget, resolved)
      const outgoingTabKey = tabKeyOf(nav.primaryTarget)
      const incomingTabKey = tabKeyOf(resolved)
      const primarySlotChanged = outgoingTabKey !== incomingTabKey
      const replaceFromKey =
        resolvedReplaceTarget !== undefined
          ? tabKeyOf(resolvedReplaceTarget)
          : undefined
      if (opts?.focus !== false) {
        patch.focusedPanel = 'primary'
      }
      if (opts?.tabMode !== undefined || replaceFromKey !== undefined) {
        if (!primaryChanged && opts?.tabMode === 'pinned' && replaceFromKey === undefined) {
          host.pinWorkspaceTab(incomingTabKey)
        } else {
          host.preparePrimaryTabOpen({
            ...(opts?.tabMode !== undefined ? { mode: opts.tabMode } : {}),
            ...(replaceFromKey !== undefined ? { replaceTabKey: replaceFromKey } : {}),
          })
        }
      }
      if (primaryChanged) {
        patch.workbenchParams = null
      }
      patch.primaryTarget = resolved
      if (primarySlotChanged) {
        const isReplacingActiveSlot =
          replaceFromKey !== undefined && outgoingTabKey === replaceFromKey

        if (isReplacingActiveSlot) {
          // Transfer the replaced tab's companion right stage cleanly to the incoming slot.
          host.clearTabRightStage(outgoingTabKey)
          const migratedStage = excludePrimaryTargetFrame(nav.rightStage, resolved)
          const migratedCollapsed = migratedStage.tabs.length > 0 ? nav.rightCollapsed : false
          const migratedMaximized =
            migratedStage.tabs.length > 0 && !migratedCollapsed ? nav.rightMaximized : false
          if (migratedStage.tabs.length > 0) {
            host.setTabRightStage(incomingTabKey, migratedStage, migratedCollapsed, migratedMaximized)
          } else {
            host.clearTabRightStage(incomingTabKey)
          }
          if (!isSameRightStageState(nav.rightStage, migratedStage)) {
            patch.rightStage = migratedStage
          }
          if (nav.rightCollapsed !== migratedCollapsed) {
            patch.rightCollapsed = migratedCollapsed
          }
          if (nav.rightMaximized !== migratedMaximized) {
            patch.rightMaximized = migratedMaximized
          }
        } else {
          // Save outgoing tab's companion right stage for ALL 5 primary tab kinds.
          if (nav.rightStage.tabs.length > 0) {
            host.setTabRightStage(
              outgoingTabKey,
              nav.rightStage,
              nav.rightCollapsed,
              nav.rightCollapsed ? false : nav.rightMaximized,
            )
          } else {
            host.clearTabRightStage(outgoingTabKey)
          }

          if (replaceFromKey !== undefined && replaceFromKey !== incomingTabKey) {
            const migratedFromBg = host.getTabRightStage(replaceFromKey)
            host.clearTabRightStage(replaceFromKey)
            if (migratedFromBg !== undefined && host.getTabRightStage(incomingTabKey) === undefined) {
              host.setTabRightStage(
                incomingTabKey,
                migratedFromBg.stage,
                migratedFromBg.collapsed,
                migratedFromBg.maximized,
              )
            }
          }

          // Restore incoming tab's companion right stage for ALL 5 primary tab kinds.
          const restored = restoreRightStageForPrimary(
            host.getTabRightStage(incomingTabKey),
            resolved,
            isInlineRightStageViewport(),
          )
          if (!isSameRightStageState(nav.rightStage, restored.stage)) {
            patch.rightStage = restored.stage
          }
          if (nav.rightCollapsed !== restored.collapsed) {
            patch.rightCollapsed = restored.collapsed
          }
          if (nav.rightMaximized !== restored.maximized) {
            patch.rightMaximized = restored.maximized
          }
        }
      } else if (primaryChanged && nav.rightStage.tabs.length > 0) {
        const dedupedStage = excludePrimaryTargetFrame(nav.rightStage, resolved)
        if (!isSameRightStageState(nav.rightStage, dedupedStage)) {
          const nextCollapsed = dedupedStage.tabs.length > 0 ? nav.rightCollapsed : false
          const nextMaximized = dedupedStage.tabs.length > 0 && !nextCollapsed ? nav.rightMaximized : false
          if (dedupedStage.tabs.length > 0) {
            host.setTabRightStage(incomingTabKey, dedupedStage, nextCollapsed, nextMaximized)
          } else {
            host.clearTabRightStage(incomingTabKey)
          }
          patch.rightStage = dedupedStage
          if (nav.rightCollapsed !== nextCollapsed) {
            patch.rightCollapsed = nextCollapsed
          }
          if (nav.rightMaximized !== nextMaximized) {
            patch.rightMaximized = nextMaximized
          }
        }
      }
    }
    if (resolved.kind === 'conversation' && opts?.highlightEntryId) {
      patch.highlightedEntry = { conversationId: resolved.conversationId, entryId: opts.highlightEntryId }
    }
    host.patchNav(patch)
  }

  const buildSpaceTargetInput = (): SpaceTargetInput => {
    const live = host.getLiveState()
    const catalog = host.getCatalogSlice()
    return {
      conversations: live.conversations,
      profiles: catalog.profiles,
      plugins: live.plugins,
      assetsLoaded: catalog.profilesLoaded || catalog.assetsLoaded,
      grouped: host.getGroupedUi(),
    }
  }

  const openSpace = (space: SidebarSpace): void => {
    const resolution = resolveSpaceSwitch(
      space,
      host.getNavSlice().primaryTarget,
      host.getOpenTargetsByMru(),
      buildSpaceTargetInput(),
    )
    if (resolution.kind === 'already-in-space') return
    if (resolution.kind === 'unavailable') {
      host.pushNotice({
        type: 'notification',
        level: 'warning',
        title: host.tt('shell.nav.noOpenableEntry'),
        body: space === 'views' ? host.tt('shell.nav.noViewsBody') : host.tt('shell.nav.noConversationsBody'),
      })
      return
    }
    openTarget(resolution.target, { history: 'push' })
  }

  const setScreenParams = (
    patch: Record<string, string | undefined>,
    opts?: { split?: boolean; push?: boolean },
  ): void => {
    const { validEntries, invalidKeys } = partitionScreenParamsPatch(patch)
    for (const key of invalidKeys) {
      host.pushNotice({
        type: 'notification',
        level: 'warning',
        title: host.tt('shell.nav.invalidScreenParamTitle'),
        body: host.tt('shell.nav.invalidScreenParamBody', { key }),
      })
    }
    const nav = host.getNavSlice()
    const activeRight = activeRightStageFrame(nav.rightStage)
    const currentTarget = opts?.split
      ? activeRight !== undefined && (activeRight.kind === 'screen' || activeRight.kind === 'overview')
        ? activeRight
        : null
      : nav.primaryTarget
    if (validEntries.length === 0 || (currentTarget?.kind !== 'screen' && currentTarget?.kind !== 'overview')) return
    if (opts?.push) host.setPendingHistoryMode('push')
    if (opts?.split) {
      const nextRightTarget = applyScreenParamsPatch(currentTarget, validEntries)
      const nextStage = replaceRightFrameParams(nav.rightStage, nextRightTarget)
      syncCurrentTabRightStage(nav, nextStage, nav.rightCollapsed, nav.rightMaximized)
      host.patchNav({ rightStage: nextStage })
    } else {
      const nextPrimary = applyScreenParamsPatch(currentTarget, validEntries)
      const outgoingTabKey = tabKeyOf(nav.primaryTarget)
      const incomingTabKey = tabKeyOf(nextPrimary)
      if (outgoingTabKey !== incomingTabKey) {
        if (nav.rightStage.tabs.length > 0) {
          host.setTabRightStage(
            outgoingTabKey,
            nav.rightStage,
            nav.rightCollapsed,
            nav.rightCollapsed ? false : nav.rightMaximized,
          )
        } else {
          host.clearTabRightStage(outgoingTabKey)
        }
        const restored = restoreRightStageForPrimary(
          host.getTabRightStage(incomingTabKey),
          nextPrimary,
          isInlineRightStageViewport(),
        )
        const patch: Partial<NavSlice> = {
          primaryTarget: nextPrimary,
          workbenchParams: null,
        }
        if (!isSameRightStageState(nav.rightStage, restored.stage)) {
          patch.rightStage = restored.stage
        }
        if (nav.rightCollapsed !== restored.collapsed) {
          patch.rightCollapsed = restored.collapsed
        }
        if (nav.rightMaximized !== restored.maximized) {
          patch.rightMaximized = restored.maximized
        }
        host.patchNav(patch)
      } else {
        applyPrimaryTarget(nextPrimary)
      }
    }
  }

  const applyExternalLocation = (parsed: WorkspaceLocationState): void => {
    clearStandbyFocusRequest()
    host.setPendingHistoryMode(null)
    host.setLastSyncedLocation(parsed)
    const nav = host.getNavSlice()
    const outgoingTabKey = tabKeyOf(nav.primaryTarget)
    const incomingTabKey = tabKeyOf(parsed.primaryTarget)
    const samePrimarySlot = outgoingTabKey === incomingTabKey

    if (!samePrimarySlot) {
      if (nav.rightStage.tabs.length > 0) {
        host.setTabRightStage(
          outgoingTabKey,
          nav.rightStage,
          nav.rightCollapsed,
          nav.rightCollapsed ? false : nav.rightMaximized,
        )
      } else {
        host.clearTabRightStage(outgoingTabKey)
      }
    }

    let nextRightStage: RightStageState
    let nextRightCollapsed = false
    if (
      parsed.rightFrame === null ||
      isDuplicateOfPrimaryTarget(parsed.rightFrame, parsed.primaryTarget)
    ) {
      // Non-destructive URL sync: landing on a URL without `?right=` NEVER deletes a tab's saved
      // right stage — preserve the saved tabs collapsed so one click expands them back.
      if (samePrimarySlot && nav.rightStage.tabs.length > 0) {
        const preserved = excludePrimaryTargetFrame(nav.rightStage, parsed.primaryTarget)
        if (preserved.tabs.length > 0) {
          nextRightStage = preserved
          nextRightCollapsed = true
          host.setTabRightStage(incomingTabKey, nextRightStage, true, false)
        } else {
          nextRightStage = EMPTY_RIGHT_STAGE
          nextRightCollapsed = false
          host.clearTabRightStage(incomingTabKey)
        }
      } else if (!samePrimarySlot) {
        const remembered = host.getTabRightStage(incomingTabKey)
        const preserved =
          remembered !== undefined && remembered.stage.tabs.length > 0
            ? excludePrimaryTargetFrame(remembered.stage, parsed.primaryTarget)
            : EMPTY_RIGHT_STAGE
        if (preserved.tabs.length > 0) {
          nextRightStage = preserved
          nextRightCollapsed = true
          host.setTabRightStage(incomingTabKey, preserved, true, false)
        } else {
          nextRightStage = EMPTY_RIGHT_STAGE
          nextRightCollapsed = false
        }
      } else {
        nextRightStage = EMPTY_RIGHT_STAGE
        nextRightCollapsed = false
      }
    } else {
      let baseStage: RightStageState
      if (samePrimarySlot) {
        baseStage = excludePrimaryTargetFrame(nav.rightStage, parsed.primaryTarget)
      } else {
        const remembered = host.getTabRightStage(incomingTabKey)
        baseStage =
          remembered !== undefined
            ? excludePrimaryTargetFrame(remembered.stage, parsed.primaryTarget)
            : EMPTY_RIGHT_STAGE
      }
      const key = rightStageFrameKey(parsed.rightFrame)
      const mode: RightStageTabMode = baseStage.previewKey === key ? 'preview' : 'pinned'
      nextRightStage = openRightStageTab(baseStage, parsed.rightFrame, { mode })
      nextRightCollapsed = false
      host.setTabRightStage(incomingTabKey, nextRightStage, false, false)
    }

    const activeWbTab = activeRightWorkbenchTab(nextRightStage)
    host.patchNav({
      primaryTarget: parsed.primaryTarget,
      rightStage: nextRightStage,
      rightCollapsed: nextRightCollapsed,
      rightMaximized: false,
      ...(activeWbTab !== undefined ? { workbenchTab: activeWbTab } : {}),
      activeModal: parsed.activeModal,
    })
  }

  const performHomeLanding = (initialLocation: WorkspaceLocationState): void => {
    if (!isSameLocationState(host.getLocationState(), initialLocation)) return
    const input = buildSpaceTargetInput()
    const restored = host.resolveHomeLandingCandidate(input, isInlineRightStageViewport())
    if (restored !== null) {
      host.setPendingHistoryMode('replace')
      clearStandbyFocusRequest()
      if (restored.rightStage.tabs.length > 0) {
        host.setTabRightStage(
          restored.tabKey,
          restored.rightStage,
          restored.rightCollapsed,
          restored.rightMaximized,
        )
      } else {
        host.clearTabRightStage(restored.tabKey)
      }
      const activeWbTab = activeRightWorkbenchTab(restored.rightStage)
      host.patchNav({
        primaryTarget: restored.target,
        rightStage: restored.rightStage,
        rightCollapsed: restored.rightCollapsed,
        rightMaximized: restored.rightMaximized,
        focusedPanel: restored.rightMaximized ? 'split' : 'primary',
        workbenchParams: null,
        ...(activeWbTab !== undefined ? { workbenchTab: activeWbTab } : {}),
      })
      return
    }
    const home = defaultSpaceTarget('conversations', input)
    if (home === null) return
    openTarget(home, { history: 'replace' })
  }

  const stepHighlightedEntry = (): void => {
    const current = host.getNavSlice().highlightedEntry
    if (current === null) return
    const detail = host.getLiveState().conversationDetails[current.conversationId]
    if (!detail) return
    const matched = detail.entries.find((entry) => entryMatchesReference(entry, current.entryId))
    if (matched) {
      if (matched.id !== current.entryId) {
        host.patchNav({ highlightedEntry: { ...current, entryId: matched.id } })
        return
      }
      host.requests.delay(() => {
        if (host.getNavSlice().highlightedEntry === current) {
          host.patchNav({ highlightedEntry: null })
        }
      }, 5000)
    } else if (detail.nextCursor && !host.getLoadErrorsMap()[`history:${detail.id}`]) {
      void host.loadEarlierEntries(detail.id, { quiet: true })
    } else if (!detail.nextCursor) {
      host.pushNotice({
        type: 'notification',
        level: 'warning',
        title: host.tt('shell.nav.searchEntryGone'),
        target: { kind: 'conversation', conversationId: detail.id },
      })
      host.patchNav({ highlightedEntry: null })
    }
  }

  const clearEscAbortPrompt = (): void => {
    clearEscTimer()
    host.runInBatch(() => {
      if (host.getNavSlice().pendingEscAbortConversationId !== null) {
        host.patchNav({ pendingEscAbortConversationId: null })
      }
      if (host.getNotices().some((item) => item.id === ESC_ABORT_NOTICE_ID)) {
        host.setNotices((prev) => prev.filter((item) => item.id !== ESC_ABORT_NOTICE_ID))
      }
    })
  }

  const armEscAbortPrompt = (conversationId: number): void => {
    clearEscTimer()
    host.runInBatch(() => {
      host.patchNav({ pendingEscAbortConversationId: conversationId })
      host.setNotices((prev) => [
        ...prev.filter((item) => item.id !== ESC_ABORT_NOTICE_ID),
        {
          id: ESC_ABORT_NOTICE_ID,
          type: 'notification',
          level: 'warning',
          title: host.tt('shell.esc.confirmTitle'),
          body: host.tt('shell.esc.confirmBody'),
          target: { kind: 'conversation', conversationId },
          createdAt: Date.now(),
        },
      ])
    })

    escAbortTimer = setTimeout(() => {
      escAbortTimer = null
      clearEscAbortPrompt()
    }, options.escAbortWindowMs)
    const timerHandle = escAbortTimer as unknown as { unref?: () => void }
    timerHandle.unref?.()
  }

  const confirmOrArmEscAbort = (conversationId: number): void => {
    if (host.getNavSlice().pendingEscAbortConversationId === conversationId) {
      clearEscAbortPrompt()
      void conversationsApi.abort(conversationId).catch((error: unknown) => {
        host.pushNotice({
          type: 'notification',
          level: 'error',
          title: host.tt('shell.esc.abortFailedTitle'),
          body: errorText(error),
          target: { kind: 'conversation', conversationId },
        })
      })
    } else {
      armEscAbortPrompt(conversationId)
    }
  }

  return {
    clearEscTimer,
    reconcileEscAbort,
    applyPrimaryTarget,
    setFocusedPanel,
    setSidebarCollapsed,
    toggleSidebarCollapsed,
    openRightConversation,
    openRightWorkbench,
    collapseRightStage,
    expandRightStage,
    activateRightTab,
    pinRightTab,
    reorderRightTab,
    closeRightTab,
    closeOtherRightTabs,
    closeRightTabsToRight,
    promoteRightTargetToPrimary,
    openFilePreview,
    openArtifactPreview,
    closeRightStage,
    setRightMaximized,
    toggleRightMaximized,
    pruneConversationFromRightStage,
    setWorkbenchOpen,
    setWorkbenchTab,
    setActiveModal,
    focusSearchAnchor,
    clearSearchFocusAnchor,
    openTarget,
    openSpace,
    setScreenParams,
    applyExternalLocation,
    performHomeLanding,
    stepHighlightedEntry,
    clearEscAbortPrompt,
    confirmOrArmEscAbort,
  }
}
