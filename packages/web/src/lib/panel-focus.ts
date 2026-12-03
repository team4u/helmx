/**
 * Right-stage panel focus resolution helpers.
 */
import type { FocusedPanel, ResolvedTarget, RightStageFrame } from './types.js'

export interface ResolveComposerShortcutPanelInput {
  panel: FocusedPanel
  primaryTarget: ResolvedTarget
  rightOpen: boolean
  overlayRightOpen: boolean
  rightMaximized: boolean
  activeRight: RightStageFrame | undefined
}

function isComposerTargetKind(kind: ResolvedTarget['kind'] | undefined): boolean {
  return kind === 'conversation' || kind === 'agent'
}

function isRightComposerFrame(frame: RightStageFrame | undefined): boolean {
  return frame?.kind === 'agent' || (frame?.kind === 'conversation' && frame.tab === undefined)
}

function isNonComposerInlineRightFrame(frame: RightStageFrame | undefined): boolean {
  return frame?.kind === 'workbench' || frame?.kind === 'file' || frame?.kind === 'artifact'
}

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

/**
 * Resolve which pane's Composer should handle composer-scoped global shortcuts
 * (`Mod+I`, `Ctrl+;`). When the right pane hosts a non-composer surface
 * (`workbench`, `file`, or `artifact`) in desktop split view, focus inside that
 * pane safely routes back to the visible primary composer rather than letting
 * `activeTargetForPanel`'s `primaryTarget` fallback misroute to `'split'`.
 */
export function resolveComposerShortcutPanel(
  input: ResolveComposerShortcutPanelInput,
): FocusedPanel | null {
  const { panel, primaryTarget, rightOpen, overlayRightOpen, rightMaximized, activeRight } = input
  if (!rightOpen) {
    return isComposerTargetKind(primaryTarget.kind) ? 'primary' : null
  }
  if (overlayRightOpen) {
    return isRightComposerFrame(activeRight) ? 'split' : null
  }
  if (panel === 'split') {
    if (isRightComposerFrame(activeRight)) return 'split'
    if (
      !rightMaximized &&
      isNonComposerInlineRightFrame(activeRight) &&
      isComposerTargetKind(primaryTarget.kind)
    ) {
      return 'primary'
    }
    return null
  }
  if (!rightMaximized && isComposerTargetKind(primaryTarget.kind)) {
    return 'primary'
  }
  return null
}
