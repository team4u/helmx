import type { PluginClientNavigationPort, WorkbenchNavigation } from '@helmx/plugin-client'
import { isPluginSummaryActive } from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import { getComposerDirtySummary, subscribeComposerDirty } from '../conversation/composer-dirty.js'
import { TOPIC_FRAME } from './target-path-model.js'
import { TOPIC_KEY, isStandbyDraftDirty, subscribeDirtyStandbyDrafts } from '../conversation/agent-standby/standby-drafts.js'
import { workbenchVisibility, WORKBENCH_ARTIFACTS_TAB_ID } from '../conversation/workbench-model.js'
import { hasAnyOpenOverlay } from '../shell/shortcuts-model.js'
import type { HelmxExternalStore, HelmxZustandState } from './helmx-store.js'
import { activeRightStageFrame, resolveRightWorkbenchConversationId, rightStageFrameKey } from './right-stage-model.js'
import { isInlineRightStageViewport, matchesUiScope, RIGHT_STAGE_INLINE_MIN_WIDTH } from './types.js'
import { subscribeMediaQuery } from './use-media-query.js'

type BindNavigation = NonNullable<PluginClientNavigationPort['workbenchNavigation']>

export function availableWorkbenchTabIds(store: HelmxExternalStore, conversationId: number): string[] {
  const conversation = store.getConversationSummary(conversationId) ?? store.getConversationDetail(conversationId)
  const ids = [WORKBENCH_ARTIFACTS_TAB_ID]
  if (!conversation) return ids
  const { groupedUi, pluginById, live } = store.getState()
  for (const panel of groupedUi.workbenchPanels) {
    const plugin = pluginById.get(panel.pluginId)
    if (!plugin || !isPluginSummaryActive(plugin)) continue
    if (matchesUiScope(conversation, panel.spec.scope) && workbenchVisibility(panel, conversationId, live.pluginDocs, store.actions.getSessionDocState)) {
      ids.push(`plugin:${panel.pluginId}/${panel.spec.id}`)
    }
  }
  return ids
}

export function dirtyRightKeys({ rightTabMeta }: HelmxZustandState): string[] {
  const keys = getComposerDirtySummary().conversationIds.map(id => `c:${id}`)
  for (const [key, meta] of rightTabMeta) if (meta.dirty) keys.push(key)
  if (isStandbyDraftDirty(TOPIC_KEY)) keys.push(TOPIC_FRAME)
  return keys
}

function rightStageDirty(state: HelmxZustandState): boolean {
  if (!state.nav.rightStage.tabs.length) return false
  const dirty = dirtyRightKeys(state)
  return dirty.length > 0 && state.nav.rightStage.tabs.some(frame => dirty.includes(rightStageFrameKey(frame)))
}

export function canCompareConversations(state: HelmxZustandState, inline = isInlineRightStageViewport()): boolean {
  const { nav } = state
  return inline && !nav.rightMaximized && !nav.rightLocked && !nav.activeModal && !rightStageDirty(state)
}

/** Automatic reveals must leave the current conversation, its drafts and existing workbench untouched. */
export function canRevealInEmptyWorkbench(store: HelmxExternalStore, conversationId: number): boolean {
  const state = store.getState()
  const { nav } = state
  if (nav.primaryTarget.kind !== 'conversation' || nav.primaryTarget.conversationId !== conversationId ||
    nav.restoredRightStage || nav.rightStage.tabs.length || store.isDisposed() || !store.getAuthenticated() ||
    !canCompareConversations(state) || hasAnyOpenOverlay(nav.activeModal, false)) return false
  const conversation = store.getConversationSummary(conversationId) ?? store.getConversationDetail(conversationId)
  const dirty = getComposerDirtySummary()
  const { strip } = store.getWorkspaceTabs()
  return !!conversation && !isConversationArchived(conversation) && !dirty.hasUnscopedDirty && !dirty.conversationIds.includes(conversationId)
    && !strip.tabs.some(item => item.key === strip.activeKey && item.dirty)
}

/** Reuse the editor holding the draft even if it now prevents opening new comparisons. */
export function resolveConversationSplit(store: HelmxExternalStore, conversationId: number, preferSplit: boolean): boolean {
  const panel = store.getConversationDraftPanel(conversationId)
  if (panel === 'primary') return false
  if (!panel && !getComposerDirtySummary().conversationIds.includes(conversationId)) return preferSplit
  const state = store.getState()
  if (state.nav.rightStage.tabs.some(frame => frame.kind === 'conversation' && frame.conversationId === conversationId)) return true
  // A remembered frame shares the same editor, but adding its tab here still requires an available split.
  return panel === 'split' && state.rememberedRightConversationIds.includes(conversationId) && canCompareConversations(state)
}

export function openConversationLink(store: HelmxExternalStore, conversationId: number, entryId?: number): void {
  const split = resolveConversationSplit(store, conversationId, canCompareConversations(store.getState()))
  store.actions.openTarget({ kind: 'conversation', conversationId }, { split, highlightEntryId: entryId })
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
        if (next.nav !== prev.nav || next.rightTabMeta !== prev.rightTabMeta) notify()
      })
      const viewport = subscribeMediaQuery(`(min-width: ${RIGHT_STAGE_INLINE_MIN_WIDTH}px)`, notify)
      const composer = subscribeComposerDirty(notify)
      const standby = subscribeDirtyStandbyDrafts(() => { if (store.getRightStage().tabs.some(frame => frame.kind === 'agent')) notify() })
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
    const { nav } = state
    const { primaryTarget, rightStage } = nav
    const primaryId = primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined
    const frame = activeRightStageFrame(rightStage)
    const matches = conversationId !== undefined && frame?.kind === 'workbench'
      && (tab === undefined ? frame.tab.startsWith(`plugin:${pluginId}/`) : frame.tab === tab)
      && resolveRightWorkbenchConversationId(frame, primaryId) === conversationId
    const active = nav.rightOpen && matches
    const primary = isSplit !== true && conversationId !== undefined && conversationId === primaryId
    const screen = isSplit === false && primaryTarget.kind === 'screen' && primaryTarget.pluginId === pluginId
    const canCompare = (primary || screen || (isSplit === true && active)) && canCompareConversations(state)
    return { active, matches, primary, canCompare, frame, nav }
  }

  function openIfEmpty(): boolean {
    if (tab === undefined || isSplit || conversationId === undefined || !canRevealInEmptyWorkbench(store, conversationId)) return false
    if (!availableWorkbenchTabIds(store, conversationId).includes(tab)) return false
    store.actions.openRightWorkbench({ tab, conversationId, focus: false })
    return read().active
  }

  function toggle(): void {
    const { active, matches, primary, nav, frame } = read()
    if (tab === undefined || conversationId === undefined || store.isDisposed() || nav.activeModal) return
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
