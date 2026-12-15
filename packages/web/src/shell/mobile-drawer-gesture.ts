import {
  HORIZONTAL_SWIPE_DIRECTION_RATIO,
  HORIZONTAL_SWIPE_EDGE_GUARD_PX,
  HORIZONTAL_SWIPE_LOCK_DISTANCE_PX,
  HORIZONTAL_SWIPE_LOCK_MAX_DELAY_MS,
  HORIZONTAL_SWIPE_MAX_DURATION_MS,
  HORIZONTAL_SWIPE_THRESHOLD_PX,
  hasActiveHorizontalSwipeSelection,
  isHorizontalSwipeExcludedTarget,
  type HorizontalSwipeComputedStyleLike,
} from '@helmx/ui'
import { hasVisibleOverlayElement, isElementVisibleInDocument } from '../lib/dom-visibility.js'

export const SWIPE_EDGE_GUARD_PX = HORIZONTAL_SWIPE_EDGE_GUARD_PX
export const SWIPE_LOCK_DISTANCE_PX = HORIZONTAL_SWIPE_LOCK_DISTANCE_PX
export const SWIPE_DIRECTION_RATIO = HORIZONTAL_SWIPE_DIRECTION_RATIO
export const SWIPE_TAB_OPEN_DIRECTION_RATIO = 1.8
export const SWIPE_OPEN_THRESHOLD_PX = 56
export const SWIPE_TAB_OPEN_THRESHOLD_PX = 60
export const SWIPE_CLOSE_THRESHOLD_PX = HORIZONTAL_SWIPE_THRESHOLD_PX
export const SWIPE_LOCK_MAX_DELAY_MS = HORIZONTAL_SWIPE_LOCK_MAX_DELAY_MS
export const SWIPE_MAX_DURATION_MS = HORIZONTAL_SWIPE_MAX_DURATION_MS

export type MobileSwipeSurface = 'none' | 'sidebar'
export type MobileSwipeAction = 'open-sidebar' | 'close-sidebar' | 'open-tab-switcher'
export type DrawerSwipePhase = 'pending' | 'locked' | 'canceled'
export type SwipeComputedStyleLike = HorizontalSwipeComputedStyleLike

export interface DrawerSwipeSession {
  surface: MobileSwipeSurface
  canOpenTabSwitcher: boolean
  action: MobileSwipeAction | null
  phase: DrawerSwipePhase
  startX: number
  startY: number
  startTimeMs: number
  lastX: number
  lastY: number
}

export interface BeginDrawerSwipeInput { x: number; y: number; timeMs: number; viewportWidth: number; activeSurface: MobileSwipeSurface; canOpenTabSwitcher?: boolean }
export interface MoveDrawerSwipeInput { x: number; y: number; timeMs: number }
export interface EndDrawerSwipeInput { x: number; y: number; timeMs: number; hasNonCollapsedSelection: boolean }

const ratioFor = (a: MobileSwipeAction) => (a === 'open-tab-switcher' ? SWIPE_TAB_OPEN_DIRECTION_RATIO : SWIPE_DIRECTION_RATIO)
const resolveCandidate = (surface: MobileSwipeSurface, canOpenTabs: boolean, dx: number): MobileSwipeAction | null =>
  dx === 0 ? null : surface === 'sidebar' ? (dx < 0 ? 'close-sidebar' : null) : dx > 0 ? 'open-sidebar' : canOpenTabs ? 'open-tab-switcher' : null

export function beginDrawerSwipe({ x, y, timeMs, viewportWidth, activeSurface, canOpenTabSwitcher = false }: BeginDrawerSwipeInput): DrawerSwipeSession | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(viewportWidth) || viewportWidth <= SWIPE_EDGE_GUARD_PX * 2) return null
  if (x < SWIPE_EDGE_GUARD_PX || x > viewportWidth - SWIPE_EDGE_GUARD_PX) return null
  return { surface: activeSurface, canOpenTabSwitcher, action: null, phase: 'pending', startX: x, startY: y, startTimeMs: timeMs, lastX: x, lastY: y }
}

export function moveDrawerSwipe(s: DrawerSwipeSession, { x, y, timeMs }: MoveDrawerSwipeInput): DrawerSwipeSession {
  if (s.phase === 'canceled') return s
  const elapsed = timeMs - s.startTimeMs
  const cancel = (): DrawerSwipeSession => ({ ...s, phase: 'canceled', action: null, lastX: x, lastY: y })
  if (elapsed < 0 || elapsed > SWIPE_MAX_DURATION_MS) return cancel()
  const dx = x - s.startX
  const dy = y - s.startY
  const absDx = Math.abs(dx)
  const absDy = Math.abs(dy)
  if (s.phase === 'pending') {
    if (elapsed > SWIPE_LOCK_MAX_DELAY_MS) return cancel()
    if (Math.max(absDx, absDy) < SWIPE_LOCK_DISTANCE_PX) return { ...s, lastX: x, lastY: y }
    const cand = resolveCandidate(s.surface, s.canOpenTabSwitcher, dx)
    return cand && absDx > absDy * ratioFor(cand) ? { ...s, phase: 'locked', action: cand, lastX: x, lastY: y } : cancel()
  }
  if (!s.action) return cancel()
  const sameSide = s.action === 'open-sidebar' ? dx > 0 : dx < 0
  return (!sameSide && absDx >= SWIPE_LOCK_DISTANCE_PX) || absDy > absDx ? cancel() : { ...s, lastX: x, lastY: y }
}

export function endDrawerSwipe(s: DrawerSwipeSession, { x, y, timeMs, hasNonCollapsedSelection }: EndDrawerSwipeInput): MobileSwipeAction | null {
  if (s.phase !== 'locked' || !s.action || hasNonCollapsedSelection) return null
  const elapsed = timeMs - s.startTimeMs
  if (elapsed < 0 || elapsed > SWIPE_MAX_DURATION_MS) return null
  const dx = x - s.startX
  if (Math.abs(dx) <= Math.abs(y - s.startY) * ratioFor(s.action)) return null
  if (s.action === 'open-sidebar') return dx >= SWIPE_OPEN_THRESHOLD_PX ? 'open-sidebar' : null
  if (s.action === 'close-sidebar') return dx <= -SWIPE_CLOSE_THRESHOLD_PX ? 'close-sidebar' : null
  return dx <= -SWIPE_TAB_OPEN_THRESHOLD_PX ? 'open-tab-switcher' : null
}

export function hasBlockingOverlay(doc: Document): boolean {
  if (hasVisibleOverlayElement(doc, '[role="dialog"]:not(.helmx-sidebar), [role="alertdialog"], [role="menu"], [role="listbox"]')) return true
  for (const p of doc.querySelectorAll('[data-radix-popper-content-wrapper]')) {
    if (isElementVisibleInDocument(p, { checkInert: true, checkVisibilityStyle: true }) && p.querySelector('[role="tooltip"]') === null) return true
  }
  return false
}

export const hasActiveTextSelection = hasActiveHorizontalSwipeSelection

const SHELL_EXCLUDED_CLASSES = ['composer-pills', 'helmx-table-wrap', 'mobile-bottom-nav']
export const isSwipeExcludedTarget = (target: EventTarget | null, boundary: Element | null, getStyle?: (el: Element) => SwipeComputedStyleLike): boolean =>
  isHorizontalSwipeExcludedTarget(target, boundary, { excludedClasses: SHELL_EXCLUDED_CLASSES, ...(getStyle ? { getStyle } : {}) })
