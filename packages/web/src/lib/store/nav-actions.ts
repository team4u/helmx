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
import { clearStandbyFocusRequest } from '../../conversation/standby-model.js'
import { enterFocusModePatch, exitFocusModePatch } from '../../shell/focus-mode-model.js'
import { isConversationAbortable, persistSidebarCollapsed } from '../../shell/shortcuts-model.js'
import { targetToWorkspaceTabKey } from '../../shell/workspace-tabs-model.js'
import { conversationsApi } from '../api.js'
import { errorText } from '../error-text.js'
import { entryMatchesReference, type LiveState } from '../live-state.js'
import { activeTargetForPanel, resolveFocusedPanel } from '../panel-focus.js'
import type { StoreRequestManager } from '../request-manager.js'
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
  type RightStageFrame,
  type RightStageState,
  type RightStageTabMode,
} from '../right-stage-model.js'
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
import { rightStageNavPatch, type PrimaryOpenIntent } from './workspace-tabs-controller.js'

/** Bound read-side store bridge satisfied directly by `HelmxExternalStore`. */
export interface StoreNavReadBridge {
  readonly requests: StoreRequestManager
  getNavSlice(): NavSlice
  getLocationState(): WorkspaceLocationState
  getLiveState(): LiveState
  getCatalogSlice(): CatalogSlice
  getGroupedUi(): GroupedUiSpecs
  getConversationSummary(id: number): ConversationSummary | undefined
  getLoadErrorsMap(): Record<string, string>
  getNotices(): ToastNotice[]
  translate(text: LocalizedText): string
  runInBatch<T>(fn: () => T): T
  setNotices(update: StoreUpdater<ToastNotice[]>): void
  pushNotice(notice: Omit<ToastNotice, 'id' | 'createdAt'>): void
}

/** Tab-controller bridge satisfied directly by `StoreWorkspaceTabsController`. */
export interface StoreNavTabsBridge {
  pinTab(key: string): void
  /** Single-owner primary transition (strip + companion stage + nav in one batch). */
  openPrimary(target: ResolvedTarget, intent: PrimaryOpenIntent): void
  pruneConversationFromRightStages(conversationId: number): void
  getOpenTargetsByMru(): ResolvedTarget[]
  resolveHomeLandingCandidate(spaceInput: SpaceTargetInput, inlineDesktop: boolean): HomeLandingSceneCandidate | null
}

export interface StoreNavHost {
  readonly store: StoreNavReadBridge
  readonly tabs: StoreNavTabsBridge
  setLastSyncedLocation(location: WorkspaceLocationState): void
  setPendingHistoryMode(mode: 'push' | 'replace' | null): void
  getUiPreferences?(): UiPreferences
  tt(key: WebMessageKey, params?: Record<string, string | number>): string
  patchNav(patch: Partial<NavSlice>): void
  loadEarlierEntries(id: number, opts?: { quiet?: boolean }): Promise<void>
}

export interface PublicStoreNavActions {
  setFocusedPanel: (panel: FocusedPanel) => void
  setSidebarCollapsed: (collapsed: boolean) => void
  toggleSidebarCollapsed: () => void
  setFocusMode: (enabled: boolean) => void
  toggleFocusMode: () => void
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
}

export interface StoreNavActions extends PublicStoreNavActions {
  clearEscTimer: () => void
  reconcileEscAbort: () => void
  applyPrimaryTarget: (target: ResolvedTarget) => void
  pruneConversationFromRightStage: (conversationId: number) => void
  applyExternalLocation: (parsed: WorkspaceLocationState) => void
  performHomeLanding: (initialLocation: WorkspaceLocationState) => void
  stepHighlightedEntry: () => void
  clearEscAbortPrompt: () => void
  confirmOrArmEscAbort: (conversationId: number) => void
}

export function createStoreNavActions(
  host: StoreNavHost,
  options: { escAbortWindowMs: number },
): { navActions: StoreNavActions; publicNavActions: PublicStoreNavActions } {
  const { store, tabs } = host
  let escAbortTimer: ReturnType<typeof setTimeout> | null = null
  let searchFocusSeq = 0

  const resolveActiveStageConversationId = (): number | undefined => {
    const nav = store.getNavSlice()
    const focused = resolveFocusedPanel(nav.focusedPanel, nav.rightOpen)
    const activeTarget = activeTargetForPanel(nav.primaryTarget, nav.rightTarget, focused, nav.rightOpen)
    if (activeTarget.kind === 'conversation') return activeTarget.conversationId
    if (!nav.rightOpen) return undefined
    const activeRightConvId = activeRightConversationId(nav.rightStage)
    if (activeRightConvId !== undefined) return activeRightConvId
    const fallbackTarget = focused === 'split' ? nav.primaryTarget : nav.rightTarget
    return fallbackTarget?.kind === 'conversation' ? fallbackTarget.conversationId : undefined
  }

  /**
   * Patch revealing the primary target from the split: an expanded inline right stage collapses
   * (its tabs are kept), primary takes focus and an optional highlight is carried.
   */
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
    if (shouldFocus || patch.rightCollapsed === true) patch.focusedPanel = 'primary'
    if (highlightedEntry !== undefined) patch.highlightedEntry = highlightedEntry
    return patch
  }

  const revealPrimaryTargetFromSplit = (
    nav: NavSlice,
    shouldFocus = true,
    highlightedEntry?: NavSlice['highlightedEntry'],
  ): void => {
    const patch = primaryRevealPatch(nav, shouldFocus, highlightedEntry)
    if (Object.keys(patch).length > 0) host.patchNav(patch)
  }

  const applyRightStageUpdate = (
    nextStage: RightStageState,
    nextCollapsed = store.getNavSlice().rightCollapsed,
  ): void => {
    const nav = store.getNavSlice()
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

  /** Apply a collapse-preserving stage transform (pin / reorder). */
  const commitRightStageInPlace = (transform: (stage: RightStageState) => RightStageState): void => {
    const nav = store.getNavSlice()
    const nextStage = transform(nav.rightStage)
    if (nextStage !== nav.rightStage) host.patchNav({ rightStage: nextStage })
  }

  const openRightPreview = (modal: ActiveModal, frame: RightStageFrame, mode?: RightStageTabMode): void => {
    if (!isInlineRightStageViewport()) {
      publicNavActions.setActiveModal(modal)
      return
    }
    host.patchNav({
      rightStage: openRightStageTab(store.getNavSlice().rightStage, frame, { mode: mode ?? 'preview' }),
      rightCollapsed: false,
      ...(store.getNavSlice().focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
    })
  }

  const buildSpaceTargetInput = (): SpaceTargetInput => {
    const live = store.getLiveState()
    const catalog = store.getCatalogSlice()
    return {
      conversations: live.conversations,
      profiles: catalog.profiles,
      plugins: live.plugins,
      assetsLoaded: catalog.profilesLoaded || catalog.assetsLoaded,
      grouped: store.getGroupedUi(),
      ...(host.getUiPreferences !== undefined ? { sidebarViews: host.getUiPreferences().sidebarViews } : {}),
    }
  }

  const publicNavActions: PublicStoreNavActions = {
    setFocusedPanel: (panel) => {
      const nav = store.getNavSlice()
      host.patchNav({
        focusedPanel: nav.rightMaximized && nav.rightOpen ? 'split' : resolveFocusedPanel(panel, nav.rightOpen),
      })
    },

    setSidebarCollapsed: (collapsed) => {
      const nav = store.getNavSlice()
      persistSidebarCollapsed(collapsed)
      if (nav.focusMode && !collapsed) {
        const patch = exitFocusModePatch(nav, { sidebarCollapsed: false })
        if (patch !== null) {
          host.patchNav(patch)
          return
        }
      }
      host.patchNav({ sidebarCollapsed: collapsed })
    },

    toggleSidebarCollapsed: () => {
      const nav = store.getNavSlice()
      if (nav.focusMode) {
        persistSidebarCollapsed(false)
        const patch = exitFocusModePatch(nav, { sidebarCollapsed: false })
        if (patch !== null) host.patchNav(patch)
        return
      }
      publicNavActions.setSidebarCollapsed(!nav.sidebarCollapsed)
    },

    setFocusMode: (enabled) => {
      const nav = store.getNavSlice()
      const patch = enabled ? enterFocusModePatch(nav) : exitFocusModePatch(nav)
      if (patch !== null) host.patchNav(patch)
    },

    toggleFocusMode: () => {
      publicNavActions.setFocusMode(!store.getNavSlice().focusMode)
    },

    openRightConversation: (conversationId) => {
      const nav = store.getNavSlice()
      if (isDuplicateOfPrimaryTarget({ kind: 'conversation', conversationId }, nav.primaryTarget)) {
        revealPrimaryTargetFromSplit(nav, true)
        return
      }
      const frame: RightStageFrame =
        nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === `c:${conversationId}`) ?? {
          kind: 'conversation',
          conversationId,
        }
      host.patchNav({
        rightStage: openRightStageTab(nav.rightStage, frame, { mode: 'pinned' }),
        rightCollapsed: false,
        focusedPanel: 'split',
        ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
      })
    },

    openRightWorkbench: (opts) => {
      const nav = store.getNavSlice()
      const active = activeRightStageFrame(nav.rightStage)
      const tab = normalizeWorkbenchTab(opts?.tab ?? activeRightWorkbenchTab(nav.rightStage) ?? nav.workbenchTab)
      const underlyingConvId = nav.rightOpen ? activeRightConversationId(nav.rightStage) : undefined
      const frameConversationId =
        opts?.conversationId !== undefined
          ? underlyingConvId === undefined && opts.conversationId === resolveActiveStageConversationId()
            ? undefined
            : opts.conversationId
          : (underlyingConvId ?? (active?.kind === 'workbench' ? active.conversationId : undefined))
      const baseFrame: Extract<RightStageFrame, { kind: 'workbench' }> = {
        kind: 'workbench',
        ...(frameConversationId !== undefined ? { conversationId: frameConversationId } : {}),
        tab,
      }
      const existingTab = nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === rightStageFrameKey(baseFrame))
      const preservedParams =
        opts?.params === undefined && existingTab?.kind === 'workbench' ? existingTab.params : undefined
      const nextFrame: RightStageFrame =
        preservedParams !== undefined ? { ...baseFrame, params: preservedParams } : baseFrame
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
        rightStage: openRightStageTab(nav.rightStage, nextFrame, { mode: 'pinned' }),
        rightCollapsed: false,
        focusedPanel: 'split',
        workbenchTab: tab,
        workbenchParams: nextParams,
        ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
        ...(dismissPreviewModal ? { activeModal: null } : {}),
      })
    },

    activateRightTab: (key) => applyRightStageUpdate(activateRightStageTab(store.getNavSlice().rightStage, key), false),
    pinRightTab: (key) => commitRightStageInPlace((s) => pinRightStageTab(s, key)),
    reorderRightTab: (fromKey, toIndex) => commitRightStageInPlace((s) => reorderRightStageTab(s, fromKey, toIndex)),
    closeRightTab: (key) => applyRightStageUpdate(closeRightStageTab(store.getNavSlice().rightStage, key)),
    closeOtherRightTabs: (keepKey) =>
      applyRightStageUpdate(closeOtherRightStageTabs(store.getNavSlice().rightStage, keepKey)),
    closeRightTabsToRight: (pivotKey) =>
      applyRightStageUpdate(closeRightStageTabsToRight(store.getNavSlice().rightStage, pivotKey)),

    promoteRightTargetToPrimary: (key) => {
      const nav = store.getNavSlice()
      const frame =
        key !== undefined
          ? nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === key)
          : activeRightStageFrame(nav.rightStage)
      const nextPrimary = frame !== undefined ? rightStageFrameAsResolvedTarget(frame) : null
      if (frame !== undefined && nextPrimary !== null) {
        tabs.openPrimary(nextPrimary, { promotedRightFrameKey: rightStageFrameKey(frame) })
      }
    },

    collapseRightStage: () => {
      const nav = store.getNavSlice()
      if (nav.rightStage.tabs.length === 0 || nav.rightCollapsed) return
      host.patchNav({ rightCollapsed: true, rightMaximized: false, focusedPanel: 'primary', workbenchParams: null })
    },

    expandRightStage: () => {
      const nav = store.getNavSlice()
      if (nav.rightStage.tabs.length === 0) {
        publicNavActions.openRightWorkbench()
        return
      }
      if (nav.rightCollapsed || nav.focusMode) {
        host.patchNav({
          rightCollapsed: false,
          focusedPanel: 'split',
          ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
        })
      }
    },

    closeRightStage: () => {
      const nav = store.getNavSlice()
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
    },

    openFilePreview: (opts) => {
      const range = {
        ...(opts.startLine !== undefined ? { startLine: opts.startLine } : {}),
        ...(opts.endLine !== undefined ? { endLine: opts.endLine } : {}),
      }
      openRightPreview(
        { kind: 'workspace-file', conversationId: opts.conversationId, path: opts.path, ...range },
        { kind: 'file', conversationId: opts.conversationId, path: opts.path, ...range },
        opts.mode,
      )
    },

    openArtifactPreview: (opts) => {
      const conv = opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}
      openRightPreview(
        { kind: 'artifact-preview', artifactId: opts.artifactId, ...conv },
        { kind: 'artifact', artifactId: opts.artifactId, ...conv },
        opts.mode,
      )
    },

    setRightMaximized: (maximized) => {
      const nav = store.getNavSlice()
      const next = maximized && nav.rightOpen
      if (next !== nav.rightMaximized) {
        host.patchNav({ rightMaximized: next, ...(next ? { focusedPanel: 'split' as const } : {}) })
      }
    },

    toggleRightMaximized: () => publicNavActions.setRightMaximized(!store.getNavSlice().rightMaximized),

    setRightLocked: (locked) => {
      const nav = store.getNavSlice()
      const next = locked && nav.rightStage.tabs.length > 0
      if (next !== nav.rightLocked) host.patchNav({ rightLocked: next })
    },

    toggleRightLocked: () => publicNavActions.setRightLocked(!store.getNavSlice().rightLocked),

    setWorkbenchOpen: (update) => {
      const nav = store.getNavSlice()
      const currentlyOpen = nav.rightOpen && isActiveRightWorkbench(nav.rightStage)
      const next = applyUpdater(currentlyOpen, update)
      if (next === currentlyOpen) return
      if (!next) publicNavActions.collapseRightStage()
      else if (nav.rightStage.tabs.length > 0 && nav.rightCollapsed) publicNavActions.expandRightStage()
      else publicNavActions.openRightWorkbench()
    },

    setWorkbenchTab: (update) => {
      const nav = store.getNavSlice()
      const nextTab = normalizeWorkbenchTab(
        applyUpdater(activeRightWorkbenchTab(nav.rightStage) ?? nav.workbenchTab, update),
      )
      const active = activeRightStageFrame(nav.rightStage)
      const nextStage =
        active?.kind === 'workbench' ? replaceActiveRightWorkbenchTab(nav.rightStage, nextTab) : nav.rightStage
      const keepParams = nav.workbenchParams !== null && nextTab === nav.workbenchParams.tab
      host.patchNav({
        rightStage: nextStage,
        workbenchTab: nextTab,
        ...(!keepParams && nav.workbenchParams !== null ? { workbenchParams: null } : {}),
      })
    },

    setActiveModal: (update) => {
      // 顶层预览弹窗（文件/产物/命令面板）与统一右舞台正交：互不覆盖、各自按叠层关闭。
      host.patchNav({ activeModal: applyUpdater(store.getNavSlice().activeModal, update) })
    },

    focusSearchAnchor: (anchorId) => {
      const trimmed = anchorId.trim()
      if (trimmed !== '') host.patchNav({ searchFocusAnchor: { anchorId: trimmed, seq: ++searchFocusSeq } })
    },

    clearSearchFocusAnchor: () => {
      if (store.getNavSlice().searchFocusAnchor !== null) host.patchNav({ searchFocusAnchor: null })
    },

    openTarget: (target, opts) => {
      const conversations = store.getLiveState().conversations
      const resolved = typeof target === 'string' ? resolveTargetString(target, conversations) : target
      if (!resolved) {
        store.pushNotice({
          type: 'notification',
          level: 'warning',
          title: host.tt('shell.nav.targetNotReady'),
          body: typeof target === 'string' ? target : host.tt('shell.nav.invalidTarget'),
        })
        return
      }
      if (opts?.history !== undefined) host.setPendingHistoryMode(opts.history)
      if (resolved.kind !== 'agent') clearStandbyFocusRequest()
      const nav = store.getNavSlice()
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
          tabs.pinTab(targetToWorkspaceTabKey(resolved, store.getGroupedUi().screens))
          host.patchNav({
            ...(opts.focus !== false ? { focusedPanel: 'primary' as const } : {}),
            ...(highlightedEntry !== undefined ? { highlightedEntry } : {}),
          })
          return
        }
        tabs.openPrimary(resolved, {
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
            const patch = rightStageNavPatch(rightStagePlacementAfterDroppingFrames(nav, withoutFrom))
            host.patchNav({ ...patch, ...primaryRevealPatch({ ...nav, ...patch }, true, highlightedEntry) })
            return
          }
        }
        revealPrimaryTargetFromSplit(nav, opts.focus !== false, highlightedEntry)
        return
      }
      const existingConv =
        resolved.kind === 'conversation'
          ? nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === rightStageFrameKey(resolved))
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
        ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
      })
    },

    openSpace: (space) => {
      const resolution = resolveSpaceSwitch(
        space,
        store.getNavSlice().primaryTarget,
        tabs.getOpenTargetsByMru(),
        buildSpaceTargetInput(),
      )
      if (resolution.kind === 'already-in-space') return
      if (resolution.kind === 'unavailable') {
        store.pushNotice({
          type: 'notification',
          level: 'warning',
          title: host.tt('shell.nav.noOpenableEntry'),
          body: space === 'views' ? host.tt('shell.nav.noViewsBody') : host.tt('shell.nav.noConversationsBody'),
        })
        return
      }
      publicNavActions.openTarget(resolution.target, { history: 'push' })
    },

    setScreenParams: (patch, opts) => {
      const { validEntries, invalidKeys } = partitionScreenParamsPatch(patch)
      for (const key of invalidKeys) {
        store.pushNotice({
          type: 'notification',
          level: 'warning',
          title: host.tt('shell.nav.invalidScreenParamTitle'),
          body: host.tt('shell.nav.invalidScreenParamBody', { key }),
        })
      }
      if (validEntries.length === 0) return
      const nav = store.getNavSlice()
      const activeRight = activeRightStageFrame(nav.rightStage)
      if (opts?.split && activeRight?.kind === 'workbench') {
        const nextParams: Record<string, string> = { ...(activeRight.params ?? {}) }
        for (const [k, v] of validEntries) {
          if (v === undefined) delete nextParams[k]
          else if (v !== '') nextParams[k] = v
        }
        const params = Object.keys(nextParams).length === 0 ? undefined : nextParams
        const updated: RightStageFrame = {
          kind: 'workbench',
          ...(activeRight.conversationId !== undefined ? { conversationId: activeRight.conversationId } : {}),
          tab: activeRight.tab,
          ...(params !== undefined ? { params } : {}),
        }
        if (opts.push) host.setPendingHistoryMode('push')
        host.patchNav({ rightStage: replaceRightFrameParams(nav.rightStage, updated) })
        return
      }
      const currentTarget = opts?.split
        ? activeRight !== undefined && (activeRight.kind === 'screen' || activeRight.kind === 'overview')
          ? activeRight
          : null
        : nav.primaryTarget
      if (currentTarget?.kind !== 'screen' && currentTarget?.kind !== 'overview') return
      if (opts?.push) host.setPendingHistoryMode('push')
      const patched = applyScreenParamsPatch(currentTarget, validEntries)
      if (opts?.split) host.patchNav({ rightStage: replaceRightFrameParams(nav.rightStage, patched) })
      else tabs.openPrimary(patched, {})
    },
  }

  const navActions: StoreNavActions = {
    ...publicNavActions,

    clearEscTimer: () => {
      if (escAbortTimer !== null) {
        clearTimeout(escAbortTimer)
        escAbortTimer = null
      }
    },

    reconcileEscAbort: () => {
      const nav = store.getNavSlice()
      const pendingId = nav.pendingEscAbortConversationId
      if (pendingId === null) return
      const activeTarget = activeTargetForPanel(nav.primaryTarget, nav.rightTarget, nav.focusedPanel, nav.rightOpen)
      const targetInvalid = activeTarget.kind !== 'conversation' || activeTarget.conversationId !== pendingId
      const conv = store.getConversationSummary(pendingId) ?? store.getLiveState().conversationDetails[pendingId]
      if (!targetInvalid && isConversationAbortable(conv)) return
      navActions.clearEscAbortPrompt()
    },

    /** Live (SSE) fallback when the primary's conversation was deleted or archived: the split stays as is. */
    applyPrimaryTarget: (target) => tabs.openPrimary(target, { focus: false, keepRightStage: true }),

    pruneConversationFromRightStage: (conversationId) => tabs.pruneConversationFromRightStages(conversationId),

    applyExternalLocation: (parsed) => {
      clearStandbyFocusRequest()
      host.setPendingHistoryMode(null)
      host.setLastSyncedLocation(parsed)
      tabs.openPrimary(parsed.primaryTarget, {
        focus: false,
        external: { rightFrame: parsed.rightFrame, activeModal: parsed.activeModal },
      })
    },

    performHomeLanding: (initialLocation) => {
      if (!isSameLocationState(store.getLocationState(), initialLocation)) return
      const input = buildSpaceTargetInput()
      const restored = tabs.resolveHomeLandingCandidate(input, isInlineRightStageViewport())
      if (restored === null) {
        const home = defaultSpaceTarget('conversations', input)
        if (home !== null) publicNavActions.openTarget(home, { history: 'replace' })
        return
      }
      host.setPendingHistoryMode('replace')
      clearStandbyFocusRequest()
      tabs.openPrimary(restored.target, {
        placement: {
          stage: restored.rightStage,
          collapsed: restored.rightCollapsed,
          maximized: restored.rightMaximized,
        },
        rightLocked: restored.rightLocked,
      })
    },

    stepHighlightedEntry: () => {
      const current = store.getNavSlice().highlightedEntry
      if (current === null) return
      const detail = store.getLiveState().conversationDetails[current.conversationId]
      if (!detail) return
      const matched = detail.entries.find((entry) => entryMatchesReference(entry, current.entryId))
      if (matched) {
        if (matched.id !== current.entryId) {
          host.patchNav({ highlightedEntry: { ...current, entryId: matched.id } })
          return
        }
        store.requests.delay(() => {
          if (store.getNavSlice().highlightedEntry === current) host.patchNav({ highlightedEntry: null })
        }, 5000)
      } else if (detail.nextCursor && !store.getLoadErrorsMap()[`history:${detail.id}`]) {
        void host.loadEarlierEntries(detail.id, { quiet: true })
      } else if (!detail.nextCursor) {
        store.pushNotice({
          type: 'notification',
          level: 'warning',
          title: host.tt('shell.nav.searchEntryGone'),
          target: { kind: 'conversation', conversationId: detail.id },
        })
        host.patchNav({ highlightedEntry: null })
      }
    },

    clearEscAbortPrompt: () => {
      navActions.clearEscTimer()
      store.runInBatch(() => {
        if (store.getNavSlice().pendingEscAbortConversationId !== null) {
          host.patchNav({ pendingEscAbortConversationId: null })
        }
        if (store.getNotices().some((item) => item.id === ESC_ABORT_NOTICE_ID)) {
          store.setNotices((prev) => prev.filter((item) => item.id !== ESC_ABORT_NOTICE_ID))
        }
      })
    },

    confirmOrArmEscAbort: (conversationId) => {
      if (store.getNavSlice().pendingEscAbortConversationId === conversationId) {
        navActions.clearEscAbortPrompt()
        void conversationsApi.abort(conversationId).catch((error: unknown) => {
          store.pushNotice({
            type: 'notification',
            level: 'error',
            title: host.tt('shell.esc.abortFailedTitle'),
            body: errorText(error),
            target: { kind: 'conversation', conversationId },
          })
        })
        return
      }
      navActions.clearEscTimer()
      store.runInBatch(() => {
        host.patchNav({ pendingEscAbortConversationId: conversationId })
        store.setNotices((prev) => [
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
        navActions.clearEscAbortPrompt()
      }, options.escAbortWindowMs)
      ;(escAbortTimer as unknown as { unref?: () => void }).unref?.()
    },
  }

  return { navActions, publicNavActions }
}
