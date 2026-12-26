import assert from 'node:assert/strict'
import { test } from 'vitest'
import { bottomIndicator, CAUGHT_UP, modeAfterScroll, timelineUpdate, type TimelineSnapshot } from '../src/conversation/timeline-scroll-model.js'

const bottom = { top: 1000, max: 1000 }
const history = { top: 300, max: 1000 }

test('主动暂停、恢复和定位不因滚动事件吸底，只有自由阅读到达真实尾部才跟随', () => {
  for (const mode of ['paused', 'restoring', 'locating'] as const) {
    assert.equal(modeAfterScroll(mode, history, bottom, false), mode)
  }
  assert.equal(modeAfterScroll('paused', bottom, history, false), 'reading')
  assert.equal(modeAfterScroll('reading', history, bottom, true), 'reading')
  assert.equal(modeAfterScroll('reading', history, { top: 967, max: 1000 }, false), 'reading')
  assert.equal(modeAfterScroll('reading', history, { top: 968, max: 1000 }, false), 'following')
  assert.equal(modeAfterScroll('following', bottom, { top: 300, max: 1200 }, false), 'following')
  assert.equal(modeAfterScroll('following', bottom, history, false), 'reading')
})

test('前插和尾部分片重排不产生未读，流式变化只点亮提示，后续消息再计数', () => {
  const previous: TimelineSnapshot = {
    detailEntries: [{ id: 2, kind: 'pi.assistant' }], visibleItems: [], lastHumanKey: undefined,
    contentFingerprint: 'running', renderedTailFingerprint: 'partial',
  }
  const prepended: TimelineSnapshot = {
    ...previous, detailEntries: [{ id: 1, kind: 'pi.user' }, ...previous.detailEntries], renderedTailFingerprint: 'complete',
  }
  const reader = { mode: 'reading', readingActive: true, tailTrimmed: false, sendingPending: false } as const
  assert.equal(timelineUpdate(previous, prepended, reader), undefined)
  const streaming = timelineUpdate(prepended, { ...prepended, contentFingerprint: 'settled' }, reader)
  assert.equal(streaming, 0)
  assert.equal(bottomIndicator(CAUGHT_UP, 'reading', 240).visible, false)
  const activity = bottomIndicator(CAUGHT_UP, 'reading', 240, streaming)
  assert.deepEqual(activity, { visible: true, unread: 0 })
  const messages = bottomIndicator(activity, 'reading', 80, 2)
  assert.deepEqual(messages, { visible: true, unread: 2 })
  assert.deepEqual(bottomIndicator(messages, 'reading', 32), CAUGHT_UP)
})
