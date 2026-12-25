import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { act } from 'react'
import { makeRect } from './helpers/dom-harness.js'
import { aEntry, hEntry, installManualRaf, makeConv, stubScrollIntoView, timelineScrollHarness } from './helpers/timeline-scroll.js'

describe('timeline-initial-bottom', () => {
  const { renderTimeline, rerenderTimeline, innerRO, resetMount } = timelineScrollHarness()

  test('初始窗口：StrictMode 多次增高、延迟就绪、布局收缩 clamp、收敛后保护、8 次硬封顶、空会话与卸载清理', async () => {
    const raf = installManualRaf()
    // 1. StrictMode 多次高度增长
    const m1 = await renderTimeline({ strict: true })
    raf.flush(4); assert.deepEqual(m1.writes, [1200])
    m1.setHeight(2200); raf.flush(4); assert.deepEqual(m1.writes, [1200, 1400])
    m1.setHeight(2400); raf.flush(4); assert.deepEqual(m1.writes, [1200, 1400, 1600])

    // 2. 数据延迟就绪不空转
    const m2 = await renderTimeline({ detailsReady: false, entries: [] })
    raf.flush(320); assert.equal(m2.writes.length, 0)
    await rerenderTimeline({ entries: [hEntry(1, '问'), aEntry(2, '答')] })
    assert.deepEqual(m2.writes, [1200])
    m2.setHeight(2200); raf.flush(4); assert.deepEqual(m2.writes, [1200, 1400])

    // 3. 初始校准在布局收缩后继续跟随，收敛后由 ResizeObserver 跟随。
    const m3 = await renderTimeline()
    raf.flush(4); assert.deepEqual(m3.writes, [1200])
    m3.setHeight(1800); raf.flush(3); assert.equal(m3.top(), 1000)
    m3.setHeight(2000); raf.flush(4); assert.deepEqual(m3.writes, [1200, 1200])
    raf.flush(60); m3.setHeight(3000); raf.flush(20)
    assert.deepEqual(m3.writes, [1200, 1200])
    innerRO().trigger()
    assert.deepEqual(m3.writes, [1200, 1200, 2200])

    // 4. 连续增高 8 次封顶
    const m4 = await renderTimeline()
    raf.flush(4)
    for (let i = 1; i <= 12; i += 1) { m4.setHeight(2000 + 200 * i); raf.flush(5) }
    assert.equal(m4.writes.length, 8)
    m4.setHeight(6000); raf.flush(10); assert.equal(m4.writes.length, 8)

    // 5. 空会话不空转 & 卸载取消 rAF
    const m5 = await renderTimeline({ entries: [], detailsReady: true }, { scrollHeight: 500 })
    raf.flush(80); m5.setHeight(900); raf.flush(10); assert.equal(m5.writes.length, 0)

    const m6 = await renderTimeline()
    raf.flush(4); resetMount()
    m6.setHeight(3000); raf.flush(10); assert.deepEqual(m6.writes, [1200])
  })

  test('中断与优先权：物理滚轮取消、搜索高亮优先、大纲定位优先、键盘加载更早消息取消', async () => {
    const raf = installManualRaf()
    // 1. wheel 先于 scroll 取消窗口且 rerender 不重启
    const m1 = await renderTimeline({ conv: makeConv(10, { status: 'working' }) })
    raf.flush(4)
    m1.wheelUp(); m1.setTopSilent(960); m1.setHeight(2500); innerRO().trigger(); raf.flush(10)
    assert.ok(m1.top() === 960 && m1.writes.length === 1)
    await rerenderTimeline({ conv: makeConv(10, { status: 'working' }), entries: [hEntry(1, '问'), aEntry(2, '答'), aEntry(3, '新答案')] })
    m1.setHeight(3000); raf.flush(10); assert.ok(m1.top() === 960 && m1.writes.length === 1)

    // 2. 搜索高亮优先（StrictMode）
    const calls = stubScrollIntoView()
    const m2 = await renderTimeline({ strict: true, highlightedEntry: { conversationId: 10, entryId: 2 } })
    assert.ok(calls.length >= 2 && calls[0]!.dataset.entryId === '2' && m2.writes.length === 0)
    const row = m2.scroller.querySelector<HTMLElement>('[data-entry-id="2"]')!
    m2.scroller.getBoundingClientRect = () => makeRect({ top: 0, height: 800 })
    row.getBoundingClientRect = () => makeRect({ top: 500 - m2.top(), height: 200 })
    raf.flush(4); assert.deepEqual(m2.writes, [200]); raf.flush(60)
    const countBefore = calls.length
    await rerenderTimeline({ strict: true, highlightedEntry: { conversationId: 10, entryId: 2 } })
    m2.setHeight(2500); raf.flush(10)
    assert.ok(calls.length === countBefore && /entry-highlighted/.test(row.className))
    assert.equal(m2.writes.length, 1)

    // 3. 大纲定位优先（StrictMode）
    const m3 = await renderTimeline({ strict: true, entries: [hEntry(1, '问'), aEntry(2, '# 一级\n## 二级目标')], outlineScrollRequest: { entryId: '2', headingIndex: 1, tick: 1 } })
    assert.ok(calls.at(-1)!.tagName.toLowerCase() === 'h2' && /二级目标/.test(calls.at(-1)!.textContent ?? ''))
    raf.flush(30); m3.setHeight(2500); raf.flush(10); assert.ok(m3.writes.length === 0 && m3.top() === 0)

    // 4. 键盘 Enter 加载更早取消初始校准
    const m4 = await renderTimeline({ nextCursor: 'older' })
    raf.flush(4); m4.setTopSilent(300)
    const btn = [...m4.scroller.querySelectorAll('button')].find((el) => el.textContent === 'Load earlier messages')!
    await act(async () => { btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); btn.click() })
    raf.flush(2); m4.setHeight(2600); raf.flush(20); assert.equal(m4.top(), 300)
  })

  test('空会话首次发送、换会话新窗口与 A/B/A 续聊 Composer 收起 clamp 不释放贴底', async () => {
    const raf = installManualRaf()
    // 1. 空会话首次发送
    const m1 = await renderTimeline({ entries: [] }, { scrollHeight: 500 })
    m1.wheelUp(); m1.setHeight(2000)
    await rerenderTimeline({ conv: makeConv(10, { status: 'working' }) })
    assert.equal(m1.top(), 1200)
    m1.setHeight(2200); innerRO().trigger(); raf.flush(10); assert.equal(m1.top(), 1400)

    // 2. 换会话获得全新窗口 + A/B/A 续聊流式跟底
    const entriesA = [hEntry(1, '问'), aEntry(2, '答')]
    const m2 = await renderTimeline({ conv: makeConv(10), entries: entriesA })
    raf.flush(4); assert.deepEqual(m2.writes, [1200]); raf.flush(60)

    await rerenderTimeline({ conv: makeConv(11), entries: [hEntry(11, '问11'), aEntry(12, '答11')] })
    m2.setHeight(2400); raf.flush(4); assert.equal(m2.top(), 1600); raf.flush(60)
    await rerenderTimeline({ conv: makeConv(10), entries: entriesA }); raf.flush(64)

    m2.wheelTo(1000)
    m2.setClientHeight(500)
    await rerenderTimeline({ conv: makeConv(10, { status: 'working' }), entries: [...entriesA, hEntry(3, '追问')] })
    assert.equal(m2.top(), 1900)
    m2.setClientHeight(800); assert.equal(m2.top(), 1600)
    m2.setHeight(2600); innerRO().trigger(); assert.equal(m2.top(), 1800)

    await rerenderTimeline({ conv: makeConv(10, { status: 'working' }), entries: [...entriesA, hEntry(3, '追问')], live: { conversationId: 10, text: '流式一', tools: [], updatedAt: 5 } })
    m2.setHeight(2800); innerRO().trigger(); assert.equal(m2.top(), 2000)
    await rerenderTimeline({ conv: makeConv(10, { status: 'working' }), entries: [...entriesA, hEntry(3, '追问')], live: { conversationId: 10, text: '流式一，继续', tools: [], updatedAt: 6 } })
    m2.setHeight(3000); innerRO().trigger(); assert.equal(m2.top(), 2200)
  })
})
