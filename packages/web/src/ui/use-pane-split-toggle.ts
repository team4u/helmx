/**
 * Shared split-pane open/close toggle hook for main-stage views
 * (System Centers via use-center-drawer-navigation, ScreenHost,
 * AgentStandbyPane, ConversationOverview).
 */
import { useCallback } from 'react'
import { useLocationTargets, useStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'

export interface UsePaneSplitToggleOptions {
  isSplit?: boolean
  onCloseSplit?: () => void
  /** Target to open in the right stage when no target is open on the right. */
  getSplitTarget: () => ResolvedTarget
}

export interface UsePaneSplitToggleResult {
  isSplitActive: boolean
  toggleSplit: () => void
}

export function usePaneSplitToggle({
  isSplit = false,
  onCloseSplit,
  getSplitTarget,
}: UsePaneSplitToggleOptions): UsePaneSplitToggleResult {
  const { rightTarget } = useLocationTargets()
  const { openTarget, closeRightStage } = useStoreActions()

  const toggleSplit = useCallback(() => {
    if (isSplit) {
      onCloseSplit?.()
      return
    }
    if (rightTarget !== null) {
      closeRightStage()
      return
    }
    openTarget(getSplitTarget(), { split: true })
  }, [isSplit, onCloseSplit, rightTarget, closeRightStage, openTarget, getSplitTarget])

  return {
    isSplitActive: rightTarget !== null,
    toggleSplit,
  }
}
