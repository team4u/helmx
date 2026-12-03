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
import { activeTargetForPanel, resolveFocusedPanel } from './panel-focus.js'
import { CHAT_SURFACE_TAB, topRightConversationId, topRightStageFrame } from './right-stage-model.js'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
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
 * after a short grace window so an asynchronously mounted composer still receives
 * it (retries stop as soon as any editable owns focus).
 */
function focusComposerAfterNavigation(panel: FocusedPanel): void {
  const dispatch = (): void => {
    window.dispatchEvent(
      new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail: { action: 'focus-composer', panel } }),
    )
  }
  const editableHasFocus = (): boolean => isEditableShortcutTarget(document.activeElement)
  dispatch()
  requestAnimationFrame(() => {
    if (!editableHasFocus()) dispatch()
  })
  window.setTimeout(() => {
    if (!editableHasFocus()) dispatch()
  }, 250)
}

export function useGlobalShortcuts(store: HelmxExternalStore): void {
  useEffect(() => {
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
      const rightStack = store.getRightStack()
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
        const topRight = topRightStageFrame(rightStack)
        if (panel === 'split') {
          if (topRight?.kind === 'conversation' && topRight.tab !== undefined) {
            event.preventDefault()
            store.navActions.clearEscAbortPrompt()
            store.actions.setRightConversationTab(CHAT_SURFACE_TAB)
            return
          }
          if (topRight?.kind === 'workbench') {
            event.preventDefault()
            store.navActions.clearEscAbortPrompt()
            store.actions.popRightFrame()
            return
          }
        }
        if (activeTarget.kind !== 'conversation') {
          store.navActions.clearEscAbortPrompt()
          return
        }
        const convId = activeTarget.conversationId
        const conv = store.getConversationSummary(convId) ?? store.getConversationDetail(convId)
        if (!isConversationAbortable(conv)) {
          store.navActions.clearEscAbortPrompt()
          return
        }
        event.preventDefault()
        store.navActions.confirmOrArmEscAbort(convId)
        return
      }

      if (event.defaultPrevented) return

      if (isMod && keyLower === 'j') {
        if (activeModal !== null || hasNonWorkbenchDialogOpen()) return
        const workbenchOpen = store.getWorkbenchSlice().workbenchOpen
        const topRight = topRightStageFrame(rightStack)
        const rightConvId = topRightConversationId(rightStack)
        if (!workbenchOpen && activeTarget.kind !== 'conversation' && rightConvId === undefined && topRight?.kind !== 'conversation') {
          return
        }
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        store.navActions.setWorkbenchOpen((open) => !open)
        return
      }

      if (isMod && keyLower === 'i') {
        if (activeModal !== null || hasNonWorkbenchDialogOpen()) return
        const topRight = topRightStageFrame(rightStack)
        let targetPanel: FocusedPanel | null = null
        if (panel === 'split' && topRight?.kind === 'conversation' && topRight.tab === undefined) {
          targetPanel = 'split'
        } else if (panel === 'split' && topRight?.kind === 'agent') {
          targetPanel = 'split'
        } else if (overlayRightOpen && topRight?.kind === 'conversation' && topRight.tab === undefined) {
          targetPanel = 'split'
        } else if (
          isInlineRight &&
          !rightMaximized &&
          (panel === 'primary' || topRight?.kind === 'workbench') &&
          (primaryTarget.kind === 'conversation' || primaryTarget.kind === 'agent')
        ) {
          targetPanel = 'primary'
        } else if (!rightOpen && (primaryTarget.kind === 'conversation' || primaryTarget.kind === 'agent')) {
          targetPanel = 'primary'
        }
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
        const topRight = topRightStageFrame(rightStack)
        const targetPanel: FocusedPanel | null =
          overlayRightOpen && topRight?.kind === 'conversation' && topRight.tab === undefined
            ? 'split'
            : activeTarget.kind === 'conversation' || activeTarget.kind === 'agent'
              ? panel
              : topRight?.kind === 'workbench' &&
                  isInlineRight &&
                  !rightMaximized &&
                  (primaryTarget.kind === 'conversation' || primaryTarget.kind === 'agent')
                ? 'primary'
                : null
        if (targetPanel === null) return
        if (targetPanel === 'primary' && (overlayRightOpen || rightMaximized)) return
        if (targetPanel === 'split' && topRight?.kind === 'conversation' && topRight.tab !== undefined) return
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

      // Alt+ArrowDown / Alt+ArrowUp: next / previous conversation in the sidebar working-set
      // display order (grouping and filter aware). Works from the composer so switching
      // topics never needs the mouse; opens in the focused panel (split included).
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
          store.actions.openTarget({ kind: 'conversation', conversationId: nextConversationId }, split ? { split: true } : undefined)
        })
        focusComposerAfterNavigation(panel)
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
      window.removeEventListener('keydown', keydown)
      window.removeEventListener('helmx:shortcut', onShortcut)
    }
  }, [store])
}
