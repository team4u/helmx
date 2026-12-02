/**
 * Navigation state slice, derived targets/workbench/location caches, and home-landing
 * pending tracker for HelmxExternalStore.
 */
import { getStoredSidebarCollapsed } from '../../shell/shortcuts-model.js'
import {
  activeRightWorkbenchTab,
  collectRightStageConversationIds,
  DEFAULT_WORKBENCH_TAB,
  isSameRightStageStack,
  isTopRightWorkbenchActive,
  rightStageTopAsResolvedTarget,
  type RightStageFrame,
} from '../right-stage-model.js'
import { isSameResolvedTarget, type ActiveModal, type FocusedPanel, type ResolvedTarget, type SearchFocusAnchor } from '../types.js'
import { isSameLocationState, type WorkspaceLocationState } from '../url-hash-model.js'
import { emptyPlan } from './helpers.js'
import type { LocationTargetsSlice, NavSlice, NotifyPlan, WorkbenchSlice } from './types.js'

function collectSecondaryNavConversationIds(
  nav: Pick<NavSlice, 'rightStack' | 'activeModal' | 'highlightedEntry'>,
): Set<number> {
  const ids = new Set<number>(collectRightStageConversationIds(nav.rightStack))
  const modal = nav.activeModal
  if ((modal?.kind === 'artifact-preview' || modal?.kind === 'workspace-file') && modal.conversationId !== undefined) {
    ids.add(modal.conversationId)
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

    const initialRightTarget = rightStageTopAsResolvedTarget(bootLocation.rightStack)
    const initialRightOpen = bootLocation.rightStack.length > 0
    const initialWbOpen = isTopRightWorkbenchActive(bootLocation.rightStack)
    const initialWbTab = activeRightWorkbenchTab(bootLocation.rightStack) ?? DEFAULT_WORKBENCH_TAB
    this.navState = {
      primaryTarget: bootLocation.primaryTarget,
      rightStack: bootLocation.rightStack,
      rightTarget: initialRightTarget,
      rightOpen: initialRightOpen,
      rightMaximized: false,
      focusedPanel: 'primary',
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
      rightStack: this.navState.rightStack,
      activeModal: this.navState.activeModal,
    }
    this.homeLandingPendingCache = this.computeHomeLandingPending()
  }

  getNavSlice = (): NavSlice => this.navState
  getLocationTargetsSlice = (): LocationTargetsSlice => this.locationTargetsSlice
  getPrimaryTarget = (): ResolvedTarget => this.navState.primaryTarget
  getRightStack = (): RightStageFrame[] => this.navState.rightStack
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
    const rightStackChanged = !isSameRightStageStack(prev.rightStack, next.rightStack)
    if (!rightStackChanged) next.rightStack = prev.rightStack
    next.rightOpen = next.rightStack.length > 0
    if (!next.rightOpen) {
      if (next.focusedPanel !== 'primary') next.focusedPanel = 'primary'
      if (next.rightMaximized) next.rightMaximized = false
    } else if (next.rightMaximized && next.focusedPanel !== 'split') {
      next.focusedPanel = 'split'
    }
    const derivedRightTarget = rightStageTopAsResolvedTarget(next.rightStack)
    const rightTargetChanged = !isSameResolvedTarget(prev.rightTarget, derivedRightTarget)
    next.rightTarget = rightTargetChanged ? derivedRightTarget : prev.rightTarget
    const activeWbTab = activeRightWorkbenchTab(next.rightStack)
    next.workbenchOpen = activeWbTab !== undefined
    if (activeWbTab !== undefined) {
      next.workbenchTab = activeWbTab
    }
    if (!next.workbenchOpen || (next.workbenchParams !== null && next.workbenchParams.tab !== next.workbenchTab)) {
      next.workbenchParams = null
    }
    const primaryChanged = next.primaryTarget !== prev.primaryTarget
    const rightOpenChanged = next.rightOpen !== prev.rightOpen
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
      !rightStackChanged &&
      !rightTargetChanged &&
      !rightOpenChanged &&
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
    if (primaryChanged || rightTargetChanged || rightOpenChanged || rightMaximizedChanged || focusedChanged) {
      this.locationTargetsSlice = {
        primaryTarget: next.primaryTarget,
        rightTarget: next.rightTarget,
        rightOpen: next.rightOpen,
        rightMaximized: next.rightMaximized,
        focusedPanel: next.focusedPanel,
      }
      plan.domains.add('locationTargets')
    }
    if (collapsedChanged) plan.domains.add('sidebarCollapsed')
    if (escChanged) plan.domains.add('pendingEscAbort')
    if (rightStackChanged) plan.domains.add('rightStack')
    if (wbChanged) {
      this.workbenchSlice = {
        workbenchOpen: next.workbenchOpen,
        workbenchTab: next.workbenchTab,
        workbenchParams: next.workbenchParams,
      }
      plan.domains.add('workbench')
    }
    if (modalChanged) plan.domains.add('activeModal')
    if (primaryChanged || rightStackChanged || modalChanged) {
      this.locationStateCache = {
        primaryTarget: next.primaryTarget,
        rightStack: next.rightStack,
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
        rightStack: [],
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
