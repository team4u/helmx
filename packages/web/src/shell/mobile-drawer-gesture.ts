import {
  beginHorizontalSwipe, endHorizontalSwipe,
  hasActiveHorizontalSwipeSelection, isHorizontalSwipeExcludedTarget,
  HORIZONTAL_SWIPE_THRESHOLD_PX, type HorizontalSwipeSession, type HorizontalSwipeDirection,
  type HorizontalSwipeComputedStyleLike, type MoveHorizontalSwipeInput, type EndHorizontalSwipeInput,
} from '@helmx/ui'
import { hasVisibleOverlayElement, isElementVisibleInDocument } from '../lib/dom-visibility.js'

export { HORIZONTAL_SWIPE_EDGE_GUARD_PX as SWIPE_EDGE_GUARD_PX } from '@helmx/ui'
const actionFor = (direction: HorizontalSwipeDirection | null) =>
  direction === 'left' ? 'close-sidebar' : direction === 'right' ? 'open-sidebar' : null

export function beginDrawerSwipe({ activeSurface, ...start }: MoveHorizontalSwipeInput & {
  viewportWidth: number; activeSurface: 'none' | 'sidebar'
}) {
  const closing = activeSurface === 'sidebar'
  return beginHorizontalSwipe({ ...start, canSwipeLeft: closing, canSwipeRight: !closing, thresholdPx: closing ? HORIZONTAL_SWIPE_THRESHOLD_PX : 56 })
}

export const drawerSwipeAction = (session: HorizontalSwipeSession, end?: EndHorizontalSwipeInput) =>
  actionFor(end ? endHorizontalSwipe(session, end) : session.direction)

export function hasBlockingOverlay(doc: Document): boolean {
  if (hasVisibleOverlayElement(doc, '[role="dialog"]:not(.helmx-sidebar), [role="alertdialog"], [role="menu"], [role="listbox"]')) return true
  for (const p of doc.querySelectorAll('[data-radix-popper-content-wrapper]')) {
    if (isElementVisibleInDocument(p, { checkInert: true, checkVisibilityStyle: true }) && p.querySelector('[role="tooltip"]') === null) return true
  }
  return false
}

export const hasActiveTextSelection = hasActiveHorizontalSwipeSelection

const SHELL_EXCLUDED_CLASSES = ['composer-pills', 'helmx-table-wrap', 'mobile-bottom-nav']
export const isSwipeExcludedTarget = (target: EventTarget | null, boundary: Element | null, getStyle?: (el: Element) => HorizontalSwipeComputedStyleLike): boolean =>
  isHorizontalSwipeExcludedTarget(target, boundary, { excludedClasses: SHELL_EXCLUDED_CLASSES, ...(getStyle ? { getStyle } : {}) })
