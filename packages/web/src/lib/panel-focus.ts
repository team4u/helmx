import type { LocationTargetsSlice } from './helmx-store.js'
import { isInlineRightStageViewport, type FocusedPanel, type ResolvedTarget, type RightStageFrame } from './types.js'

export interface ResolveComposerShortcutPanelInput {
  panel: FocusedPanel
  primaryTarget: ResolvedTarget
  rightOpen: boolean
  overlayRightOpen: boolean
  rightMaximized: boolean
  activeRight: RightStageFrame | undefined
  scopedTarget?: RightStageFrame
}

export interface FocusInputShortcutPlan {
  claimablePanel: FocusedPanel | null
  composerPanel: FocusedPanel | null
}

const isComposerKind = (kind?: string) => kind === 'conversation' || kind === 'agent'
const isNonComposerRight = (f?: RightStageFrame) => f?.kind === 'workbench' || f?.kind === 'file' || f?.kind === 'artifact'
const isClaimable = (kind?: string) => kind === 'screen' || kind === 'workbench'

export const resolveFocusedPanel = (focusedPanel: FocusedPanel, rightOpen: boolean): FocusedPanel =>
  rightOpen && focusedPanel === 'split' ? 'split' : 'primary'

export const activeTargetForPanel = (
  primaryTarget: ResolvedTarget,
  rightTarget: ResolvedTarget | null,
  focusedPanel: FocusedPanel,
  rightOpen = rightTarget !== null,
): ResolvedTarget => (resolveFocusedPanel(focusedPanel, rightOpen) === 'split' && rightTarget !== null ? rightTarget : primaryTarget)

/** An overlay or maximized right stage owns the viewport even before it receives DOM focus. */
export function resolveVisiblePanel(
  nav: Pick<LocationTargetsSlice, 'focusedPanel' | 'rightOpen' | 'rightMaximized'>,
  inline = isInlineRightStageViewport(),
): FocusedPanel {
  return nav.rightOpen && (nav.focusedPanel === 'split' || nav.rightMaximized || !inline) ? 'split' : 'primary'
}

export function resolveComposerShortcutPanel(input: ResolveComposerShortcutPanelInput): FocusedPanel | null {
  const { panel, primaryTarget, rightOpen, overlayRightOpen, rightMaximized, activeRight, scopedTarget } = input
  if (scopedTarget) return isComposerKind(scopedTarget.kind) ? 'primary' : null
  if (!rightOpen) return isComposerKind(primaryTarget.kind) ? 'primary' : null
  if (overlayRightOpen) return isComposerKind(activeRight?.kind) ? 'split' : null
  if (panel === 'split') {
    if (isComposerKind(activeRight?.kind)) return 'split'
    return !rightMaximized && isNonComposerRight(activeRight) && isComposerKind(primaryTarget.kind) ? 'primary' : null
  }
  return !rightMaximized && isComposerKind(primaryTarget.kind) ? 'primary' : null
}

export function resolveFocusInputShortcutPlan(input: ResolveComposerShortcutPanelInput): FocusInputShortcutPlan {
  const { panel, primaryTarget, rightOpen, overlayRightOpen, rightMaximized, activeRight, scopedTarget } = input
  const composerPanel = resolveComposerShortcutPanel(input)
  if (scopedTarget) return { claimablePanel: isClaimable(scopedTarget.kind) ? 'primary' : null, composerPanel }
  const useSplit = rightOpen && (overlayRightOpen || rightMaximized || panel === 'split')
  return {
    claimablePanel: useSplit
      ? isClaimable(activeRight?.kind)
        ? 'split'
        : null
      : isClaimable(primaryTarget.kind)
        ? 'primary'
        : null,
    composerPanel,
  }
}
