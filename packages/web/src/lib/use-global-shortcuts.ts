/**
 * The single global single-key shortcut dispatch hook:
 * strictly one key per function (Ctrl+L / Ctrl+O / Mod+K / Mod+I / Mod+/ / Mod+Shift+O / Mod+B / Mod+J / Esc×2 + plugin shortcuts), no aliases.
 * Display copy is not produced here, so no locale seam is needed.
 */
import { useEffect } from 'react'
import { flushSync } from 'react-dom'
import { matchesPluginCommandShortcut } from '@helmx/protocol/browser'
import {
  hasAnyOpenOverlay,
  hasBlockingAlertDialog,
  hasDialogOpen,
  hasMultipleNewTopicProfiles,
  hasNonModelPickerDialogOpen,
  hasNonPlusMenuOverlayOpen,
  hasNonProfilePickerDialogOpen,
  hasNonWorkbenchDialogOpen,
  isAltArrowConversationKey,
  isAltCloseTabKey,
  isConversationAbortable,
  isEditableShortcutTarget,
  isInlineInputEscapeTarget,
  isSemicolonShortcutKey,
  isSlashShortcutKey,
  resolveAdjacentConversationId,
  resolveNewTopicTarget,
  resolveShortcutKeyLower,
  type HelmxShortcutDetail,
} from '../shell/shortcuts-model.js'
import {
  activeTargetForPanel,
  resolveComposerShortcutPanel,
  resolveFocusedPanel,
} from './panel-focus.js'
import {
  activeRightStageFrame,
} from './right-stage-model.js'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { isElementVisibleInDocument } from './dom-visibility.js'
import type { HelmxExternalStore } from './helmx-store.js'
import { isImeComposing } from './ime.js'
import {
  isInlineRightStageViewport,
  isSameResolvedTarget,
  matchesUiScope,
  resolveTargetString,
  type FocusedPanel,
} from './types.js'

/**
 * Hand focus to the conversation opened by a navigation shortcut: dispatch the
 * composer focus ticket inside the user gesture, then again on the next frame /
 * after a short grace window only until the panel's visible editable owns
 * focus (cancelling any leftover timers immediately so slow CPU ticks never
 * yank focus back after the user moves elsewhere).
 */
function focusComposerAfterNavigation(panel: FocusedPanel): () => void {
  const dispatch = (): void => {
    window.dispatchEvent(
      new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail: { action: 'focus-composer', panel } }),
    )
  }
  const panelEditableHasFocus = (): boolean => {
    const active = document.activeElement
    if (!(active instanceof HTMLElement)) return false
    if (!isEditableShortcutTarget(active) || !isElementVisibleInDocument(active)) return false
    const ownerPanel = active.closest('[data-helmx-panel]')?.getAttribute('data-helmx-panel')
    return ownerPanel === undefined || ownerPanel === null || ownerPanel === panel
  }
  let rafId: number | null = null
  let timerId: number | null = null
  const cancel = (): void => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId)
      rafId = null
    }
    if (timerId !== null) {
      window.clearTimeout(timerId)
      timerId = null
    }
  }
  dispatch()
  if (panelEditableHasFocus()) return cancel
  rafId = window.requestAnimationFrame(() => {
    rafId = null
    if (!panelEditableHasFocus()) dispatch()
    if (panelEditableHasFocus()) cancel()
  })
  timerId = window.setTimeout(() => {
    timerId = null
    if (!panelEditableHasFocus()) dispatch()
  }, 250)
  return cancel
}

export function useGlobalShortcuts(store: HelmxExternalStore): void {
  useEffect(() => {
    let cancelPendingFocusRetry: (() => void) | null = null
    const keydown = (event: KeyboardEvent) => {
      if (!store.getAuthenticated()) return
      if (isImeComposing(event, false)) return

      const targetEl =
        typeof HTMLElement !== 'undefined' && event.target instanceof HTMLElement
          ? event.target
          : (typeof document !== 'undefined' ? document.activeElement : null)
      const inEditable = isEditableShortcutTarget(targetEl)
      const hasModifier = event.ctrlKey || event.metaKey || event.altKey
      if (isImeComposing(event) && inEditable && !hasModifier) return

      const keyLower = resolveShortcutKeyLower(event)
      const isMod = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
      const isModShift = (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey
      const isCtrlOnly = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
      const primaryTarget = store.getPrimaryTarget()
      const rightTarget = store.getRightTarget()
      const rightOpen = store.getRightOpen()
      const rightMaximized = store.getRightMaximized()
      const panel = resolveFocusedPanel(store.getFocusedPanel(), rightOpen)
      const activeTarget = activeTargetForPanel(primaryTarget, rightTarget, panel, rightOpen)
      const activeModal = store.getActiveModal()
      const rightStage = store.getRightStage()
      const isInlineRight = isInlineRightStageViewport()
      const overlayRightOpen = rightOpen && !isInlineRight

      if (isMod && keyLower === 'k') {
        if (event.defaultPrevented || hasBlockingAlertDialog()) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        store.navActions.setActiveModal((current) => (current?.kind === 'command-palette' ? null : { kind: 'command-palette' }))
        return
      }

      if (isMod && isSlashShortcutKey(event)) {
        if (event.defaultPrevented || hasBlockingAlertDialog()) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        store.navActions.setActiveModal((current) => (current?.kind === 'shortcuts' ? null : { kind: 'shortcuts' }))
        return
      }

      if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (
          event.defaultPrevented ||
          hasAnyOpenOverlay(activeModal, overlayRightOpen) ||
          isInlineInputEscapeTarget(event.target)
        ) {
          store.navActions.clearEscAbortPrompt()
          return
        }
        if (rightMaximized) {
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          store.actions.setRightMaximized(false)
          return
        }
        const activeRight = rightOpen ? activeRightStageFrame(rightStage) : undefined
        const activeRightIsPreview =
          rightOpen &&
          activeRight !== undefined &&
          rightStage.previewKey !== undefined &&
          rightStage.previewKey === rightStage.activeKey
        if (panel === 'split') {
          if (activeRight !== undefined && (activeRight.kind === 'workbench' || activeRightIsPreview)) {
            event.preventDefault()
            store.navActions.clearEscAbortPrompt()
            store.actions.closeRightTab(rightStage.activeKey)
            return
          }
        }
        if (activeTarget.kind === 'conversation') {
          const convId = activeTarget.conversationId
          const conv = store.getConversationSummary(convId) ?? store.getConversationDetail(convId)
          if (isConversationAbortable(conv)) {
            event.preventDefault()
            store.navActions.confirmOrArmEscAbort(convId)
            return
          }
        }
        if (activeRightIsPreview) {
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          store.actions.closeRightTab(rightStage.activeKey)
          return
        }
        store.navActions.clearEscAbortPrompt()
        return
      }

      if (event.defaultPrevented) return

      if (isMod && keyLower === 'j') {
        if (activeModal !== null || hasNonWorkbenchDialogOpen()) return
        if (rightOpen) {
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          store.actions.collapseRightStage()
          return
        }
        if (rightStage.tabs.length > 0) {
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          store.actions.expandRightStage()
          return
        }
        if (activeTarget.kind !== 'conversation') {
          return
        }
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        store.actions.openRightWorkbench()
        return
      }

      if (isMod && keyLower === 'i') {
        if (activeModal !== null || hasNonWorkbenchDialogOpen()) return
        const targetPanel = resolveComposerShortcutPanel({
          panel,
          primaryTarget,
          rightOpen,
          overlayRightOpen,
          rightMaximized,
          activeRight: activeRightStageFrame(rightStage),
        })
        if (targetPanel === null) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        const detail: HelmxShortcutDetail = { action: 'focus-composer', panel: targetPanel }
        window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        return
      }

      if (isMod && keyLower === 'b') {
        if (activeModal !== null || overlayRightOpen || hasNonWorkbenchDialogOpen()) return
        event.preventDefault()
        store.actions.toggleSidebarCollapsed()
        return
      }

      if (isCtrlOnly && isSemicolonShortcutKey(event)) {
        if (activeModal !== null || hasNonPlusMenuOverlayOpen() || hasNonWorkbenchDialogOpen()) return
        const targetPanel = resolveComposerShortcutPanel({
          panel,
          primaryTarget,
          rightOpen,
          overlayRightOpen,
          rightMaximized,
          activeRight: activeRightStageFrame(rightStage),
        })
        if (targetPanel === null) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        const detail: HelmxShortcutDetail = { action: 'toggle-plus-menu', panel: targetPanel }
        window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        return
      }

      if (activeModal !== null || overlayRightOpen) return

      if (isCtrlOnly && keyLower === 'l') {
        if (hasNonModelPickerDialogOpen()) return
        event.preventDefault()
        const detail: HelmxShortcutDetail = { action: 'toggle-model-picker', panel }
        window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        return
      }

      if (isModShift && keyLower === 'o') {
        if (activeTarget.kind === 'agent') {
          if (hasNonProfilePickerDialogOpen()) return
        } else if (hasDialogOpen()) {
          return
        }
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        const profiles = store.getProfilesSlice().profiles
        const plugins = store.getPlugins()
        const target = resolveNewTopicTarget({
          activeTarget,
          conversations: store.getConversations(),
          profiles,
          plugins,
          sidebarItems: store.getGroupedUi().sidebarItems,
          locale: store.getLocale(),
        })
        if (target.kind === 'agent' && isSameResolvedTarget(activeTarget, target)) {
          const action = hasMultipleNewTopicProfiles(profiles, plugins)
            ? 'toggle-profile-picker'
            : 'focus-composer'
          const detail: HelmxShortcutDetail = { action, panel }
          window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
          return
        }
        if (target.kind === 'agent') {
          openStandbyWithFocus(
            { panel, profileId: target.profileId },
            () => store.actions.openTarget(target, panel === 'split' ? { split: true } : undefined),
          )
          return
        }
        store.actions.openTarget(target, panel === 'split' ? { split: true } : undefined)
        return
      }

      if (hasDialogOpen()) return

      if (isCtrlOnly && keyLower === 'o') {
        event.preventDefault()
        const detail: HelmxShortcutDetail = { action: 'toggle-process-groups', panel }
        window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        return
      }

      if (isAltCloseTabKey(event)) {
        if (panel === 'split' && rightOpen && rightStage.activeKey !== '') {
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          store.actions.closeRightTab(rightStage.activeKey)
          return
        }
        const activeTabKey = store.getWorkspaceTabs().strip.activeKey
        if (activeTabKey !== '') {
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          store.actions.closeWorkspaceTab(activeTabKey)
          return
        }
      }

      // Alt+ArrowDown / Alt+ArrowUp: next / previous conversation in the sidebar working-set
      // display order (grouping and filter aware). Works from the composer so switching
      // topics never needs the mouse; opens in the focused panel (split included) as a
      // single preview slot so keyboard browsing never spams permanent tabs.
      const altArrow = isAltArrowConversationKey(event)
      if (altArrow !== null) {
        const nextConversationId = resolveAdjacentConversationId(
          store.getSidebarWorkingSet(),
          activeTarget.kind === 'conversation' ? activeTarget.conversationId : undefined,
          altArrow === 'ArrowDown' ? 1 : -1,
        )
        if (nextConversationId === null) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        const split = panel === 'split'
        flushSync(() => {
          store.actions.openTarget(
            { kind: 'conversation', conversationId: nextConversationId },
            split ? { split: true, tabMode: 'preview' } : { tabMode: 'preview' },
          )
        })
        cancelPendingFocusRetry?.()
        cancelPendingFocusRetry = focusComposerAfterNavigation(panel)
        return
      }

      for (const cmd of store.getGroupedUi().commands) {
        const rawShortcut = cmd.spec.shortcut
        if (rawShortcut === undefined || !matchesPluginCommandShortcut(event, rawShortcut)) continue
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        const detail: HelmxShortcutDetail = {
          action: 'run-plugin-command',
          panel,
          pluginId: cmd.pluginId,
          commandId: cmd.spec.id,
        }
        window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        if (cmd.spec.actionId === undefined && cmd.spec.target !== undefined) {
          const activeConversation =
            activeTarget.kind === 'conversation'
              ? (store.getConversationSummary(activeTarget.conversationId) ?? store.getConversationDetail(activeTarget.conversationId))
              : undefined
          if (!matchesUiScope(activeConversation, cmd.spec.scope)) return
          const target = resolveTargetString(cmd.spec.target, store.getConversations())
          if (target !== null) {
            store.actions.openTarget(target, panel === 'split' ? { split: true } : undefined)
          }
        }
        return
      }
    }

    const onShortcut = (event: Event) => {
      if (!store.getAuthenticated()) return
      const detail = (event as CustomEvent<Partial<HelmxShortcutDetail> | undefined>).detail
      if (detail?.action !== 'open-shortcuts') return
      if (hasBlockingAlertDialog()) return
      store.navActions.clearEscAbortPrompt()
      store.actions.setActiveModal({ kind: 'shortcuts' })
    }

    window.addEventListener('keydown', keydown)
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => {
      cancelPendingFocusRetry?.()
      cancelPendingFocusRetry = null
      window.removeEventListener('keydown', keydown)
      window.removeEventListener('helmx:shortcut', onShortcut)
    }
  }, [store])
}
