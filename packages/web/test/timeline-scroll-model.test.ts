import assert from 'node:assert/strict'
import { test } from 'vitest'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { bottomIndicator, CAUGHT_UP, nextScrollMode, timelineUpdate, type ScrollMode, type ScrollPosition, type TimelineSnapshot } from '../src/conversation/timeline-scroll-model.js'

const modeAfterScroll = (mode: ScrollMode, previous: ScrollPosition, position: ScrollPosition, tailTrimmed: boolean) =>
  nextScrollMode(mode, { type: 'scroll', previous, position, tailTrimmed })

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

const previous: TimelineSnapshot = {
  detailEntries: [{ id: 2, kind: 'pi.assistant' }], visibleItems: [], status: 'working', compacting: false,
  tailTrimmed: false, ready: true, readingActive: true, sendingPending: false, latestEntryId: 2, lastReset: 0,
}

test('前插和尾部分片重排不产生未读，流式变化只点亮提示，后续消息再计数', () => {
  const prepended: TimelineSnapshot = {
    ...previous, detailEntries: [{ id: 1, kind: 'pi.user' }, ...previous.detailEntries],
  }
  assert.equal(timelineUpdate(previous, prepended, 'reading'), undefined)
  const streaming = timelineUpdate(prepended, { ...prepended, status: 'idle' }, 'reading')
  assert.deepEqual(streaming, { added: 0 })
  assert.equal(bottomIndicator(CAUGHT_UP, 'reading', 240).visible, false)
  const activity = bottomIndicator(CAUGHT_UP, 'reading', 240, streaming.added)
  assert.deepEqual(activity, { visible: true, unread: 0 })
  const messages = bottomIndicator(activity, 'reading', 80, 2)
  assert.deepEqual(messages, { visible: true, unread: 2 })
  assert.deepEqual(bottomIndicator(messages, 'reading', 32), CAUGHT_UP)
})

test('翻到历史窗口、补读更新和补齐到尾部均不产生新消息或触发跟随', () => {
  const detailEntries = [...previous.detailEntries, { kind: 'helmx.input' as const, id: 3, data: { text: '新问题', origin: 'human' } }]
  const visibleItems = buildTimelineItems(detailEntries)
  const next = { ...previous, readingActive: false, detailEntries, visibleItems, lastHumanKey: visibleItems.at(-1)!.key }
  const trimmed = { ...previous, tailTrimmed: true }
  assert.equal(timelineUpdate(previous, next, 'reading'), 'follow')
  assert.deepEqual(timelineUpdate(previous, { ...next, readingActive: true }, 'reading'), { added: 1 })
  assert.equal(timelineUpdate(previous, { ...next, tailTrimmed: true }, 'reading'), undefined)
  assert.equal(timelineUpdate(trimmed, { ...next, tailTrimmed: true }, 'reading'), undefined)
  assert.equal(timelineUpdate(trimmed, next, 'reading'), undefined)
  assert.equal(timelineUpdate(trimmed, { ...trimmed, lastReset: 4 }, 'reading'), 'reload')
})

test('等长实时帧、外部执行记录和持久化尾部增长均点亮未读，历史重建保持安静', () => {
  const live = { conversationId: 10, updatedAt: 3, text: '甲', tools: [] }
  const turn = { kind: 'assistant' as const, entryIds: [2], key: 'turn', live: true, segments: [] }
  const start = { ...previous, live, visibleItems: [turn] }
  const projection = { ...start, visibleItems: [{ ...turn }] }
  assert.deepEqual(timelineUpdate(start, { ...start, live: { ...live, text: '乙' } }, 'reading'), { added: 0 })
  assert.equal(timelineUpdate(start, projection, 'paused'), undefined)
  const tool = { key: 'x', toolName: 'read', status: 'running' as const, isError: false }
  const external = { ...start, visibleItems: [{ ...turn, segments: [{ kind: 'tool' as const, key: tool.key, tool }] }] }
  assert.deepEqual(timelineUpdate(start, external, 'paused'), { added: 0 })
  assert.equal(timelineUpdate(start, { ...projection, detailEntries: [...start.detailEntries] }, 'reading'), undefined)
  assert.equal(timelineUpdate(start, { ...projection, detailEntries: [{ id: 1, kind: 'pi.user' }, ...start.detailEntries] }, 'reading'), undefined)
  assert.deepEqual(timelineUpdate(start, { ...projection, detailEntries: [...start.detailEntries, { id: 3, kind: 'pi.assistant' }] }, 'reading'), { added: 0 })
})

test('重连与插件更新重建相同尾部时不提示未读', () => {
  const detailEntries = [{ id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: 'hello' }] }]
  const snapshot = () => ({ ...previous, detailEntries, status: 'idle' as const, visibleItems: buildTimelineItems(detailEntries) })
  assert.equal(timelineUpdate(snapshot(), snapshot(), 'reading'), undefined)
})
