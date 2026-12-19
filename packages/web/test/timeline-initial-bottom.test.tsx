import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import type { OutlineScrollRequest } from '../src/conversation/ConversationTimeline.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { makeRect, mountDomRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { makeAssistantEntry, makeConversation, makeUserEntry } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement

class FakeRO {
  static instances: FakeRO[] = []
  targets = new Set<Element>()
  constructor(public cb: (entries: ResizeObserverEntry[]) => void) { FakeRO.instances.push(this) }
  observe(t: Element) { this.targets.add(t) }
  unobserve(t: Element) { this.targets.delete(t) }
  disconnect() { this.targets.clear() }
  trigger() { this.cb([]) }
}

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(id, { title: '初始贴底会话', cwd: '/tmp', model: 'faux/model', completionSeq: 2, ...overrides })
const hEntry = (id: number, text: string) => makeUserEntry(text, { id, createdAt: 1000 })
const aEntry = (id: number, text: string) => makeAssistantEntry(text, { id })
const wheelUp = () => { const ev = new Event('wheel', { bubbles: true, cancelable: false }); Object.defineProperty(ev, 'deltaY', { value: -120 }); return ev }

function setupClampedScroll(el: HTMLElement, init: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
  const writes: number[] = []
  let { scrollHeight, clientHeight, scrollTop } = init
  const maxTop = () => Math.max(0, scrollHeight - clientHeight)
  const clamp = () => { const c = Math.min(scrollTop, maxTop()); if (c !== scrollTop) { scrollTop = c; el.dispatchEvent(new Event('scroll')) } }
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, get: () => scrollHeight, set: (v: number) => { scrollHeight = v; clamp() } },
    clientHeight: { configurable: true, get: () => clientHeight, set: (v: number) => { clientHeight = v; clamp() } },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => { const n = Math.max(0, Math.min(v, maxTop())); if (n !== scrollTop) { scrollTop = n; writes.push(n); el.dispatchEvent(new Event('scroll')) } },
    },
  })
  return {
    writes,
    top: () => scrollTop,
    setTopSilent: (v: number) => { scrollTop = Math.max(0, Math.min(v, maxTop())) },
    setHeight: (v: number) => Reflect.set(el, 'scrollHeight', v),
    setClientHeight: (v: number) => Reflect.set(el, 'clientHeight', v),
  }
}

describe('timeline-initial-bottom', () => {
  let mounted: MountedDomRoot | undefined
  let manualRaf: { flush(n: number): void; restore(): void } | undefined
  let origScrollIntoView: ((...args: unknown[]) => void) | undefined
  let savedRO: unknown

  beforeEach(() => {
    savedRO = globalThis.ResizeObserver
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeRO
    FakeRO.instances = []
  })

  afterEach(() => {
    mounted?.unmount(); mounted = undefined; document.body.innerHTML = ''
    manualRaf?.restore(); manualRaf = undefined
    FakeRO.instances = []
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = savedRO
    if (origScrollIntoView !== undefined) {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView as never
      origScrollIntoView = undefined
    }
  })

  function installManualRaf() {
    const origRaf = globalThis.requestAnimationFrame, origCancel = globalThis.cancelAnimationFrame
    const queue = new Map<number, FrameRequestCallback>()
    let nextId = 1
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { const id = nextId++; queue.set(id, cb); return id }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => { queue.delete(id) }) as typeof cancelAnimationFrame
    manualRaf = {
      flush(cycles: number) {
        for (let i = 0; i < cycles && queue.size > 0; i += 1) {
          const cbs = [...queue.values()]; queue.clear()
          for (const cb of cbs) cb(performance.now())
        }
      },
      restore() { globalThis.requestAnimationFrame = origRaf; globalThis.cancelAnimationFrame = origCancel; queue.clear() },
    }
    return manualRaf
  }

  function stubScrollIntoView(): () => HTMLElement[] {
    const calls: HTMLElement[] = []
    origScrollIntoView = HTMLElement.prototype.scrollIntoView as never
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { calls.push(this) }
    return () => calls
  }

  const innerRO = () => {
    const ro = FakeRO.instances.find((inst) => [...inst.targets].some((t) => t.classList.contains('timeline-inner')))!
    assert.ok(ro !== undefined); return ro
  }

  interface RenderOpts {
    conv?: ConversationSummary; entries?: ConversationEntry[]; live?: ConversationLive; detailsReady?: boolean
    nextCursor?: string; highlightedEntry?: { conversationId: number; entryId: number } | null; outlineScrollRequest?: OutlineScrollRequest | null; strict?: boolean
  }

  const buildEl = (opts: RenderOpts) => {
    const conv = opts.conv ?? makeConv(10)
    const entries = opts.entries ?? [hEntry(1, '问'), aEntry(2, '答')]
    const store = makeTestStore({
      conversations: [conv],
      ...(opts.detailsReady === false ? {} : { conversationDetails: { [conv.id]: { ...conv, entries, ...(opts.nextCursor ? { nextCursor: opts.nextCursor } : {}) } } }),
      ...(opts.highlightedEntry !== undefined ? { highlightedEntry: opts.highlightedEntry } : {}),
    })
    const wrapped = e(HostStoreProviders, { value: store }, e(ConversationTimeline, {
      conversation: conv, detailEntries: entries, onRequestEdit: () => {},
      ...(opts.live !== undefined ? { live: opts.live } : {}),
      ...(opts.outlineScrollRequest !== undefined ? { outlineScrollRequest: opts.outlineScrollRequest } : {}),
    }))
    return opts.strict ? e(React.StrictMode, null, wrapped) : wrapped
  }
  const renderTimeline = async (opts: RenderOpts = {}) => {
    mounted?.unmount()
    mounted = await mountDomRoot(buildEl(opts))
    return mounted.host.querySelector<HTMLElement>('.timeline-scroll')!
  }
  const rerenderTimeline = (opts: RenderOpts) => mounted!.rerender(buildEl(opts))

  test('初始窗口：StrictMode 多次增高、延迟就绪、布局收缩 clamp、收敛后保护、8 次硬封顶、空会话与卸载清理', async () => {
    const raf = installManualRaf()
    // 1. StrictMode 多次高度增长
    const sc1 = await renderTimeline({ strict: true })
    const m1 = setupClampedScroll(sc1, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4); assert.deepEqual(m1.writes, [1200])
    m1.setHeight(2200); raf.flush(4); assert.deepEqual(m1.writes, [1200, 1400])
    m1.setHeight(2400); raf.flush(4); assert.deepEqual(m1.writes, [1200, 1400, 1600])

    // 2. 数据延迟就绪不空转
    const sc2 = await renderTimeline({ detailsReady: false, entries: [] })
    const m2 = setupClampedScroll(sc2, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(320); assert.equal(m2.writes.length, 0)
    await rerenderTimeline({ entries: [hEntry(1, '问'), aEntry(2, '答')] })
    assert.deepEqual(m2.writes, [1200])
    m2.setHeight(2200); raf.flush(4); assert.deepEqual(m2.writes, [1200, 1400])

    // 3. 初始校准在布局收缩后继续跟随，收敛后由 ResizeObserver 跟随。
    const sc3 = await renderTimeline()
    const m3 = setupClampedScroll(sc3, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4); assert.deepEqual(m3.writes, [1200])
    m3.setHeight(1800); raf.flush(3); assert.equal(m3.top(), 1000)
    m3.setHeight(2000); raf.flush(4); assert.deepEqual(m3.writes, [1200, 1200])
    raf.flush(60); m3.setHeight(3000); raf.flush(20)
    assert.deepEqual(m3.writes, [1200, 1200])
    innerRO().trigger()
    assert.deepEqual(m3.writes, [1200, 1200, 2200])

    // 4. 连续增高 8 次封顶
    const sc4 = await renderTimeline()
    const m4 = setupClampedScroll(sc4, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4)
    for (let i = 1; i <= 12; i += 1) { m4.setHeight(2000 + 200 * i); raf.flush(5) }
    assert.equal(m4.writes.length, 8)
    m4.setHeight(6000); raf.flush(10); assert.equal(m4.writes.length, 8)

    // 5. 空会话不空转 & 卸载取消 rAF
    const sc5 = await renderTimeline({ entries: [], detailsReady: true })
    const m5 = setupClampedScroll(sc5, { scrollHeight: 500, clientHeight: 800, scrollTop: 0 })
    raf.flush(80); m5.setHeight(900); raf.flush(10); assert.equal(m5.writes.length, 0)

    const sc6 = await renderTimeline()
    const m6 = setupClampedScroll(sc6, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4); mounted!.unmount(); mounted = undefined
    m6.setHeight(3000); raf.flush(10); assert.deepEqual(m6.writes, [1200])
  })

  test('中断与优先权：物理滚轮取消、搜索高亮优先、大纲定位优先、键盘加载更早消息取消', async () => {
    const raf = installManualRaf()
    // 1. wheel 先于 scroll 取消窗口且 rerender 不重启
    const sc1 = await renderTimeline({ conv: makeConv(10, { status: 'working' }) })
    const m1 = setupClampedScroll(sc1, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4)
    sc1.dispatchEvent(wheelUp()); m1.setTopSilent(960); m1.setHeight(2500); innerRO().trigger(); raf.flush(10)
    assert.ok(m1.top() === 960 && m1.writes.length === 1)
    await rerenderTimeline({ conv: makeConv(10, { status: 'working' }), entries: [hEntry(1, '问'), aEntry(2, '答'), aEntry(3, '新答案')] })
    m1.setHeight(3000); raf.flush(10); assert.ok(m1.top() === 960 && m1.writes.length === 1)

    // 2. 搜索高亮优先（StrictMode）
    const getCalls = stubScrollIntoView()
    const sc2 = await renderTimeline({ strict: true, highlightedEntry: { conversationId: 10, entryId: 2 } })
    const m2 = setupClampedScroll(sc2, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    assert.ok(getCalls().length >= 2 && getCalls()[0]!.dataset.entryId === '2' && m2.writes.length === 0)
    const row = mounted!.host.querySelector<HTMLElement>('[data-entry-id="2"]')!
    sc2.getBoundingClientRect = () => makeRect({ top: 0, height: 800 })
    row.getBoundingClientRect = () => makeRect({ top: 500 - m2.top(), height: 200 })
    raf.flush(4); assert.deepEqual(m2.writes, [200]); raf.flush(60)
    const countBefore = getCalls().length
    await rerenderTimeline({ strict: true, highlightedEntry: { conversationId: 10, entryId: 2 } })
    m2.setHeight(2500); raf.flush(10)
    assert.ok(getCalls().length === countBefore && /entry-highlighted/.test(row.className))
    assert.equal(m2.writes.length, 1)

    // 3. 大纲定位优先（StrictMode）
    const sc3 = await renderTimeline({ strict: true, entries: [hEntry(1, '问'), aEntry(2, '# 一级\n## 二级目标')], outlineScrollRequest: { entryId: '2', headingIndex: 1, tick: 1 } })
    const m3 = setupClampedScroll(sc3, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    assert.ok(getCalls().at(-1)!.tagName.toLowerCase() === 'h2' && /二级目标/.test(getCalls().at(-1)!.textContent ?? ''))
    raf.flush(30); m3.setHeight(2500); raf.flush(10); assert.ok(m3.writes.length === 0 && m3.top() === 0)

    // 4. 键盘 Enter 加载更早取消初始校准
    const sc4 = await renderTimeline({ nextCursor: 'older' })
    const m4 = setupClampedScroll(sc4, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4); m4.setTopSilent(300)
    const btn = [...sc4.querySelectorAll('button')].find((el) => el.textContent === 'Load earlier messages')!
    await act(async () => { btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); btn.click() })
    raf.flush(2); m4.setHeight(2600); raf.flush(20); assert.equal(m4.top(), 300)
  })

  test('空会话首次发送、换会话新窗口与 A/B/A 续聊 Composer 收起 clamp 不释放贴底', async () => {
    const raf = installManualRaf()
    // 1. 空会话首次发送
    const sc1 = await renderTimeline({ entries: [] })
    const m1 = setupClampedScroll(sc1, { scrollHeight: 500, clientHeight: 800, scrollTop: 0 })
    sc1.dispatchEvent(wheelUp()); m1.setHeight(2000)
    await rerenderTimeline({ conv: makeConv(10, { status: 'working' }) })
    assert.equal(m1.top(), 1200)
    m1.setHeight(2200); innerRO().trigger(); raf.flush(10); assert.equal(m1.top(), 1400)

    // 2. 换会话获得全新窗口 + A/B/A 续聊流式跟底
    const entriesA = [hEntry(1, '问'), aEntry(2, '答')]
    const sc2 = await renderTimeline({ conv: makeConv(10), entries: entriesA })
    const m2 = setupClampedScroll(sc2, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4); assert.deepEqual(m2.writes, [1200]); raf.flush(60)

    await rerenderTimeline({ conv: makeConv(11), entries: [hEntry(11, '问11'), aEntry(12, '答11')] })
    m2.setHeight(2400); raf.flush(4); assert.equal(m2.top(), 1600); raf.flush(60)
    await rerenderTimeline({ conv: makeConv(10), entries: entriesA }); raf.flush(64)

    sc2.dispatchEvent(wheelUp()); m2.setTopSilent(1000); sc2.dispatchEvent(new Event('scroll'))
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
