/**
 * Right-stage panel focus resolution helpers.
 */
import type { FocusedPanel, ResolvedTarget } from './types.js'

export function resolveFocusedPanel(
  focusedPanel: FocusedPanel,
  rightOpen: boolean,
): FocusedPanel {
  return rightOpen && focusedPanel === 'split' ? 'split' : 'primary'
}

export function activeTargetForPanel(
  primaryTarget: ResolvedTarget,
  rightTarget: ResolvedTarget | null,
  focusedPanel: FocusedPanel,
  rightOpen = rightTarget !== null,
): ResolvedTarget {
  return resolveFocusedPanel(focusedPanel, rightOpen) === 'split' && rightTarget !== null
    ? rightTarget
    : primaryTarget
}
