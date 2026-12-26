import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'vitest'
import { act, createElement as e } from 'react'
import { KeepAliveBoundary } from '@helmx/ui'
import { readingAnchor } from '../src/conversation/timeline-viewport-dom.js'
import { stubScrollIntoView, makeRect, withMountedRoot } from './helpers/dom-harness.js'
import { aEntry, buildTimeline, hEntry, installManualRaf, makeConv, timelineScrollHarness } from './helpers/timeline-scroll.js'

describe('timeline-outline-calibration', () => {
  const timeline = timelineScrollHarness()
  let raf: ReturnType<typeof installManualRaf>
  beforeEach(() => { raf = installManualRaf() })
  const entries = [hEntry(1, '问'), aEntry(2, '# 一级\n正文A\n## 二级目标\n正文B')]
  const outline = (tick = 1) => ({ entries, outlineScrollRequest: { entryId: '2', headingIndex: 1, tick } })
  const highlight = (conversationId = 10, entryId = 2) => ({ entries, conv: makeConv(conversationId), highlightedEntry: { conversationId, entryId } })

  async function locate(mode: 'outline' | 'initial' | 'center', position: (writes: number[]) => number) {
    const { flush } = raf
    const host = await timeline.mount(buildTimeline(mode === 'initial' ? highlight() : { entries }))
    const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
    const writes: number[] = []
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => writes.at(-1) ?? 0, set: (top: number) => { writes.push(top) } })
    const setPosition = (getTop: () => number) => {
      const selector = mode === 'outline' ? '[data-entry-id="2"] h2' : mode === 'center' ? '[data-entry-id="1"]' : '[data-entry-id="2"]'
      host.querySelector<HTMLElement>(selector)!.getBoundingClientRect = () => makeRect({ top: getTop() - scroller.scrollTop, height: mode === 'center' ? 40 : 0 })
    }
    setPosition(() => position(writes))
    if (mode === 'center') scroller.getBoundingClientRect = () => makeRect({ top: 0, height: 800 })
    if (mode !== 'initial') await timeline.rerenderTimeline(mode === 'center' ? highlight(10, 1) : outline())
    const expectWrites = (frames: number, expected: number[]) => {
      flush(frames)
      assert.deepEqual(writes.filter(top => top !== 0), expected)
    }
    const expectSettled = () => {
      const count = writes.length
      flush(80)
      assert.equal(writes.length, count)
    }
    return { scroller, setPosition, expectWrites, expectSettled, flush }
  }

  test.each(['outline', 'initial'] as const)('%s 晚发位移再次校正并收敛', async mode => {
    stubScrollIntoView()
    const view = await locate(mode, writes => writes.includes(-20) ? -49.625 : -20)
    view.expectWrites(4, [-20])
    view.expectWrites(mode === 'outline' ? 10 : 6, [-20, -49.625])
    view.expectSettled()
  })

  test('静态偏差只校正一次，搜索目标按容器中心对齐', async () => {
    stubScrollIntoView()
    const heading = await locate('outline', () => -49.625)
    heading.expectWrites(10, [-49.625])
    heading.expectSettled()
    const center = await locate('center', () => -60)
    center.expectWrites(10, [-440])
  })

  test('滚轮和新 tick 作废在途校准', async () => {
    stubScrollIntoView()
    let drift = 0
    const moving = await locate('outline', () => -20 - (drift += 3))
    moving.flush(2)
    act(() => { moving.scroller.dispatchEvent(new Event('wheel', { bubbles: true })) })
    moving.expectWrites(80, [])
    const next = await locate('outline', () => -49.625)
    next.flush(6)
    await timeline.rerenderTimeline(outline(2))
    next.expectWrites(80, [-49.625])
  })

  test('未加载目标保留 tick，加载后消费一次', async () => {
    const calls = stubScrollIntoView()
    const host = await timeline.mount(buildTimeline({ ...outline(), entries: [entries[0]!] }))
    assert.ok(calls.length === 0 && host.querySelector('.entry-highlighted') === null)
    await timeline.rerenderTimeline(outline())
    assert.equal(calls.length, 1)
    assert.ok(host.querySelector('[data-entry-id="2"].entry-highlighted'))
    await timeline.rerenderTimeline(outline())
    assert.equal(calls.length, 1)
  })

  test('等待展开的目标让位给新跳转和键盘翻页', async () => {
    const calls = stubScrollIntoView()
    const deferred = (tick: number) => ({ entries, outlineScrollRequest: { entryId: '2', cardId: 'pending', tick } })
    const { scroller } = await timeline.renderTimeline(deferred(1))
    await timeline.rerenderTimeline({ entries, outlineScrollRequest: { entryId: '1', tick: 2 } })
    raf.flush(8)
    assert.deepEqual(calls.map(node => node.dataset.entryId), ['1'])
    await timeline.rerenderTimeline(deferred(3))
    act(() => { scroller.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown' })) })
    raf.flush(8)
    assert.equal(calls.length, 1)
  })

  test('触控笔按下取消校准，随后用户滚动的位置不会被校正', async () => {
    stubScrollIntoView()
    const view = await locate('outline', () => 300)
    view.flush(2)
    act(() => { view.scroller.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'pen' })) })
    view.expectWrites(60, [])
  })

  test('大纲定位中收到输入时仍以目标标题为准', async () => {
    stubScrollIntoView()
    const view = await locate('outline', () => 300)
    await timeline.rerenderTimeline({ ...outline(), entries: [...entries, hEntry(3, '新输入')] })
    view.expectWrites(8, [300])
  })

  test('StrictMode 重连后仍会执行尚未落点的大纲跳转', async () => {
    const calls = stubScrollIntoView()
    await timeline.renderTimeline({ strict: true, entries, outlineScrollRequest: { entryId: '2', cardId: 'pending', tick: 1 } })
    raf.flush(2)
    assert.deepEqual(calls.map(node => node.dataset.entryId), ['2'])
  })

  test('无几何盒的尾部插槽不干扰阅读线二分定位', () => {
    const el = document.createElement('div')
    const inner = document.createElement('div')
    Object.defineProperties(el, { clientHeight: { value: 800 }, scrollHeight: { value: 2000 }, scrollTop: { value: 200 } })
    el.getBoundingClientRect = () => makeRect({ top: 600 })
    for (const [i, top] of [0, 150, 700, 900, 0].entries()) {
      const node = document.createElement('div')
      if (i < 4) node.dataset.entryId = String(i + 1)
      node.getBoundingClientRect = () => makeRect({ top })
      inner.append(node)
    }
    assert.equal(readingAnchor(el, inner)?.entryId, '3')
  })

  test('搜索定位中切换标签，保活恢复不会重新提交更早的大纲请求', async () => {
    const calls = stubScrollIntoView()
    const initial = outline()
    const search = { ...initial, ...highlight(10, 1) }
    const tree = (active: boolean, opts: Parameters<typeof buildTimeline>[0]) => e(KeepAliveBoundary, { active, children: buildTimeline(opts) })
    await withMountedRoot(tree(true, initial), async ({ rerender }) => {
      raf.flush(60)
      await rerender(tree(true, search))
      await rerender(tree(false, search))
      await rerender(tree(true, search))
      raf.flush(3)
      assert.equal(calls.at(-1)?.dataset.entryId, '1')
    })
  })

  test('换会话取消旧校准，新会话校准不被误杀', async () => {
    stubScrollIntoView()
    const view = await locate('initial', () => -30)
    view.expectWrites(2, [])
    await timeline.rerenderTimeline(highlight(11))
    view.setPosition(() => -49.625)
    view.expectWrites(8, [-49.625])
    view.expectSettled()
  })
})
