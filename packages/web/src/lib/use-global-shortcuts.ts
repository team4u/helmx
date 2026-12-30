import { useEffect } from 'react'
import { flushSync } from 'react-dom'
import { matchesPaneShortcut } from '@helmx/plugin-client'
import { createWebTranslator } from '../i18n/catalog.js'
import { startNewTopic } from '../shell/contextual-new-topic.js'
import {
  collectVisibleFocusRegions, findActivePanelSearchTarget, findFocusRegionIndex, findPluginShortcut, focusElementInRegion,
  hasAnyOpenOverlay, hasBlockingAlertDialog, hasDialogOpen,
  hasNonModelPickerDialogOpen, hasNonOutlinePopoverDialogOpen,
  hasNonPlusMenuOverlayOpen, hasNonProfilePickerDialogOpen, hasNonScopePickerDialogOpen, hasNonWorkbenchDialogOpen,
  isAltArrowConversationKey, isAltCloseTabKey, isAltShiftActivityKey,
  isAltShiftReopenTabKey, isAltTabStepKey, isBareSlashSearchKey, isConversationAbortable,
  isEditableShortcutTarget, isFocusRegionCycleKey, isInlineInputEscapeTarget,
  isModModifier, isRightStageTarget, isSemicolonShortcutKey, isSlashShortcutKey,
  resolveAdjacentConversationId, resolveShortcutKeyLower, resolveStandbyShortcut,
  type HelmxShortcutDetail,
} from '../shell/shortcuts-model.js'
import { resolveCommandFocus } from './command-focus.js'
import { commandActionPluginId } from './commands-model.js'
import type { HelmxExternalStore } from './helmx-store.js'
import { isImeComposing } from './ime.js'
import { activeTargetForPanel, isComposerKind, resolveComposerShortcutPanel, resolveFocusedPanel, resolveFocusInputShortcutPlan } from './panel-focus.js'
import { activeRightStageFrame, rightStageFrameKey } from './right-stage-model.js'
import { isInlineRightStageViewport, matchesUiScope, resolveTargetString, type FocusedPanel } from './types.js'

function dispatchShortcut(detail: HelmxShortcutDetail, cancelable = false): boolean {
  const ev = new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail, cancelable })
  window.dispatchEvent(ev)
  return ev.defaultPrevented
}

function focusComposerAfterNavigation(panel: FocusedPanel): () => void {
  const send = () => dispatchShortcut({ action: 'focus-composer', panel })
  const hasFocus = (): boolean => {
    const el = document.activeElement
    if (!(el instanceof HTMLElement) || !isEditableShortcutTarget(el)) return false
    return matchesPaneShortcut(el, { panel }, panel, undefined)
  }
  let rafId: number | null = null
  let timerId: number | null = null
  const cancel = (): void => {
    if (rafId !== null) { window.cancelAnimationFrame(rafId); rafId = null }
    if (timerId !== null) { window.clearTimeout(timerId); timerId = null }
  }
  send()
  if (hasFocus()) return cancel
  rafId = window.requestAnimationFrame(() => { rafId = null; if (!hasFocus()) send(); if (hasFocus()) cancel() })
  timerId = window.setTimeout(() => { timerId = null; if (!hasFocus()) send() }, 250)
  return cancel
}

function shortcutContext(store: HelmxExternalStore, event: KeyboardEvent) {
  if (!store.getAuthenticated() || isImeComposing(event, false)) return null
  const targetEl = event.target instanceof HTMLElement ? event.target : document.activeElement
  const inEditable = isEditableShortcutTarget(targetEl)
  // IMEs can report 229 for a modified physical key even outside composition.
  if (inEditable && !event.ctrlKey && !event.metaKey && !event.altKey && isImeComposing(event)) return null

  const { primaryTarget, rightTarget, rightOpen, rightMaximized, rightStage, focusedPanel, activeModal } = store.getNavSlice()
  const panel = resolveFocusedPanel(focusedPanel, rightOpen)
  const activeTarget = activeTargetForPanel(primaryTarget, rightTarget, panel, rightOpen)
  const activeRight = rightOpen ? activeRightStageFrame(rightStage) : undefined
  const overlayRightOpen = rightOpen && !isInlineRightStageViewport()
  const consume = (): void => {
    event.preventDefault()
    store.navActions.clearEscAbortPrompt()
  }
  return {
    store, event, targetEl, inEditable, consume, activeModal, activeTarget, rightStage,
    panel, primaryTarget, rightOpen, rightMaximized, activeRight, overlayRightOpen,
  }
}

type ShortcutContext = NonNullable<ReturnType<typeof shortcutContext>>

function activeConversation({ store, activeTarget }: ShortcutContext) {
  if (activeTarget.kind !== 'conversation') return undefined
  const id = activeTarget.conversationId
  return store.getConversationSummary(id) ?? store.getConversationDetail(id)
}

function handleEscape(ctx: ShortcutContext): void {
  const { store, event, consume, activeTarget, activeRight, rightStage, rightMaximized, inEditable } = ctx
  if (event.defaultPrevented || hasAnyOpenOverlay(ctx.activeModal, ctx.overlayRightOpen) || isInlineInputEscapeTarget(event.target)) {
    return store.navActions.clearEscAbortPrompt()
  }

  const inRightEditable = inEditable && isRightStageTarget(ctx.targetEl)
  const preview = activeRight !== undefined && rightStage.previewKey !== undefined && rightStage.previewKey === rightStage.activeKey
  const closeFocusedTab = ctx.panel === 'split' && (activeRight?.kind === 'workbench' || preview)
  if (rightMaximized || closeFocusedTab) {
    if (inRightEditable) return store.navActions.clearEscAbortPrompt()
    consume()
    if (rightMaximized) store.actions.setRightMaximized(false)
    else store.actions.closeRightTab(rightStage.activeKey)
    return
  }
  if (activeTarget.kind === 'conversation' && isConversationAbortable(activeConversation(ctx))) {
    event.preventDefault()
    return store.navActions.confirmOrArmEscAbort(activeTarget.conversationId)
  }
  if (preview && !inRightEditable) {
    consume()
    store.actions.closeRightTab(rightStage.activeKey)
  } else {
    store.navActions.clearEscAbortPrompt()
  }
}

function cycleFocusRegion(ctx: ShortcutContext, step: 1 | -1, ping: (el: HTMLElement) => void): void {
  if (ctx.overlayRightOpen || hasDialogOpen()) return
  const regions = collectVisibleFocusRegions(document)
  if (!regions.length) return
  ctx.consume()
  const active = document.activeElement
  const current = active instanceof HTMLElement && active !== document.body && active !== document.documentElement
    ? active : (ctx.targetEl instanceof HTMLElement ? ctx.targetEl : null)
  const index = findFocusRegionIndex(regions, current)
  const next = index === -1 ? (step > 0 ? 0 : regions.length - 1) : (index + step + regions.length) % regions.length
  const region = regions[next]!
  if (region.panel !== undefined) ctx.store.actions.setFocusedPanel(region.panel)
  focusElementInRegion(region)
  ping(region.element)
}

function toggleRightStage(ctx: ShortcutContext): void {
  if (hasNonWorkbenchDialogOpen()) return
  ctx.consume()
  const { actions } = ctx.store
  if (ctx.rightOpen) actions.collapseRightStage()
  else if (ctx.rightStage.tabs.length > 0) actions.expandRightStage()
  else if (ctx.activeTarget.kind !== 'conversation') actions.setActiveModal({ kind: 'command-palette', splitMode: true })
  else actions.openRightWorkbench()
}

function focusComposer(ctx: ShortcutContext): void {
  if (hasNonWorkbenchDialogOpen()) return
  const { claimablePanel, composerPanel } = resolveFocusInputShortcutPlan(ctx)
  if (claimablePanel && dispatchShortcut({ action: 'focus-composer', panel: claimablePanel }, true)) return ctx.consume()
  if (!composerPanel) return
  ctx.consume()
  dispatchShortcut({ action: 'focus-composer', panel: composerPanel })
}

function claimScreenShortcut(ctx: ShortcutContext, action: 'toggle-plus-menu' | 'toggle-profile-picker'): boolean {
  const { claimablePanel } = resolveFocusInputShortcutPlan(ctx)
  if (!claimablePanel) return false
  const frame = claimablePanel === 'split' ? ctx.activeRight : ctx.primaryTarget
  return (frame?.kind === 'screen' || frame?.kind === 'overview') && dispatchShortcut({ action, panel: claimablePanel }, true)
}

function togglePlusMenu(ctx: ShortcutContext): void {
  if (hasNonPlusMenuOverlayOpen() || hasNonWorkbenchDialogOpen()) return
  const panel = resolveComposerShortcutPanel(ctx)
  if (panel) {
    ctx.consume()
    dispatchShortcut({ action: 'toggle-plus-menu', panel })
  } else if (claimScreenShortcut(ctx, 'toggle-plus-menu')) ctx.consume()
}

function handleNewTopic(ctx: ShortcutContext): void {
  const { store, overlayRightOpen } = ctx
  const { frame, panel, target } = resolveCommandFocus(store)
  if ((frame.kind === 'agent' || frame.kind === 'screen' || frame.kind === 'overview') && !hasNonScopePickerDialogOpen(overlayRightOpen)
    && dispatchShortcut({ action: 'toggle-scope-picker', panel }, true)) return ctx.consume()
  if (hasNonProfilePickerDialogOpen(overlayRightOpen)) return
  if (claimScreenShortcut(ctx, 'toggle-profile-picker')) return ctx.consume()
  if (overlayRightOpen ? frame.kind === 'screen' : frame.kind !== 'agent' && hasDialogOpen()) return
  ctx.consume()
  if (frame.kind === 'agent') {
    const action = resolveStandbyShortcut(frame.profileId, store.getProfilesSlice().profiles, store.getPlugins())
    if (action) {
      dispatchShortcut({ panel, action })
      return
    }
  }
  void startNewTopic(store, { source: target, panel })
}

function runPluginShortcut(ctx: ShortcutContext): void {
  const { store, event, activeTarget, panel } = ctx
  const cmd = findPluginShortcut(store.getGroupedUi().commands, event, activeTarget, ctx.inEditable)
  if (!cmd) return
  ctx.consume()
  const { spec, pluginId } = cmd
  if (dispatchShortcut({ action: 'run-plugin-command', panel, pluginId, commandId: spec.id }, true)) return

  const conversation = activeConversation(ctx)
  if (!matchesUiScope(conversation, spec.scope)) return
  // Client-only commands and mounted composers own their action execution.
  if (spec.actionId !== undefined && spec.requiresClient !== true) {
    const frame = panel === 'split' ? ctx.activeRight : ctx.primaryTarget
    if (isComposerKind(frame?.kind) || spec.acceptsArgs === true) return
    const t = createWebTranslator(store.getLocale())
    void store.actions.invokePluginAction(commandActionPluginId(cmd), spec.actionId, spec.input, conversation?.id).catch((err: unknown) => {
      store.actions.pushNotice({ type: 'notification', level: 'error', title: t('modals.palette.cmdFailed'), body: err instanceof Error ? err.message : String(err) })
    })
  } else if (spec.target && !spec.target.trim().startsWith('command:')) {
    const target = resolveTargetString(spec.target, store.getConversationWorkingSet())
    if (target) store.actions.openTarget(target, panel === 'split' ? { split: true } : undefined)
  }
}

function stepTab(ctx: ShortcutContext, step: 1 | -1): void {
  const split = ctx.panel === 'split'
  const strip = split ? ctx.rightStage : ctx.store.getWorkspaceTabs().strip
  if (strip.tabs.length <= 1) return
  const keys = strip.tabs.map(tab => 'kind' in tab ? rightStageFrameKey(tab) : tab.key)
  const index = keys.indexOf(strip.activeKey)
  const nextKey = keys[index === -1 ? 0 : (index + step + keys.length) % keys.length]!
  ctx.consume()
  if (split) ctx.store.actions.activateRightTab(nextKey)
  else ctx.store.actions.activateWorkspaceTab(nextKey)
}

function handleWorkspaceShortcut(ctx: ShortcutContext, focusAfterNavigation: (panel: FocusedPanel) => void): void {
  const { store, event, consume, panel, activeTarget, rightStage } = ctx
  if (isAltCloseTabKey(event)) {
    const split = panel === 'split' && rightStage.activeKey !== ''
    const activeKey = split ? rightStage.activeKey : store.getWorkspaceTabs().strip.activeKey
    if (activeKey) {
      consume()
      if (split) store.actions.closeRightTab(activeKey)
      else store.actions.closeWorkspaceTab(activeKey)
      return
    }
  }
  const tabStep = isAltTabStepKey(event)
  if (tabStep !== null) return stepTab(ctx, tabStep)
  if (isAltShiftReopenTabKey(event)) {
    if (!store.getWorkspaceTabs().recentlyClosed.length) return
    consume()
    store.actions.reopenLastClosedWorkspaceTab()
    return
  }
  if (!ctx.inEditable && isBareSlashSearchKey(event) && !hasAnyOpenOverlay(ctx.activeModal, ctx.overlayRightOpen)) {
    const searchTarget = findActivePanelSearchTarget(panel, document)
    if (searchTarget) {
      consume()
      if (searchTarget.kind === 'input') searchTarget.element.focus({ preventScroll: true })
      else searchTarget.element.click()
      return
    }
  }
  const arrow = isAltArrowConversationKey(event)
  if (arrow !== null) {
    const activeId = activeTarget.kind === 'conversation' ? activeTarget.conversationId : undefined
    const nextId = resolveAdjacentConversationId(store.getSidebarWorkingSet(), activeId, arrow === 'ArrowDown' ? 1 : -1)
    if (nextId === null) return
    consume()
    flushSync(() => store.actions.openTarget({ kind: 'conversation', conversationId: nextId }, {
      tabMode: 'preview', ...(panel === 'split' && { split: true }),
    }))
    return focusAfterNavigation(panel)
  }
  runPluginShortcut(ctx)
}

export function useGlobalShortcuts(store: HelmxExternalStore): void {
  useEffect(() => {
    let cancelPendingFocusRetry: (() => void) | null = null
    let pingTimerId: number | null = null
    let pingedEl: HTMLElement | null = null

    const clearRegionPing = (): void => {
      if (pingTimerId !== null) { window.clearTimeout(pingTimerId); pingTimerId = null }
      if (pingedEl) { pingedEl.removeAttribute('data-helmx-region-ping'); pingedEl = null }
    }
    const pingRegion = (el: HTMLElement): void => {
      clearRegionPing()
      el.setAttribute('data-helmx-region-ping', 'true')
      pingedEl = el
      pingTimerId = window.setTimeout(() => { pingTimerId = null; clearRegionPing() }, 900)
    }

    const focusAfterNavigation = (panel: FocusedPanel): void => {
      cancelPendingFocusRetry?.()
      cancelPendingFocusRetry = focusComposerAfterNavigation(panel)
    }

    const keydown = (event: KeyboardEvent): void => {
      const ctx = shortcutContext(store, event)
      if (!ctx) return
      const { consume, panel, overlayRightOpen } = ctx
      const { ctrlKey, metaKey, altKey, shiftKey } = event
      // A child may prevent Escape while still bubbling it to disarm double-Escape.
      if (event.key === 'Escape' && !altKey && !ctrlKey && !metaKey && !shiftKey) return handleEscape(ctx)
      if (event.defaultPrevented) return

      const key = resolveShortcutKeyLower(event)
      const mod = isModModifier(event) && !altKey
      const ctrl = ctrlKey && !metaKey && !altKey
      const modOnly = mod && !shiftKey
      const ctrlOnly = ctrl && !shiftKey
      if (modOnly && (key === 'k' || isSlashShortcutKey(event))) {
        if (hasBlockingAlertDialog()) return
        consume()
        const kind = key === 'k' ? 'command-palette' : 'shortcuts'
        store.navActions.setActiveModal(cur => cur?.kind === kind ? null : { kind })
        return
      }
      if (ctx.activeModal !== null) return

      const step = isFocusRegionCycleKey(event)
      if (step !== null) return cycleFocusRegion(ctx, step, pingRegion)
      if (modOnly && key === 'j') return toggleRightStage(ctx)
      if (modOnly && key === 'i') return focusComposer(ctx)
      if (modOnly && key === 'b') {
        if (overlayRightOpen || hasNonWorkbenchDialogOpen()) return
        event.preventDefault()
        store.actions.toggleSidebarCollapsed()
        return
      }
      if (modOnly && key === 'g') {
        if (hasNonOutlinePopoverDialogOpen()) return
        if (dispatchShortcut({ action: 'toggle-outline', panel: overlayRightOpen ? 'split' : panel }, true)) consume()
        return
      }
      if (isAltShiftActivityKey(event)) {
        if (hasNonWorkbenchDialogOpen()) return
        const claimed = dispatchShortcut({ action: 'toggle-activity', panel }, true)
        consume()
        if (!claimed) store.navActions.setActiveModal({ kind: 'command-palette', initialScope: 'activity' })
        return
      }
      if (ctrl && isSemicolonShortcutKey(event)) {
        if (!shiftKey) return togglePlusMenu(ctx)
        if (event.repeat || hasNonProfilePickerDialogOpen(overlayRightOpen)) return
        const { frame, panel } = resolveCommandFocus(store)
        if ((frame.kind === 'agent' || frame.kind === 'screen' || frame.kind === 'overview') &&
          dispatchShortcut({ action: 'toggle-profile-picker', panel, source: 'shortcut' }, true)) consume()
        return
      }
      if (ctrl && shiftKey && key === 'l') {
        if (event.repeat || hasNonModelPickerDialogOpen(overlayRightOpen)) return
        const composerPanel = resolveComposerShortcutPanel(ctx)
        if (composerPanel && dispatchShortcut({ action: 'toggle-next-turn-picker', panel: composerPanel }, true)) consume()
        return
      }
      if (mod && shiftKey && key === 'o') return handleNewTopic(ctx)
      if (overlayRightOpen) return

      // These commands, like Mod+B, leave any pending double-Escape confirmation armed.
      if (ctrlOnly && (key === 'l' || key === 'o')) {
        if (key === 'l' ? hasNonModelPickerDialogOpen() : hasDialogOpen()) return
        event.preventDefault()
        dispatchShortcut({ action: key === 'l' ? 'toggle-model-picker' : 'toggle-process-groups', panel })
        return
      }
      if (!hasDialogOpen()) handleWorkspaceShortcut(ctx, focusAfterNavigation)
    }

    const onShortcut = (event: Event) => {
      if (!store.getAuthenticated() || hasBlockingAlertDialog()) return
      const action = (event as CustomEvent<Partial<HelmxShortcutDetail> | undefined>).detail?.action
      if (action !== 'open-shortcuts') return
      store.navActions.clearEscAbortPrompt()
      store.actions.setActiveModal({ kind: 'shortcuts' })
    }

    window.addEventListener('keydown', keydown)
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => {
      clearRegionPing()
      cancelPendingFocusRetry?.()
      cancelPendingFocusRetry = null
      window.removeEventListener('keydown', keydown)
      window.removeEventListener('helmx:shortcut', onShortcut)
    }
  }, [store])
}
