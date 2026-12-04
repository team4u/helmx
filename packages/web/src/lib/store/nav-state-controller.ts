/**
 * Navigation state slice, derived targets/workbench/location caches, and home-landing
 * pending tracker for HelmxExternalStore.
 */
import { getStoredSidebarCollapsed } from '../../shell/shortcuts-model.js'
import {
  activeRightStageFrame,
  activeRightWorkbenchTab,
  collectRightStageConversationIds,
  DEFAULT_WORKBENCH_TAB,
  EMPTY_RIGHT_STAGE,
  isActiveRightWorkbench,
  isSameRightStageFrame,
  isSameRightStageState,
  openRightStageTab,
  rightStageActiveAsResolvedTarget,
  type RightStageState,
} from '../right-stage-model.js'
import {
  isSameResolvedTarget,
  modalConversationId,
  type ActiveModal,
  type FocusedPanel,
  type ResolvedTarget,
  type SearchFocusAnchor,
} from '../types.js'
import { isSameLocationState, type WorkspaceLocationState } from '../url-hash-model.js'
import { emptyPlan } from './helpers.js'
import type { LocationTargetsSlice, NavSlice, NotifyPlan, WorkbenchSlice } from './types.js'

function collectSecondaryNavConversationIds(
  nav: Pick<NavSlice, 'rightStage' | 'activeModal' | 'highlightedEntry'>,
): Set<number> {
  const ids = new Set<number>(collectRightStageConversationIds(nav.rightStage))
  const modalConvId = modalConversationId(nav.activeModal)
  if (modalConvId !== undefined) {
    ids.add(modalConvId)
  }
  if (nav.highlightedEntry !== null) ids.add(nav.highlightedEntry.conversationId)
  return ids
}

export interface NavCommitInfo {
  readonly primaryChanged: boolean
  readonly nextPrimaryTarget: ResolvedTarget
  readonly removedSecondaryIds: ReadonlyArray<number>
  readonly plan: NotifyPlan
}

export interface StoreNavStateControllerOptions {
  readonly bootLocation: WorkspaceLocationState
  readonly needsHomeLanding: boolean
  readonly initialRightStage?: RightStageState
  readonly initialRightCollapsed?: boolean
  readonly initialRightMaximized?: boolean
  readonly onEmit: (plan: NotifyPlan) => void
  readonly onNavCommitted: (info: NavCommitInfo) => void
}

export class StoreNavStateController {
  readonly bootInitialLocation: WorkspaceLocationState
  private readonly bootNeedsHomeLanding: boolean
  private homeLandingSettled: boolean
  private homeLandingPendingCache: boolean
  private navState: NavSlice
  private locationTargetsSlice: LocationTargetsSlice
  private workbenchSlice: WorkbenchSlice
  private locationStateCache: WorkspaceLocationState
  private readonly emit: (plan: NotifyPlan) => void
  private readonly onNavCommitted: (info: NavCommitInfo) => void

  constructor(options: StoreNavStateControllerOptions) {
    const { bootLocation, needsHomeLanding } = options
    this.bootInitialLocation = bootLocation
    this.bootNeedsHomeLanding = needsHomeLanding
    this.homeLandingSettled = !needsHomeLanding
    this.emit = options.onEmit
    this.onNavCommitted = options.onNavCommitted

    const initialRightStage =
      options.initialRightStage ??
      (bootLocation.rightFrame !== null
        ? openRightStageTab(EMPTY_RIGHT_STAGE, bootLocation.rightFrame, { mode: 'pinned' })
        : EMPTY_RIGHT_STAGE)
    const initialRightCollapsed = initialRightStage.tabs.length > 0 && options.initialRightCollapsed === true
    const initialRightOpen = initialRightStage.tabs.length > 0 && !initialRightCollapsed
    const initialRightMaximized = initialRightOpen && options.initialRightMaximized === true
    const initialRightTarget = initialRightOpen ? rightStageActiveAsResolvedTarget(initialRightStage) : null
    const initialWbOpen = initialRightOpen && isActiveRightWorkbench(initialRightStage)
    const initialWbTab =
      (initialRightOpen ? activeRightWorkbenchTab(initialRightStage) : undefined) ?? DEFAULT_WORKBENCH_TAB
    this.navState = {
      primaryTarget: bootLocation.primaryTarget,
      rightStage: initialRightStage,
      rightTarget: initialRightTarget,
      rightOpen: initialRightOpen,
      rightCollapsed: initialRightCollapsed,
      rightMaximized: initialRightMaximized,
      focusedPanel: initialRightMaximized ? 'split' : 'primary',
      sidebarCollapsed: getStoredSidebarCollapsed(),
      pendingEscAbortConversationId: null,
      workbenchOpen: initialWbOpen,
      workbenchTab: initialWbTab,
      workbenchParams: null,
      activeModal: bootLocation.activeModal,
      highlightedEntry: null,
      searchFocusAnchor: null,
    }
    this.locationTargetsSlice = {
      primaryTarget: this.navState.primaryTarget,
      rightTarget: this.navState.rightTarget,
      rightOpen: this.navState.rightOpen,
      rightCollapsed: this.navState.rightCollapsed,
      rightMaximized: this.navState.rightMaximized,
      focusedPanel: this.navState.focusedPanel,
    }
    this.workbenchSlice = {
      workbenchOpen: this.navState.workbenchOpen,
      workbenchTab: this.navState.workbenchTab,
      workbenchParams: null,
    }
    this.locationStateCache = {
      primaryTarget: this.navState.primaryTarget,
      rightFrame: initialRightOpen ? (activeRightStageFrame(this.navState.rightStage) ?? null) : null,
      activeModal: this.navState.activeModal,
    }
    this.homeLandingPendingCache = this.computeHomeLandingPending()
  }

  getNavSlice = (): NavSlice => this.navState
  getLocationTargetsSlice = (): LocationTargetsSlice => this.locationTargetsSlice
  getPrimaryTarget = (): ResolvedTarget => this.navState.primaryTarget
  getRightStage = (): RightStageState => this.navState.rightStage
  getRightTarget = (): ResolvedTarget | null => this.navState.rightTarget
  getRightOpen = (): boolean => this.navState.rightOpen
  getRightMaximized = (): boolean => this.navState.rightMaximized
  getFocusedPanel = (): FocusedPanel => this.navState.focusedPanel
  getSidebarCollapsed = (): boolean => this.navState.sidebarCollapsed
  getPendingEscAbort = (): number | null => this.navState.pendingEscAbortConversationId
  getWorkbenchSlice = (): WorkbenchSlice => this.workbenchSlice
  getActiveModal = (): ActiveModal => this.navState.activeModal
  getLocationState = (): WorkspaceLocationState => this.locationStateCache
  getHighlightedEntry = (): { conversationId: number; entryId: string } | null => this.navState.highlightedEntry
  getSearchFocusAnchor = (): SearchFocusAnchor | null => this.navState.searchFocusAnchor
  getHomeLandingPending = (): boolean => this.homeLandingPendingCache
  getHighlightedEntryForConversation = (id: number): { conversationId: number; entryId: string } | null =>
    this.navState.highlightedEntry?.conversationId === id ? this.navState.highlightedEntry : null

  isHomeLandingSettled(): boolean {
    return this.homeLandingSettled
  }

  markHomeLandingSettled(): void {
    this.homeLandingSettled = true
    if (this.homeLandingPendingCache) {
      this.homeLandingPendingCache = false
      const plan = emptyPlan()
      plan.domains.add('homeLanding')
      this.emit(plan)
    }
  }

  private computeHomeLandingPending(): boolean {
    if (this.homeLandingSettled || !this.bootNeedsHomeLanding) return false
    return isSameLocationState(this.locationStateCache, this.bootInitialLocation)
  }

  patchNav = (patch: Partial<NavSlice>, plan = emptyPlan(), deferEmit = false): void => {
    const prev = this.navState
    const next: NavSlice = { ...prev, ...patch }
    const rightStageChanged = !isSameRightStageState(prev.rightStage, next.rightStage)
    if (!rightStageChanged) next.rightStage = prev.rightStage
    if (next.rightStage.tabs.length === 0) {
      next.rightCollapsed = false
    }
    next.rightOpen = next.rightStage.tabs.length > 0 && !next.rightCollapsed
    if (!next.rightOpen) {
      if (next.focusedPanel !== 'primary') next.focusedPanel = 'primary'
      if (next.rightMaximized) next.rightMaximized = false
    } else if (next.rightMaximized && next.focusedPanel !== 'split') {
      next.focusedPanel = 'split'
    }
    const derivedRightTarget = next.rightOpen ? rightStageActiveAsResolvedTarget(next.rightStage) : null
    const rightTargetChanged = !isSameResolvedTarget(prev.rightTarget, derivedRightTarget)
    next.rightTarget = rightTargetChanged ? derivedRightTarget : prev.rightTarget
    const activeWbTab = next.rightOpen ? activeRightWorkbenchTab(next.rightStage) : undefined
    next.workbenchOpen = activeWbTab !== undefined
    if (activeWbTab !== undefined) {
      next.workbenchTab = activeWbTab
    }
    if (!next.workbenchOpen || (next.workbenchParams !== null && next.workbenchParams.tab !== next.workbenchTab)) {
      next.workbenchParams = null
    }
    const primaryChanged = next.primaryTarget !== prev.primaryTarget
    const rightOpenChanged = next.rightOpen !== prev.rightOpen
    const rightCollapsedChanged = next.rightCollapsed !== prev.rightCollapsed
    const rightMaximizedChanged = next.rightMaximized !== prev.rightMaximized
    const focusedChanged = next.focusedPanel !== prev.focusedPanel
    const collapsedChanged = next.sidebarCollapsed !== prev.sidebarCollapsed
    const escChanged = next.pendingEscAbortConversationId !== prev.pendingEscAbortConversationId
    const wbChanged =
      next.workbenchOpen !== prev.workbenchOpen ||
      next.workbenchTab !== prev.workbenchTab ||
      next.workbenchParams !== prev.workbenchParams
    const modalChanged = next.activeModal !== prev.activeModal
    const highlightChanged = next.highlightedEntry !== prev.highlightedEntry
    const searchFocusChanged = next.searchFocusAnchor !== prev.searchFocusAnchor

    if (
      !primaryChanged &&
      !rightStageChanged &&
      !rightTargetChanged &&
      !rightOpenChanged &&
      !rightCollapsedChanged &&
      !rightMaximizedChanged &&
      !focusedChanged &&
      !collapsedChanged &&
      !escChanged &&
      !wbChanged &&
      !modalChanged &&
      !highlightChanged &&
      !searchFocusChanged
    ) {
      return
    }

    const prevSecondaryIds = collectSecondaryNavConversationIds(prev)
    this.navState = next
    const nextSecondaryIds = collectSecondaryNavConversationIds(next)
    const removedSecondaryIds: number[] = []
    for (const id of prevSecondaryIds) {
      if (!nextSecondaryIds.has(id)) removedSecondaryIds.push(id)
    }

    plan.domains.add('nav')
    plan.domains.add('all')
    if (primaryChanged) plan.domains.add('primaryTarget')
    if (rightTargetChanged) plan.domains.add('rightTarget')
    if (rightMaximizedChanged) plan.domains.add('rightMaximized')
    if (focusedChanged) plan.domains.add('focusedPanel')
    if (
      primaryChanged ||
      rightTargetChanged ||
      rightOpenChanged ||
      rightCollapsedChanged ||
      rightMaximizedChanged ||
      focusedChanged
    ) {
      this.locationTargetsSlice = {
        primaryTarget: next.primaryTarget,
        rightTarget: next.rightTarget,
        rightOpen: next.rightOpen,
        rightCollapsed: next.rightCollapsed,
        rightMaximized: next.rightMaximized,
        focusedPanel: next.focusedPanel,
      }
      plan.domains.add('locationTargets')
    }
    if (collapsedChanged) plan.domains.add('sidebarCollapsed')
    if (escChanged) plan.domains.add('pendingEscAbort')
    if (rightStageChanged || rightCollapsedChanged) plan.domains.add('rightStage')
    if (wbChanged) {
      this.workbenchSlice = {
        workbenchOpen: next.workbenchOpen,
        workbenchTab: next.workbenchTab,
        workbenchParams: next.workbenchParams,
      }
      plan.domains.add('workbench')
    }
    if (modalChanged) plan.domains.add('activeModal')
    const prevRightFrame = this.locationStateCache.rightFrame
    const nextRightFrame = next.rightOpen ? (activeRightStageFrame(next.rightStage) ?? null) : null
    const rightFrameChanged =
      (prevRightFrame === null) !== (nextRightFrame === null) ||
      (prevRightFrame !== null &&
        nextRightFrame !== null &&
        !isSameRightStageFrame(prevRightFrame, nextRightFrame))
    if (primaryChanged || rightFrameChanged || modalChanged) {
      this.locationStateCache = {
        primaryTarget: next.primaryTarget,
        rightFrame: nextRightFrame,
        activeModal: next.activeModal,
      }
      plan.domains.add('locationState')
      const nextPending = this.computeHomeLandingPending()
      if (nextPending !== this.homeLandingPendingCache) {
        this.homeLandingPendingCache = nextPending
        plan.domains.add('homeLanding')
      }
    }
    if (highlightChanged) {
      plan.domains.add('highlightedEntry')
      if (prev.highlightedEntry !== null) plan.highlightIds.add(prev.highlightedEntry.conversationId)
      if (next.highlightedEntry !== null) plan.highlightIds.add(next.highlightedEntry.conversationId)
    }
    if (searchFocusChanged) {
      plan.domains.add('searchFocusAnchor')
    }
    this.onNavCommitted({
      primaryChanged,
      nextPrimaryTarget: next.primaryTarget,
      removedSecondaryIds,
      plan,
    })
    if (!deferEmit) this.emit(plan)
  }

  resetOnLogout(plan: NotifyPlan, deferEmit: boolean): void {
    this.patchNav(
      {
        activeModal: null,
        rightStage: EMPTY_RIGHT_STAGE,
        rightCollapsed: false,
        rightMaximized: false,
        focusedPanel: 'primary',
        primaryTarget: { kind: 'profiles' },
        workbenchTab: DEFAULT_WORKBENCH_TAB,
        workbenchParams: null,
        pendingEscAbortConversationId: null,
        highlightedEntry: null,
        searchFocusAnchor: null,
      },
      plan,
      deferEmit,
    )
  }
}
