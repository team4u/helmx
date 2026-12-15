import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { isImeComposingEvent } from '@helmx/ui'

export const SIDEBAR_WORKING_SET_ROVING_SELECTOR = '.sidebar-overview-section-toggle, .nav-item-main.nav-open'
export const SIDEBAR_WORKING_SET_ROW_SELECTOR = '.sidebar-overview-section-head, .nav-item'
export const SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR =
  '.sidebar-section-new-topic-btn, .sidebar-group-batch-check, .nav-item-row-actions button, .sidebar-split-action button, .sidebar-overview-desc-toggle, .sidebar-batch-check button[role="checkbox"]'
export const SIDEBAR_NAV_GROUP_ROVING_SELECTOR = '.nav-item-main.nav-open'

const ROW_ACTION_SEL =
  '.nav-item-row-actions button, .sidebar-split-action button, .sidebar-overview-desc-toggle, .sidebar-batch-check button[role="checkbox"]'
const SECTION_AUX_SEL = '.sidebar-section-new-topic-btn:not([disabled]), .sidebar-group-batch-check:not([disabled])'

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

  const sectionHead = target.closest('.sidebar-overview-section-head')
  if (sectionHead) {
    const toggle = target.closest('.sidebar-overview-section-toggle')
    if (toggle) {
      if (right !== (toggle.getAttribute('aria-expanded') === 'true')) {
        event.preventDefault()
        ;(toggle as HTMLButtonElement).click()
        return true
      }
      const aux = right ? sectionHead.querySelector<HTMLButtonElement>(SECTION_AUX_SEL) : null
      if (aux) {
        event.preventDefault()
        aux.focus()
        return true
      }
      return false
    }
    if (!right && target.closest(SECTION_AUX_SEL)) {
      const btn = sectionHead.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')
      if (btn) {
        event.preventDefault()
        btn.focus()
        return true
      }
    }
    return false
  }

  const row = target.closest('.nav-item')
  if (!row) return false
  const actions = Array.from(row.querySelectorAll<HTMLButtonElement>(ROW_ACTION_SEL)).filter(
    (b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true',
  )
  const cur = target.closest<HTMLButtonElement>(ROW_ACTION_SEL)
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
