export const ROW_SWIPE_EDGE_GUARD_PX = 20
export const ROW_SWIPE_LOCK_DISTANCE_PX = 12
export const ROW_SWIPE_DIRECTION_RATIO = 1.5
export const ROW_SWIPE_COMMIT_MIN_PX = 72
export const ROW_SWIPE_COMMIT_MAX_PX = 120
export const ROW_SWIPE_COMMIT_WIDTH_RATIO = 0.36
export const ROW_SWIPE_MAX_OFFSET_PX = 112
export const ROW_LONG_PRESS_DELAY_MS = 480
export const ROW_LONG_PRESS_MOVE_TOLERANCE_PX = 8
export const ROW_TOUCH_CLICK_SUPPRESS_MS = 450

export type RowTouchPhase = 'pending' | 'locked' | 'long-pressed' | 'canceled'
export type RowSwipeDirection = 'left' | 'right'
export type RowSwipeAction = 'archive' | 'toggle-pin'

export interface RowTouchGestureSession {
  phase: RowTouchPhase
  direction: RowSwipeDirection | null
  startX: number
  startY: number
  lastX: number
  lastY: number
  startTimeMs: number
  rowWidth: number
  swipeAllowed: boolean
  canSwipeLeft: boolean
  canSwipeRight: boolean
  canLongPress: boolean
  movedPastLongPressTolerance: boolean
  offsetPx: number
}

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

export const resolveRowSwipeCommitThreshold = (rowWidth: number): number =>
  !Number.isFinite(rowWidth) || rowWidth <= 0
    ? ROW_SWIPE_COMMIT_MIN_PX
    : Math.max(ROW_SWIPE_COMMIT_MIN_PX, Math.min(ROW_SWIPE_COMMIT_MAX_PX, Math.round(rowWidth * ROW_SWIPE_COMMIT_WIDTH_RATIO)))

function clampSwipeOffset(dx: number, dir: RowSwipeDirection, rowWidth: number): number {
  const abs = Math.abs(dir === 'left' ? Math.min(0, dx) : Math.max(0, dx))
  const th = resolveRowSwipeCommitThreshold(rowWidth)
  const val = abs <= th ? abs : Math.min(ROW_SWIPE_MAX_OFFSET_PX, th + (abs - th) * 0.35)
  return dir === 'left' ? -val : val
}

export function beginRowTouchGesture(input: BeginRowTouchGestureInput): RowTouchGestureSession | null {
  const { x, y, timeMs, viewportWidth, rowWidth, canSwipeLeft, canSwipeRight, canLongPress } = input
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  const inEdge = x < ROW_SWIPE_EDGE_GUARD_PX || (Number.isFinite(viewportWidth) && viewportWidth > ROW_SWIPE_EDGE_GUARD_PX * 2 && x > viewportWidth - ROW_SWIPE_EDGE_GUARD_PX)
  const swipeAllowed = !inEdge && (canSwipeLeft || canSwipeRight)
  if (!swipeAllowed && !canLongPress) return null
  return {
    phase: 'pending',
    direction: null,
    startX: x,
    startY: y,
    lastX: x,
    lastY: y,
    startTimeMs: timeMs,
    rowWidth: Number.isFinite(rowWidth) && rowWidth > 0 ? rowWidth : 260,
    swipeAllowed,
    canSwipeLeft,
    canSwipeRight,
    canLongPress,
    movedPastLongPressTolerance: false,
    offsetPx: 0,
  }
}

export function moveRowTouchGesture(session: RowTouchGestureSession, { x, y }: { x: number; y: number }): RowTouchGestureSession {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return session
  const dx = x - session.startX
  const dy = y - session.startY
  const absDx = Math.abs(dx)
  const absDy = Math.abs(dy)
  const moved = session.movedPastLongPressTolerance || Math.hypot(dx, dy) > ROW_LONG_PRESS_MOVE_TOLERANCE_PX
  const cancel = (): RowTouchGestureSession => ({ ...session, phase: 'canceled', direction: null, offsetPx: 0, lastX: x, lastY: y, movedPastLongPressTolerance: moved })

  if (session.phase === 'long-pressed' || session.phase === 'canceled') return { ...session, lastX: x, lastY: y, movedPastLongPressTolerance: moved }
  if (session.phase === 'pending') {
    if (!session.swipeAllowed) return { ...session, phase: moved ? 'canceled' : 'pending', lastX: x, lastY: y, movedPastLongPressTolerance: moved }
    if (absDy >= ROW_SWIPE_LOCK_DISTANCE_PX && absDy >= absDx) return cancel()
    if (absDx >= ROW_SWIPE_LOCK_DISTANCE_PX) {
      if (absDx > absDy * ROW_SWIPE_DIRECTION_RATIO) {
        const direction: RowSwipeDirection = dx < 0 ? 'left' : 'right'
        if (!(direction === 'left' ? session.canSwipeLeft : session.canSwipeRight)) return cancel()
        return { ...session, phase: 'locked', direction, offsetPx: clampSwipeOffset(dx, direction, session.rowWidth), lastX: x, lastY: y, movedPastLongPressTolerance: true }
      }
      return cancel()
    }
    return { ...session, lastX: x, lastY: y, movedPastLongPressTolerance: moved }
  }
  if (!session.direction) return cancel()
  const sameSide = session.direction === 'left' ? dx <= 0 : dx >= 0
  if (absDy > absDx || (!sameSide && absDx >= ROW_SWIPE_LOCK_DISTANCE_PX)) return cancel()
  return { ...session, offsetPx: clampSwipeOffset(dx, session.direction, session.rowWidth), lastX: x, lastY: y, movedPastLongPressTolerance: moved }
}

export const triggerRowLongPress = (s: RowTouchGestureSession): RowTouchGestureSession | null =>
  s.phase === 'pending' && !s.movedPastLongPressTolerance && s.canLongPress ? { ...s, phase: 'long-pressed', direction: null, offsetPx: 0 } : null

export function endRowTouchGesture(s: RowTouchGestureSession, { x, y, hasNonCollapsedSelection }: { x: number; y: number; hasNonCollapsedSelection: boolean }): RowSwipeAction | null {
  if (s.phase !== 'locked' || !s.direction || hasNonCollapsedSelection) return null
  const dx = x - s.startX
  if (Math.abs(dx) <= Math.abs(y - s.startY) * ROW_SWIPE_DIRECTION_RATIO) return null
  const th = resolveRowSwipeCommitThreshold(s.rowWidth)
  if (s.direction === 'left' && dx <= -th && s.canSwipeLeft) return 'archive'
  if (s.direction === 'right' && dx >= th && s.canSwipeRight) return 'toggle-pin'
  return null
}

export const isRowSwipePastThreshold = (offsetPx: number, rowWidth: number): boolean => Math.abs(offsetPx) >= resolveRowSwipeCommitThreshold(rowWidth)
