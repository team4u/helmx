import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { resolveTopicDraft, type StandbyCoordinate } from '../conversation/agent-standby/standby-drafts.js'
import { openStandbyWithFocus, type OpenStandbyFocusOptions } from '../conversation/standby-focus.js'
import type { AgentTarget } from '../lib/target-path-model.js'
import type { ResolvedTarget } from '../lib/types.js'

export type NewTopicOpenTarget = HelmxExternalStore['actions']['openTarget']

export function openNewTopic(input: {
  target: ResolvedTarget
  panel: 'primary' | 'split'
  openTarget: NewTopicOpenTarget
  store: Pick<HelmxExternalStore, 'getWorkspaceTabs'> | null
}, options?: OpenStandbyFocusOptions & {
  navigation?: Parameters<NewTopicOpenTarget>[1]
  blank?: boolean
  caret?: 'start' | 'end'
  onNavigate?: () => void
  prefill?: (coordinate: StandbyCoordinate) => boolean
}): boolean {
  const { panel, openTarget, store } = input
  const opts = panel === 'split' ? { ...options?.navigation, split: true } : options?.navigation
  if (input.target.kind !== 'agent') { openTarget(input.target, opts); return true }
  const target = resolveTopicDraft(input.target, options?.blank)
  const tabs = store?.getWorkspaceTabs()
  const primary = tabs?.targetByKey[tabs.strip.activeKey]
  const destination = primary?.kind === 'agent' && primary.draftId === target.draftId ? 'primary' : panel
  const coordinate = { panel: destination, ...target }
  if (options?.prefill?.(coordinate) === false) return false
  openStandbyWithFocus({ ...coordinate, caret: options?.caret }, () => {
    openTarget(target, opts)
    options?.onNavigate?.()
  }, options)
  return true
}

export function settleTopicTab(store: HelmxExternalStore, target: AgentTarget, conversationId: number): boolean {
  return store.settleTopicTab(target, conversationId)
}
