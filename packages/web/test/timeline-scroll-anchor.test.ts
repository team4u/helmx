import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { captureTimelineReadingPosition, parseTimelineReadingPosition, resolveTimelineReadingTarget } from '../src/conversation/timeline-reading-position.js'
import { makeRect } from './helpers/dom-harness.js'
import { captureReflowAnchor, captureTimelineScrollAnchor, restoreReflowAnchor, restoreTimelineScrollAnchor } from '../src/conversation/timeline-scroll-anchor.js'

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
  restoreTimelineScrollAnchor(sc1, { element: vis, top: 100, viewportTop: 100 })
  assert.deepEqual(w1, [])
  anchorTop = 145
  restoreTimelineScrollAnchor(sc1, { element: vis, top: 100, viewportTop: 100 })
  assert.deepEqual(w1, [45])

  // 3. Ignores truly detached; recovers remounted turn via data-turn-tail-id + bottom
  const sc2 = document.createElement('div'), detached = document.createElement('div'), remounted = document.createElement('div')
  const w2 = spyScrollTop(sc2, 200)
  detached.getBoundingClientRect = () => makeRect({ top: 200, height: 40 })
  restoreTimelineScrollAnchor(sc2, { element: detached, viewportTop: 0, top: 100 })
  assert.equal(w2.length, 0)
  remounted.dataset.entryId = '10'; remounted.dataset.turnTailId = '25'
  remounted.getBoundingClientRect = () => makeRect({ top: 90, height: 290 })
  sc2.append(remounted)
  restoreTimelineScrollAnchor(sc2, { element: detached, viewportTop: 0, top: 150, bottom: 260, entryId: '20', turnTailId: '25' })
  assert.deepEqual(w2, [320])

  // 4. Connected SSE tail growth stays stable; headless mega-turn head prepend compensates bottom
  const sc3 = document.createElement('div'), turn = document.createElement('div')
  turn.dataset.entryId = '20'; turn.dataset.turnTailId = '21'
  sc3.append(turn); document.body.append(sc3)
  const w3 = spyScrollTop(sc3, 300)
  let rect = makeRect({ top: 120, height: 300 })
  turn.getBoundingClientRect = () => rect
  turn.dataset.turnTailId = '22'
  restoreTimelineScrollAnchor(sc3, { element: turn, viewportTop: 0, top: 120, bottom: 260, entryId: '20', turnTailId: '21' })
  turn.dataset.turnTailId = '21'
  restoreTimelineScrollAnchor(sc3, { element: turn, viewportTop: 0, top: 120, bottom: 260, entryId: '20', turnTailId: '21' })
  assert.deepEqual(w3, [])

  turn.dataset.entryId = '11'; turn.dataset.turnTailId = '21'
  rect = makeRect({ top: 150, height: 230 })
  restoreTimelineScrollAnchor(sc3, { element: turn, viewportTop: 0, top: 120, bottom: 260, entryId: '20', turnTailId: '21' })
  assert.deepEqual(w3, [420])
})


test('前插补偿使用相对视口的位移，忽略整个会话窗格的平移', () => {
  const scroller = document.createElement('div'), row = document.createElement('div')
  scroller.append(row)
  document.body.append(scroller)
  const writes = spyScrollTop(scroller, 130)
  scroller.getBoundingClientRect = () => makeRect({ top: 180, height: 400 })
  row.getBoundingClientRect = () => makeRect({ top: 310, height: 200 })
  restoreTimelineScrollAnchor(scroller, { element: row, top: 130, viewportTop: 100 })
  assert.deepEqual(writes, [230])
  scroller.remove()
})

test('a width change preserves the visible paragraph or the location within one long block', () => {
  const scroller = document.createElement('div'), row = document.createElement('div'), paragraph = document.createElement('p')
  scroller.append(row); row.append(paragraph); row.dataset.entryId = '1'
  Object.defineProperty(scroller, 'clientHeight', { value: 600 })
  scroller.getBoundingClientRect = () => makeRect({ top: 50, height: 600, width: 400 })
  let height = 2000, paragraphTop = 1240
  row.getBoundingClientRect = () => makeRect({ top: 50 - scroller.scrollTop, height })
  paragraph.getBoundingClientRect = () => makeRect({ top: 50 + paragraphTop - scroller.scrollTop, height: 90 })
  const original = document.elementFromPoint
  try {
    scroller.scrollTop = 1250
    document.elementFromPoint = () => paragraph
    const block = captureReflowAnchor(scroller)
    document.elementFromPoint = () => row
    const entry = captureReflowAnchor(scroller)
    height = 1000; paragraphTop = 560
    restoreReflowAnchor(scroller, block)
    assert.equal(scroller.scrollTop, 570)
    restoreReflowAnchor(scroller, entry)
    assert.equal(scroller.scrollTop, 625)
  } finally { document.elementFromPoint = original }
})

test('保存读线下的回答块，跨宽度恢复长文进度，摘要和空白处优先记住本轮可见卡片', () => {
  const scroller = document.createElement('div')
  scroller.innerHTML = `<div data-entry-id="8"><div class="msg-ai-block">
    <div class="msg-ai-process"></div><div data-answer-block="0"><p>正文</p></div><div data-answer-block="1">建议</div>
  </div></div>`
  Object.defineProperty(scroller, 'clientHeight', { value: 400 })
  scroller.getBoundingClientRect = () => makeRect({ top: 100, height: 400, width: 600 })
  const row = scroller.firstElementChild as HTMLElement
  row.getBoundingClientRect = () => makeRect({ top: -1500, height: 3000 })
  const body = row.querySelector<HTMLElement>('[data-answer-block="0"]')!
  const card = row.querySelector<HTMLElement>('[data-answer-block="1"]')!
  body.getBoundingClientRect = () => makeRect({ top: -900, height: 2000, width: 600 })
  card.getBoundingClientRect = () => makeRect({ top: 1110, height: 50 })
  const original = document.elementFromPoint
  try {
    document.elementFromPoint = () => body.firstElementChild
    const saved = parseTimelineReadingPosition(JSON.parse(JSON.stringify(captureTimelineReadingPosition(scroller, 15))))!
    assert.deepEqual(saved, { entryId: 8, savedAtEntryId: 15, offset: -1600, answer: { key: '0', offset: -1000, height: 2000, width: 600 } })
    body.getBoundingClientRect = () => makeRect({ top: 120, height: 3000, width: 400 })
    assert.equal(resolveTimelineReadingTarget(row, saved, 400).offset, -1500)
    body.getBoundingClientRect = () => makeRect({ top: 120, height: 3000, width: 600 })
    assert.equal(resolveTimelineReadingTarget(row, saved, 400).offset, -1000)
    for (const invalid of [{ key: -1 }, { key: '' }, { offset: NaN }, { height: 0 }, { width: Infinity }]) {
      assert.equal(parseTimelineReadingPosition({ ...saved, answer: { ...saved.answer, ...invalid } }), undefined)
    }
    body.remove()
    row.getBoundingClientRect = () => makeRect({ top: 0, height: 120 })
    const fallback = resolveTimelineReadingTarget(row, saved, 400)
    assert.ok(fallback.element === row && fallback.offset === -119)
    document.elementFromPoint = () => row.querySelector('.msg-ai-process')
    assert.equal(captureTimelineReadingPosition(scroller, 15)?.answer, undefined)
    card.getBoundingClientRect = () => makeRect({ top: 182, height: 50 })
    assert.equal(captureTimelineReadingPosition(scroller, 15)?.answer?.offset, 82)
  } finally { document.elementFromPoint = original }
})

test('同轮过程变高和卡片重挂仅补偿剩余位移，补齐回合头部后沿用尾部定位', () => {
  const scroller = document.createElement('div')
  scroller.innerHTML = `<div data-entry-id="7" data-turn-tail-id="9"><div class="msg-ai-block">
    <div data-answer-block="0"></div><div data-answer-block="1"><button>建议</button></div>
  </div></div>`
  document.body.append(scroller)
  const writes = spyScrollTop(scroller, 600)
  scroller.getBoundingClientRect = () => makeRect({ top: 100, height: 400, width: 500 })
  const row = scroller.firstElementChild as HTMLElement
  const card = row.querySelector<HTMLElement>('[data-answer-block="1"]')!
  row.getBoundingClientRect = () => makeRect({ top: -100, height: 500 })
  card.getBoundingClientRect = () => makeRect({ top: 116, height: 80 })
  const original = document.elementFromPoint
  try {
    document.elementFromPoint = () => card.firstElementChild
    const anchor = captureTimelineScrollAnchor(scroller)
    const prose = document.createElement('div')
    prose.dataset.answerBlock = 'text:later'
    card.before(prose)
    card.getBoundingClientRect = () => makeRect({ top: 156, height: 80 })
    restoreTimelineScrollAnchor(scroller, anchor)
    assert.deepEqual(writes, [640])
    const next = document.createElement('div')
    next.dataset.answerBlock = '1'
    card.replaceWith(next)
    next.getBoundingClientRect = () => makeRect({ top: 796 - scroller.scrollTop, height: 250 })
    restoreTimelineScrollAnchor(scroller, anchor)
    restoreTimelineScrollAnchor(scroller, anchor)
    assert.deepEqual(writes, [640, 680])
    row.dataset.entryId = '3'
    row.getBoundingClientRect = () => makeRect({ top: -100, height: 720 })
    restoreTimelineScrollAnchor(scroller, anchor)
    assert.deepEqual(writes, [640, 680, 900])
  } finally { document.elementFromPoint = original; scroller.remove() }
})
