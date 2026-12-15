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

export const captureFocusModeSnapshot = (
  nav: Pick<FocusModeNavState, 'sidebarCollapsed' | 'rightCollapsed' | 'rightMaximized' | 'focusedPanel'>,
): FocusModeLayoutSnapshot => ({
  sidebarCollapsed: nav.sidebarCollapsed,
  rightCollapsed: nav.rightCollapsed,
  rightMaximized: nav.rightMaximized,
  focusedPanel: nav.focusedPanel,
})

export function enterFocusModePatch(nav: FocusModeNavState): Partial<FocusModeNavState> | null {
  if (nav.focusMode) return null
  return {
    focusMode: true,
    focusModeSnapshot: captureFocusModeSnapshot(nav),
    ...(nav.rightStage.tabs.length > 0 && !nav.rightCollapsed ? { rightCollapsed: true } : {}),
    ...(nav.rightMaximized ? { rightMaximized: false } : {}),
    ...(nav.focusedPanel !== 'primary' ? { focusedPanel: 'primary' } : {}),
  }
}

export function exitFocusModePatch(
  nav: FocusModeNavState,
  overrides?: Partial<Pick<FocusModeNavState, 'sidebarCollapsed' | 'rightCollapsed' | 'rightMaximized' | 'focusedPanel'>>,
): Partial<FocusModeNavState> | null {
  if (!nav.focusMode) return null
  const snap = nav.focusModeSnapshot
  const hasRight = nav.rightStage.tabs.length > 0
  const rightCollapsed = hasRight ? (overrides?.rightCollapsed ?? snap?.rightCollapsed ?? nav.rightCollapsed) : false
  const rightOpen = hasRight && !rightCollapsed
  const rightMaximized = rightOpen ? (overrides?.rightMaximized ?? snap?.rightMaximized ?? false) : false
  return {
    focusMode: false,
    focusModeSnapshot: null,
    sidebarCollapsed: overrides?.sidebarCollapsed ?? snap?.sidebarCollapsed ?? nav.sidebarCollapsed,
    rightCollapsed,
    rightMaximized,
    focusedPanel: rightMaximized ? 'split' : resolveFocusedPanel(overrides?.focusedPanel ?? snap?.focusedPanel ?? 'primary', rightOpen),
  }
}
