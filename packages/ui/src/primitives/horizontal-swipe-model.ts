/**
 * Pure horizontal swipe gesture state machine and DOM exclusion guard (`@helmx/ui`).
 *
 * Designed for touch tab/mode switching (e.g. `<TabSwitcherDialog>`, `<Tabs swipeable>`):
 * - Avoids system edge-back zones (`edgeGuardPx`, default `28px`);
 * - Locks gesture axis within the first `12px` so diagonal vertical scrolling never triggers a switch;
 * - Rejects slow/long-press drags (`220ms` lock deadline, `600ms` total cap) and non-collapsed text selections;
 * - Excludes form controls, code/table blocks, `[role="tablist"]`, `[data-swipe-ignore]`,
 *   and real horizontally scrollable containers (`scrollWidth > clientWidth + 1`).
 */

export const HORIZONTAL_SWIPE_EDGE_GUARD_PX = 28
export const HORIZONTAL_SWIPE_LOCK_DISTANCE_PX = 12
export const HORIZONTAL_SWIPE_DIRECTION_RATIO = 1.5
export const HORIZONTAL_SWIPE_THRESHOLD_PX = 48
export const HORIZONTAL_SWIPE_LOCK_MAX_DELAY_MS = 220
export const HORIZONTAL_SWIPE_MAX_DURATION_MS = 600

export type HorizontalSwipeDirection = 'left' | 'right'
export type HorizontalSwipePhase = 'pending' | 'locked' | 'canceled'

export interface HorizontalSwipeSession {
  phase: HorizontalSwipePhase
  direction: HorizontalSwipeDirection | null
  canSwipeLeft: boolean
  canSwipeRight: boolean
  startX: number
  startY: number
  startTimeMs: number
  lastX: number
  lastY: number
  directionRatio: number
  thresholdPx: number
}

export interface BeginHorizontalSwipeInput {
  x: number
  y: number
  timeMs: number
  viewportWidth: number
  canSwipeLeft: boolean
  canSwipeRight: boolean
  edgeGuardPx?: number
  directionRatio?: number
  thresholdPx?: number
}

export function beginHorizontalSwipe(input: BeginHorizontalSwipeInput): HorizontalSwipeSession | null {
  const {
    x,
    y,
    timeMs,
    viewportWidth,
    canSwipeLeft,
    canSwipeRight,
    edgeGuardPx = HORIZONTAL_SWIPE_EDGE_GUARD_PX,
    directionRatio = HORIZONTAL_SWIPE_DIRECTION_RATIO,
    thresholdPx = HORIZONTAL_SWIPE_THRESHOLD_PX,
  } = input
  if (!canSwipeLeft && !canSwipeRight) return null
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(viewportWidth)) return null
  if (edgeGuardPx > 0) {
    if (viewportWidth <= edgeGuardPx * 2) return null
    if (x < edgeGuardPx || x > viewportWidth - edgeGuardPx) return null
  }
  return {
    phase: 'pending',
    direction: null,
    canSwipeLeft,
    canSwipeRight,
    startX: x,
    startY: y,
    startTimeMs: timeMs,
    lastX: x,
    lastY: y,
    directionRatio,
    thresholdPx,
  }
}

export interface MoveHorizontalSwipeInput {
  x: number
  y: number
  timeMs: number
}

export function moveHorizontalSwipe(
  session: HorizontalSwipeSession,
  input: MoveHorizontalSwipeInput,
): HorizontalSwipeSession {
  if (session.phase === 'canceled') return session
  const { x, y, timeMs } = input
  const elapsed = timeMs - session.startTimeMs
  if (elapsed < 0 || elapsed > HORIZONTAL_SWIPE_MAX_DURATION_MS) {
    return { ...session, phase: 'canceled', direction: null, lastX: x, lastY: y }
  }

  const dx = x - session.startX
  const dy = y - session.startY
  const absDx = Math.abs(dx)
  const absDy = Math.abs(dy)

  if (session.phase === 'pending') {
    if (Math.max(absDx, absDy) < HORIZONTAL_SWIPE_LOCK_DISTANCE_PX) {
      if (elapsed > HORIZONTAL_SWIPE_LOCK_MAX_DELAY_MS) {
        return { ...session, phase: 'canceled', direction: null, lastX: x, lastY: y }
      }
      return { ...session, lastX: x, lastY: y }
    }
    if (elapsed > HORIZONTAL_SWIPE_LOCK_MAX_DELAY_MS) {
      return { ...session, phase: 'canceled', direction: null, lastX: x, lastY: y }
    }
    const direction: HorizontalSwipeDirection | null =
      dx < 0 ? (session.canSwipeLeft ? 'left' : null) : dx > 0 ? (session.canSwipeRight ? 'right' : null) : null
    if (direction !== null && absDx > absDy * session.directionRatio) {
      return { ...session, phase: 'locked', direction, lastX: x, lastY: y }
    }
    return { ...session, phase: 'canceled', direction: null, lastX: x, lastY: y }
  }

  if (session.direction === null) {
    return { ...session, phase: 'canceled', direction: null, lastX: x, lastY: y }
  }

  const stillSameSide = session.direction === 'right' ? dx > 0 : dx < 0
  if ((!stillSameSide && absDx >= HORIZONTAL_SWIPE_LOCK_DISTANCE_PX) || absDy > absDx) {
    return { ...session, phase: 'canceled', direction: null, lastX: x, lastY: y }
  }
  return { ...session, lastX: x, lastY: y }
}

export interface EndHorizontalSwipeInput {
  x: number
  y: number
  timeMs: number
  hasNonCollapsedSelection: boolean
}

export function endHorizontalSwipe(
  session: HorizontalSwipeSession,
  input: EndHorizontalSwipeInput,
): HorizontalSwipeDirection | null {
  if (session.phase !== 'locked' || session.direction === null) return null
  if (input.hasNonCollapsedSelection) return null
  const elapsed = input.timeMs - session.startTimeMs
  if (elapsed < 0 || elapsed > HORIZONTAL_SWIPE_MAX_DURATION_MS) return null
  const dx = input.x - session.startX
  const dy = input.y - session.startY
  if (Math.abs(dx) <= Math.abs(dy) * session.directionRatio) return null
  if (session.direction === 'left') {
    return dx <= -session.thresholdPx ? 'left' : null
  }
  return dx >= session.thresholdPx ? 'right' : null
}

/** Resolve the adjacent value for a horizontal swipe (`left` -> next, `right` -> previous). */
export function resolveAdjacentSwipeValue<T>(
  values: ReadonlyArray<T>,
  currentValue: T | undefined,
  direction: HorizontalSwipeDirection,
): T | null {
  if (values.length < 2 || currentValue === undefined) return null
  const index = values.indexOf(currentValue)
  if (index === -1) return null
  const nextIndex = direction === 'left' ? index + 1 : index - 1
  if (nextIndex < 0 || nextIndex >= values.length) return null
  return values[nextIndex] ?? null
}

export function hasActiveHorizontalSwipeSelection(
  win: Pick<Window, 'getSelection'> | null | undefined,
): boolean {
  const selection = win?.getSelection?.()
  if (selection === null || selection === undefined) return false
  return !selection.isCollapsed && String(selection).trim().length > 0
}

const HARD_EXCLUDED_TAG_NAMES = new Set(['PRE', 'TABLE', 'INPUT', 'TEXTAREA', 'SELECT'])

export interface HorizontalSwipeComputedStyleLike {
  overflowX: string
  touchAction: string
}

function defaultGetStyle(el: Element): HorizontalSwipeComputedStyleLike {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return { overflowX: '', touchAction: '' }
  }
  const computed = window.getComputedStyle(el)
  return {
    overflowX: computed.overflowX ?? '',
    touchAction: computed.touchAction ?? '',
  }
}

export interface HorizontalSwipeExcludedTargetOptions {
  /** Extra CSS classes whose subtrees should always be excluded from horizontal swipe. */
  excludedClasses?: ReadonlyArray<string>
  /** Injectable computed-style getter (for unit tests without layout). */
  getStyle?: (el: Element) => HorizontalSwipeComputedStyleLike
}

export function isHorizontalSwipeExcludedTarget(
  target: EventTarget | null,
  boundary: Element | null,
  options?: HorizontalSwipeExcludedTargetOptions,
): boolean {
  const getStyle = options?.getStyle ?? defaultGetStyle
  const excludedClasses = options?.excludedClasses
  let node: Element | null =
    target instanceof Element
      ? target
      : target !== null && typeof target === 'object' && 'parentElement' in target
        ? ((target as { parentElement: Element | null }).parentElement ?? null)
        : null

  let hasSoftExclusion = false
  while (node !== null && node !== boundary) {
    if (HARD_EXCLUDED_TAG_NAMES.has(node.tagName)) return true
    if ((node as HTMLElement).isContentEditable === true) return true
    if (node.getAttribute('role') === 'tablist') return true
    if (node.hasAttribute('data-swipe-ignore')) return true
    if (excludedClasses !== undefined) {
      for (const cls of excludedClasses) {
        if (node.classList.contains(cls)) return true
      }
    }

    const style = getStyle(node)
    const overflowX = style.overflowX.trim().toLowerCase()
    if (
      (overflowX === 'auto' || overflowX === 'scroll') &&
      node.scrollWidth > node.clientWidth + 1
    ) {
      return true
    }

    const touchAction = style.touchAction.trim().toLowerCase()
    if (node.tagName === 'CANVAS' || touchAction === 'none' || touchAction.includes('pan-x')) {
      hasSoftExclusion = true
    }

    if (
      node.hasAttribute('data-swipe-allow') &&
      node.getAttribute('data-swipe-allow') !== 'false'
    ) {
      hasSoftExclusion = false
    }
    node = node.parentElement
  }
  return hasSoftExclusion
}
