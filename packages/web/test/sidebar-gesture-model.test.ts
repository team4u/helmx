/**
 * Pure unit tests for sidebar conversation row touch gesture state machine:
 * direction lock, vertical scroll priority, screen edge guard, long-press vs swipe
 * mutual exclusion, and anti-misoperation commit thresholds.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  ROW_SWIPE_COMMIT_MIN_PX,
  beginRowTouchGesture,
  endRowTouchGesture,
  isRowSwipePastThreshold,
  moveRowTouchGesture,
  triggerRowLongPress,
} from '../src/shell/sidebar-gesture-model.js'

test('left-swipe archive & right-swipe pin require horizontal lock and full commit threshold', () => {
  const s0 = beginRowTouchGesture({
    x: 150,
    y: 120,
    timeMs: 100,
    viewportWidth: 390,
    rowWidth: 260,
    canSwipeLeft: true,
    canSwipeRight: true,
    canLongPress: true,
  })!
  assert.ok(s0 !== null)

  // Move 20px left -> locks left, clears long-press tolerance
  const s1 = moveRowTouchGesture(s0, { x: 130, y: 122 })
  assert.equal(s1.phase, 'locked')
  assert.equal(s1.direction, 'left')
  assert.equal(s1.movedPastLongPressTolerance, true)
  assert.equal(triggerRowLongPress(s1), null, 'locked swipe cannot fire long-press')

  // Short left release (< threshold) -> cancels without archiving
  assert.equal(
    endRowTouchGesture(s1, { x: 110, y: 122, hasNonCollapsedSelection: false }),
    null,
  )

  // Deep left swipe (>= threshold) -> commits archive
  const threshold = Math.max(ROW_SWIPE_COMMIT_MIN_PX, Math.round(260 * 0.36))
  const s2 = moveRowTouchGesture(s1, { x: 150 - threshold - 8, y: 123 })
  assert.equal(isRowSwipePastThreshold(s2.offsetPx, s2.rowWidth), true)
  assert.equal(
    endRowTouchGesture(s2, { x: 150 - threshold - 8, y: 123, hasNonCollapsedSelection: false }),
    'archive',
  )

  // Active text selection cancels commit
  assert.equal(
    endRowTouchGesture(s2, { x: 150 - threshold - 8, y: 123, hasNonCollapsedSelection: true }),
    null,
  )

  // Right swipe -> commits toggle-pin
  const r0 = beginRowTouchGesture({
    x: 80,
    y: 120,
    timeMs: 200,
    viewportWidth: 390,
    rowWidth: 260,
    canSwipeLeft: true,
    canSwipeRight: true,
    canLongPress: true,
  })!
  const r1 = moveRowTouchGesture(r0, { x: 100, y: 121 })
  assert.equal(r1.direction, 'right')
  const r2 = moveRowTouchGesture(r1, { x: 80 + threshold + 6, y: 121 })
  assert.equal(
    endRowTouchGesture(r2, { x: 80 + threshold + 6, y: 121, hasNonCollapsedSelection: false }),
    'toggle-pin',
  )
})

test('vertical scroll, system screen edges, and long-press mutual exclusion prevent accidental triggers', () => {
  // 1) Vertical scroll cancels horizontal swipe immediately
  const v0 = beginRowTouchGesture({
    x: 150,
    y: 120,
    timeMs: 100,
    viewportWidth: 390,
    rowWidth: 260,
    canSwipeLeft: true,
    canSwipeRight: true,
    canLongPress: true,
  })!
  const v1 = moveRowTouchGesture(v0, { x: 146, y: 135 })
  assert.equal(v1.phase, 'canceled')
  assert.equal(endRowTouchGesture(v1, { x: 40, y: 135, hasNonCollapsedSelection: false }), null)

  // 2) Edge touch (x < 20) disables horizontal swipe but still allows stationary long-press
  const edge = beginRowTouchGesture({
    x: 10,
    y: 120,
    timeMs: 100,
    viewportWidth: 390,
    rowWidth: 260,
    canSwipeLeft: true,
    canSwipeRight: true,
    canLongPress: true,
  })!
  assert.equal(edge.swipeAllowed, false)
  const edgeMoved = moveRowTouchGesture(edge, { x: 60, y: 120 })
  assert.equal(edgeMoved.phase, 'canceled')
  const edgeHeld = triggerRowLongPress(edge)
  assert.equal(edgeHeld?.phase, 'long-pressed')

  // 3) Stationary long-press succeeds and blocks subsequent swipe
  const lp0 = beginRowTouchGesture({
    x: 120,
    y: 120,
    timeMs: 100,
    viewportWidth: 390,
    rowWidth: 260,
    canSwipeLeft: true,
    canSwipeRight: true,
    canLongPress: true,
  })!
  const lpJitter = moveRowTouchGesture(lp0, { x: 123, y: 122 })
  const lpFired = triggerRowLongPress(lpJitter)
  assert.equal(lpFired?.phase, 'long-pressed')
  const lpAfterDrag = moveRowTouchGesture(lpFired!, { x: 20, y: 122 })
  assert.equal(lpAfterDrag.phase, 'long-pressed')
  assert.equal(endRowTouchGesture(lpAfterDrag, { x: 20, y: 122, hasNonCollapsedSelection: false }), null)

  // 4) Moving > 8px cancels long-press eligibility even before horizontal lock
  const moved = moveRowTouchGesture(lp0, { x: 129, y: 120 })
  assert.equal(moved.movedPastLongPressTolerance, true)
  assert.equal(triggerRowLongPress(moved), null)
})
