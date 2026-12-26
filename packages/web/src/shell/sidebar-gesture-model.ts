import { HORIZONTAL_SWIPE_DIRECTION_RATIO, HORIZONTAL_SWIPE_LOCK_DISTANCE_PX, type HorizontalSwipeDirection } from '@helmx/ui'

// Rows have their own edge guard, elastic width threshold and long press. Unlike
// the drawer, a slow drag remains valid as long as it stays on the same axis.
const ROW_SWIPE_EDGE_GUARD_PX = 20
export const ROW_SWIPE_COMMIT_MIN_PX = 72
export const ROW_SWIPE_COMMIT_MAX_PX = 120
export const ROW_SWIPE_COMMIT_WIDTH_RATIO = 0.36
export const ROW_SWIPE_MAX_OFFSET_PX = 112
export const ROW_LONG_PRESS_DELAY_MS = 480
export const ROW_LONG_PRESS_MOVE_TOLERANCE_PX = 8
export const ROW_TOUCH_CLICK_SUPPRESS_MS = 450

type RowTouchPhase = 'pending' | 'locked' | 'long-pressed' | 'canceled'
type RowSwipeAction = 'archive' | 'toggle-pin'

export interface BeginRowTouchGestureInput {
  x: number
  y: number
  timeMs: number
  viewportWidth: number
  rowWidth: number
  canSwipeLeft: boolean
  canSwipeRight: boolean
  canLongPress: boolean
}

export interface RowTouchGestureSession extends Omit<BeginRowTouchGestureInput, 'viewportWidth'> {
  phase: RowTouchPhase
  direction: HorizontalSwipeDirection | null
  lastX: number
  lastY: number
  swipeAllowed: boolean
  movedPastLongPressTolerance: boolean
  offsetPx: number
}

export const resolveRowSwipeCommitThreshold = (rowWidth: number): number =>
  !Number.isFinite(rowWidth) || rowWidth <= 0
    ? ROW_SWIPE_COMMIT_MIN_PX
    : Math.max(ROW_SWIPE_COMMIT_MIN_PX, Math.min(ROW_SWIPE_COMMIT_MAX_PX, Math.round(rowWidth * ROW_SWIPE_COMMIT_WIDTH_RATIO)))

function clampSwipeOffset(dx: number, dir: HorizontalSwipeDirection, rowWidth: number): number {
  const abs = Math.abs(dir === 'left' ? Math.min(0, dx) : Math.max(0, dx))
  const th = resolveRowSwipeCommitThreshold(rowWidth)
  const val = abs <= th ? abs : Math.min(ROW_SWIPE_MAX_OFFSET_PX, th + (abs - th) * 0.35)
  return dir === 'left' ? -val : val
}

export function beginRowTouchGesture(input: BeginRowTouchGestureInput): RowTouchGestureSession | null {
  const { x, y, viewportWidth, rowWidth, ...options } = input
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  const inEdge = x < ROW_SWIPE_EDGE_GUARD_PX || (Number.isFinite(viewportWidth) && viewportWidth > ROW_SWIPE_EDGE_GUARD_PX * 2 && x > viewportWidth - ROW_SWIPE_EDGE_GUARD_PX)
  const swipeAllowed = !inEdge && (input.canSwipeLeft || input.canSwipeRight)
  if (!swipeAllowed && !input.canLongPress) return null
  return {
    ...options, x, y, lastX: x, lastY: y, swipeAllowed,
    rowWidth: Number.isFinite(rowWidth) && rowWidth > 0 ? rowWidth : 260,
    phase: 'pending', direction: null, movedPastLongPressTolerance: false, offsetPx: 0,
  }
}

export function moveRowTouchGesture(session: RowTouchGestureSession, { x, y }: { x: number; y: number }): RowTouchGestureSession {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return session
  const dx = x - session.x
  const dy = y - session.y
  const moved = session.movedPastLongPressTolerance || Math.hypot(dx, dy) > ROW_LONG_PRESS_MOVE_TOLERANCE_PX
  const next = { ...session, lastX: x, lastY: y, movedPastLongPressTolerance: moved }
  if (session.phase === 'long-pressed' || session.phase === 'canceled') return next

  const cancel = (): RowTouchGestureSession => ({ ...next, phase: 'canceled', direction: null, offsetPx: 0 })
  const horizontal = Math.abs(dx)
  const vertical = Math.abs(dy)
  let direction = session.direction
  if (session.phase === 'pending') {
    if (!session.swipeAllowed) return moved ? cancel() : next
    if (Math.max(horizontal, vertical) < HORIZONTAL_SWIPE_LOCK_DISTANCE_PX) return next
    if (horizontal <= vertical * HORIZONTAL_SWIPE_DIRECTION_RATIO) return cancel()
    direction = dx < 0 ? 'left' : 'right'
    if (!(dx < 0 ? session.canSwipeLeft : session.canSwipeRight)) return cancel()
  } else {
    const reversed = horizontal >= HORIZONTAL_SWIPE_LOCK_DISTANCE_PX && (dx < 0) !== (direction === 'left')
    if (!direction || vertical > horizontal || reversed) return cancel()
  }
  return { ...next, phase: 'locked', direction, offsetPx: clampSwipeOffset(dx, direction, session.rowWidth) }
}

export const triggerRowLongPress = (s: RowTouchGestureSession): RowTouchGestureSession | null =>
  s.phase === 'pending' && !s.movedPastLongPressTolerance && s.canLongPress ? { ...s, phase: 'long-pressed', direction: null, offsetPx: 0 } : null

export function endRowTouchGesture(s: RowTouchGestureSession, { x, y, hasNonCollapsedSelection }: { x: number; y: number; hasNonCollapsedSelection: boolean }): RowSwipeAction | null {
  if (s.phase !== 'locked' || !s.direction || hasNonCollapsedSelection) return null
  const dx = x - s.x
  if (Math.abs(dx) <= Math.abs(y - s.y) * HORIZONTAL_SWIPE_DIRECTION_RATIO) return null
  const th = resolveRowSwipeCommitThreshold(s.rowWidth)
  if (s.direction === 'left' && dx <= -th && s.canSwipeLeft) return 'archive'
  if (s.direction === 'right' && dx >= th && s.canSwipeRight) return 'toggle-pin'
  return null
}

export const isRowSwipePastThreshold = (offsetPx: number, rowWidth: number): boolean => Math.abs(offsetPx) >= resolveRowSwipeCommitThreshold(rowWidth)
