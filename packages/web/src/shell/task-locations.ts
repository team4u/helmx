import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { locateWorkspaceContent } from '../lib/workspace-transition.js'
import { isInlineRightStageViewport } from '../lib/types.js'
import type { OmniboxIntent } from '../omnibox/types.js'

export function activateTaskTab(store: HelmxExternalStore, key: string, panel: 'primary' | 'split') {
  const { actions } = store
  if (panel === 'split') {
    actions.activateRightTab(key)
  } else {
    actions.activateWorkspaceTab(key)
    if (store.getWorkspaceTabs().strip.activeKey !== key) return
    if (!isInlineRightStageViewport() && store.getRightOpen()) actions.collapseRightStage()
    else if (store.getNavSlice().rightMaximized) actions.setRightMaximized(false)
  }
  actions.setFocusedPanel(panel)
}

export function locateActivity(store: HelmxExternalStore, intent: OmniboxIntent) {
  if (intent.type === 'activate-tab') return activateTaskTab(store, intent.tabKey, 'primary')
  if (intent.type !== 'navigate') return
  const { nav } = store.getState()
  const { target } = intent
  const { primary, split } = locateWorkspaceContent(store.getState(), target)
  if (split) return activateTaskTab(store, split, 'split')
  if (primary) return activateTaskTab(store, primary, 'primary')
  if (nav.rightMaximized) store.actions.setRightMaximized(false)
  store.actions.openTarget(target, { tabMode: 'pinned' })
}
