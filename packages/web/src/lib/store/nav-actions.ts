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
  activeRightWorkbenchTab,
  CHAT_SURFACE_TAB,
  getRememberedConversationRightStage,
  isCompanionRightStage,
  isSameRightStageStack,
  isTopRightWorkbenchActive,
  normalizeWorkbenchTab,
  popRightStageFrame,
  pruneConversationFromRightStageMemory,
  pushRightStageFrame,
  removeConversationFromRightStage,
  replaceTopRightStageFrame,
  setRememberedConversationRightStage,
  topRightConversationId,
  topRightStageFrame,
  truncateRightStageStack,
  updateTopRightTab,
  type RightStageFrame,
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
  rememberConversationRightStage: (conversationId: number, stack: readonly RightStageFrame[]) => void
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
  promoteRightConversationToPrimary: () => void
  popRightFrame: () => void
  truncateRightStack: (index: number) => void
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
  const conversationRightMemory = new Map<number, RightStageFrame[]>()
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

  const rememberConversationRightStage = (conversationId: number, stack: readonly RightStageFrame[]): void => {
    setRememberedConversationRightStage(conversationRightMemory, conversationId, stack)
  }

  const resetConversationRightMemory = (): void => {
    conversationRightMemory.clear()
  }

  const syncCurrentConversationRightStage = (nav: NavSlice, nextStack: readonly RightStageFrame[]): void => {
    if (nav.primaryTarget.kind !== 'conversation') return
    const conversations = host.getLiveState().conversations
    if (nextStack.length === 0) {
      if (
        nav.rightStack.length === 0 ||
        isCompanionRightStage(nav.rightStack, nav.primaryTarget.conversationId, conversations)
      ) {
        conversationRightMemory.delete(nav.primaryTarget.conversationId)
      }
      return
    }
    if (
      isInlineRightStageViewport() &&
      isCompanionRightStage(nextStack, nav.primaryTarget.conversationId, conversations)
    ) {
      setRememberedConversationRightStage(conversationRightMemory, nav.primaryTarget.conversationId, nextStack)
    }
  }

  const resolveActiveStageConversationId = (): number | undefined => {
    const nav = host.getNavSlice()
    const focused = resolveFocusedPanel(nav.focusedPanel, nav.rightOpen)
    const activeTarget = activeTargetForPanel(nav.primaryTarget, nav.rightTarget, focused, nav.rightOpen)
    if (activeTarget.kind === 'conversation') return activeTarget.conversationId
    const topRightConvId = topRightConversationId(nav.rightStack)
    if (topRightConvId !== undefined) return topRightConvId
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
    const nextStack = pushRightStageFrame(nav.rightStack, { kind: 'conversation', conversationId })
    syncCurrentConversationRightStage(nav, nextStack)
    host.patchNav({ rightStack: nextStack, focusedPanel: 'split' })
  }

  const openRightWorkbench = (opts?: { tab?: string; conversationId?: number; params?: Record<string, unknown> }): void => {
    const nav = host.getNavSlice()
    const top = topRightStageFrame(nav.rightStack)
    const tab = normalizeWorkbenchTab(opts?.tab ?? activeRightWorkbenchTab(nav.rightStack) ?? nav.workbenchTab)
    let nextStack: RightStageFrame[]
    if (
      top?.kind === 'conversation' &&
      (opts?.conversationId === undefined || opts.conversationId === top.conversationId)
    ) {
      nextStack = updateTopRightTab(nav.rightStack, tab)
    } else if (
      top?.kind === 'workbench' &&
      (opts?.conversationId === undefined || opts.conversationId === top.conversationId)
    ) {
      nextStack = updateTopRightTab(nav.rightStack, tab)
    } else {
      const stageConvId = resolveActiveStageConversationId()
      const underlyingConvId = topRightConversationId(nav.rightStack)
      let frameConversationId: number | undefined
      if (opts?.conversationId !== undefined) {
        frameConversationId =
          underlyingConvId === undefined && opts.conversationId === stageConvId
            ? undefined
            : opts.conversationId
      } else if (underlyingConvId !== undefined) {
        frameConversationId = underlyingConvId
      }
      const nextFrame: RightStageFrame =
        frameConversationId !== undefined
          ? { kind: 'workbench', conversationId: frameConversationId, tab }
          : { kind: 'workbench', tab }
      nextStack = pushRightStageFrame(nav.rightStack, nextFrame)
    }
    const nextParams =
      opts?.params !== undefined
        ? {
            tab,
            ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
            params: Object.freeze({ ...opts.params }),
          }
        : null
    syncCurrentConversationRightStage(nav, nextStack)
    host.patchNav({ rightStack: nextStack, workbenchTab: tab, workbenchParams: nextParams })
  }

  const setRightConversationTab = (tab: string): void => {
    const nav = host.getNavSlice()
    const top = topRightStageFrame(nav.rightStack)
    if (top?.kind !== 'conversation') return
    const nextStack = updateTopRightTab(nav.rightStack, tab)
    if (nextStack !== nav.rightStack) {
      syncCurrentConversationRightStage(nav, nextStack)
    }
    host.patchNav({
      rightStack: nextStack,
      ...(tab !== CHAT_SURFACE_TAB ? { workbenchTab: normalizeWorkbenchTab(tab) } : {}),
    })
  }

  const promoteRightConversationToPrimary = (): void => {
    const nav = host.getNavSlice()
    const top = topRightStageFrame(nav.rightStack)
    if (top?.kind !== 'conversation') return
    const conversations = host.getLiveState().conversations
    const promotedId = top.conversationId
    const activeTab = top.tab
    if (
      nav.primaryTarget.kind === 'conversation' &&
      nav.primaryTarget.conversationId !== promotedId &&
      isInlineRightStageViewport() &&
      isCompanionRightStage(nav.rightStack, nav.primaryTarget.conversationId, conversations)
    ) {
      setRememberedConversationRightStage(conversationRightMemory, nav.primaryTarget.conversationId, nav.rightStack)
    }
    const nextPrimary: ResolvedTarget = { kind: 'conversation', conversationId: promotedId }
    rememberSpaceTarget(nextPrimary)
    let nextRightStack: RightStageFrame[]
    if (activeTab !== undefined) {
      nextRightStack = [{ kind: 'workbench', tab: activeTab }]
    } else if (isInlineRightStageViewport()) {
      const remembered = getRememberedConversationRightStage(conversationRightMemory, promotedId) ?? []
      nextRightStack = removeConversationFromRightStage(remembered, promotedId)
    } else {
      nextRightStack = []
    }
    if (isInlineRightStageViewport() && activeTab !== undefined) {
      setRememberedConversationRightStage(conversationRightMemory, promotedId, nextRightStack)
    } else if (activeTab === undefined && nextRightStack.length === 0) {
      conversationRightMemory.delete(promotedId)
    }
    host.patchNav({
      primaryTarget: nextPrimary,
      rightStack: nextRightStack,
      rightMaximized: false,
      focusedPanel: 'primary',
      workbenchParams: null,
    })
  }

  const popRightFrame = (): void => {
    const nav = host.getNavSlice()
    if (nav.rightStack.length === 0) return
    const nextStack = popRightStageFrame(nav.rightStack)
    syncCurrentConversationRightStage(nav, nextStack)
    host.patchNav({ rightStack: nextStack })
  }

  const truncateRightStack = (index: number): void => {
    const nav = host.getNavSlice()
    if (nav.rightStack.length === 0) return
    const nextStack = truncateRightStageStack(nav.rightStack, index)
    syncCurrentConversationRightStage(nav, nextStack)
    host.patchNav({ rightStack: nextStack })
  }

  const closeRightStage = (): void => {
    const nav = host.getNavSlice()
    if (nav.rightStack.length === 0 && !nav.rightMaximized) return
    syncCurrentConversationRightStage(nav, [])
    host.patchNav({ rightStack: [], rightMaximized: false, focusedPanel: 'primary' })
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
    const nextStack = removeConversationFromRightStage(nav.rightStack, conversationId)
    if (nextStack !== nav.rightStack) {
      syncCurrentConversationRightStage(nav, nextStack)
      host.patchNav({ rightStack: nextStack })
    }
  }

  const setWorkbenchOpen = (update: StoreUpdater<boolean>): void => {
    const nav = host.getNavSlice()
    const currentlyOpen = isTopRightWorkbenchActive(nav.rightStack)
    const next = applyUpdater(currentlyOpen, update)
    if (next === currentlyOpen) return
    if (next) {
      openRightWorkbench()
      return
    }
    const top = topRightStageFrame(nav.rightStack)
    if (top?.kind === 'conversation' && top.tab !== undefined) {
      setRightConversationTab(CHAT_SURFACE_TAB)
    } else {
      popRightFrame()
    }
  }

  const setWorkbenchTab = (update: StoreUpdater<string>): void => {
    const nav = host.getNavSlice()
    const currentTab = activeRightWorkbenchTab(nav.rightStack) ?? nav.workbenchTab
    const nextTab = normalizeWorkbenchTab(applyUpdater(currentTab, update))
    const nextStack = updateTopRightTab(nav.rightStack, nextTab)
    if (nextStack !== nav.rightStack) {
      syncCurrentConversationRightStage(nav, nextStack)
    }
    host.patchNav({ rightStack: nextStack, workbenchTab: nextTab })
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
      const nextStack = replaceTopRightStageFrame(nav.rightStack, resolved)
      patch.rightStack = nextStack
      if (
        nav.primaryTarget.kind === 'conversation' &&
        isInlineRightStageViewport() &&
        isCompanionRightStage(nextStack, nav.primaryTarget.conversationId, conversations)
      ) {
        setRememberedConversationRightStage(conversationRightMemory, nav.primaryTarget.conversationId, nextStack)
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
          nav.rightStack.length > 0 && isCompanionRightStage(nav.rightStack, outgoingPrimaryId, conversations)
        if (currentIsCompanion && inlineDesktop && outgoingPrimaryId !== undefined) {
          setRememberedConversationRightStage(conversationRightMemory, outgoingPrimaryId, nav.rightStack)
        }
        if (nav.rightStack.length === 0 || currentIsCompanion) {
          const nextRightStack =
            inlineDesktop && resolved.kind === 'conversation'
              ? removeConversationFromRightStage(
                  getRememberedConversationRightStage(conversationRightMemory, resolved.conversationId) ?? [],
                  resolved.conversationId,
                )
              : []
          if (!isSameRightStageStack(nav.rightStack, nextRightStack)) {
            patch.rightStack = nextRightStack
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
    const topRight = topRightStageFrame(nav.rightStack)
    const currentTarget = opts?.split
      ? topRight !== undefined && (topRight.kind === 'screen' || topRight.kind === 'overview')
        ? topRight
        : null
      : nav.primaryTarget
    if (validEntries.length === 0 || (currentTarget?.kind !== 'screen' && currentTarget?.kind !== 'overview')) return
    if (opts?.push) host.setPendingHistoryMode('push')
    if (opts?.split) {
      const nextRightTarget = applyScreenParamsPatch(currentTarget, validEntries)
      host.patchNav({ rightStack: replaceTopRightStageFrame(nav.rightStack, nextRightTarget) })
    } else {
      applyPrimaryTarget(applyScreenParamsPatch(currentTarget, validEntries))
    }
  }

  const applyExternalLocation = (parsed: WorkspaceLocationState): void => {
    clearStandbyFocusRequest()
    host.setPendingHistoryMode(null)
    host.setLastSyncedLocation(parsed)
    rememberSpaceTarget(parsed.primaryTarget)
    const conversations = host.getLiveState().conversations
    if (parsed.primaryTarget.kind === 'conversation' && isInlineRightStageViewport()) {
      if (parsed.rightStack.length === 0) {
        conversationRightMemory.delete(parsed.primaryTarget.conversationId)
      } else if (isCompanionRightStage(parsed.rightStack, parsed.primaryTarget.conversationId, conversations)) {
        setRememberedConversationRightStage(
          conversationRightMemory,
          parsed.primaryTarget.conversationId,
          parsed.rightStack,
        )
      }
    }
    const activeWbTab = activeRightWorkbenchTab(parsed.rightStack)
    host.patchNav({
      primaryTarget: parsed.primaryTarget,
      rightStack: parsed.rightStack,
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
    promoteRightConversationToPrimary,
    popRightFrame,
    truncateRightStack,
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
