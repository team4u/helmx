import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { currentTopic, topicLocked, type StandbyCoordinate } from '../conversation/agent-standby/standby-drafts.js'
import { openStandbyWithFocus, type OpenStandbyFocusOptions } from '../conversation/standby-focus.js'
import type { ResolvedTarget } from '../lib/types.js'

export type NewTopicOpenTarget = HelmxExternalStore['actions']['openTarget']

export function openNewTopic(input: {
  target: ResolvedTarget
  panel: 'primary' | 'split'
  openTarget: NewTopicOpenTarget
  store: HelmxExternalStore | null
}, options?: OpenStandbyFocusOptions & {
  navigation?: Parameters<NewTopicOpenTarget>[1]
  caret?: 'start' | 'end'
  onNavigate?: () => void
  prefill?: (coordinate: StandbyCoordinate) => boolean
}): boolean {
  const { panel, openTarget, store } = input
  const opts = panel === 'split' ? { ...options?.navigation, split: true } : options?.navigation
  if (input.target.kind !== 'agent') { openTarget(input.target, opts); return true }
  const target = (topicLocked() && currentTopic()) || input.target
  const destination = store?.topicPanel() ?? panel
  const coordinate = { panel: destination, ...target }
  if (options?.prefill?.(coordinate) === false) return false
  openStandbyWithFocus({ ...coordinate, caret: options?.caret }, () => {
    openTarget(target, opts)
    options?.onNavigate?.()
  }, options)
  return true
}
