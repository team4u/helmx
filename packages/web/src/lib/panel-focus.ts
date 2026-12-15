import type { FocusedPanel, ResolvedTarget, RightStageFrame } from './types.js'

export interface ResolveComposerShortcutPanelInput {
  panel: FocusedPanel
  primaryTarget: ResolvedTarget
  rightOpen: boolean
  overlayRightOpen: boolean
  rightMaximized: boolean
  activeRight: RightStageFrame | undefined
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

export function resolveComposerShortcutPanel(input: ResolveComposerShortcutPanelInput): FocusedPanel | null {
  const { panel, primaryTarget, rightOpen, overlayRightOpen, rightMaximized, activeRight } = input
  if (!rightOpen) return isComposerKind(primaryTarget.kind) ? 'primary' : null
  if (overlayRightOpen) return isComposerKind(activeRight?.kind) ? 'split' : null
  if (panel === 'split') {
    if (isComposerKind(activeRight?.kind)) return 'split'
    return !rightMaximized && isNonComposerRight(activeRight) && isComposerKind(primaryTarget.kind) ? 'primary' : null
  }
  return !rightMaximized && isComposerKind(primaryTarget.kind) ? 'primary' : null
}

export function resolveFocusInputShortcutPlan(input: ResolveComposerShortcutPanelInput): FocusInputShortcutPlan {
  const { panel, primaryTarget, rightOpen, overlayRightOpen, rightMaximized, activeRight } = input
  const composerPanel = resolveComposerShortcutPanel(input)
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
