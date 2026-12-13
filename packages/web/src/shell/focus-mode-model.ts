/**
 * Pure state-transition helpers for Focus Mode (`专注模式`) and top-level
 * region locate feedback (zero React / DOM mount side effects).
 */
import { resolveFocusedPanel } from '../lib/panel-focus.js'
import type { FocusedPanel, RightStageState } from '../lib/types.js'

export interface FocusModeLayoutSnapshot {
  readonly sidebarCollapsed: boolean
  readonly rightCollapsed: boolean
  readonly rightMaximized: boolean
  readonly focusedPanel: FocusedPanel
}

export interface FocusModeNavState {
  readonly focusMode: boolean
  readonly focusModeSnapshot: FocusModeLayoutSnapshot | null
  readonly sidebarCollapsed: boolean
  readonly rightStage: RightStageState
  readonly rightCollapsed: boolean
  readonly rightMaximized: boolean
  readonly focusedPanel: FocusedPanel
}

export function captureFocusModeSnapshot(
  nav: Pick<FocusModeNavState, 'sidebarCollapsed' | 'rightCollapsed' | 'rightMaximized' | 'focusedPanel'>,
): FocusModeLayoutSnapshot {
  return {
    sidebarCollapsed: nav.sidebarCollapsed,
    rightCollapsed: nav.rightCollapsed,
    rightMaximized: nav.rightMaximized,
    focusedPanel: nav.focusedPanel,
  }
}

/**
 * Compute the store nav patch when entering Focus Mode:
 * - Preserves the current sidebar/right-stage topology in `focusModeSnapshot`;
 * - Losslessly collapses the right stage (keeping `rightStage.tabs` intact);
 * - Routes focus state to `'primary'`.
 */
export function enterFocusModePatch(nav: FocusModeNavState): Partial<FocusModeNavState> | null {
  if (nav.focusMode) return null
  const snapshot = captureFocusModeSnapshot(nav)
  const hasRightTabs = nav.rightStage.tabs.length > 0
  return {
    focusMode: true,
    focusModeSnapshot: snapshot,
    ...(hasRightTabs && !nav.rightCollapsed ? { rightCollapsed: true } : {}),
    ...(nav.rightMaximized ? { rightMaximized: false } : {}),
    ...(nav.focusedPanel !== 'primary' ? { focusedPanel: 'primary' } : {}),
  }
}

/**
 * Compute the store nav patch when exiting Focus Mode:
 * - Restores `sidebarCollapsed`, `rightCollapsed`, `rightMaximized`, and `focusedPanel`
 *   from `focusModeSnapshot` (respecting any tabs closed while focused);
 * - Optional `overrides` let explicit user actions (e.g. expanding sidebar or opening
 *   right stage while focused) exit Focus Mode cleanly without snapping back.
 */
export function exitFocusModePatch(
  nav: FocusModeNavState,
  overrides?: Partial<Pick<FocusModeNavState, 'sidebarCollapsed' | 'rightCollapsed' | 'rightMaximized' | 'focusedPanel'>>,
): Partial<FocusModeNavState> | null {
  if (!nav.focusMode) return null
  const snapshot = nav.focusModeSnapshot
  const hasRightTabs = nav.rightStage.tabs.length > 0
  const nextSidebarCollapsed = overrides?.sidebarCollapsed ?? snapshot?.sidebarCollapsed ?? nav.sidebarCollapsed
  const nextRightCollapsed = hasRightTabs
    ? (overrides?.rightCollapsed ?? snapshot?.rightCollapsed ?? nav.rightCollapsed)
    : false
  const nextRightOpen = hasRightTabs && !nextRightCollapsed
  const nextRightMaximized = nextRightOpen
    ? (overrides?.rightMaximized ?? snapshot?.rightMaximized ?? false)
    : false
  const requestedPanel = overrides?.focusedPanel ?? snapshot?.focusedPanel ?? 'primary'
  const nextFocusedPanel = nextRightMaximized ? 'split' : resolveFocusedPanel(requestedPanel, nextRightOpen)

  return {
    focusMode: false,
    focusModeSnapshot: null,
    sidebarCollapsed: nextSidebarCollapsed,
    rightCollapsed: nextRightCollapsed,
    rightMaximized: nextRightMaximized,
    focusedPanel: nextFocusedPanel,
  }
}
