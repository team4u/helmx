/**
 * The single global single-key shortcut dispatch hook:
 * strictly one key per function (Ctrl+L / Ctrl+O / Mod+K / Mod+I / Mod+/ / Mod+Shift+O / Mod+B / Mod+J / Esc×2 + plugin shortcuts), no aliases.
 * Display copy is not produced here, so no locale seam is needed.
 */
import { useEffect } from 'react'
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
  isConversationAbortable,
  isEditableShortcutTarget,
  isInlineInputEscapeTarget,
  isSemicolonShortcutKey,
  isSlashShortcutKey,
  resolveNewTopicTarget,
  resolveShortcutKeyLower,
  type HelmxShortcutDetail,
} from '../shell/shortcuts-model.js'
import { activeTargetForPanel, resolveFocusedPanel } from './panel-focus.js'
import { topConversationDrawerId, topDrawerFrame } from './drawer-stack-model.js'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import type { HelmxExternalStore } from './helmx-store.js'
import { isImeComposing } from './ime.js'
import { isSameResolvedTarget, matchesUiScope, resolveTargetString } from './types.js'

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
      const splitTarget = store.getSplitTarget()
      const panel = resolveFocusedPanel(store.getFocusedPanel(), splitTarget)
      const activeTarget = activeTargetForPanel(primaryTarget, splitTarget, panel)
      const activeModal = store.getActiveModal()
      const drawerStack = store.getDrawerStack()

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
          hasAnyOpenOverlay(activeModal, drawerStack.length > 0) ||
          isInlineInputEscapeTarget(event.target)
        ) {
          store.navActions.clearEscAbortPrompt()
          return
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
        // 抽屉栈内有会话帧时同样视作会话上下文：Mod+J 可在抽屉顶开合绑定该会话的工作台。
        if (activeModal !== null || hasNonWorkbenchDialogOpen()) return
        const top = topDrawerFrame(drawerStack)
        const drawerConversationId = topConversationDrawerId(drawerStack)
        if (top?.kind !== 'workbench' && activeTarget.kind !== 'conversation' && drawerConversationId === undefined) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        store.navActions.setWorkbenchOpen((open) => !open)
        return
      }

      if (isMod && keyLower === 'i') {
        if (activeModal !== null || hasNonWorkbenchDialogOpen()) return
        const top = topDrawerFrame(drawerStack)
        if (top?.kind === 'conversation') {
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          const detail: HelmxShortcutDetail = {
            action: 'focus-composer',
            panel,
            drawerConversationId: top.conversationId,
          }
          window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
          return
        }
        const isWorkbenchDocked =
          top?.kind === 'workbench' &&
          typeof document !== 'undefined' &&
          document.querySelector('[data-drawer-docked="true"]') !== null
        if ((drawerStack.length === 0 || isWorkbenchDocked) && (activeTarget.kind === 'conversation' || activeTarget.kind === 'agent')) {
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          const detail: HelmxShortcutDetail = { action: 'focus-composer', panel }
          window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        }
        return
      }

      if (isMod && keyLower === 'b') {
        if (
          activeModal !== null ||
          topConversationDrawerId(drawerStack) !== undefined ||
          hasNonWorkbenchDialogOpen()
        ) return
        event.preventDefault()
        store.actions.toggleSidebarCollapsed()
        return
      }

      if (isCtrlOnly && isSemicolonShortcutKey(event)) {
        if (activeModal !== null || hasNonPlusMenuOverlayOpen()) return
        const top = topDrawerFrame(drawerStack)
        if (top?.kind === 'conversation') {
          if (hasNonWorkbenchDialogOpen()) return
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          const detail: HelmxShortcutDetail = {
            action: 'toggle-plus-menu',
            panel: 'drawer',
            drawerConversationId: top.conversationId,
          }
          window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
          return
        }
        if (
          drawerStack.length === 0 &&
          !hasDialogOpen() &&
          (activeTarget.kind === 'conversation' || activeTarget.kind === 'agent')
        ) {
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          const detail: HelmxShortcutDetail = { action: 'toggle-plus-menu', panel }
          window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        }
        return
      }

      if (activeModal !== null || drawerStack.length > 0) return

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
