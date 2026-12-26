import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { isDuplicateOfPrimaryTarget, rightStageFrameKey } from '../lib/right-stage-model.js'
import { isInlineRightStageViewport } from '../lib/types.js'
import type { OmniboxIntent } from '../omnibox/types.js'
import { resolveWorkspaceTabTarget, targetToWorkspaceTabKey } from './workspace-tabs-model.js'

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
  const { nav, workspaceTabs, groupedUi } = store.getState()
  const { target } = intent
  const right = nav.rightStage.tabs.find(frame => isDuplicateOfPrimaryTarget(frame, target, groupedUi.screens))
  if (right) return activateTaskTab(store, rightStageFrameKey(right), 'split')

  // A document can already be open at a different selection. Independent screen links must keep their parameters.
  const key = targetToWorkspaceTabKey(target, groupedUi.screens)
  const current = resolveWorkspaceTabTarget(workspaceTabs, key)
  if ((current?.kind === 'screen' || current?.kind === 'conversation') &&
      workspaceTabs.strip.tabs.some(tab => tab.key === key) && isDuplicateOfPrimaryTarget(current, target, groupedUi.screens)) {
    return activateTaskTab(store, key, 'primary')
  }
  if (nav.rightMaximized) store.actions.setRightMaximized(false)
  store.actions.openTarget(target, { tabMode: 'pinned' })
}
