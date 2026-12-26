import { useMemo } from 'react'
import type { HelmxExternalStore, LocationTargetsSlice } from './helmx-store.js'
import { resolveVisiblePanel } from './panel-focus.js'
import { activeRightStageFrame, isSameRightStageFrame, rightStageFrameAsResolvedTarget, type RightStageFrame, type RightStageState } from './right-stage-model.js'
import { useLocationTargets, useRightStage } from './store-context.js'
import { isInlineRightStageViewport, RIGHT_STAGE_INLINE_MIN_WIDTH, type ResolvedTarget } from './types.js'
import { useMinWidthMediaQuery } from './use-media-query.js'

function commandTarget(frame: RightStageFrame, primary: ResolvedTarget): ResolvedTarget {
  // Companion frames supply context without becoming promotable navigation targets.
  const target = rightStageFrameAsResolvedTarget(frame)
  if (target) return target
  return 'conversationId' in frame && frame.conversationId !== undefined
    ? { kind: 'conversation', conversationId: frame.conversationId }
    : primary
}

function commandFocus(nav: LocationTargetsSlice, stage: RightStageState, inline: boolean) {
  const panel = resolveVisiblePanel(nav, inline)
  const frame = panel === 'split' ? activeRightStageFrame(stage) : undefined
  const target = frame ? commandTarget(frame, nav.primaryTarget) : nav.primaryTarget
  return { panel, target, frame: frame ?? nav.primaryTarget }
}

/** Use frame for mounted controls and target for commands that inherit the owning conversation. */
export function resolveCommandFocus(store: HelmxExternalStore, inline = isInlineRightStageViewport()) {
  const nav = store.getNavSlice()
  return commandFocus(nav, nav.rightStage, inline)
}

type CommandFocus = ReturnType<typeof resolveCommandFocus>

export function isSameCommandFocus(a: CommandFocus, b: CommandFocus): boolean {
  return a.panel === b.panel && isSameRightStageFrame(a.frame, b.frame)
}

export function useCommandFocus() {
  const nav = useLocationTargets()
  const stage = useRightStage()
  const inline = useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH)
  return useMemo(() => commandFocus(nav, stage, inline), [nav, stage, inline])
}
