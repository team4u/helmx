/**
 * Pure state machine for sidebar conversation row touch gestures (zero React dependencies):
 * - Long press (~480ms without moving > 8px) opens the unified quick-action menu;
 * - Horizontal left swipe past threshold archives the conversation;
 * - Horizontal right swipe past threshold toggles persistent pin state;
 * - Direction locking yields immediately to vertical scrolling, ignores system screen edges,
 *   enforces mutual exclusion between long-press and horizontal swipe, and resists accidental
 *   short flicks.
 */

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

export function resolveRowSwipeCommitThreshold(rowWidth: number): number {
  if (!Number.isFinite(rowWidth) || rowWidth <= 0) return ROW_SWIPE_COMMIT_MIN_PX
  return Math.max(
    ROW_SWIPE_COMMIT_MIN_PX,
    Math.min(ROW_SWIPE_COMMIT_MAX_PX, Math.round(rowWidth * ROW_SWIPE_COMMIT_WIDTH_RATIO)),
  )
}

function clampSwipeOffset(dx: number, direction: RowSwipeDirection, rowWidth: number): number {
  const signed = direction === 'left' ? Math.min(0, dx) : Math.max(0, dx)
  const abs = Math.abs(signed)
  const threshold = resolveRowSwipeCommitThreshold(rowWidth)
  if (abs <= threshold) {
    return direction === 'left' ? -abs : abs
  }
  const extra = abs - threshold
  const damped = Math.min(ROW_SWIPE_MAX_OFFSET_PX, threshold + extra * 0.35)
  return direction === 'left' ? -damped : damped
}

export function beginRowTouchGesture(input: BeginRowTouchGestureInput): RowTouchGestureSession | null {
  const { x, y, timeMs, viewportWidth, rowWidth, canSwipeLeft, canSwipeRight, canLongPress } = input
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  const inEdgeGuard =
    x < ROW_SWIPE_EDGE_GUARD_PX ||
    (Number.isFinite(viewportWidth) && viewportWidth > ROW_SWIPE_EDGE_GUARD_PX * 2 && x > viewportWidth - ROW_SWIPE_EDGE_GUARD_PX)
  const swipeAllowed = !inEdgeGuard && (canSwipeLeft || canSwipeRight)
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

export function moveRowTouchGesture(
  session: RowTouchGestureSession,
  input: { x: number; y: number },
): RowTouchGestureSession {
  const { x, y } = input
  if (!Number.isFinite(x) || !Number.isFinite(y)) return session
  const dx = x - session.startX
  const dy = y - session.startY
  const absDx = Math.abs(dx)
  const absDy = Math.abs(dy)
  const movedPastLongPressTolerance =
    session.movedPastLongPressTolerance || Math.hypot(dx, dy) > ROW_LONG_PRESS_MOVE_TOLERANCE_PX

  if (session.phase === 'long-pressed' || session.phase === 'canceled') {
    return { ...session, lastX: x, lastY: y, movedPastLongPressTolerance }
  }

  if (session.phase === 'pending') {
    if (!session.swipeAllowed) {
      return {
        ...session,
        phase: movedPastLongPressTolerance ? 'canceled' : 'pending',
        lastX: x,
        lastY: y,
        movedPastLongPressTolerance,
      }
    }
    if (absDy >= ROW_SWIPE_LOCK_DISTANCE_PX && absDy >= absDx) {
      return {
        ...session,
        phase: 'canceled',
        direction: null,
        offsetPx: 0,
        lastX: x,
        lastY: y,
        movedPastLongPressTolerance,
      }
    }
    if (absDx >= ROW_SWIPE_LOCK_DISTANCE_PX) {
      if (absDx > absDy * ROW_SWIPE_DIRECTION_RATIO) {
        const direction: RowSwipeDirection = dx < 0 ? 'left' : 'right'
        const allowed = direction === 'left' ? session.canSwipeLeft : session.canSwipeRight
        if (!allowed) {
          return {
            ...session,
            phase: 'canceled',
            direction: null,
            offsetPx: 0,
            lastX: x,
            lastY: y,
            movedPastLongPressTolerance,
          }
        }
        return {
          ...session,
          phase: 'locked',
          direction,
          offsetPx: clampSwipeOffset(dx, direction, session.rowWidth),
          lastX: x,
          lastY: y,
          movedPastLongPressTolerance: true,
        }
      }
      return {
        ...session,
        phase: 'canceled',
        direction: null,
        offsetPx: 0,
        lastX: x,
        lastY: y,
        movedPastLongPressTolerance,
      }
    }
    return { ...session, lastX: x, lastY: y, movedPastLongPressTolerance }
  }

  // phase === 'locked'
  if (session.direction === null) {
    return { ...session, phase: 'canceled', offsetPx: 0, lastX: x, lastY: y, movedPastLongPressTolerance }
  }
  const sameSide = session.direction === 'left' ? dx <= 0 : dx >= 0
  if (absDy > absDx || (!sameSide && absDx >= ROW_SWIPE_LOCK_DISTANCE_PX)) {
    return {
      ...session,
      phase: 'canceled',
      direction: null,
      offsetPx: 0,
      lastX: x,
      lastY: y,
      movedPastLongPressTolerance,
    }
  }
  return {
    ...session,
    offsetPx: clampSwipeOffset(dx, session.direction, session.rowWidth),
    lastX: x,
    lastY: y,
    movedPastLongPressTolerance,
  }
}

export function triggerRowLongPress(session: RowTouchGestureSession): RowTouchGestureSession | null {
  if (session.phase !== 'pending' || session.movedPastLongPressTolerance || !session.canLongPress) {
    return null
  }
  return {
    ...session,
    phase: 'long-pressed',
    direction: null,
    offsetPx: 0,
  }
}

export function endRowTouchGesture(
  session: RowTouchGestureSession,
  input: { x: number; y: number; hasNonCollapsedSelection: boolean },
): RowSwipeAction | null {
  if (session.phase !== 'locked' || session.direction === null || input.hasNonCollapsedSelection) {
    return null
  }
  const dx = input.x - session.startX
  const dy = input.y - session.startY
  if (Math.abs(dx) <= Math.abs(dy) * ROW_SWIPE_DIRECTION_RATIO) return null
  const threshold = resolveRowSwipeCommitThreshold(session.rowWidth)
  if (session.direction === 'left' && dx <= -threshold && session.canSwipeLeft) {
    return 'archive'
  }
  if (session.direction === 'right' && dx >= threshold && session.canSwipeRight) {
    return 'toggle-pin'
  }
  return null
}

/** Whether a non-zero offset has crossed the action commit threshold. */
export function isRowSwipePastThreshold(offsetPx: number, rowWidth: number): boolean {
  return Math.abs(offsetPx) >= resolveRowSwipeCommitThreshold(rowWidth)
}
