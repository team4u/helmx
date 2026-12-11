/**
 * Navigation, unified right-stage stack, search-highlight, and double-Esc
 * abort state machine for HelmxExternalStore.
 *
 * Every primary change is a single scene transition owned by the store's workspace-scene owner
 * (`StoreWorkspaceTabsController.openPrimary`); this module resolves targets, decides history mode and
 * delegates split-stage edits, which never write the active tab's companion stage back (the live
 * `nav.rightStage` is that tab's stage).
 */
import type { ConversationSummary, LocalizedText, UiPreferences } from '@helmx/protocol/browser'
import type { WebMessageKey } from '../../i18n/catalog.js'
import {
  isConversationAbortable,
  persistSidebarCollapsed,
} from '../../shell/shortcuts-model.js'
import { activeTargetForPanel, resolveFocusedPanel } from '../panel-focus.js'
import { conversationsApi } from '../api.js'
import { clearStandbyFocusRequest } from '../../conversation/standby-model.js'
import { targetToWorkspaceTabKey } from '../../shell/workspace-tabs-model.js'
import {
  activateRightStageTab,
  activeRightConversationId,
  activeRightStageFrame,
  activeRightWorkbenchTab,
  closeOtherRightStageTabs,
  closeRightStageTab,
  closeRightStageTabsToRight,
  EMPTY_RIGHT_STAGE,
  isActiveRightWorkbench,
  isDuplicateOfPrimaryTarget,
  normalizeWorkbenchTab,
  openRightStageTab,
  pinRightStageTab,
  reorderRightStageTab,
  replaceActiveRightWorkbenchTab,
  replaceRightFrameParams,
  replaceRightStageTab,
  rightStageFrameAsResolvedTarget,
  rightStageFrameKey,
  rightStagePlacementAfterDroppingFrames,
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
import type { PrimaryOpenIntent } from './workspace-tabs-controller.js'

export interface StoreNavHost {
  readonly requests: StoreRequestManager
  setLastSyncedLocation(location: WorkspaceLocationState): void
  setPendingHistoryMode(mode: 'push' | 'replace' | null): void
  pinWorkspaceTab(key: string): void
  /** Single-owner primary transition (strip + companion stage + nav in one batch). */
  openPrimary(target: ResolvedTarget, intent: PrimaryOpenIntent): void
  pruneConversationFromRightStages(conversationId: number): void
  getOpenTargetsByMru(): ResolvedTarget[]
  resolveHomeLandingCandidate(spaceInput: SpaceTargetInput, inlineDesktop: boolean): HomeLandingSceneCandidate | null
  getNavSlice(): NavSlice
  getLocationState(): WorkspaceLocationState
  getLiveState(): LiveState
  getCatalogSlice(): CatalogSlice
  getGroupedUi(): GroupedUiSpecs
  getUiPreferences?(): UiPreferences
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
  setRightLocked: (locked: boolean) => void
  toggleRightLocked: () => void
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

/** Nav patch carrying a companion right stage placement (stage + collapse/maximize); `patchNav` ignores unchanged fields. */
const rightStageNavPatch = (placement: RememberedTabRightStage): Partial<NavSlice> => ({
  rightStage: placement.stage,
  rightCollapsed: placement.collapsed,
  rightMaximized: placement.maximized,
})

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

  /** Live (SSE) fallback when the primary's conversation was deleted or archived: the split stays as is. */
  const applyPrimaryTarget = (target: ResolvedTarget): void => {
    host.openPrimary(target, { focus: false, keepRightStage: true })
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

  /** Patch revealing the primary target from the split: an expanded inline right stage collapses (its tabs are kept), primary takes focus and an optional highlight is carried. */
  const primaryRevealPatch = (
    nav: NavSlice,
    shouldFocus: boolean,
    highlightedEntry?: NavSlice['highlightedEntry'],
  ): Partial<NavSlice> => {
    const patch: Partial<NavSlice> = {}
    if (
      nav.rightStage.tabs.length > 0 &&
      !nav.rightCollapsed &&
      (!isInlineRightStageViewport() || nav.rightMaximized)
    ) {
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
    return patch
  }

  const revealPrimaryTargetFromSplit = (
    nav: NavSlice,
    shouldFocus = true,
    highlightedEntry?: NavSlice['highlightedEntry'],
  ): void => {
    const patch = primaryRevealPatch(nav, shouldFocus, highlightedEntry)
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
    const baseFrame: Extract<RightStageFrame, { kind: 'workbench' }> =
      frameConversationId !== undefined
        ? { kind: 'workbench', conversationId: frameConversationId, tab }
        : { kind: 'workbench', tab }
    const existingKey = rightStageFrameKey(baseFrame)
    const existingTab = nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === existingKey)
    const preservedParams =
      opts?.params === undefined && existingTab?.kind === 'workbench' && existingTab.params !== undefined
        ? existingTab.params
        : undefined
    const nextFrame: RightStageFrame =
      preservedParams !== undefined ? { ...baseFrame, params: preservedParams } : baseFrame
    const nextStage = openRightStageTab(nav.rightStage, nextFrame, { mode: 'pinned' })
    const nextParams =
      opts?.params !== undefined
        ? {
            tab,
            ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
            params: Object.freeze({ ...opts.params }),
          }
        : null
    const dismissPreviewModal =
      nav.activeModal !== null &&
      (nav.activeModal.kind === 'workspace-file' || nav.activeModal.kind === 'artifact-preview')
    host.patchNav({
      rightStage: nextStage,
      rightCollapsed: false,
      focusedPanel: 'split',
      workbenchTab: tab,
      workbenchParams: nextParams,
      ...(dismissPreviewModal ? { activeModal: null } : {}),
    })
  }

  const applyRightStageUpdate = (nextStage: RightStageState, nextCollapsed = host.getNavSlice().rightCollapsed): void => {
    const nav = host.getNavSlice()
    const effectiveCollapsed = nextStage.tabs.length === 0 ? false : nextCollapsed
    if (nextStage === nav.rightStage && effectiveCollapsed === nav.rightCollapsed) return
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
    applyRightStageUpdate(activateRightStageTab(host.getNavSlice().rightStage, key), false)
  }

  /** Apply a collapse-preserving stage transform (pin / reorder). */
  const commitRightStageInPlace = (transform: (stage: RightStageState) => RightStageState): void => {
    const nav = host.getNavSlice()
    const nextStage = transform(nav.rightStage)
    if (nextStage === nav.rightStage) return
    host.patchNav({ rightStage: nextStage })
  }

  const pinRightTab = (key: string): void =>
    commitRightStageInPlace((stage) => pinRightStageTab(stage, key))

  const reorderRightTab = (fromKey: string, toIndex: number): void =>
    commitRightStageInPlace((stage) => reorderRightStageTab(stage, fromKey, toIndex))

  const closeRightTab = (key: string): void => {
    applyRightStageUpdate(closeRightStageTab(host.getNavSlice().rightStage, key))
  }

  const closeOtherRightTabs = (keepKey: string): void => {
    applyRightStageUpdate(closeOtherRightStageTabs(host.getNavSlice().rightStage, keepKey))
  }

  const closeRightTabsToRight = (pivotKey: string): void => {
    applyRightStageUpdate(closeRightStageTabsToRight(host.getNavSlice().rightStage, pivotKey))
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
    host.openPrimary(nextPrimary, { promotedRightFrameKey: rightStageFrameKey(frame) })
  }

  const collapseRightStage = (): void => {
    const nav = host.getNavSlice()
    if (nav.rightStage.tabs.length === 0 || nav.rightCollapsed) return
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
    host.patchNav({ rightCollapsed: false, focusedPanel: 'split' })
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
    host.patchNav({
      rightStage: EMPTY_RIGHT_STAGE,
      rightCollapsed: false,
      rightMaximized: false,
      rightLocked: false,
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
    const frame: RightStageFrame = {
      kind: 'file',
      conversationId: opts.conversationId,
      path: opts.path,
      ...(opts.startLine !== undefined ? { startLine: opts.startLine } : {}),
      ...(opts.endLine !== undefined ? { endLine: opts.endLine } : {}),
    }
    const nextStage = openRightStageTab(host.getNavSlice().rightStage, frame, { mode: opts.mode ?? 'preview' })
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
    const frame: RightStageFrame = {
      kind: 'artifact',
      artifactId: opts.artifactId,
      ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
    }
    const nextStage = openRightStageTab(host.getNavSlice().rightStage, frame, { mode: opts.mode ?? 'preview' })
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

  const setRightLocked = (locked: boolean): void => {
    const nav = host.getNavSlice()
    const next = locked && nav.rightStage.tabs.length > 0
    if (next === nav.rightLocked) return
    host.patchNav({ rightLocked: next })
  }

  const toggleRightLocked = (): void => {
    setRightLocked(!host.getNavSlice().rightLocked)
  }

  const pruneConversationFromRightStage = (conversationId: number): void => {
    host.pruneConversationFromRightStages(conversationId)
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
    const highlightedEntry =
      resolved.kind === 'conversation' && opts?.highlightEntryId !== undefined
        ? { conversationId: resolved.conversationId, entryId: opts.highlightEntryId }
        : undefined

    if (!opts?.split) {
      // Re-opening the active target only pins (and focuses) it; everything else is one scene transition.
      if (
        resolvedReplaceTarget === undefined &&
        opts?.tabMode === 'pinned' &&
        isSameResolvedTarget(nav.primaryTarget, resolved)
      ) {
        host.pinWorkspaceTab(targetToWorkspaceTabKey(resolved, host.getGroupedUi().screens))
        host.patchNav({
          ...(opts.focus !== false ? { focusedPanel: 'primary' as const } : {}),
          ...(highlightedEntry !== undefined ? { highlightedEntry } : {}),
        })
        return
      }
      host.openPrimary(resolved, {
        ...(opts?.tabMode !== undefined ? { mode: opts.tabMode } : {}),
        ...(resolvedReplaceTarget !== undefined ? { replaceTarget: resolvedReplaceTarget } : {}),
        ...(opts?.focus === false ? { focus: false } : {}),
        ...(highlightedEntry !== undefined ? { highlightedEntry } : {}),
      })
      return
    }

    if (isDuplicateOfPrimaryTarget(resolved, nav.primaryTarget)) {
      if (resolvedReplaceTarget !== undefined) {
        const withoutFrom = closeRightStageTab(nav.rightStage, rightStageFrameKey(resolvedReplaceTarget))
        if (withoutFrom !== nav.rightStage) {
          const placement = rightStagePlacementAfterDroppingFrames(nav, withoutFrom)
          host.patchNav({
            ...rightStageNavPatch(placement),
            ...primaryRevealPatch({ ...nav, ...rightStageNavPatch(placement) }, true, highlightedEntry),
          })
          return
        }
      }
      revealPrimaryTargetFromSplit(nav, opts.focus !== false, highlightedEntry)
      return
    }
    const targetKey = rightStageFrameKey(resolved)
    const existingConv =
      resolved.kind === 'conversation'
        ? nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === targetKey)
        : undefined
    const frame: RightStageFrame = existingConv?.kind === 'conversation' ? existingConv : resolved
    const nextStage =
      resolvedReplaceTarget !== undefined
        ? replaceRightStageTab(
            nav.rightStage,
            rightStageFrameKey(resolvedReplaceTarget),
            frame,
            opts.tabMode !== undefined ? { mode: opts.tabMode } : undefined,
          )
        : openRightStageTab(nav.rightStage, frame, { mode: opts.tabMode ?? 'pinned' })
    host.patchNav({
      rightStage: nextStage,
      rightCollapsed: false,
      ...(opts.focus !== false ? { focusedPanel: 'split' as const } : {}),
      ...(highlightedEntry !== undefined ? { highlightedEntry } : {}),
    })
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
      ...(host.getUiPreferences !== undefined
        ? { sidebarViews: host.getUiPreferences().sidebarViews }
        : {}),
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
    if (opts?.split && activeRight?.kind === 'workbench') {
      if (validEntries.length === 0) return
      const nextParams: Record<string, string> = { ...(activeRight.params ?? {}) }
      for (const [rawKey, rawValue] of validEntries) {
        if (rawValue === undefined) delete nextParams[rawKey]
        else if (rawValue !== '') nextParams[rawKey] = rawValue
      }
      const params = Object.keys(nextParams).length === 0 ? undefined : nextParams
      const updatedFrame: RightStageFrame = {
        kind: 'workbench',
        ...(activeRight.conversationId !== undefined ? { conversationId: activeRight.conversationId } : {}),
        tab: activeRight.tab,
        ...(params !== undefined ? { params } : {}),
      }
      if (opts.push) host.setPendingHistoryMode('push')
      host.patchNav({ rightStage: replaceRightFrameParams(nav.rightStage, updatedFrame) })
      return
    }
    const currentTarget = opts?.split
      ? activeRight !== undefined && (activeRight.kind === 'screen' || activeRight.kind === 'overview')
        ? activeRight
        : null
      : nav.primaryTarget
    if (validEntries.length === 0 || (currentTarget?.kind !== 'screen' && currentTarget?.kind !== 'overview')) return
    if (opts?.push) host.setPendingHistoryMode('push')
    if (opts?.split) {
      host.patchNav({ rightStage: replaceRightFrameParams(nav.rightStage, applyScreenParamsPatch(currentTarget, validEntries)) })
      return
    }
    host.openPrimary(applyScreenParamsPatch(currentTarget, validEntries), {})
  }

  const applyExternalLocation = (parsed: WorkspaceLocationState): void => {
    clearStandbyFocusRequest()
    host.setPendingHistoryMode(null)
    host.setLastSyncedLocation(parsed)
    host.openPrimary(parsed.primaryTarget, {
      focus: false,
      external: { rightFrame: parsed.rightFrame, activeModal: parsed.activeModal },
    })
  }

  const performHomeLanding = (initialLocation: WorkspaceLocationState): void => {
    if (!isSameLocationState(host.getLocationState(), initialLocation)) return
    const input = buildSpaceTargetInput()
    const restored = host.resolveHomeLandingCandidate(input, isInlineRightStageViewport())
    if (restored === null) {
      const home = defaultSpaceTarget('conversations', input)
      if (home !== null) openTarget(home, { history: 'replace' })
      return
    }
    host.setPendingHistoryMode('replace')
    clearStandbyFocusRequest()
    host.openPrimary(restored.target, {
      placement: {
        stage: restored.rightStage,
        collapsed: restored.rightCollapsed,
        maximized: restored.rightMaximized,
      },
      rightLocked: restored.rightLocked,
    })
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
    setRightLocked,
    toggleRightLocked,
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
