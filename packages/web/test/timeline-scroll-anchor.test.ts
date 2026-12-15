import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { makeRect } from './helpers/dom-harness.js'
import { captureTimelineScrollAnchor, restoreTimelineScrollAnchor } from '../src/conversation/timeline-scroll-anchor.js'

function spyScrollTop(el: HTMLElement, init = 0): number[] {
  let top = init
  const writes: number[] = []
  Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = v; writes.push(v) } })
  return writes
}

test('captureTimelineScrollAnchor & restoreTimelineScrollAnchor (residual, detached/remounted, SSE tail vs headless prepend)', () => {
  // 1. Capture visible row + metadata
  const sc1 = document.createElement('div'), vis = document.createElement('div')
  vis.dataset.entryId = 'visible'; vis.dataset.turnTailId = 'tail-9'
  sc1.append(vis); document.body.append(sc1)
  sc1.getBoundingClientRect = () => makeRect({ top: 100, height: 200, width: 200 })
  vis.getBoundingClientRect = () => makeRect({ top: 120, height: 40 })
  const origFromPoint = document.elementFromPoint
  document.elementFromPoint = () => vis
  try {
    const a = captureTimelineScrollAnchor(sc1)
    assert.ok(a?.element === vis)
    assert.deepEqual([a?.top, a?.bottom, a?.entryId, a?.turnTailId], [120, 160, 'visible', 'tail-9'])
  } finally { document.elementFromPoint = origFromPoint }

  // 2. Corrects only residual movement
  const w1 = spyScrollTop(sc1, 0)
  let anchorTop = 100
  vis.getBoundingClientRect = () => makeRect({ top: anchorTop, height: 40 })
  restoreTimelineScrollAnchor(sc1, { element: vis, top: 100 })
  assert.deepEqual(w1, [])
  anchorTop = 145
  restoreTimelineScrollAnchor(sc1, { element: vis, top: 100 })
  assert.deepEqual(w1, [45])

  // 3. Ignores truly detached; recovers remounted turn via data-turn-tail-id + bottom
  const sc2 = document.createElement('div'), detached = document.createElement('div'), remounted = document.createElement('div')
  const w2 = spyScrollTop(sc2, 200)
  detached.getBoundingClientRect = () => makeRect({ top: 200, height: 40 })
  restoreTimelineScrollAnchor(sc2, { element: detached, top: 100 })
  assert.equal(w2.length, 0)
  remounted.dataset.entryId = '10'; remounted.dataset.turnTailId = '25'
  remounted.getBoundingClientRect = () => makeRect({ top: 90, height: 290 })
  sc2.append(remounted)
  restoreTimelineScrollAnchor(sc2, { element: detached, top: 150, bottom: 260, entryId: '20', turnTailId: '25' })
  assert.deepEqual(w2, [320])

  // 4. Connected SSE tail growth stays stable; headless mega-turn head prepend compensates bottom
  const sc3 = document.createElement('div'), turn = document.createElement('div')
  turn.dataset.entryId = '20'; turn.dataset.turnTailId = '21'
  sc3.append(turn); document.body.append(sc3)
  const w3 = spyScrollTop(sc3, 300)
  let rect = makeRect({ top: 120, height: 300 })
  turn.getBoundingClientRect = () => rect
  turn.dataset.turnTailId = '22'
  restoreTimelineScrollAnchor(sc3, { element: turn, top: 120, bottom: 260, entryId: '20', turnTailId: '21' })
  turn.dataset.turnTailId = '21'
  restoreTimelineScrollAnchor(sc3, { element: turn, top: 120, bottom: 260, entryId: '20', turnTailId: '21' })
  assert.deepEqual(w3, [])

  turn.dataset.entryId = '11'; turn.dataset.turnTailId = '21'
  rect = makeRect({ top: 150, height: 230 })
  restoreTimelineScrollAnchor(sc3, { element: turn, top: 120, bottom: 260, entryId: '20', turnTailId: '21' })
  assert.deepEqual(w3, [420])
})
