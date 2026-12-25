import type { PluginClientNavigationPort, WorkbenchNavigation } from '@helmx/plugin-client'
import { isConversationArchived } from '../conversation/archive-model.js'
import {
  getComposerDirtySummary, isStandbyDraftDirty, standbyDraftKey, subscribeComposerDirty, subscribeStandbyDrafts,
} from '../conversation/conversation-stores.js'
import { isWorkbenchPanelVisible, WORKBENCH_ARTIFACTS_TAB_ID } from '../conversation/workbench-model.js'
import { hasAnyOpenOverlay } from '../shell/shortcuts-model.js'
import { hasVisibleOverlayElement } from './dom-visibility.js'
import type { HelmxExternalStore, HelmxZustandState } from './helmx-store.js'
import { activeRightStageFrame, resolveRightWorkbenchConversationId, rightStageFrameKey } from './right-stage-model.js'
import { isInlineRightStageViewport, matchesUiScope, RIGHT_STAGE_INLINE_MIN_WIDTH } from './types.js'
import { subscribeMediaQuery } from './use-media-query.js'

type BindNavigation = NonNullable<PluginClientNavigationPort['workbenchNavigation']>

function rightStageDirty({ nav, rightTabMeta }: HelmxZustandState): boolean {
  const dirty = getComposerDirtySummary()
  return nav.rightStage.tabs.some(frame => rightTabMeta.get(rightStageFrameKey(frame))?.dirty
    || (frame.kind === 'conversation' && dirty.conversationIds.includes(frame.conversationId))
    || (frame.kind === 'agent' && isStandbyDraftDirty(standbyDraftKey({ ...frame, panel: 'split' }))))
}

// A timeline may render many plugin views. Share the underlying subscriptions across a host.
export function createWorkbenchNavigation(store: HelmxExternalStore): BindNavigation {
  const listeners = new Set<() => void>()
  let release: (() => void) | undefined
  const notify = () => { for (const listener of listeners) listener() }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    if (!release) {
      const unsubscribe = store.zustand.subscribe((next, prev) => {
        if (next.nav !== prev.nav || next.rightTabMeta !== prev.rightTabMeta || next.readingPaneTarget !== prev.readingPaneTarget
          || next.floatingPages !== prev.floatingPages) notify()
      })
      const viewport = subscribeMediaQuery(`(min-width: ${RIGHT_STAGE_INLINE_MIN_WIDTH}px)`, notify)
      const composer = subscribeComposerDirty(notify)
      const standby = subscribeStandbyDrafts(() => { if (store.getRightStage().tabs.some(frame => frame.kind === 'agent')) notify() })
      release = () => { unsubscribe(); viewport(); composer(); standby() }
    }
    return () => {
      listeners.delete(listener)
      if (!listeners.size) { release?.(); release = undefined }
    }
  }
  return source => ({ subscribe, getSnapshot: workbenchSnapshot(store, source) })
}

function workbenchSnapshot(store: HelmxExternalStore, { pluginId, tab, conversationId, isSplit }: Parameters<BindNavigation>[0]) {
  function read() {
    const state = store.getState()
    const { nav, readingPaneTarget, floatingPages } = state
    const { primaryTarget, rightStage } = nav
    const primaryId = primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined
    const frame = activeRightStageFrame(rightStage)
    const matches = conversationId !== undefined && frame?.kind === 'workbench' && frame.tab === tab
      && resolveRightWorkbenchConversationId(frame, primaryId) === conversationId
    const active = nav.rightOpen && matches
    const primary = isSplit !== true && conversationId !== undefined && conversationId === primaryId
    const screen = isSplit === false && primaryTarget.kind === 'screen' && primaryTarget.pluginId === pluginId
    const inline = !nav.rightMaximized && !nav.focusMode && !nav.rightLocked && !nav.activeModal && primaryTarget.kind !== 'group'
      && !readingPaneTarget && !floatingPages.some(page => page.mode !== 'minimized') && isInlineRightStageViewport()
    const canCompare = inline && (primary || screen || (isSplit === true && active)) && !rightStageDirty(state)
    return { active, matches, primary, canCompare, frame, nav }
  }

  function openIfEmpty(): boolean {
    const { primary, canCompare, nav } = read()
    if (!primary || !canCompare || conversationId === undefined || nav.restoredRightStage || nav.rightStage.tabs.length
      || store.isDisposed() || !store.getAuthenticated() || hasAnyOpenOverlay(nav.activeModal, false)) return false
    if (typeof document !== 'undefined' && hasVisibleOverlayElement(document, '[data-window-mode="docked"]')) return false
    const conversation = store.getConversationSummary(conversationId) ?? store.getConversationDetail(conversationId)
    const dirty = getComposerDirtySummary()
    const { strip } = store.getWorkspaceTabs()
    if (!conversation || isConversationArchived(conversation) || dirty.hasUnscopedDirty || dirty.conversationIds.includes(conversationId)
      || strip.tabs.some(item => item.key === strip.activeKey && item.dirty)) return false
    if (tab !== WORKBENCH_ARTIFACTS_TAB_ID) {
      const panel = store.getGroupedUi().workbenchPanels.find(p => `plugin:${p.pluginId}/${p.spec.id}` === tab)
      if (!panel || !matchesUiScope(conversation, panel.spec.scope) || !isWorkbenchPanelVisible(panel, conversationId, store.getPluginDocsMap())) return false
    }
    store.actions.openRightWorkbench({ tab, conversationId, focus: false })
    return read().active
  }

  function toggle(): void {
    const { active, matches, primary, nav, frame } = read()
    if (conversationId === undefined || store.isDisposed() || nav.primaryTarget.kind === 'group' || nav.activeModal) return
    const fromRightConversation = nav.rightOpen && frame?.kind === 'conversation' && frame.conversationId === conversationId
    if (!primary && !fromRightConversation && !(isSplit && active)) return
    if (active) return store.actions.collapseRightStage()
    if (matches) return store.actions.expandRightStage()
    if (nav.rightLocked) {
      store.actions.pushNotice({ type: 'notification', level: 'info', title: store.ttInternal('conv.rightStage.unlockToOpen') })
      return
    }
    store.actions.openRightWorkbench({ tab, conversationId })
  }

  let snapshot: WorkbenchNavigation | undefined
  return (): WorkbenchNavigation => {
    const { active, canCompare } = read()
    if (!snapshot || snapshot.active !== active || snapshot.canCompare !== canCompare) {
      snapshot = { active, canCompare, openIfEmpty, toggle }
    }
    return snapshot
  }
}
