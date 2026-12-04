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
  commitRightStageStandbyTab,
  EMPTY_RIGHT_STAGE,
  getRememberedConversationRightStage,
  isActiveRightWorkbench,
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
  type RememberedConversationRightStage,
  type RightStageFrame,
  type RightStageState,
  type RightStageTabMode,
} from '../right-stage-model.js'
import { errorText } from '../error-text.js'
import { entryMatchesReference, type LiveState } from '../live-state.js'
import type { StoreRequestManager } from '../request-manager.js'
import {
  activeBaseSpaceForTarget,
  applyScreenParamsPatch,
  collectQuickEntryScreenKeys,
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
import { applyUpdater, emptyPlan, ESC_ABORT_NOTICE_ID } from './helpers.js'
import type { CatalogSlice, NavSlice, NotifyPlan, StoreUpdater } from './types.js'

export interface StoreNavHost {
  readonly requests: StoreRequestManager
  setLastSyncedLocation(location: WorkspaceLocationState): void
  setPendingHistoryMode(mode: 'push' | 'replace' | null): void
  preparePrimaryTabOpen(opts: { mode?: 'preview' | 'pinned'; committedFromStandbyProfileId?: string }): void
  pinWorkspaceTab(key: string): void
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
  rememberConversationRightStage: (conversationId: number, stage: RightStageState, collapsed?: boolean) => void
  resetConversationRightMemory: () => void
  clearEscTimer: () => void
  reconcileEscAbort: (plan: NotifyPlan) => void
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
      highlightEntryId?: string
      history?: 'push' | 'replace'
      tabMode?: 'preview' | 'pinned'
      committedFromStandbyProfileId?: string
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

export function createStoreNavActions(
  host: StoreNavHost,
  options: { escAbortWindowMs: number },
): StoreNavActions {
  let spaceMemory: Partial<Record<SidebarSpace, ResolvedTarget>> = {}
  const conversationRightMemory = new Map<number, RememberedConversationRightStage>()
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
   * `#/overview` 归属 conversations 空间，切去设置/视图再点回对话可原地恢复总览；
   * 独立 `quickEntry` 视图不写入基础空间记忆，避免覆盖 `views` 原停留位置。
   */
  const rememberSpaceTarget = (target: ResolvedTarget): void => {
    const live = host.getLiveState()
    const quickKeys = collectQuickEntryScreenKeys(host.getGroupedUi(), live.conversations, live.plugins)
    const space = activeBaseSpaceForTarget(target, quickKeys)
    if (space === null) return
    spaceMemory[space] = target
  }

  const resetSpaceMemory = (initial: Partial<Record<SidebarSpace, ResolvedTarget>> = {}): void => {
    spaceMemory = { ...initial }
  }

  const rememberConversationRightStage = (
    conversationId: number,
    stage: RightStageState,
    collapsed = false,
  ): void => {
    setRememberedConversationRightStage(conversationRightMemory, conversationId, stage, collapsed)
  }

  const resetConversationRightMemory = (): void => {
    conversationRightMemory.clear()
  }

  const syncCurrentConversationRightStage = (
    nav: NavSlice,
    nextStage: RightStageState,
    nextCollapsed: boolean,
  ): void => {
    if (nav.primaryTarget.kind !== 'conversation') return
    if (nextStage.tabs.length === 0) {
      conversationRightMemory.delete(nav.primaryTarget.conversationId)
      return
    }
    if (isInlineRightStageViewport()) {
      setRememberedConversationRightStage(
        conversationRightMemory,
        nav.primaryTarget.conversationId,
        nextStage,
        nextCollapsed,
      )
    }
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
    syncCurrentConversationRightStage(nav, nextStage, false)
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
    syncCurrentConversationRightStage(nav, nextStage, false)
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
    syncCurrentConversationRightStage(nav, nextStage, effectiveCollapsed)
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
    syncCurrentConversationRightStage(nav, nextStage, nav.rightCollapsed)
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
    const outgoingPrimaryId =
      nav.primaryTarget.kind === 'conversation' ? nav.primaryTarget.conversationId : undefined
    const sameTarget = isSameResolvedTarget(nav.primaryTarget, nextPrimary)
    const withoutPromoted = closeRightStageTab(nav.rightStage, frameKey)

    if (inlineDesktop && outgoingPrimaryId !== undefined && !sameTarget) {
      if (withoutPromoted.tabs.length > 0) {
        setRememberedConversationRightStage(
          conversationRightMemory,
          outgoingPrimaryId,
          withoutPromoted,
          false,
        )
      } else {
        conversationRightMemory.delete(outgoingPrimaryId)
      }
    }

    rememberSpaceTarget(nextPrimary)

    let nextRightStage = EMPTY_RIGHT_STAGE
    let nextRightCollapsed = false
    if (sameTarget) {
      nextRightStage = withoutPromoted
      nextRightCollapsed = withoutPromoted.tabs.length > 0 ? nav.rightCollapsed : false
    } else if (inlineDesktop && nextPrimary.kind === 'conversation') {
      const remembered = getRememberedConversationRightStage(
        conversationRightMemory,
        nextPrimary.conversationId,
      )
      if (remembered !== undefined) {
        nextRightStage = removeConversationFromRightStage(
          remembered.stage,
          nextPrimary.conversationId,
        )
        nextRightCollapsed = nextRightStage.tabs.length > 0 ? remembered.collapsed : false
      }
    } else if (nextPrimary.kind !== 'conversation') {
      nextRightStage = withoutPromoted
    }

    host.patchNav({
      primaryTarget: nextPrimary,
      rightStage: nextRightStage,
      rightCollapsed: nextRightCollapsed,
      rightMaximized: false,
      focusedPanel: 'primary',
      workbenchParams: null,
    })
  }

  const collapseRightStage = (): void => {
    const nav = host.getNavSlice()
    if (nav.rightStage.tabs.length === 0 || nav.rightCollapsed) return
    syncCurrentConversationRightStage(nav, nav.rightStage, true)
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
    syncCurrentConversationRightStage(nav, nav.rightStage, false)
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
    syncCurrentConversationRightStage(nav, EMPTY_RIGHT_STAGE, false)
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
    syncCurrentConversationRightStage(nav, nextStage, false)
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
    syncCurrentConversationRightStage(nav, nextStage, false)
    host.patchNav({ rightStage: nextStage, rightCollapsed: false })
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
      const nextCollapsed = nextStage.tabs.length === 0 ? false : nav.rightCollapsed
      syncCurrentConversationRightStage(nav, nextStage, nextCollapsed)
      host.patchNav({ rightStage: nextStage, rightCollapsed: nextCollapsed })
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
      syncCurrentConversationRightStage(nav, nextStage, nav.rightCollapsed)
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
    opts?: {
      split?: boolean
      highlightEntryId?: string
      history?: 'push' | 'replace'
      tabMode?: 'preview' | 'pinned'
      committedFromStandbyProfileId?: string
    },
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
      let nextStage: RightStageState
      if (
        resolved.kind === 'conversation' &&
        opts.committedFromStandbyProfileId !== undefined
      ) {
        nextStage = commitRightStageStandbyTab(
          nav.rightStage,
          opts.committedFromStandbyProfileId,
          resolved.conversationId,
        )
      } else {
        const targetKey = rightStageFrameKey(resolved)
        const existingConv =
          resolved.kind === 'conversation'
            ? nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === targetKey)
            : undefined
        const frame: RightStageFrame =
          existingConv?.kind === 'conversation' ? existingConv : resolved
        nextStage = openRightStageTab(nav.rightStage, frame, { mode: 'pinned' })
      }
      patch.rightStage = nextStage
      patch.rightCollapsed = false
      syncCurrentConversationRightStage(nav, nextStage, false)
    } else {
      const primaryChanged = !isSameResolvedTarget(nav.primaryTarget, resolved)
      const primarySlotChanged =
        targetToWorkspaceTabKey(nav.primaryTarget) !== targetToWorkspaceTabKey(resolved)
      if (opts?.tabMode !== undefined || opts?.committedFromStandbyProfileId !== undefined) {
        if (!primaryChanged && opts.tabMode === 'pinned') {
          host.pinWorkspaceTab(targetToWorkspaceTabKey(resolved))
        } else {
          host.preparePrimaryTabOpen({
            ...(opts.tabMode !== undefined ? { mode: opts.tabMode } : {}),
            ...(opts.committedFromStandbyProfileId !== undefined
              ? { committedFromStandbyProfileId: opts.committedFromStandbyProfileId }
              : {}),
          })
        }
      }
      if (primaryChanged) {
        patch.workbenchParams = null
        patch.rightMaximized = false
      }
      rememberSpaceTarget(resolved)
      patch.primaryTarget = resolved
      if (primarySlotChanged) {
        const inlineDesktop = isInlineRightStageViewport()
        const outgoingPrimaryId =
          nav.primaryTarget.kind === 'conversation' ? nav.primaryTarget.conversationId : undefined
        if (inlineDesktop && outgoingPrimaryId !== undefined) {
          if (nav.rightStage.tabs.length > 0) {
            setRememberedConversationRightStage(
              conversationRightMemory,
              outgoingPrimaryId,
              nav.rightStage,
              nav.rightCollapsed,
            )
          } else {
            conversationRightMemory.delete(outgoingPrimaryId)
          }
        }
        let nextRightStage = EMPTY_RIGHT_STAGE
        let nextRightCollapsed = false
        if (inlineDesktop && resolved.kind === 'conversation') {
          const remembered = getRememberedConversationRightStage(
            conversationRightMemory,
            resolved.conversationId,
          )
          if (remembered !== undefined) {
            nextRightStage = removeConversationFromRightStage(
              remembered.stage,
              resolved.conversationId,
            )
            nextRightCollapsed = nextRightStage.tabs.length > 0 ? remembered.collapsed : false
          }
        }
        if (!isSameRightStageState(nav.rightStage, nextRightStage)) {
          patch.rightStage = nextRightStage
        }
        if (nav.rightCollapsed !== nextRightCollapsed) {
          patch.rightCollapsed = nextRightCollapsed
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
    const inlineDesktop = isInlineRightStageViewport()
    const samePrimarySlot =
      targetToWorkspaceTabKey(nav.primaryTarget) === targetToWorkspaceTabKey(parsed.primaryTarget)
    if (!samePrimarySlot && nav.primaryTarget.kind === 'conversation' && inlineDesktop) {
      if (nav.rightStage.tabs.length > 0) {
        setRememberedConversationRightStage(
          conversationRightMemory,
          nav.primaryTarget.conversationId,
          nav.rightStage,
          nav.rightCollapsed,
        )
      } else {
        conversationRightMemory.delete(nav.primaryTarget.conversationId)
      }
    }

    let nextRightStage: RightStageState
    let nextRightCollapsed = false
    if (parsed.rightFrame === null) {
      if (samePrimarySlot && nav.rightStage.tabs.length > 0) {
        nextRightStage = nav.rightStage
        nextRightCollapsed = true
        if (parsed.primaryTarget.kind === 'conversation' && inlineDesktop) {
          setRememberedConversationRightStage(
            conversationRightMemory,
            parsed.primaryTarget.conversationId,
            nextRightStage,
            true,
          )
        }
      } else {
        nextRightStage = EMPTY_RIGHT_STAGE
        nextRightCollapsed = false
        if (parsed.primaryTarget.kind === 'conversation' && inlineDesktop) {
          conversationRightMemory.delete(parsed.primaryTarget.conversationId)
        }
      }
    } else {
      let baseStage: RightStageState
      if (samePrimarySlot) {
        baseStage = nav.rightStage
      } else if (parsed.primaryTarget.kind === 'conversation' && inlineDesktop) {
        const remembered = getRememberedConversationRightStage(
          conversationRightMemory,
          parsed.primaryTarget.conversationId,
        )
        baseStage =
          remembered !== undefined
            ? removeConversationFromRightStage(
                remembered.stage,
                parsed.primaryTarget.conversationId,
              )
            : EMPTY_RIGHT_STAGE
      } else {
        baseStage = EMPTY_RIGHT_STAGE
      }
      const key = rightStageFrameKey(parsed.rightFrame)
      const mode: RightStageTabMode = baseStage.previewKey === key ? 'preview' : 'pinned'
      nextRightStage = openRightStageTab(baseStage, parsed.rightFrame, { mode })
      nextRightCollapsed = false
      if (parsed.primaryTarget.kind === 'conversation' && inlineDesktop) {
        setRememberedConversationRightStage(
          conversationRightMemory,
          parsed.primaryTarget.conversationId,
          nextRightStage,
          false,
        )
      }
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
    collapseRightStage,
    expandRightStage,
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
