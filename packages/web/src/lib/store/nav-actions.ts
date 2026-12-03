/**
 * Navigation, space memory, unified right-stage stack, search-highlight, and double-Esc
 * abort state machine for HelmxExternalStore.
 */
import type { ConversationSummary, LocalizedText } from '@helmx/protocol/browser'
import type { WebMessageKey } from '../../i18n/catalog.js'
import {
  isConversationAbortable,
  persistSidebarCollapsed,
} from '../../shell/shortcuts-model.js'
import { activeTargetForPanel, resolveFocusedPanel } from '../panel-focus.js'
import { conversationsApi } from '../api.js'
import { clearStandbyFocusRequest } from '../../conversation/standby-model.js'
import {
  activateRightStageTab,
  activeRightConversationId,
  activeRightStageFrame,
  activeRightWorkbenchTab,
  CHAT_SURFACE_TAB,
  closeOtherRightStageTabs,
  closeRightStageTab,
  closeRightStageTabsToRight,
  EMPTY_RIGHT_STAGE,
  getRememberedConversationRightStage,
  isActiveRightWorkbench,
  isCompanionRightStage,
  isSameRightStageState,
  normalizeWorkbenchTab,
  openRightStageTab,
  pinRightStageTab,
  pruneConversationFromRightStageMemory,
  removeConversationFromRightStage,
  replaceActiveRightWorkbenchTab,
  replaceRightFrameParams,
  rightStageFrameAsResolvedTarget,
  rightStageFrameKey,
  setRememberedConversationRightStage,
  updateActiveRightConversationTab,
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
  spaceForTarget,
  type ActiveModal,
  type FocusedPanel,
  type GroupedUiSpecs,
  type ResolvedTarget,
  type SidebarSpace,
  type ToastNotice,
} from '../types.js'
import { isSameLocationState, type WorkspaceLocationState } from '../url-hash-model.js'
import { applyUpdater, emptyPlan, ESC_ABORT_NOTICE_ID } from './helpers.js'
import type { CatalogSlice, NavSlice, NotifyPlan, StoreUpdater } from './types.js'

export interface StoreNavHost {
  readonly requests: StoreRequestManager
  setLastSyncedLocation(location: WorkspaceLocationState): void
  setPendingHistoryMode(mode: 'push' | 'replace' | null): void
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
  emit(plan: NotifyPlan): void
  patchNav(patch: Partial<NavSlice>, plan?: NotifyPlan, deferEmit?: boolean): void
  setNotices(update: StoreUpdater<ToastNotice[]>, plan?: NotifyPlan, deferEmit?: boolean): void
  pushNotice(notice: Omit<ToastNotice, 'id' | 'createdAt'>): void
  loadEarlierEntries(id: number, opts?: { quiet?: boolean }): Promise<void>
}

export interface StoreNavActions {
  rememberSpaceTarget: (target: ResolvedTarget) => void
  resetSpaceMemory: (initial?: Partial<Record<SidebarSpace, ResolvedTarget>>) => void
  rememberConversationRightStage: (conversationId: number, stage: RightStageState) => void
  resetConversationRightMemory: () => void
  clearEscTimer: () => void
  reconcileEscAbort: (plan: NotifyPlan) => void
  applyPrimaryTarget: (target: ResolvedTarget) => void
  setFocusedPanel: (panel: FocusedPanel) => void
  setSidebarCollapsed: (collapsed: boolean) => void
  toggleSidebarCollapsed: () => void
  openRightConversation: (conversationId: number) => void
  openRightWorkbench: (options?: { tab?: string; conversationId?: number; params?: Record<string, unknown> }) => void
  setRightConversationTab: (tab: string) => void
  activateRightTab: (key: string) => void
  pinRightTab: (key: string) => void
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
    opts?: { split?: boolean; highlightEntryId?: string; history?: 'push' | 'replace' },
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

export function createStoreNavActions(
  host: StoreNavHost,
  options: { escAbortWindowMs: number },
): StoreNavActions {
  let spaceMemory: Partial<Record<SidebarSpace, ResolvedTarget>> = {}
  const conversationRightMemory = new Map<number, RightStageState>()
  let escAbortTimer: ReturnType<typeof setTimeout> | null = null
  let searchFocusSeq = 0

  const clearEscTimer = (): void => {
    if (escAbortTimer !== null) {
      clearTimeout(escAbortTimer)
      escAbortTimer = null
    }
  }

  /**
   * 空间记忆写入的唯一入口：boot 初始化、程序导航与 hashchange 同步全部经此收敛；
   * `#/overview` 归属 conversations 空间，切去设置/视图再点回对话可原地恢复总览。
   */
  const rememberSpaceTarget = (target: ResolvedTarget): void => {
    spaceMemory[spaceForTarget(target)] = target
  }

  const resetSpaceMemory = (initial: Partial<Record<SidebarSpace, ResolvedTarget>> = {}): void => {
    spaceMemory = { ...initial }
  }

  const rememberConversationRightStage = (conversationId: number, stage: RightStageState): void => {
    setRememberedConversationRightStage(conversationRightMemory, conversationId, stage)
  }

  const resetConversationRightMemory = (): void => {
    conversationRightMemory.clear()
  }

  const syncCurrentConversationRightStage = (nav: NavSlice, nextStage: RightStageState): void => {
    if (nav.primaryTarget.kind !== 'conversation') return
    const conversations = host.getLiveState().conversations
    if (nextStage.tabs.length === 0) {
      if (
        nav.rightStage.tabs.length === 0 ||
        isCompanionRightStage(nav.rightStage, nav.primaryTarget.conversationId, conversations)
      ) {
        conversationRightMemory.delete(nav.primaryTarget.conversationId)
      }
      return
    }
    if (
      isInlineRightStageViewport() &&
      isCompanionRightStage(nextStage, nav.primaryTarget.conversationId, conversations)
    ) {
      setRememberedConversationRightStage(conversationRightMemory, nav.primaryTarget.conversationId, nextStage)
    }
  }

  const resolveActiveStageConversationId = (): number | undefined => {
    const nav = host.getNavSlice()
    const focused = resolveFocusedPanel(nav.focusedPanel, nav.rightOpen)
    const activeTarget = activeTargetForPanel(nav.primaryTarget, nav.rightTarget, focused, nav.rightOpen)
    if (activeTarget.kind === 'conversation') return activeTarget.conversationId
    const activeRightConvId = activeRightConversationId(nav.rightStage)
    if (activeRightConvId !== undefined) return activeRightConvId
    const fallbackTarget = focused === 'split' ? nav.primaryTarget : nav.rightTarget
    if (fallbackTarget?.kind === 'conversation') return fallbackTarget.conversationId
    return undefined
  }

  const reconcileEscAbort = (plan: NotifyPlan): void => {
    const nav = host.getNavSlice()
    const pendingId = nav.pendingEscAbortConversationId
    if (pendingId === null) return
    const activeTarget = activeTargetForPanel(nav.primaryTarget, nav.rightTarget, nav.focusedPanel, nav.rightOpen)
    const targetInvalid = activeTarget.kind !== 'conversation' || activeTarget.conversationId !== pendingId
    const conv = host.getConversationSummary(pendingId) ?? host.getLiveState().conversationDetails[pendingId]
    if (!targetInvalid && isConversationAbortable(conv)) return

    clearEscTimer()
    host.patchNav({ pendingEscAbortConversationId: null }, plan, true)
    if (host.getNotices().some((item) => item.id === ESC_ABORT_NOTICE_ID)) {
      host.setNotices((prev) => prev.filter((item) => item.id !== ESC_ABORT_NOTICE_ID), plan, true)
    }
  }

  const applyPrimaryTarget = (target: ResolvedTarget): void => {
    rememberSpaceTarget(target)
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

  const openRightConversation = (conversationId: number): void => {
    const nav = host.getNavSlice()
    const key = `c:${conversationId}`
    const existing = nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === key)
    const frame: RightStageFrame = existing ?? { kind: 'conversation', conversationId }
    const nextStage = openRightStageTab(nav.rightStage, frame, { mode: 'pinned' })
    syncCurrentConversationRightStage(nav, nextStage)
    host.patchNav({ rightStage: nextStage, focusedPanel: 'split' })
  }

  const openRightWorkbench = (opts?: { tab?: string; conversationId?: number; params?: Record<string, unknown> }): void => {
    const nav = host.getNavSlice()
    const active = activeRightStageFrame(nav.rightStage)
    const tab = normalizeWorkbenchTab(opts?.tab ?? activeRightWorkbenchTab(nav.rightStage) ?? nav.workbenchTab)
    let nextStage: RightStageState
    if (
      active?.kind === 'conversation' &&
      (opts?.conversationId === undefined || opts.conversationId === active.conversationId)
    ) {
      nextStage = updateActiveRightConversationTab(nav.rightStage, tab)
    } else {
      const stageConvId = resolveActiveStageConversationId()
      const underlyingConvId = activeRightConversationId(nav.rightStage)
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
      nextStage = openRightStageTab(nav.rightStage, nextFrame, { mode: 'pinned' })
    }
    const nextParams =
      opts?.params !== undefined
        ? {
            tab,
            ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
            params: Object.freeze({ ...opts.params }),
          }
        : null
    syncCurrentConversationRightStage(nav, nextStage)
    host.patchNav({ rightStage: nextStage, workbenchTab: tab, workbenchParams: nextParams })
  }

  const setRightConversationTab = (tab: string): void => {
    const nav = host.getNavSlice()
    const active = activeRightStageFrame(nav.rightStage)
    if (active?.kind !== 'conversation') return
    const nextStage = updateActiveRightConversationTab(nav.rightStage, tab)
    if (nextStage !== nav.rightStage) {
      syncCurrentConversationRightStage(nav, nextStage)
    }
    host.patchNav({
      rightStage: nextStage,
      ...(tab !== CHAT_SURFACE_TAB ? { workbenchTab: normalizeWorkbenchTab(tab) } : {}),
    })
  }

  const applyRightStageUpdate = (nav: NavSlice, nextStage: RightStageState): void => {
    if (nextStage === nav.rightStage) return
    syncCurrentConversationRightStage(nav, nextStage)
    const activeWbTab = activeRightWorkbenchTab(nextStage)
    const keepParams = nav.workbenchParams !== null && activeWbTab === nav.workbenchParams.tab
    host.patchNav({
      rightStage: nextStage,
      ...(activeWbTab !== undefined ? { workbenchTab: activeWbTab } : {}),
      ...(!keepParams && nav.workbenchParams !== null ? { workbenchParams: null } : {}),
    })
  }

  const activateRightTab = (key: string): void => {
    const nav = host.getNavSlice()
    applyRightStageUpdate(nav, activateRightStageTab(nav.rightStage, key))
  }

  const pinRightTab = (key: string): void => {
    const nav = host.getNavSlice()
    const nextStage = pinRightStageTab(nav.rightStage, key)
    if (nextStage === nav.rightStage) return
    syncCurrentConversationRightStage(nav, nextStage)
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

    const conversations = host.getLiveState().conversations
    const frameKey = rightStageFrameKey(frame)
    const inlineDesktop = isInlineRightStageViewport()
    const outgoingPrimaryId =
      nav.primaryTarget.kind === 'conversation' ? nav.primaryTarget.conversationId : undefined
    const sameTarget = isSameResolvedTarget(nav.primaryTarget, nextPrimary)
    const wasCompanion =
      outgoingPrimaryId !== undefined &&
      !sameTarget &&
      isCompanionRightStage(nav.rightStage, outgoingPrimaryId, conversations)

    if (wasCompanion && inlineDesktop && outgoingPrimaryId !== undefined) {
      setRememberedConversationRightStage(conversationRightMemory, outgoingPrimaryId, nav.rightStage)
    }

    rememberSpaceTarget(nextPrimary)

    let nextRightStage: RightStageState
    const preservedWbTab = frame.kind === 'conversation' ? frame.tab : undefined
    const withoutPromoted = closeRightStageTab(nav.rightStage, frameKey)
    if (preservedWbTab !== undefined) {
      const base = wasCompanion ? EMPTY_RIGHT_STAGE : withoutPromoted
      nextRightStage = openRightStageTab(
        base,
        { kind: 'workbench', tab: preservedWbTab },
        { mode: 'pinned' },
      )
    } else if (wasCompanion || withoutPromoted.tabs.length === 0) {
      if (inlineDesktop && nextPrimary.kind === 'conversation') {
        const remembered =
          getRememberedConversationRightStage(conversationRightMemory, nextPrimary.conversationId) ??
          EMPTY_RIGHT_STAGE
        nextRightStage = removeConversationFromRightStage(remembered, nextPrimary.conversationId)
      } else {
        nextRightStage = EMPTY_RIGHT_STAGE
      }
    } else {
      nextRightStage = withoutPromoted
    }

    if (inlineDesktop && nextPrimary.kind === 'conversation') {
      if (preservedWbTab !== undefined) {
        setRememberedConversationRightStage(
          conversationRightMemory,
          nextPrimary.conversationId,
          nextRightStage,
        )
      } else if (nextRightStage.tabs.length === 0) {
        conversationRightMemory.delete(nextPrimary.conversationId)
      }
    }

    host.patchNav({
      primaryTarget: nextPrimary,
      rightStage: nextRightStage,
      rightMaximized: false,
      focusedPanel: 'primary',
      workbenchParams: null,
    })
  }

  const closeRightStage = (): void => {
    const nav = host.getNavSlice()
    if (nav.rightStage.tabs.length === 0 && !nav.rightMaximized && nav.workbenchParams === null) return
    syncCurrentConversationRightStage(nav, EMPTY_RIGHT_STAGE)
    host.patchNav({ rightStage: EMPTY_RIGHT_STAGE, rightMaximized: false, focusedPanel: 'primary', workbenchParams: null })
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
    syncCurrentConversationRightStage(nav, nextStage)
    host.patchNav({ rightStage: nextStage })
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
    syncCurrentConversationRightStage(nav, nextStage)
    host.patchNav({ rightStage: nextStage })
  }

  const setRightMaximized = (maximized: boolean): void => {
    const nav = host.getNavSlice()
    const next = maximized && nav.rightOpen
    if (next === nav.rightMaximized) return
    host.patchNav({
      rightMaximized: next,
      ...(next ? { focusedPanel: 'split' as const } : {}),
    })
  }

  const toggleRightMaximized = (): void => {
    setRightMaximized(!host.getNavSlice().rightMaximized)
  }

  const pruneConversationFromRightStage = (conversationId: number): void => {
    pruneConversationFromRightStageMemory(conversationRightMemory, conversationId)
    const nav = host.getNavSlice()
    const nextStage = removeConversationFromRightStage(nav.rightStage, conversationId)
    if (nextStage !== nav.rightStage) {
      syncCurrentConversationRightStage(nav, nextStage)
      host.patchNav({ rightStage: nextStage })
    }
  }

  const setWorkbenchOpen = (update: StoreUpdater<boolean>): void => {
    const nav = host.getNavSlice()
    const currentlyOpen = isActiveRightWorkbench(nav.rightStage)
    const next = applyUpdater(currentlyOpen, update)
    if (next === currentlyOpen) return
    if (next) {
      openRightWorkbench()
      return
    }
    const active = activeRightStageFrame(nav.rightStage)
    if (active?.kind === 'conversation' && active.tab !== undefined) {
      setRightConversationTab(CHAT_SURFACE_TAB)
      return
    }
    let nextStage = nav.rightStage
    for (const frame of nav.rightStage.tabs) {
      if (frame.kind === 'workbench') {
        nextStage = closeRightStageTab(nextStage, rightStageFrameKey(frame))
      }
    }
    if (nextStage !== nav.rightStage) {
      applyRightStageUpdate(nav, nextStage)
    } else if (nav.workbenchParams !== null) {
      host.patchNav({ workbenchParams: null })
    }
  }

  const setWorkbenchTab = (update: StoreUpdater<string>): void => {
    const nav = host.getNavSlice()
    const currentTab = activeRightWorkbenchTab(nav.rightStage) ?? nav.workbenchTab
    const nextTab = normalizeWorkbenchTab(applyUpdater(currentTab, update))
    const active = activeRightStageFrame(nav.rightStage)
    let nextStage = nav.rightStage
    if (active?.kind === 'conversation') {
      nextStage = updateActiveRightConversationTab(nav.rightStage, nextTab)
    } else if (active?.kind === 'workbench') {
      nextStage = replaceActiveRightWorkbenchTab(nav.rightStage, nextTab)
    }
    if (nextStage !== nav.rightStage) {
      syncCurrentConversationRightStage(nav, nextStage)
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

  const openTarget = (
    target: string | ResolvedTarget,
    opts?: { split?: boolean; highlightEntryId?: string; history?: 'push' | 'replace' },
  ): void => {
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
    const patch: Partial<NavSlice> = {}
    if (opts?.split) {
      const targetKey = rightStageFrameKey(resolved)
      const existingConv =
        resolved.kind === 'conversation'
          ? nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === targetKey)
          : undefined
      const frame: RightStageFrame =
        existingConv?.kind === 'conversation' ? existingConv : resolved
      const nextStage = openRightStageTab(nav.rightStage, frame, { mode: 'pinned' })
      patch.rightStage = nextStage
      if (
        nav.primaryTarget.kind === 'conversation' &&
        isInlineRightStageViewport() &&
        isCompanionRightStage(nextStage, nav.primaryTarget.conversationId, conversations)
      ) {
        setRememberedConversationRightStage(conversationRightMemory, nav.primaryTarget.conversationId, nextStage)
      }
    } else {
      const primaryChanged = !isSameResolvedTarget(nav.primaryTarget, resolved)
      if (primaryChanged) {
        patch.workbenchParams = null
        patch.rightMaximized = false
      }
      rememberSpaceTarget(resolved)
      patch.primaryTarget = resolved
      if (primaryChanged) {
        const inlineDesktop = isInlineRightStageViewport()
        const outgoingPrimaryId = nav.primaryTarget.kind === 'conversation' ? nav.primaryTarget.conversationId : undefined
        const currentIsCompanion =
          nav.rightStage.tabs.length > 0 && isCompanionRightStage(nav.rightStage, outgoingPrimaryId, conversations)
        if (currentIsCompanion && inlineDesktop && outgoingPrimaryId !== undefined) {
          setRememberedConversationRightStage(conversationRightMemory, outgoingPrimaryId, nav.rightStage)
        }
        if (nav.rightStage.tabs.length === 0 || currentIsCompanion) {
          const nextRightStage =
            inlineDesktop && resolved.kind === 'conversation'
              ? removeConversationFromRightStage(
                  getRememberedConversationRightStage(conversationRightMemory, resolved.conversationId) ?? EMPTY_RIGHT_STAGE,
                  resolved.conversationId,
                )
              : EMPTY_RIGHT_STAGE
          if (!isSameRightStageState(nav.rightStage, nextRightStage)) {
            patch.rightStage = nextRightStage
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
    const resolution = resolveSpaceSwitch(space, host.getNavSlice().primaryTarget, spaceMemory, buildSpaceTargetInput())
    if (resolution.kind === 'already-in-space') return
    if (resolution.clearStaleMemory) delete spaceMemory[space]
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
      host.patchNav({ rightStage: replaceRightFrameParams(nav.rightStage, nextRightTarget) })
    } else {
      applyPrimaryTarget(applyScreenParamsPatch(currentTarget, validEntries))
    }
  }

  const applyExternalLocation = (parsed: WorkspaceLocationState): void => {
    clearStandbyFocusRequest()
    host.setPendingHistoryMode(null)
    host.setLastSyncedLocation(parsed)
    rememberSpaceTarget(parsed.primaryTarget)
    const nav = host.getNavSlice()
    const conversations = host.getLiveState().conversations
    const inlineDesktop = isInlineRightStageViewport()
    const samePrimary = isSameResolvedTarget(nav.primaryTarget, parsed.primaryTarget)
    if (!samePrimary && nav.primaryTarget.kind === 'conversation' && inlineDesktop) {
      if (isCompanionRightStage(nav.rightStage, nav.primaryTarget.conversationId, conversations)) {
        setRememberedConversationRightStage(conversationRightMemory, nav.primaryTarget.conversationId, nav.rightStage)
      }
    }

    let nextRightStage: RightStageState
    if (parsed.rightFrame === null) {
      nextRightStage = EMPTY_RIGHT_STAGE
      if (parsed.primaryTarget.kind === 'conversation' && inlineDesktop) {
        conversationRightMemory.delete(parsed.primaryTarget.conversationId)
      }
    } else {
      let baseStage: RightStageState
      if (samePrimary) {
        baseStage = nav.rightStage
      } else if (parsed.primaryTarget.kind === 'conversation' && inlineDesktop) {
        const remembered =
          getRememberedConversationRightStage(conversationRightMemory, parsed.primaryTarget.conversationId) ??
          EMPTY_RIGHT_STAGE
        baseStage = removeConversationFromRightStage(remembered, parsed.primaryTarget.conversationId)
      } else {
        baseStage = EMPTY_RIGHT_STAGE
      }
      const key = rightStageFrameKey(parsed.rightFrame)
      const mode: RightStageTabMode = baseStage.previewKey === key ? 'preview' : 'pinned'
      nextRightStage = openRightStageTab(baseStage, parsed.rightFrame, { mode })
      if (
        parsed.primaryTarget.kind === 'conversation' &&
        inlineDesktop &&
        isCompanionRightStage(nextRightStage, parsed.primaryTarget.conversationId, conversations)
      ) {
        setRememberedConversationRightStage(
          conversationRightMemory,
          parsed.primaryTarget.conversationId,
          nextRightStage,
        )
      }
    }

    const activeWbTab = activeRightWorkbenchTab(nextRightStage)
    host.patchNav({
      primaryTarget: parsed.primaryTarget,
      rightStage: nextRightStage,
      rightMaximized: false,
      ...(activeWbTab !== undefined ? { workbenchTab: activeWbTab } : {}),
      activeModal: parsed.activeModal,
    })
  }

  const performHomeLanding = (initialLocation: WorkspaceLocationState): void => {
    if (!isSameLocationState(host.getLocationState(), initialLocation)) return
    const input = buildSpaceTargetInput()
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
    const plan = emptyPlan()
    if (host.getNavSlice().pendingEscAbortConversationId !== null) {
      host.patchNav({ pendingEscAbortConversationId: null }, plan, true)
    }
    if (host.getNotices().some((item) => item.id === ESC_ABORT_NOTICE_ID)) {
      host.setNotices((prev) => prev.filter((item) => item.id !== ESC_ABORT_NOTICE_ID), plan, true)
    }
    host.emit(plan)
  }

  const armEscAbortPrompt = (conversationId: number): void => {
    clearEscTimer()
    const plan = emptyPlan()
    host.patchNav({ pendingEscAbortConversationId: conversationId }, plan, true)
    host.setNotices(
      (prev) => [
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
      ],
      plan,
      true,
    )
    host.emit(plan)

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
    rememberSpaceTarget,
    resetSpaceMemory,
    rememberConversationRightStage,
    resetConversationRightMemory,
    clearEscTimer,
    reconcileEscAbort,
    applyPrimaryTarget,
    setFocusedPanel,
    setSidebarCollapsed,
    toggleSidebarCollapsed,
    openRightConversation,
    openRightWorkbench,
    setRightConversationTab,
    activateRightTab,
    pinRightTab,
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
