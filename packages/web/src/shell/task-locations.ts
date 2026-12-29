import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { resolveConversationSplit } from '../lib/workbench-navigation.js'
import { locateWorkspaceContent } from '../lib/workspace-transition.js'
import { isInlineRightStageViewport } from '../lib/types.js'
import type { OmniboxIntent, OmniboxItem } from '../omnibox/types.js'
import { isConversationTailTrimmed } from '../conversation/entry-window-model.js'
import { openWithAsk } from '../conversation/ask-dock-model.js'
import { resolveErrorJumpTarget, resolveUnreadFinalResultTarget } from '../overview/overview-actions-model.js'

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

export function openActivityConversation(store: HelmxExternalStore, item: OmniboxItem, split?: boolean) {
  const { activity, conv } = item
  if (!conv || activity?.sourceKind !== 'conversation') return false
  const target = { kind: 'conversation', conversationId: conv.id } as const
  const detail = store.getConversationDetail(conv.id)
  const current = detail && !isConversationTailTrimmed(detail) && detail.lastEntryId === conv.lastEntryId && detail.completionSeq === conv.completionSeq ? detail : undefined
  const highlightEntryId = activity.bucket === 'unread_done' ? resolveUnreadFinalResultTarget(conv, current).highlightEntryId
    : !activity.askId && conv.status === 'error' ? resolveErrorJumpTarget(conv, current).highlightEntryId : undefined
  const location = locateWorkspaceContent(store.getState(), target)
  const preferSplit = split ?? (item.intent.type !== 'activate-tab' && !!location.split)
  const inWorkbench = resolveConversationSplit(store, conv.id, preferSplit)
  openWithAsk(store, () => {
    if (highlightEntryId === undefined && inWorkbench === preferSplit && split === undefined) return locateActivity(store, item.intent)
    if (highlightEntryId === undefined && item.intent.type === 'activate-tab' && !inWorkbench) return activateTaskTab(store, item.intent.tabKey, 'primary')
    const preview = inWorkbench && location.split && store.getRightStage().previewKey === location.split
    store.runInBatch(() => {
      store.actions.openTarget(target, { split: inWorkbench, highlightEntryId,
        tabMode: preview ? 'preview' : split === undefined && !inWorkbench && !location.primary ? 'pinned' : undefined })
      if (!inWorkbench && store.getNavSlice().rightMaximized) {
        store.actions.setRightMaximized(false)
        store.actions.setFocusedPanel('primary')
      }
    })
  }, conv.id, activity.askId)
  return true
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
