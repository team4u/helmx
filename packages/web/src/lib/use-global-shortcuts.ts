/**
 * The single global single-key shortcut dispatch hook:
 * strictly one key per function (Ctrl+L / Ctrl+O / Mod+K / Mod+I / Mod+/ / Mod+Shift+O / Mod+B / Mod+J / Esc×2 + plugin shortcuts), no aliases.
 * Display copy is not produced here, so no locale seam is needed.
 */
import { useEffect } from 'react'
import { flushSync } from 'react-dom'
import { matchesPluginCommandShortcut, parsePluginCommandShortcut } from '@helmx/protocol/browser'
import { createWebTranslator } from '../i18n/catalog.js'
import { commandActionPluginId } from './commands-model.js'
import {
  collectVisibleFocusRegions,
  findActivePanelSearchTarget,
  focusElementInRegion,
  hasAnyOpenOverlay,
  hasBlockingAlertDialog,
  hasDialogOpen,
  hasMultipleNewTopicProfiles,
  hasNonActivityOverlayDialogOpen,
  hasNonModelPickerDialogOpen,
  hasNonOutlinePopoverDialogOpen,
  hasNonPlusMenuOverlayOpen,
  hasNonProfilePickerDialogOpen,
  hasNonWorkbenchDialogOpen,
  isAltArrowConversationKey,
  isAltCloseTabKey,
  isAltShiftActivityKey,
  isAltShiftFocusModeKey,
  isAltShiftReopenTabKey,
  isAltTabStepKey,
  isBareSlashSearchKey,
  isConversationAbortable,
  isDockedWindowEscapeTarget,
  isEditableShortcutTarget,
  isFocusRegionCycleKey,
  isInlineInputEscapeTarget,
  isModModifier,
  isRightStageEditableTarget,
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
  resolveFocusInputShortcutPlan,
  resolveFocusedPanel,
} from './panel-focus.js'
import {
  activeRightStageFrame,
  rightStageFrameKey,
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
    let pingTimerId: number | null = null
    let pingedElement: HTMLElement | null = null
    const clearRegionPing = (): void => {
      if (pingTimerId !== null) {
        window.clearTimeout(pingTimerId)
        pingTimerId = null
      }
      if (pingedElement !== null) {
        pingedElement.removeAttribute('data-helmx-region-ping')
        pingedElement = null
      }
    }
    const pingRegion = (element: HTMLElement): void => {
      clearRegionPing()
      element.setAttribute('data-helmx-region-ping', 'true')
      pingedElement = element
      pingTimerId = window.setTimeout(() => {
        pingTimerId = null
        if (pingedElement !== null) {
          pingedElement.removeAttribute('data-helmx-region-ping')
          pingedElement = null
        }
      }, 900)
    }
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
      const hasPlatformMod = isModModifier(event)
      const isMod = hasPlatformMod && !event.altKey && !event.shiftKey
      const isModShift = hasPlatformMod && Boolean(event.shiftKey) && !event.altKey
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
          isInlineInputEscapeTarget(event.target) ||
          isDockedWindowEscapeTarget(event.target) ||
          isDockedWindowEscapeTarget(typeof document !== 'undefined' ? document.activeElement : null)
        ) {
          store.navActions.clearEscAbortPrompt()
          return
        }
        const inRightStageEditable = isRightStageEditableTarget(targetEl)
        if (rightMaximized) {
          if (inRightStageEditable) {
            store.navActions.clearEscAbortPrompt()
            return
          }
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
            if (inRightStageEditable) {
              store.navActions.clearEscAbortPrompt()
              return
            }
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
        if (activeRightIsPreview && !inRightStageEditable) {
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          store.actions.closeRightTab(rightStage.activeKey)
          return
        }
        if (!inEditable && !hasDialogOpen() && store.getFocusMode()) {
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          store.actions.setFocusMode(false)
          return
        }
        store.navActions.clearEscAbortPrompt()
        return
      }

      if (event.defaultPrevented) return

      const f6Step = isFocusRegionCycleKey(event)
      if (f6Step !== null) {
        if (activeModal !== null || overlayRightOpen || hasDialogOpen()) return
        if (typeof document === 'undefined') return
        const regions = collectVisibleFocusRegions(document)
        if (regions.length === 0) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        const activeEl =
          document.activeElement instanceof HTMLElement &&
          document.activeElement !== document.body &&
          document.activeElement !== document.documentElement
            ? document.activeElement
            : (targetEl instanceof HTMLElement ? targetEl : null)
        const currentIdx = activeEl !== null ? regions.findIndex((r) => r.element.contains(activeEl)) : -1
        const nextIdx =
          currentIdx === -1
            ? (f6Step > 0 ? 0 : regions.length - 1)
            : (currentIdx + f6Step + regions.length) % regions.length
        const nextRegion = regions[nextIdx]!
        if (nextRegion.panel !== undefined) {
          store.actions.setFocusedPanel(nextRegion.panel)
        }
        focusElementInRegion(nextRegion)
        pingRegion(nextRegion.element)
        return
      }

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
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          store.actions.setActiveModal({ kind: 'command-palette', splitMode: true })
          return
        }
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        store.actions.openRightWorkbench()
        return
      }

      if (isMod && keyLower === 'i') {
        if (activeModal !== null || hasNonWorkbenchDialogOpen()) return
        const { claimablePanel, composerPanel } = resolveFocusInputShortcutPlan({
          panel,
          primaryTarget,
          rightOpen,
          overlayRightOpen,
          rightMaximized,
          activeRight: activeRightStageFrame(rightStage),
        })
        if (claimablePanel !== null) {
          const detail: HelmxShortcutDetail = { action: 'focus-composer', panel: claimablePanel }
          const claimEvent = new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', {
            detail,
            cancelable: true,
          })
          window.dispatchEvent(claimEvent)
          if (claimEvent.defaultPrevented) {
            event.preventDefault()
            store.navActions.clearEscAbortPrompt()
            return
          }
        }
        if (composerPanel === null) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        const detail: HelmxShortcutDetail = { action: 'focus-composer', panel: composerPanel }
        window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        return
      }

      if (isMod && keyLower === 'b') {
        if (activeModal !== null || overlayRightOpen || hasNonWorkbenchDialogOpen()) return
        event.preventDefault()
        store.actions.toggleSidebarCollapsed()
        return
      }

      if (isMod && keyLower === 'g') {
        if (activeModal !== null || hasNonOutlinePopoverDialogOpen()) return
        const activeRight = rightOpen ? activeRightStageFrame(rightStage) : undefined
        const claimablePanel: FocusedPanel | null = overlayRightOpen
          ? (activeRight !== undefined && activeRight.kind !== 'conversation' ? 'split' : null)
          : panel === 'split'
            ? (activeRight !== undefined && activeRight.kind !== 'conversation' ? 'split' : null)
            : !rightMaximized && primaryTarget.kind !== 'conversation'
              ? 'primary'
              : null
        if (claimablePanel !== null) {
          const detail: HelmxShortcutDetail = { action: 'toggle-outline', panel: claimablePanel }
          const claimEvent = new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', {
            detail,
            cancelable: true,
          })
          window.dispatchEvent(claimEvent)
          if (claimEvent.defaultPrevented) {
            event.preventDefault()
            store.navActions.clearEscAbortPrompt()
            return
          }
        }
        const targetPanel: FocusedPanel | null = overlayRightOpen
          ? (activeRight?.kind === 'conversation' ? 'split' : null)
          : panel === 'split'
            ? activeRight?.kind === 'conversation'
              ? 'split'
              : !rightMaximized &&
                  (activeRight?.kind === 'workbench' ||
                    activeRight?.kind === 'file' ||
                    activeRight?.kind === 'artifact') &&
                  primaryTarget.kind === 'conversation'
                ? 'primary'
                : null
            : !rightMaximized && primaryTarget.kind === 'conversation'
              ? 'primary'
              : null
        if (targetPanel === null) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        const detail: HelmxShortcutDetail = { action: 'toggle-outline', panel: targetPanel }
        window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        return
      }

      if (isAltShiftActivityKey(event)) {
        if (activeModal !== null || hasNonActivityOverlayDialogOpen()) return
        const detail: HelmxShortcutDetail = { action: 'toggle-activity', panel }
        const claimEvent = new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', {
          detail,
          cancelable: true,
        })
        window.dispatchEvent(claimEvent)
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        if (!claimEvent.defaultPrevented) {
          store.navActions.setActiveModal({ kind: 'command-palette', initialScope: 'activity' })
        }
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

      const altTabStep = isAltTabStepKey(event)
      if (altTabStep !== null) {
        if (panel === 'split' && rightOpen) {
          const tabs = rightStage.tabs
          if (tabs.length <= 1) return
          const currentIdx = tabs.findIndex((frame) => rightStageFrameKey(frame) === rightStage.activeKey)
          const nextIdx = currentIdx === -1 ? 0 : (currentIdx + altTabStep + tabs.length) % tabs.length
          const nextFrame = tabs[nextIdx]
          if (nextFrame === undefined) return
          event.preventDefault()
          store.navActions.clearEscAbortPrompt()
          store.actions.activateRightTab(rightStageFrameKey(nextFrame))
          return
        }
        const strip = store.getWorkspaceTabs().strip
        if (strip.tabs.length <= 1) return
        const currentIdx = strip.tabs.findIndex((tab) => tab.key === strip.activeKey)
        const nextIdx = currentIdx === -1 ? 0 : (currentIdx + altTabStep + strip.tabs.length) % strip.tabs.length
        const nextTab = strip.tabs[nextIdx]
        if (nextTab === undefined) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        store.actions.activateWorkspaceTab(nextTab.key)
        return
      }

      if (isAltShiftFocusModeKey(event)) {
        if (activeModal !== null || hasNonWorkbenchDialogOpen()) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        store.actions.toggleFocusMode()
        return
      }

      if (isAltShiftReopenTabKey(event)) {
        if (store.getWorkspaceTabs().recentlyClosed.length === 0) return
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        store.actions.reopenLastClosedWorkspaceTab()
        return
      }

      if (!inEditable && isBareSlashSearchKey(event) && !hasAnyOpenOverlay(activeModal, overlayRightOpen)) {
        if (typeof document !== 'undefined') {
          const searchTarget = findActivePanelSearchTarget(panel, document)
          if (searchTarget !== null) {
            event.preventDefault()
            store.navActions.clearEscAbortPrompt()
            if (searchTarget.kind === 'input') {
              searchTarget.element.focus({ preventScroll: true })
            } else {
              searchTarget.element.click()
            }
            return
          }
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

      const activeRightForPlugin = rightOpen ? activeRightStageFrame(rightStage) : undefined
      const panelHasComposer =
        panel === 'split'
          ? activeRightForPlugin?.kind === 'conversation' || activeRightForPlugin?.kind === 'agent'
          : primaryTarget.kind === 'conversation' || primaryTarget.kind === 'agent'

      for (const cmd of store.getGroupedUi().commands) {
        const rawShortcut = cmd.spec.shortcut
        if (rawShortcut === undefined) continue
        const screenIds = cmd.spec.screenIds
        const hasScreenScope = screenIds !== undefined && screenIds.length > 0
        if (hasScreenScope) {
          if (
            activeTarget.kind !== 'screen' ||
            activeTarget.pluginId !== cmd.pluginId ||
            !screenIds.includes(activeTarget.screenId)
          ) {
            continue
          }
        }
        const surfaces = cmd.spec.surfaces
        if (surfaces !== undefined && surfaces.length > 0 && !surfaces.includes(activeTarget.kind)) {
          continue
        }
        const parsed = parsePluginCommandShortcut(rawShortcut, { allowBareKey: hasScreenScope })
        if (parsed === null) continue
        if (parsed.bare && (inEditable || hasAnyOpenOverlay(activeModal, overlayRightOpen))) continue
        if (!matchesPluginCommandShortcut(event, parsed, { allowBareKey: hasScreenScope })) continue
        event.preventDefault()
        store.navActions.clearEscAbortPrompt()
        const detail: HelmxShortcutDetail = {
          action: 'run-plugin-command',
          panel,
          pluginId: cmd.pluginId,
          commandId: cmd.spec.id,
        }
        window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        if (cmd.spec.actionId !== undefined) {
          if (!panelHasComposer && cmd.spec.acceptsArgs !== true) {
            const activeConversation =
              activeTarget.kind === 'conversation'
                ? (store.getConversationSummary(activeTarget.conversationId) ?? store.getConversationDetail(activeTarget.conversationId))
                : undefined
            if (matchesUiScope(activeConversation, cmd.spec.scope)) {
              const t = createWebTranslator(store.getLocale())
              void store.actions
                .invokePluginAction(commandActionPluginId(cmd), cmd.spec.actionId, cmd.spec.input, activeConversation?.id)
                .catch((err: unknown) => {
                  store.actions.pushNotice({
                    type: 'notification',
                    level: 'error',
                    title: t('modals.palette.cmdFailed'),
                    body: err instanceof Error ? err.message : String(err),
                  })
                })
            }
          }
          return
        }
        if (cmd.spec.target !== undefined && !cmd.spec.target.trim().startsWith('command:')) {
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
      if (detail?.action === 'toggle-focus-mode') {
        if (hasBlockingAlertDialog()) return
        store.navActions.clearEscAbortPrompt()
        store.actions.toggleFocusMode()
        return
      }
      if (detail?.action !== 'open-shortcuts') return
      if (hasBlockingAlertDialog()) return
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
