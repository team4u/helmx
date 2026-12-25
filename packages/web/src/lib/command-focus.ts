import { useMemo } from 'react'
import type { HelmxExternalStore, HelmxZustandState, LocationTargetsSlice } from './helmx-store.js'
import { resolveVisiblePanel } from './panel-focus.js'
import { focusedPaneShortcutScope, type PaneShortcutScope } from './pane-shortcuts.js'
import { activeRightStageFrame, isSameRightStageFrame, rightStageFrameAsResolvedTarget, type RightStageFrame, type RightStageState } from './right-stage-model.js'
import type { SplitPane } from './split-group-model.js'
import { useHelmxExternalStore, useHelmxSelector, useLocationTargets, useRightStage } from './store-context.js'
import { isInlineRightStageViewport, RIGHT_STAGE_INLINE_MIN_WIDTH, type FocusedPanel, type ResolvedTarget } from './types.js'
import { useMinWidthMediaQuery } from './use-media-query.js'

function focusedGroupPane({ nav, splitGroups }: HelmxZustandState) {
  const group = nav.primaryTarget.kind === 'group' ? splitGroups[nav.primaryTarget.groupId] : undefined
  return group?.panes.find(p => p.id === group.focusedId)
}

function commandTarget(frame: RightStageFrame, primary: ResolvedTarget): ResolvedTarget {
  // Companion frames supply context without becoming promotable navigation targets.
  const target = rightStageFrameAsResolvedTarget(frame)
  if (target) return target
  return 'conversationId' in frame && frame.conversationId !== undefined
    ? { kind: 'conversation', conversationId: frame.conversationId }
    : primary
}

export function usePrimaryPaneTarget(primary: ResolvedTarget): ResolvedTarget {
  const pane = useHelmxSelector(focusedGroupPane)
  return useMemo(() => primary.kind === 'group' && pane ? commandTarget(pane.target, primary) : primary, [pane, primary])
}

function commandFocus(
  nav: LocationTargetsSlice, stage: RightStageState, groupPane: SplitPane | undefined,
  scope: PaneShortcutScope | undefined, inline: boolean,
) {
  // Group focus changes in the store before the host rebinds its shortcut handlers in a layout effect.
  const primaryPane = scope?.id.startsWith('float:') ? scope : groupPane ?? scope
  const pane = nav.rightOpen && !inline ? undefined : primaryPane
  const panel: FocusedPanel = pane ? 'primary' : resolveVisiblePanel(nav, inline)
  const frame = pane?.target ?? (panel === 'split' ? activeRightStageFrame(stage) : undefined)
  const target = frame ? commandTarget(frame, nav.primaryTarget) : nav.primaryTarget
  return { panel, paneId: pane?.id, target, frame: frame ?? nav.primaryTarget }
}

/** Use frame for mounted controls and target for commands that inherit the owning conversation. */
export function resolveCommandFocus(store: HelmxExternalStore, inline = isInlineRightStageViewport()) {
  const state = store.getState()
  return commandFocus(state.nav, state.nav.rightStage, focusedGroupPane(state), focusedPaneShortcutScope(store), inline)
}

type CommandFocus = ReturnType<typeof resolveCommandFocus>

export function isSameCommandFocus(a: CommandFocus, b: CommandFocus): boolean {
  if (a.panel !== b.panel || a.paneId !== b.paneId) return false
  if (a.frame.kind === 'group') return b.frame.kind === 'group' && a.frame.groupId === b.frame.groupId
  return b.frame.kind !== 'group' && isSameRightStageFrame(a.frame, b.frame)
}

export function useCommandFocus() {
  const store = useHelmxExternalStore()
  const nav = useLocationTargets()
  const stage = useRightStage()
  const groupPane = useHelmxSelector(focusedGroupPane)
  const scope = store ? focusedPaneShortcutScope(store) : undefined
  const inline = useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH)
  return useMemo(() => commandFocus(nav, stage, groupPane, scope, inline), [nav, stage, groupPane, scope, inline])
}
