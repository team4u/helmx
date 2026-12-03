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

/** Focusable items roved by ArrowUp / ArrowDown in the working set: group headers and row main buttons (DOM order). */
export const SIDEBAR_WORKING_SET_ROVING_SELECTOR = '.sidebar-overview-section-toggle, .nav-item-main.nav-open'

/** Focusable items roved in the views / settings spaces: row main buttons. */
export const SIDEBAR_NAV_GROUP_ROVING_SELECTOR = '.nav-item-main.nav-open'

const ROW_TRAILING_ACTION_SELECTOR = '.nav-item-row-actions button, .sidebar-split-action button'

/** Whether a plain (unmodified, non-IME) key event may drive list navigation. */
function isPlainNavigationKey(event: ReactKeyboardEvent<HTMLElement>, key: 'ArrowLeft' | 'ArrowRight'): boolean {
  if (event.key !== key || event.defaultPrevented || event.nativeEvent.isComposing) return false
  return !event.altKey && !event.ctrlKey && !event.metaKey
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
  const right = key === 'ArrowRight'

  const sectionToggle = target.closest('.sidebar-overview-section-toggle')
  if (sectionToggle !== null) {
    const expanded = sectionToggle.getAttribute('aria-expanded') === 'true'
    if (right !== expanded) {
      event.preventDefault()
      ;(sectionToggle as HTMLButtonElement).click()
      return true
    }
    return false
  }

  const row = target.closest('.nav-item')
  if (row === null) return false
  const insideTrailing = target.closest('.nav-item-row-actions, .sidebar-split-action') !== null
  if (right) {
    if (insideTrailing) return false
    const trigger = row.querySelector<HTMLButtonElement>(ROW_TRAILING_ACTION_SELECTOR)
    if (trigger === null) return false
    event.preventDefault()
    trigger.focus()
    return true
  }
  if (!insideTrailing) return false
  const main = row.querySelector<HTMLButtonElement>('.nav-open')
  if (main === null) return false
  event.preventDefault()
  main.focus()
  return true
}
