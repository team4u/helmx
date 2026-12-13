/**
 * Sidebar keyboard helpers (DOM-only, no React): auxiliary arrow-key semantics
 * layered on top of the shared `useArrowItemNavigation` roving.
 *
 * - `ArrowRight` on a nav row jumps to the row's trailing action trigger
 *   (`...` menu in the working set, split toggle in the views list); `ArrowLeft`
 *   on that trigger returns to the row;
 * - `ArrowLeft` / `ArrowRight` on a working-set group header collapse / expand
 *   the group (tree semantics);
 * - `Enter` with Mod/Ctrl on a working-set row opens the conversation in the
 *   right split, mirroring the Omnibox `Mod+Enter` split navigation.
 *
 * Modifier chords other than the explicit Mod+Enter are left untouched so host
 * shortcuts (Alt+ArrowUp / Alt+ArrowDown) keep working inside the lists.
 */
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { isImeComposingEvent } from '@helmx/ui'

/** Focusable items roved by ArrowUp / ArrowDown in the working set: group headers and row main buttons (DOM order). */
export const SIDEBAR_WORKING_SET_ROVING_SELECTOR = '.sidebar-overview-section-toggle, .nav-item-main.nav-open'

/** Row containers pairing a primary item with trailing actions in the working set. */
export const SIDEBAR_WORKING_SET_ROW_SELECTOR = '.sidebar-overview-section-head, .nav-item'

/** Trailing / auxiliary row controls kept out of Tab order and reached via ArrowRight / ArrowLeft. */
export const SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR =
  '.sidebar-section-new-topic-btn, .sidebar-group-batch-check, .nav-item-row-actions button, .sidebar-split-action button, .sidebar-overview-desc-toggle, .sidebar-batch-check button[role="checkbox"]'

/** Focusable items roved in the views / settings spaces: row main buttons. */
export const SIDEBAR_NAV_GROUP_ROVING_SELECTOR = '.nav-item-main.nav-open'

const ROW_TRAILING_ACTION_SELECTOR =
  '.nav-item-row-actions button, .sidebar-split-action button, .sidebar-overview-desc-toggle, .sidebar-batch-check button[role="checkbox"]'

const SECTION_AUX_ACTION_SELECTOR = '.sidebar-section-new-topic-btn:not([disabled]), .sidebar-group-batch-check:not([disabled])'

function isEditableInputTarget(target: Element): boolean {
  if (target.closest('textarea, [contenteditable="true"], [contenteditable=""]') !== null) return true
  const input = target.closest('input')
  if (input === null) return false
  const type = input.type.toLowerCase()
  return type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit' && type !== 'reset'
}

/** Whether a plain (unmodified, non-IME) key event may drive list navigation. */
function isPlainNavigationKey(event: ReactKeyboardEvent<HTMLElement>, key: 'ArrowLeft' | 'ArrowRight'): boolean {
  if (event.key !== key || event.defaultPrevented || isImeComposingEvent(event)) return false
  return !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
}

function collectEnabledRowActions(row: Element): HTMLButtonElement[] {
  return Array.from(row.querySelectorAll<HTMLButtonElement>(ROW_TRAILING_ACTION_SELECTOR)).filter(
    (btn) => !btn.disabled && btn.getAttribute('aria-disabled') !== 'true',
  )
}

/**
 * Container-level keydown handler for sidebar nav groups and the working set.
 * Returns `true` when it consumed the event (focus moved or a group toggled).
 */
export function handleSidebarNavKeys(event: ReactKeyboardEvent<HTMLElement>): boolean {
  const key = event.key
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return false
  if (!isPlainNavigationKey(event, key)) return false
  const target = event.target
  if (!(target instanceof Element)) return false
  if (isEditableInputTarget(target)) return false
  const right = key === 'ArrowRight'

  const sectionHead = target.closest('.sidebar-overview-section-head')
  if (sectionHead !== null) {
    const sectionToggle = target.closest('.sidebar-overview-section-toggle')
    if (sectionToggle !== null) {
      const expanded = sectionToggle.getAttribute('aria-expanded') === 'true'
      if (right !== expanded) {
        event.preventDefault()
        ;(sectionToggle as HTMLButtonElement).click()
        return true
      }
      if (right) {
        const auxBtn = sectionHead.querySelector<HTMLButtonElement>(SECTION_AUX_ACTION_SELECTOR)
        if (auxBtn !== null) {
          event.preventDefault()
          auxBtn.focus()
          return true
        }
      }
      return false
    }
    const auxBtn = target.closest(SECTION_AUX_ACTION_SELECTOR)
    if (auxBtn !== null && !right) {
      const toggle = sectionHead.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')
      if (toggle !== null) {
        event.preventDefault()
        toggle.focus()
        return true
      }
    }
    return false
  }

  const row = target.closest('.nav-item')
  if (row === null) return false
  const actions = collectEnabledRowActions(row)
  const currentAction = target.closest<HTMLButtonElement>(ROW_TRAILING_ACTION_SELECTOR)
  const actionIdx = currentAction !== null ? actions.indexOf(currentAction) : -1
  if (right) {
    const nextAction = actionIdx >= 0 ? actions[actionIdx + 1] : actions[0]
    if (nextAction === undefined) return false
    event.preventDefault()
    nextAction.focus()
    return true
  }
  if (actionIdx < 0) return false
  const prevTarget = actionIdx > 0 ? actions[actionIdx - 1] : row.querySelector<HTMLButtonElement>('.nav-open')
  if (prevTarget === null || prevTarget === undefined) return false
  event.preventDefault()
  prevTarget.focus()
  return true
}
