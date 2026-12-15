/** Pure horizontal swipe gesture state machine and DOM exclusion guard (`@helmx/ui`). */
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

export interface MoveHorizontalSwipeInput { x: number; y: number; timeMs: number }
export interface BeginHorizontalSwipeInput extends MoveHorizontalSwipeInput {
  viewportWidth: number
  canSwipeLeft: boolean
  canSwipeRight: boolean
  edgeGuardPx?: number
  directionRatio?: number
  thresholdPx?: number
}
export interface EndHorizontalSwipeInput extends MoveHorizontalSwipeInput { hasNonCollapsedSelection: boolean }
export interface HorizontalSwipeComputedStyleLike { overflowX: string; touchAction: string }
export interface HorizontalSwipeExcludedTargetOptions {
  excludedClasses?: ReadonlyArray<string>
  getStyle?: (el: Element) => HorizontalSwipeComputedStyleLike
}

export function beginHorizontalSwipe(input: BeginHorizontalSwipeInput): HorizontalSwipeSession | null {
  const {
    x, y, timeMs, viewportWidth, canSwipeLeft, canSwipeRight,
    edgeGuardPx = HORIZONTAL_SWIPE_EDGE_GUARD_PX,
    directionRatio = HORIZONTAL_SWIPE_DIRECTION_RATIO,
    thresholdPx = HORIZONTAL_SWIPE_THRESHOLD_PX,
  } = input
  if ((!canSwipeLeft && !canSwipeRight) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(viewportWidth)) return null
  if (edgeGuardPx > 0 && (viewportWidth <= edgeGuardPx * 2 || x < edgeGuardPx || x > viewportWidth - edgeGuardPx)) return null
  return { phase: 'pending', direction: null, canSwipeLeft, canSwipeRight, startX: x, startY: y, startTimeMs: timeMs, lastX: x, lastY: y, directionRatio, thresholdPx }
}

export function moveHorizontalSwipe(
  session: HorizontalSwipeSession,
  { x, y, timeMs }: MoveHorizontalSwipeInput,
): HorizontalSwipeSession {
  if (session.phase === 'canceled') return session
  const cancel = (): HorizontalSwipeSession => ({ ...session, phase: 'canceled', direction: null, lastX: x, lastY: y })
  const elapsed = timeMs - session.startTimeMs
  if (elapsed < 0 || elapsed > HORIZONTAL_SWIPE_MAX_DURATION_MS) return cancel()

  const dx = x - session.startX
  const dy = y - session.startY
  const absDx = Math.abs(dx)
  const absDy = Math.abs(dy)

  if (session.phase === 'pending') {
    if (elapsed > HORIZONTAL_SWIPE_LOCK_MAX_DELAY_MS) return cancel()
    if (Math.max(absDx, absDy) < HORIZONTAL_SWIPE_LOCK_DISTANCE_PX) return { ...session, lastX: x, lastY: y }
    const direction: HorizontalSwipeDirection | null =
      dx < 0 ? (session.canSwipeLeft ? 'left' : null) : dx > 0 ? (session.canSwipeRight ? 'right' : null) : null
    return direction !== null && absDx > absDy * session.directionRatio
      ? { ...session, phase: 'locked', direction, lastX: x, lastY: y }
      : cancel()
  }

  if (session.direction === null) return cancel()
  const sameSide = session.direction === 'right' ? dx > 0 : dx < 0
  return (!sameSide && absDx >= HORIZONTAL_SWIPE_LOCK_DISTANCE_PX) || absDy > absDx ? cancel() : { ...session, lastX: x, lastY: y }
}

export function endHorizontalSwipe(
  session: HorizontalSwipeSession,
  { x, y, timeMs, hasNonCollapsedSelection }: EndHorizontalSwipeInput,
): HorizontalSwipeDirection | null {
  if (session.phase !== 'locked' || session.direction === null || hasNonCollapsedSelection) return null
  const elapsed = timeMs - session.startTimeMs
  if (elapsed < 0 || elapsed > HORIZONTAL_SWIPE_MAX_DURATION_MS) return null
  const dx = x - session.startX
  if (Math.abs(dx) <= Math.abs(y - session.startY) * session.directionRatio) return null
  return session.direction === 'left' ? (dx <= -session.thresholdPx ? 'left' : null) : dx >= session.thresholdPx ? 'right' : null
}

export function resolveAdjacentSwipeValue<T>(
  values: ReadonlyArray<T>,
  currentValue: T | undefined,
  direction: HorizontalSwipeDirection,
): T | null {
  if (values.length < 2 || currentValue === undefined) return null
  const idx = values.indexOf(currentValue)
  const next = idx === -1 ? -1 : direction === 'left' ? idx + 1 : idx - 1
  return next >= 0 && next < values.length ? (values[next] ?? null) : null
}

export function hasActiveHorizontalSwipeSelection(win: Pick<Window, 'getSelection'> | null | undefined): boolean {
  const sel = win?.getSelection?.()
  return sel != null && !sel.isCollapsed && String(sel).trim().length > 0
}

const HARD_EXCLUDED_TAGS = new Set(['PRE', 'TABLE', 'INPUT', 'TEXTAREA', 'SELECT'])

function defaultGetStyle(el: Element): HorizontalSwipeComputedStyleLike {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return { overflowX: '', touchAction: '' }
  const c = window.getComputedStyle(el)
  return { overflowX: c.overflowX ?? '', touchAction: c.touchAction ?? '' }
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

  let soft = false
  while (node !== null && node !== boundary) {
    if (
      HARD_EXCLUDED_TAGS.has(node.tagName) || (node as HTMLElement).isContentEditable === true ||
      node.getAttribute('role') === 'tablist' || node.hasAttribute('data-swipe-ignore') ||
      excludedClasses?.some((cls) => node!.classList.contains(cls))
    ) return true
    const style = getStyle(node)
    const ox = style.overflowX.trim().toLowerCase()
    if ((ox === 'auto' || ox === 'scroll') && node.scrollWidth > node.clientWidth + 1) return true
    const ta = style.touchAction.trim().toLowerCase()
    if (node.tagName === 'CANVAS' || ta === 'none' || ta.includes('pan-x')) soft = true
    if (node.hasAttribute('data-swipe-allow') && node.getAttribute('data-swipe-allow') !== 'false') soft = false
    node = node.parentElement
  }
  return soft
}
