import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act } from 'react'
import { makeRect, mountDomRoot, resetHappyDom, type MountedDomRoot } from './helpers/dom-harness.js'
import type { OutlineScrollRequest } from '../src/conversation/ConversationTimeline.js'
import { aEntry, buildTimeline, hEntry, installManualRaf, makeConv, stubScrollIntoView } from './helpers/timeline-scroll.js'

describe('timeline-outline-calibration', () => {
  let mounted: MountedDomRoot | undefined
  let origGBCR: (() => DOMRect) | undefined

  afterEach(() => {
    resetMount()
    resetHappyDom()
    if (origGBCR !== undefined) { Element.prototype.getBoundingClientRect = origGBCR; origGBCR = undefined }
  })

  function interceptScrollTop(el: HTMLElement): number[] {
    const writes: number[] = []
    let value = 0
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => value, set: (n: number) => { value = n; writes.push(n) } })
    return writes
  }

  function installDynamicRects(scroller: HTMLElement, heights?: Map<Element, number>): Map<Element, () => number> {
    const map = new Map<Element, () => number>()
    const orig = Element.prototype.getBoundingClientRect
    origGBCR ??= orig
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      const getBase = map.get(this)
      if (getBase !== undefined) return makeRect({ top: getBase() - scroller.scrollTop, height: heights?.get(this) ?? 0 })
      if (heights?.has(this)) return makeRect({ top: 0, height: heights.get(this)! })
      return orig.call(this)
    }
    return map
  }

  async function renderTimeline(opts: Parameters<typeof buildTimeline>[0]): Promise<HTMLElement> {
    const el = buildTimeline(opts)
    if (mounted === undefined) mounted = await mountDomRoot(el)
    else await mounted.rerender(el)
    return mounted.host
  }

  const resetMount = () => { mounted?.unmount(); mounted = undefined }
  const HEADING_ENTRIES = [hEntry(1, '问'), aEntry(2, '# 一级\n正文A\n## 二级目标\n正文B')]
  const REQUEST: OutlineScrollRequest = { entryId: '2', headingIndex: 1, tick: 1 }
  const nonZero = (writes: number[]) => writes.filter((w) => w !== 0)

  test('大纲滚动校准：静态偏差一次校正、晚发位移二次校正、滚轮取消、新请求作废在途、未加载保留 tick', async () => {
    const raf = installManualRaf()
    const calls = stubScrollIntoView()

    // 1. 静态残余偏差 (-49.625px)
    const h1 = await renderTimeline({ entries: HEADING_ENTRIES })
    const sc1 = h1.querySelector<HTMLElement>('.timeline-scroll')!
    installDynamicRects(sc1).set(h1.querySelector<HTMLElement>('[data-entry-id="2"] h2')!, () => -49.625)
    const w1 = interceptScrollTop(sc1)
    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    raf.flush(10); assert.deepEqual(nonZero(w1), [-49.625])
    const c1 = w1.length; raf.flush(80); assert.equal(w1.length, c1)

    // 2. 晚发位移二次校正 + 下一定位请求作废在途
    resetMount()
    const h2 = await renderTimeline({ entries: HEADING_ENTRIES })
    const sc2 = h2.querySelector<HTMLElement>('.timeline-scroll')!
    const w2 = interceptScrollTop(sc2)
    let shifted = false
    const r2 = installDynamicRects(sc2)
    const hd2 = h2.querySelector<HTMLElement>('[data-entry-id="2"] h2')!
    r2.set(hd2, () => { if (!shifted && w2.includes(-20)) shifted = true; return shifted ? -49.625 : -20 })
    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    raf.flush(4); assert.deepEqual(nonZero(w2), [-20])
    raf.flush(10); assert.deepEqual(nonZero(w2), [-20, -49.625])

    // 3. 用户滚轮取消
    resetMount()
    const h3 = await renderTimeline({ entries: HEADING_ENTRIES })
    const sc3 = h3.querySelector<HTMLElement>('.timeline-scroll')!
    const w3 = interceptScrollTop(sc3)
    let drift = 0
    installDynamicRects(sc3).set(h3.querySelector<HTMLElement>('[data-entry-id="2"] h2')!, () => -20 - (drift += 3))
    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    raf.flush(2); act(() => { sc3.dispatchEvent(new Event('wheel', { bubbles: true })) }); raf.flush(80)
    assert.deepEqual(nonZero(w3), [])

    // 4. 新 tick 作废在途校准
    resetMount()
    const h4 = await renderTimeline({ entries: HEADING_ENTRIES })
    const sc4 = h4.querySelector<HTMLElement>('.timeline-scroll')!
    installDynamicRects(sc4).set(h4.querySelector<HTMLElement>('[data-entry-id="2"] h2')!, () => -49.625)
    const w4 = interceptScrollTop(sc4)
    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    raf.flush(6)
    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: { ...REQUEST, tick: 2 } })
    raf.flush(80); assert.equal(nonZero(w4).length, 1)

    // 5. 未加载目标不消费 tick，加载后消费一次
    resetMount()
    const previousCalls = calls.length
    const h5 = await renderTimeline({ entries: [HEADING_ENTRIES[0]!], outlineScrollRequest: REQUEST })
    assert.ok(calls.length === previousCalls && h5.querySelector('.entry-highlighted') === null)
    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    assert.ok(calls.length === previousCalls + 1 && /entry-highlighted/.test(h5.querySelector<HTMLElement>('[data-entry-id="2"]')!.className))
    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    assert.equal(calls.length, previousCalls + 1)
  })

  test('搜索高亮校准：目标中心对齐容器中心、初始挂载晚发位移、换会话取消旧校准不误杀新会话', async () => {
    const raf = installManualRaf()
    stubScrollIntoView()

    // 1. 中心对齐容器中心
    const h1 = await renderTimeline({ entries: HEADING_ENTRIES })
    const sc1 = h1.querySelector<HTMLElement>('.timeline-scroll')!
    const row1 = h1.querySelector<HTMLElement>('[data-entry-id="1"]')!
    installDynamicRects(sc1, new Map<Element, number>([[row1, 40], [sc1, 800]])).set(row1, () => -60)
    const w1 = interceptScrollTop(sc1)
    await renderTimeline({ entries: HEADING_ENTRIES, highlightedEntry: { conversationId: 10, entryId: 1 } })
    raf.flush(10); assert.deepEqual(nonZero(w1), [-440])

    // 2. 初始挂载携带高亮：晚发位移二次校正
    resetMount()
    const h2 = await renderTimeline({ entries: HEADING_ENTRIES, highlightedEntry: { conversationId: 10, entryId: 2 } })
    const sc2 = h2.querySelector<HTMLElement>('.timeline-scroll')!
    const w2 = interceptScrollTop(sc2)
    let shifted = false
    installDynamicRects(sc2).set(h2.querySelector<HTMLElement>('[data-entry-id="2"]')!, () => {
      if (!shifted && w2.includes(-20)) shifted = true
      return shifted ? -49.625 : -20
    })
    raf.flush(4); assert.deepEqual(nonZero(w2), [-20])
    raf.flush(6); assert.deepEqual(nonZero(w2), [-20, -49.625])
    const s2 = w2.length; raf.flush(80); assert.equal(w2.length, s2)

    // 3. 换会话取消旧校准，新会话校准不被误杀
    resetMount()
    const h3 = await renderTimeline({ entries: HEADING_ENTRIES, highlightedEntry: { conversationId: 10, entryId: 2 } })
    const sc3 = h3.querySelector<HTMLElement>('.timeline-scroll')!
    const w3 = interceptScrollTop(sc3)
    const r3 = installDynamicRects(sc3)
    r3.set(h3.querySelector<HTMLElement>('[data-entry-id="2"]')!, () => -30)
    raf.flush(2); assert.deepEqual(nonZero(w3), [])
    await renderTimeline({ conv: makeConv(11), entries: HEADING_ENTRIES, highlightedEntry: { conversationId: 11, entryId: 2 } })
    r3.set(h3.querySelector<HTMLElement>('[data-entry-id="2"]')!, () => -49.625)
    raf.flush(8); assert.deepEqual(nonZero(w3), [-49.625])
    const s3 = w3.length; raf.flush(80); assert.equal(w3.length, s3)
  })
})
