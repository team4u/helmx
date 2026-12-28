import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { isImeComposingEvent } from '@helmx/ui'

export const SIDEBAR_WORKING_SET_ROVING_SELECTOR = '.sidebar-overview-section-toggle, .nav-item-main.nav-open'
export const SIDEBAR_WORKING_SET_ROW_SELECTOR = '.sidebar-overview-section-head, .nav-item'
export const SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR =
  '.nav-item-row-actions button, .sidebar-split-action button, .sidebar-overview-desc-toggle, .sidebar-project-tag'
export const SIDEBAR_NAV_GROUP_ROVING_SELECTOR = '.nav-item-main.nav-open'

function isEditableTarget(target: Element): boolean {
  if (target.closest('textarea, [contenteditable="true"], [contenteditable=""]') !== null) return true
  const input = target.closest('input')
  return input !== null && !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(input.type.toLowerCase())
}

export function handleSidebarNavKeys(event: ReactKeyboardEvent<HTMLElement>): boolean {
  const { key } = event
  if (
    (key !== 'ArrowLeft' && key !== 'ArrowRight') ||
    event.defaultPrevented ||
    isImeComposingEvent(event) ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  ) {
    return false
  }
  const target = event.target
  if (!(target instanceof Element) || isEditableTarget(target)) return false
  const right = key === 'ArrowRight'

  const toggle = target.closest<HTMLButtonElement>('.sidebar-overview-section-toggle')
  if (toggle) {
    if (right === (toggle.getAttribute('aria-expanded') === 'true')) return false
    event.preventDefault()
    toggle.click()
    return true
  }

  const row = target.closest('.nav-item')
  if (!row) return false
  const actions = Array.from(row.querySelectorAll<HTMLButtonElement>(SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR)).filter(
    (b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true',
  )
  const cur = target.closest<HTMLButtonElement>(SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR)
  const idx = cur ? actions.indexOf(cur) : -1
  const next = right
    ? idx >= 0
      ? actions[idx + 1]
      : actions[0]
    : idx < 0
      ? null
      : idx > 0
        ? actions[idx - 1]
        : row.querySelector<HTMLButtonElement>('.nav-open')
  if (!next) return false
  event.preventDefault()
  next.focus()
  return true
}
