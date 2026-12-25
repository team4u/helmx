/**
 * Single global single-key shortcut dispatch hook (no aliases).
 */
import { useEffect } from 'react'
import { flushSync } from 'react-dom'
import { isOmniboxSurfaceKind, matchesPluginCommandShortcut, parsePluginCommandShortcut } from '@helmx/protocol/browser'
import { matchesPaneShortcut } from '@helmx/plugin-client'
import { createWebTranslator } from '../i18n/catalog.js'
import { collectEnabledPluginIds, isHumanSelectableProfile } from '../shell/conversation-status-model.js'
import { startNewTopic } from '../shell/contextual-new-topic.js'
import {
  collectVisibleFocusRegions, findActivePanelSearchTarget, findFocusRegionIndex, focusElementInRegion,
  hasAnyOpenOverlay, hasBlockingAlertDialog, hasDialogOpen, hasMultipleNewTopicProfiles,
  hasBlockingActivityDialog, hasNonModelPickerDialogOpen, hasNonOutlinePopoverDialogOpen,
  hasNonPlusMenuOverlayOpen, hasNonProfilePickerDialogOpen, hasNonWorkbenchDialogOpen,
  isAltArrowConversationKey, isAltCloseTabKey, isAltShiftActivityKey, isAltShiftFocusModeKey,
  isAltShiftReopenTabKey, isAltTabStepKey, isBareSlashSearchKey, isConversationAbortable,
  isDockedWindowEscapeTarget, isEditableShortcutTarget, isFocusRegionCycleKey, isInlineInputEscapeTarget,
  isModModifier, isRightStageEditableTarget, isSemicolonShortcutKey, isSlashShortcutKey,
  resolveAdjacentConversationId, resolveShortcutKeyLower,
  type HelmxShortcutDetail,
} from '../shell/shortcuts-model.js'
import { resolveCommandFocus } from './command-focus.js'
import { commandActionPluginId } from './commands-model.js'
import { hasVisibleOverlayElement, isElementVisibleInDocument } from './dom-visibility.js'
import type { HelmxExternalStore } from './helmx-store.js'
import { isImeComposing } from './ime.js'
import { focusedPaneShortcutScope, type PaneShortcutScope } from './pane-shortcuts.js'
import { activeTargetForPanel, resolveComposerShortcutPanel, resolveFocusedPanel, resolveFocusInputShortcutPlan } from './panel-focus.js'
import { activeRightStageFrame, rightStageFrameKey } from './right-stage-model.js'
import { isInlineRightStageViewport, matchesUiScope, resolveTargetString, type FocusedPanel } from './types.js'

function dispatchShortcut(detail: HelmxShortcutDetail, cancelable = false): CustomEvent<HelmxShortcutDetail> {
  const ev = new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail, cancelable })
  window.dispatchEvent(ev)
  return ev
}

function focusComposerAfterNavigation(store: HelmxExternalStore, panel: FocusedPanel): () => void {
  const send = () => {
    if (!focusedPaneShortcutScope(store)) dispatchShortcut({ action: 'focus-composer', panel })
  }
  const hasFocus = (): boolean => {
    const el = document.activeElement
    if (!(el instanceof HTMLElement) || !isEditableShortcutTarget(el) || !isElementVisibleInDocument(el)) return false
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

export function useGlobalShortcuts(store: HelmxExternalStore): void {
  useEffect(() => {
    let cancelPendingFocusRetry: (() => void) | null = null
    let lastPaneScope: PaneShortcutScope | undefined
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

    const keydown = (event: KeyboardEvent) => {
      if (!store.getAuthenticated() || isImeComposing(event, false)) return
      const targetEl = typeof HTMLElement !== 'undefined' && event.target instanceof HTMLElement
        ? event.target : (typeof document !== 'undefined' ? document.activeElement : null)
      const inEditable = isEditableShortcutTarget(targetEl)
      if (isImeComposing(event) && inEditable && !(event.ctrlKey || event.metaKey || event.altKey)) return

      const keyLower = resolveShortcutKeyLower(event)
      const hasPlatformMod = isModModifier(event)
      const isMod = hasPlatformMod && !event.altKey && !event.shiftKey
      const isModShift = hasPlatformMod && Boolean(event.shiftKey) && !event.altKey
      const isCtrlOnly = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
      const primaryTarget = store.getPrimaryTarget()
      const rightTarget = store.getRightTarget()
      const rightOpen = store.getRightOpen()
      const rightMaximized = store.getRightMaximized()
      const scope = focusedPaneShortcutScope(store)
      // Window controls must never operate on a pane underneath them.
      if (event.key === 'Escape' || isAltCloseTabKey(event)) {
        const frame = targetEl?.closest('.helmx-modal-floating-frame')
        if (frame && (!scope || frame.querySelector('.workspace-pane-slot')?.getAttribute('data-pane-id') !== scope.id)) {
          store.navActions.clearEscAbortPrompt()
          return
        }
      }
      if (lastPaneScope !== scope) {
        lastPaneScope = scope
        store.navActions.clearEscAbortPrompt()
      }
      const panel = scope ? 'primary' : resolveFocusedPanel(store.getFocusedPanel(), rightOpen)
      const activeTarget = scope?.target ?? activeTargetForPanel(primaryTarget, rightTarget, panel, rightOpen)
      const shortcutScope = { panel, ...(scope ? { paneId: scope.id } : {}) }
      const dispatch = (detail: Omit<HelmxShortcutDetail, 'panel' | 'paneId'> & { panel?: FocusedPanel }, cancelable?: boolean) =>
        dispatchShortcut({ ...shortcutScope, ...detail }, cancelable)
      const activeModal = store.getActiveModal()
      const rightStage = store.getRightStage()
      const overlayRightOpen = !scope && rightOpen && !isInlineRightStageViewport()
      const activeRight = rightOpen ? activeRightStageFrame(rightStage) : undefined
      const focusInput = { panel, primaryTarget, rightOpen, overlayRightOpen, rightMaximized, activeRight, scopedTarget: scope?.target }
      const claimScreenShortcut = (action: 'toggle-plus-menu' | 'toggle-profile-picker'): boolean => {
        const { claimablePanel } = resolveFocusInputShortcutPlan(focusInput)
        if (!claimablePanel) return false
        const frame = claimablePanel === 'split' ? activeRight : scope?.target ?? primaryTarget
        return frame?.kind === 'screen' && dispatch({ action, panel: claimablePanel }, true).defaultPrevented
      }
      const consume = (): void => { event.preventDefault(); store.navActions.clearEscAbortPrompt() }

      if (isMod && (keyLower === 'k' || isSlashShortcutKey(event))) {
        if (event.defaultPrevented || hasBlockingAlertDialog()) return
        consume()
        const kind = keyLower === 'k' ? 'command-palette' : 'shortcuts'
        store.navActions.setActiveModal((cur) => (cur?.kind === kind ? null : { kind }))
        return
      }

      if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (
          event.defaultPrevented || hasAnyOpenOverlay(activeModal, overlayRightOpen) ||
          isInlineInputEscapeTarget(event.target) || (!scope && (isDockedWindowEscapeTarget(event.target) || isDockedWindowEscapeTarget(document.activeElement)))
        ) { store.navActions.clearEscAbortPrompt(); return }
        const abortActiveConversation = (): boolean => {
          if (activeTarget.kind !== 'conversation') return false
          const cid = activeTarget.conversationId
          if (!isConversationAbortable(store.getConversationSummary(cid) ?? store.getConversationDetail(cid))) return false
          event.preventDefault()
          store.navActions.confirmOrArmEscAbort(cid)
          return true
        }
        if (scope) {
          if (scope.restore) { consume(); scope.restore(); return }
          if (!abortActiveConversation()) {
            store.navActions.clearEscAbortPrompt()
            if (!inEditable && store.getFocusMode()) { consume(); store.actions.setFocusMode(false) }
          }
          return
        }
        const inRightEditable = isRightStageEditableTarget(targetEl)
        if (rightMaximized) {
          if (inRightEditable) { store.navActions.clearEscAbortPrompt(); return }
          consume(); store.actions.setRightMaximized(false); return
        }
        const activeRightIsPreview = rightOpen && activeRight !== undefined && rightStage.previewKey !== undefined && rightStage.previewKey === rightStage.activeKey
        if (panel === 'split' && activeRight && (activeRight.kind === 'workbench' || activeRightIsPreview)) {
          if (inRightEditable) { store.navActions.clearEscAbortPrompt(); return }
          consume(); store.actions.closeRightTab(rightStage.activeKey); return
        }
        if (abortActiveConversation()) return
        if (activeRightIsPreview && !inRightEditable) { consume(); store.actions.closeRightTab(rightStage.activeKey); return }
        if (!inEditable && !hasDialogOpen() && store.getFocusMode()) { consume(); store.actions.setFocusMode(false); return }
        store.navActions.clearEscAbortPrompt()
        return
      }

      if (event.defaultPrevented) return

      const f6Step = isFocusRegionCycleKey(event)
      if (f6Step !== null) {
        if (activeModal !== null || overlayRightOpen || hasDialogOpen() || typeof document === 'undefined') return
        const regions = collectVisibleFocusRegions(document)
        if (regions.length === 0) return
        consume()
        const activeEl = document.activeElement instanceof HTMLElement && document.activeElement !== document.body && document.activeElement !== document.documentElement
          ? document.activeElement : (targetEl instanceof HTMLElement ? targetEl : null)
        const idx = findFocusRegionIndex(regions, activeEl, scope?.id)
        const nextRegion = regions[idx === -1 ? (f6Step > 0 ? 0 : regions.length - 1) : (idx + f6Step + regions.length) % regions.length]!
        if (nextRegion.panel !== undefined && nextRegion.paneId === undefined) store.actions.setFocusedPanel(nextRegion.panel)
        focusElementInRegion(nextRegion)
        pingRegion(nextRegion.element)
        return
      }

      if (isMod && keyLower === 'j') {
        if (activeModal !== null || hasNonWorkbenchDialogOpen()) return
        if (scope) {
          if (scope.workbench) { consume(); scope.workbench() }
          return
        }
        consume()
        if (rightOpen) store.actions.collapseRightStage()
        else if (rightStage.tabs.length > 0) store.actions.expandRightStage()
        else if (activeTarget.kind !== 'conversation') store.actions.setActiveModal({ kind: 'command-palette', splitMode: true })
        else store.actions.openRightWorkbench()
        return
      }

      if (isMod && keyLower === 'i') {
        if (activeModal !== null || hasNonWorkbenchDialogOpen()) return
        const { claimablePanel, composerPanel } = resolveFocusInputShortcutPlan(focusInput)
        if (claimablePanel && dispatch({ action: 'focus-composer', panel: claimablePanel }, true).defaultPrevented) { consume(); return }
        if (!composerPanel) return
        consume(); dispatch({ action: 'focus-composer', panel: composerPanel }); return
      }

      if (isMod && keyLower === 'b') {
        if (activeModal !== null || overlayRightOpen || hasNonWorkbenchDialogOpen()) return
        event.preventDefault(); store.actions.toggleSidebarCollapsed(); return
      }

      // Outline toggles are owned by whatever is mounted in the focused panel (conversation,
      // Markdown preview, plugin screens via `usePanelShortcut`); the dispatcher knows no surface
      // kinds and never falls back to the other panel. The key is consumed only when claimed.
      if (isMod && keyLower === 'g') {
        if (activeModal !== null || hasNonOutlinePopoverDialogOpen()) return
        const targetPanel: FocusedPanel = overlayRightOpen ? 'split' : panel
        if (dispatch({ action: 'toggle-outline', panel: targetPanel }, true).defaultPrevented) consume()
        return
      }

      if (isAltShiftActivityKey(event)) {
        if (activeModal !== null || hasBlockingActivityDialog()) return
        const claimed = dispatch({ action: 'toggle-activity' }, true).defaultPrevented
        consume()
        if (!claimed) store.navActions.setActiveModal({ kind: 'command-palette', initialScope: 'activity' })
        return
      }

      if (isCtrlOnly && isSemicolonShortcutKey(event)) {
        if (activeModal !== null || hasNonPlusMenuOverlayOpen() || hasNonWorkbenchDialogOpen()) return
        const targetPanel = resolveComposerShortcutPanel(focusInput)
        if (targetPanel) { consume(); dispatch({ action: 'toggle-plus-menu', panel: targetPanel }) }
        else if (claimScreenShortcut('toggle-plus-menu')) consume()
        return
      }

      if (keyLower === 'l' && event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey) {
        if (event.defaultPrevented || event.repeat || activeModal !== null || hasNonModelPickerDialogOpen(overlayRightOpen)) return
        const targetPanel = resolveComposerShortcutPanel(focusInput)
        if (targetPanel && dispatch({ action: 'toggle-next-turn-picker', panel: targetPanel }, true).defaultPrevented) consume()
        return
      }

      if (activeModal !== null) return
      if (isModShift && keyLower === 'o') {
        const blocked = overlayRightOpen
          ? hasVisibleOverlayElement(document, '[role="alertdialog"], [role="dialog"]:not(.right-stage-overlay-dialog):not(.agent-standby-profile-popover)')
          : hasNonProfilePickerDialogOpen()
        if (blocked) return
        if (claimScreenShortcut('toggle-profile-picker')) { consume(); return }
        const focus = resolveCommandFocus(store)
        const { frame } = focus
        if (overlayRightOpen ? frame.kind === 'screen' : frame.kind !== 'agent' && hasDialogOpen()) return
        consume()
        const profiles = store.getProfilesSlice().profiles
        const plugins = store.getPlugins()
        const standbyProfile = frame.kind === 'agent' ? profiles.find(profile => profile.id === frame.profileId) : undefined
        if (standbyProfile && isHumanSelectableProfile(standbyProfile, collectEnabledPluginIds(plugins))) {
          dispatch({ panel: focus.panel, action: hasMultipleNewTopicProfiles(profiles, plugins) ? 'toggle-profile-picker' : 'focus-composer' })
          return
        }
        void startNewTopic(store, { source: focus.target, panel: focus.panel })
        return
      }

      if (overlayRightOpen) return

      if (isCtrlOnly && keyLower === 'l') {
        if (hasNonModelPickerDialogOpen()) return
        event.preventDefault(); dispatch({ action: 'toggle-model-picker' }); return
      }

      if (hasDialogOpen()) return

      if (isCtrlOnly && keyLower === 'o') { event.preventDefault(); dispatch({ action: 'toggle-process-groups' }); return }

      if (isAltCloseTabKey(event)) {
        if (scope) { consume(); scope.close(); return }
        if (panel === 'split' && rightOpen && rightStage.activeKey) { consume(); store.actions.closeRightTab(rightStage.activeKey); return }
        const activeKey = store.getWorkspaceTabs().strip.activeKey
        if (activeKey) { consume(); store.actions.closeWorkspaceTab(activeKey); return }
      }

      const altTabStep = isAltTabStepKey(event)
      if (altTabStep !== null) {
        if (scope) return
        if (panel === 'split' && rightOpen) {
          if (rightStage.tabs.length <= 1) return
          const idx = rightStage.tabs.findIndex((f) => rightStageFrameKey(f) === rightStage.activeKey)
          const next = rightStage.tabs[idx === -1 ? 0 : (idx + altTabStep + rightStage.tabs.length) % rightStage.tabs.length]
          if (next) { consume(); store.actions.activateRightTab(rightStageFrameKey(next)) }
          return
        }
        const { tabs, activeKey } = store.getWorkspaceTabs().strip
        if (tabs.length <= 1) return
        const idx = tabs.findIndex((t) => t.key === activeKey)
        const next = tabs[idx === -1 ? 0 : (idx + altTabStep + tabs.length) % tabs.length]
        if (next) { consume(); store.actions.activateWorkspaceTab(next.key) }
        return
      }

      if (isAltShiftFocusModeKey(event)) {
        if (activeModal !== null || hasNonWorkbenchDialogOpen()) return
        consume(); store.actions.toggleFocusMode(); return
      }

      if (isAltShiftReopenTabKey(event)) {
        if (store.getWorkspaceTabs().recentlyClosed.length === 0) return
        consume(); store.actions.reopenLastClosedWorkspaceTab(); return
      }

      if (!inEditable && isBareSlashSearchKey(event) && !hasAnyOpenOverlay(activeModal, overlayRightOpen) && typeof document !== 'undefined') {
        const searchTarget = findActivePanelSearchTarget(panel, document, scope?.id)
        if (searchTarget) {
          consume()
          if (searchTarget.kind === 'input') searchTarget.element.focus({ preventScroll: true })
          else searchTarget.element.click()
          return
        }
      }

      const altArrow = isAltArrowConversationKey(event)
      if (altArrow !== null) {
        if (scope) return
        const nextId = resolveAdjacentConversationId(store.getSidebarWorkingSet(), activeTarget.kind === 'conversation' ? activeTarget.conversationId : undefined, altArrow === 'ArrowDown' ? 1 : -1)
        if (nextId === null) return
        consume()
        flushSync(() => store.actions.openTarget({ kind: 'conversation', conversationId: nextId }, panel === 'split' ? { split: true, tabMode: 'preview' } : { tabMode: 'preview' }))
        cancelPendingFocusRetry?.()
        cancelPendingFocusRetry = focusComposerAfterNavigation(store, panel)
        return
      }

      const frame = scope?.target ?? (panel === 'split' ? activeRight : primaryTarget)
      const panelHasComposer = frame?.kind === 'conversation' || frame?.kind === 'agent'

      for (const cmd of store.getGroupedUi().commands) {
        const raw = cmd.spec.shortcut
        if (!raw) continue
        const screenIds = cmd.spec.screenIds
        const hasScreenScope = Boolean(screenIds?.length)
        if (hasScreenScope && (activeTarget.kind !== 'screen' || activeTarget.pluginId !== cmd.pluginId || !screenIds!.includes(activeTarget.screenId))) continue
        if (cmd.spec.surfaces?.length && (!isOmniboxSurfaceKind(activeTarget.kind) || !cmd.spec.surfaces.includes(activeTarget.kind))) continue
        const parsed = parsePluginCommandShortcut(raw, { allowBareKey: hasScreenScope })
        if (!parsed || (parsed.bare && (inEditable || hasAnyOpenOverlay(activeModal, overlayRightOpen))) || !matchesPluginCommandShortcut(event, parsed, { allowBareKey: hasScreenScope })) continue
        consume()
        if (dispatch({ action: 'run-plugin-command', pluginId: cmd.pluginId, commandId: cmd.spec.id }, true).defaultPrevented) return
        const activeConv = activeTarget.kind === 'conversation'
          ? (store.getConversationSummary(activeTarget.conversationId) ?? store.getConversationDetail(activeTarget.conversationId))
          : undefined
        // 客户端实现的命令只经 usePluginCommand 消费快捷键，宿主不直接调用其绑定的 actionId。
        if (cmd.spec.actionId !== undefined && cmd.spec.requiresClient !== true) {
          if (!panelHasComposer && cmd.spec.acceptsArgs !== true && matchesUiScope(activeConv, cmd.spec.scope)) {
            const t = createWebTranslator(store.getLocale())
            void store.actions.invokePluginAction(commandActionPluginId(cmd), cmd.spec.actionId, cmd.spec.input, activeConv?.id).catch((err: unknown) => {
              store.actions.pushNotice({ type: 'notification', level: 'error', title: t('modals.palette.cmdFailed'), body: err instanceof Error ? err.message : String(err) })
            })
          }
          return
        }
        if (!scope && cmd.spec.target && !cmd.spec.target.trim().startsWith('command:') && matchesUiScope(activeConv, cmd.spec.scope)) {
          const target = resolveTargetString(cmd.spec.target, store.getConversations())
          if (target) store.actions.openTarget(target, panel === 'split' ? { split: true } : undefined)
        }
        return
      }
    }

    const onShortcut = (event: Event) => {
      if (!store.getAuthenticated() || hasBlockingAlertDialog()) return
      const action = (event as CustomEvent<Partial<HelmxShortcutDetail> | undefined>).detail?.action
      if (action === 'toggle-focus-mode') { store.navActions.clearEscAbortPrompt(); store.actions.toggleFocusMode() }
      else if (action === 'open-shortcuts') { store.navActions.clearEscAbortPrompt(); store.actions.setActiveModal({ kind: 'shortcuts' }) }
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
