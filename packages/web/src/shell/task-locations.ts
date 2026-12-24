import type { ModalWindowRegistry } from '@helmx/ui'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { rightStageFrameKey, type RightStageFrame } from '../lib/right-stage-model.js'
import { formatRightFrameToken } from '../lib/url-hash-model.js'
import { isPaneGroupTab, scopedRightPaneTarget } from './pane-actions.js'
import { paneObjectKey } from './pane-operations.js'
import { screenBaseKey, resolveWorkspaceTabTarget } from './workspace-tabs-model.js'

export function taskObjectKey(frame: RightStageFrame, screens: Parameters<typeof paneObjectKey>[1]): string {
  const key = paneObjectKey(frame, screens)
  // Document keys already identify the work object. Independent pages need their route parameters.
  if (frame.kind === 'overview' || (frame.kind === 'screen' && key === screenBaseKey(frame.pluginId, frame.screenId))) {
    return formatRightFrameToken(frame, { includeScreenParams: true })
  }
  return key
}

export function locateTask(
  store: HelmxExternalStore,
  registry: ModalWindowRegistry | null,
  target: RightStageFrame,
  preferredTabKey?: string,
): void {
  const { nav, workspaceTabs, groupedUi, floatingPages, splitGroups } = store.getState()
  const { actions } = store
  const { tabs, activeKey } = workspaceTabs.strip
  const conversationId = nav.primaryTarget.kind === 'conversation' ? nav.primaryTarget.conversationId : undefined
  const keyOf = (frame: RightStageFrame) => taskObjectKey(scopedRightPaneTarget(frame, conversationId), groupedUi.screens)
  const key = keyOf(target)
  const win = floatingPages.find((page) => keyOf(page.target) === key)
  if (win && registry) {
    if (nav.focusMode) actions.setFocusMode(false)
    if (win.mode === 'minimized') registry.restore(win.id)
    if (typeof requestAnimationFrame !== 'undefined') {
      requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-window-mode="floating"][role="complementary"]')?.focus())
    }
    return
  }

  // Only open tabs own live panes. Closed groups can still have persisted layouts.
  const activate = (tabKey: string): boolean => {
    const owner = resolveWorkspaceTabTarget(workspaceTabs, tabKey)
    const group = owner?.kind === 'group' ? splitGroups[owner.groupId] : undefined
    const pane = group?.panes.find((item) => keyOf(item.target) === key)
    if (!pane && tabKey !== key) return false
    if (tabKey !== activeKey) actions.activateWorkspaceTab(tabKey)
    if (group && pane) {
      const maximizedId = group.maximizedId === pane.id ? pane.id : undefined
      if (group.focusedId !== pane.id || group.maximizedId !== maximizedId) {
        actions.updateSplitGroup({ ...group, focusedId: pane.id, maximizedId })
      }
    }
    if (store.getNavSlice().rightMaximized) actions.setRightMaximized(false)
    actions.setFocusedPanel('primary')
    return true
  }

  const isOpen = (tabKey: string) => tabs.some((tab) => tab.key === tabKey)
  if (preferredTabKey && isOpen(preferredTabKey) && activate(preferredTabKey)) return
  if (isPaneGroupTab(activeKey) && activate(activeKey)) return
  const right = nav.rightStage.tabs.find((frame) => keyOf(frame) === key)
  if (right) {
    actions.activateRightTab(rightStageFrameKey(right))
    actions.setFocusedPanel('split')
    return
  }
  if (isOpen(key) && activate(key)) return
  for (const tab of tabs) {
    if (isPaneGroupTab(tab.key) && activate(tab.key)) return
  }

  switch (target.kind) {
    case 'workbench': actions.openRightWorkbench(target); break
    case 'file': actions.openFilePreview({ ...target, mode: 'pinned' }); break
    case 'artifact': actions.openArtifactPreview({ ...target, mode: 'pinned' }); break
    default:
      if (nav.rightMaximized) actions.setRightMaximized(false)
      actions.openTarget(target, { tabMode: 'pinned' })
  }
}
