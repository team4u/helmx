import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  ROW_SWIPE_COMMIT_MIN_PX, beginRowTouchGesture, endRowTouchGesture,
  isRowSwipePastThreshold, moveRowTouchGesture, triggerRowLongPress,
} from '../src/shell/sidebar-gesture-model.js'

const startGesture = (x: number, timeMs = 100) => beginRowTouchGesture({
  x, y: 120, timeMs, viewportWidth: 390, rowWidth: 260, canSwipeLeft: true, canSwipeRight: true, canLongPress: true,
})!

test('row touch gesture state machine: swipe archive/pin, selection guard, vertical scroll, edge guard, and long-press exclusion', () => {
  const threshold = Math.max(ROW_SWIPE_COMMIT_MIN_PX, Math.round(260 * 0.36))

  const s1 = moveRowTouchGesture(startGesture(150), { x: 130, y: 122 })
  assert.ok(s1.phase === 'locked' && s1.direction === 'left' && s1.movedPastLongPressTolerance && triggerRowLongPress(s1) === null)
  assert.equal(endRowTouchGesture(s1, { x: 110, y: 122, hasNonCollapsedSelection: false }), null)
  const s2 = moveRowTouchGesture(s1, { x: 150 - threshold - 8, y: 123 })
  assert.ok(isRowSwipePastThreshold(s2.offsetPx, s2.rowWidth))
  assert.equal(endRowTouchGesture(s2, { x: 150 - threshold - 8, y: 123, hasNonCollapsedSelection: false }), 'archive')
  assert.equal(endRowTouchGesture(s2, { x: 150 - threshold - 8, y: 123, hasNonCollapsedSelection: true }), null)

  const r1 = moveRowTouchGesture(startGesture(80, 200), { x: 100, y: 121 })
  assert.equal(r1.direction, 'right')
  const r2 = moveRowTouchGesture(r1, { x: 80 + threshold + 6, y: 121 })
  assert.equal(endRowTouchGesture(r2, { x: 80 + threshold + 6, y: 121, hasNonCollapsedSelection: false }), 'toggle-pin')

  const v1 = moveRowTouchGesture(startGesture(150), { x: 146, y: 135 })
  assert.ok(v1.phase === 'canceled' && endRowTouchGesture(v1, { x: 40, y: 135, hasNonCollapsedSelection: false }) === null)

  const edge = startGesture(10)
  assert.ok(!edge.swipeAllowed && moveRowTouchGesture(edge, { x: 60, y: 120 }).phase === 'canceled' && triggerRowLongPress(edge)?.phase === 'long-pressed')

  const lp0 = startGesture(120)
  const lpFired = triggerRowLongPress(moveRowTouchGesture(lp0, { x: 123, y: 122 }))!
  assert.equal(lpFired.phase, 'long-pressed')
  const lpAfterDrag = moveRowTouchGesture(lpFired, { x: 20, y: 122 })
  assert.ok(lpAfterDrag.phase === 'long-pressed' && endRowTouchGesture(lpAfterDrag, { x: 20, y: 122, hasNonCollapsedSelection: false }) === null)

  const moved = moveRowTouchGesture(lp0, { x: 129, y: 120 })
  assert.ok(moved.movedPastLongPressTolerance && triggerRowLongPress(moved) === null)
})
