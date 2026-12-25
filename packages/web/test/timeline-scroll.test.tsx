import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { useConversationDetail } from '../src/lib/store-context.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { useTimelineScroll } from '../src/conversation/use-timeline-scroll.js'
import { actClick, makeRect, mountDomRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { deferred, makeAssistantEntry, makeConversation, makeUserEntry, stubStoreActions } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement

class FakeRO {
  static instances: FakeRO[] = []
  targets = new Set<Element>()
  disconnected = false
  constructor(public cb: (entries: ResizeObserverEntry[]) => void) { FakeRO.instances.push(this) }
  observe(t: Element) { this.targets.add(t) }
  unobserve(t: Element) { this.targets.delete(t) }
  disconnect() { this.disconnected = true; this.targets.clear() }
  trigger() { this.cb([]) }
}

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(id, { title: '滚动测试会话', cwd: '/tmp', model: 'faux/model', completionSeq: 2, ...overrides })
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
    scrollTop: { configurable: true, get: () => scrollTop, set: (v: number) => { const n = Math.max(0, Math.min(v, maxTop())); if (n !== scrollTop) { scrollTop = n; writes.push(n); el.dispatchEvent(new Event('scroll')) } } },
  })
  return {
    writes, top: () => scrollTop,
    setTopSilent: (v: number) => { scrollTop = Math.max(0, Math.min(v, maxTop())) },
    setHeight: (v: number) => Reflect.set(el, 'scrollHeight', v),
    setClientHeight: (v: number) => Reflect.set(el, 'clientHeight', v),
  }
}

async function withElementFromPoint<T>(target: Element | null, fn: () => Promise<T>): Promise<T> {
  const orig = document.elementFromPoint; document.elementFromPoint = () => target
  try { return await fn() } finally { document.elementFromPoint = orig }
}

describe('timeline-scroll', () => {
  let mounted: MountedDomRoot | undefined
  let manualRaf: { flush(n: number): void; restore(): void } | undefined
  let savedRO: unknown

  beforeEach(() => { savedRO = globalThis.ResizeObserver; (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeRO; FakeRO.instances = [] })
  afterEach(() => {
    mounted?.unmount(); mounted = undefined; document.body.innerHTML = ''
    manualRaf?.restore(); manualRaf = undefined; FakeRO.instances = []
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = savedRO
  })

  function installManualRaf() {
    const origRaf = globalThis.requestAnimationFrame, origCancel = globalThis.cancelAnimationFrame
    const queue = new Map<number, FrameRequestCallback>()
    let nextId = 1
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { const id = nextId++; queue.set(id, cb); return id }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => { queue.delete(id) }) as typeof cancelAnimationFrame
    return (manualRaf = {
      flush(n: number) { for (let i = 0; i < n && queue.size > 0; i += 1) { const cbs = [...queue.values()]; queue.clear(); for (const cb of cbs) cb(performance.now()) } },
      restore() { globalThis.requestAnimationFrame = origRaf; globalThis.cancelAnimationFrame = origCancel; queue.clear() },
    })
  }

  const buildEl = (conv: ConversationSummary, entries: ConversationEntry[], live?: ConversationLive) =>
    e(HostStoreProviders, { value: makeTestStore({ conversations: [conv], conversationDetails: { [conv.id]: { ...conv, entries } } }) },
      e(ConversationTimeline, { conversation: conv, detailEntries: entries, onRequestEdit: () => {}, ...(live ? { live } : {}) }))
  const renderTimeline = async (conv: ConversationSummary, entries: ConversationEntry[]) => { mounted?.unmount(); mounted = await mountDomRoot(buildEl(conv, entries)); return mounted.host.querySelector<HTMLElement>('.timeline-scroll')! }
  const rerenderTimeline = (opts: { conv?: ConversationSummary; entries?: ConversationEntry[]; live?: ConversationLive } = {}) =>
    mounted!.rerender(buildEl(opts.conv ?? makeConv(10, { status: 'working' }), opts.entries ?? [hEntry(1, '问'), aEntry(2, '答')], opts.live))
  const innerRO = () => FakeRO.instances.find((inst) => !inst.disconnected && [...inst.targets].some((t) => t.classList.contains('timeline-inner')))!
  const exhaustInitial = (raf: { flush(n: number): void }) => { raf.flush(4); raf.flush(60) }

  async function mountLivePaginated(conv: ConversationSummary, initialEntries: ConversationEntry[], nextEntries: ConversationEntry[], nextCursor: string | undefined) {
    mounted?.unmount()
    const store = makeTestStore({ conversations: [conv], conversationDetails: { [conv.id]: { ...conv, entries: initialEntries, nextCursor: 'earlier-page' } } })
    const gate = deferred<void>()
    stubStoreActions(store, {
      loadEarlierEntries: async (id) => { await gate.promise; store.updateLive((s) => ({ ...s, conversationDetails: { ...s.conversationDetails, [id]: { ...conv, entries: nextEntries, nextCursor } } })) },
    })
    function LiveTimeline() { const detail = useConversationDetail(conv.id); return e(ConversationTimeline, { conversation: conv, detailEntries: detail?.entries ?? [], onRequestEdit: () => {} }) }
    mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(LiveTimeline)))
    const scroller = mounted.host.querySelector<HTMLElement>('.timeline-scroll')!
    return {
      host: mounted.host, scroller, mock: setupClampedScroll(scroller, { scrollHeight: 1600, clientHeight: 800, scrollTop: 0 }),
      resolveOlder: () => gate.resolve(),
      setEntries: (entries: ConversationEntry[]) => store.updateLive((s) => ({ ...s, conversationDetails: { ...s.conversationDetails, [conv.id]: { ...conv, entries, nextCursor: 'earlier-page' } } })),
    }
  }

  test('a newly mounted timeline preserves a saved anchor already in its history window', async () => {
    const raf = installManualRaf()
    const conv = makeConv(10)
    const entries = [hEntry(1, 'earlier'), aEntry(2, 'resume here')]
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 10: { ...conv, entries } } })
    store.uiState.set({ owner: 'host', key: 'reading-position', scopeKey: 'conv:10' }, { entryId: 2, offset: -16, savedAtEntryId: 2 })
    let scroller: HTMLElement | null = null
    function CachedTimeline() {
      const scroll = useTimelineScroll({ conversationId: 10, detailEntries: entries, visibleItems: [], detailsReady: true,
        contentFingerprint: '', renderedTailFingerprint: '', lastHumanKey: undefined, anchorSignature: '1\n2', highlightedEntry: null,
        onConversationSwitch: () => {}, fetchEarlierEntries: async () => {}, readingActive: true, tailTrimmed: true,
      })
      return e('div', { ref: (el: HTMLDivElement | null) => {
        scroll.scrollRef.current = el
        if (el && el !== scroller) {
          scroller = el
          setupClampedScroll(el, { scrollHeight: 2400, clientHeight: 400, scrollTop: 0 })
          el.getBoundingClientRect = () => makeRect({ top: 100, height: 400 })
        }
      } }, e('div', { ref: scroll.innerRef, className: 'timeline-inner' }, e('div', { 'data-entry-id': '2', ref: (row: HTMLDivElement | null) => {
        if (row) row.getBoundingClientRect = () => makeRect({ top: 760 - (scroller?.scrollTop ?? 0), height: 220 })
      } }, 'resume here')))
    }
    mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(CachedTimeline)))
    const viewport = mounted.host.firstElementChild as HTMLElement
    await act(() => { raf.flush(12); innerRO().trigger() })
    assert.equal(viewport.scrollTop, 676)
    assert.ok(!viewport.hasAttribute('data-following-bottom'))
    store.dispose()
  })

  test('resizing a detached conversation keeps the visible entry at the same viewport offset', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline(makeConv(10), [hEntry(1, 'question'), aEntry(2, 'answer')])
    const scroll = setupClampedScroll(scroller, { scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 })
    let width = 920, previousHeight = 400
    Object.defineProperty(scroller, 'clientWidth', { get: () => width })
    scroller.getBoundingClientRect = () => makeRect({ top: 60, height: 600, width })
    const row = scroller.querySelector<HTMLElement>('[data-entry-id="2"]')!
    row.getBoundingClientRect = () => makeRect({ top: 60 + previousHeight - scroll.top(), height: 820, width })
    await withElementFromPoint(row, async () => {
      await act(() => { exhaustInitial(raf); innerRO().trigger() })
      // A single scrollbar jump can detach without a wheel or a second scroll event.
      await act(() => { scroller.scrollTop = 415; raf.flush(2) })
      await act(() => { width = 530; previousHeight = 540; innerRO().trigger(); raf.flush(2) })
      assert.equal(scroll.top(), 555)
      await act(() => { scroller.scrollTop = 645; raf.flush(2) })
      // Increasing the width also clamps the scroll position before the resize callback.
      await act(() => { width = 920; previousHeight = 400; scroll.setHeight(1200); raf.flush(1); innerRO().trigger(); raf.flush(2) })
      assert.equal(scroll.top(), 505)
      await act(() => { width = 0; previousHeight = 0; innerRO().trigger() })
      assert.equal(scroll.top(), 505)
    })
  })

  test('跟底、脱离、收缩 clamp、视口 resize 与回到底部按钮/SWR 静默替换', async () => {
    const raf = installManualRaf(), base = [hEntry(1, '问'), aEntry(2, '答')], workConv = makeConv(10, { status: 'working' })

    // idle 上滚后 RO 不置底；80px 死区内 wheel 即刻脱离；working 贴底跟随与 wheel/RO 竞态
    const scIdle = await renderTimeline(makeConv(10), base), mIdle = setupClampedScroll(scIdle, { scrollHeight: 2000, clientHeight: 800, scrollTop: 1200 })
    scIdle.dispatchEvent(wheelUp()); mIdle.setTopSilent(600); scIdle.dispatchEvent(new Event('scroll')); innerRO().trigger()
    assert.deepEqual([mIdle.writes.length, mIdle.top()], [0, 600])

    const scDead = await renderTimeline(workConv, base), mDead = setupClampedScroll(scDead, { scrollHeight: 2000, clientHeight: 800, scrollTop: 1200 })
    scDead.dispatchEvent(new Event('scroll')); scDead.dispatchEvent(wheelUp()); mDead.setTopSilent(1185); scDead.dispatchEvent(new Event('scroll'))
    mDead.setHeight(2050); innerRO().trigger(); assert.deepEqual([mDead.writes.length, mDead.top()], [0, 1185])

    const scWork = await renderTimeline(workConv, base), mWork = setupClampedScroll(scWork, { scrollHeight: 2000, clientHeight: 800, scrollTop: 1200 })
    scWork.dispatchEvent(new Event('scroll')); mWork.setHeight(2100); innerRO().trigger(); assert.equal(mWork.top(), 1300)
    const roW = innerRO()
    scWork.dispatchEvent(wheelUp()); mWork.setTopSilent(960); mWork.setHeight(2500); roW.trigger(); assert.equal(mWork.top(), 960)
    scWork.dispatchEvent(new Event('scroll')); assert.equal(mWork.top(), 960)
    scWork.scrollTop = 1700; mWork.setHeight(2600); roW.trigger(); assert.equal(mWork.top(), 1800)

    // 无用户输入收缩 clamp 维持贴底 + 视口 resize 跟随 + wheel 脱离后保护
    const sc1 = await renderTimeline(workConv, base), m1 = setupClampedScroll(sc1, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    exhaustInitial(raf); assert.deepEqual(m1.writes, [1200])
    m1.setHeight(1800); innerRO().trigger(); assert.equal(m1.top(), 1000)
    m1.setHeight(2100); innerRO().trigger(); assert.equal(m1.top(), 1300)
    await rerenderTimeline({ conv: workConv, entries: base, live: { conversationId: 10, text: '流式', tools: [], updatedAt: 5 } })
    m1.setHeight(2300); innerRO().trigger(); assert.equal(m1.top(), 1500)
    assert.ok(innerRO().targets.has(sc1)); m1.setClientHeight(500); innerRO().trigger(); assert.equal(m1.top(), 1800)
    await rerenderTimeline({ conv: makeConv(10, { status: 'idle' }), entries: [...base, aEntry(3, '完')] })
    m1.setClientHeight(800); m1.setClientHeight(500); innerRO().trigger(); assert.equal(m1.top(), 1800)

    const sc2 = await renderTimeline(workConv, base), m2 = setupClampedScroll(sc2, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    exhaustInitial(raf); sc2.dispatchEvent(wheelUp()); m2.setTopSilent(1150); sc2.dispatchEvent(new Event('scroll'))
    m2.setHeight(1900); m2.setHeight(2400); innerRO().trigger(); assert.deepEqual([m2.writes.length, m2.top()], [1, 1100])
    await rerenderTimeline({ conv: makeConv(10, { status: 'idle' }), entries: [...base, aEntry(3, '完')] })
    m2.setHeight(2600); innerRO().trigger(); assert.deepEqual([m2.writes.length, m2.top()], [1, 1100])

    // 回到底部按钮（240px 阈值 + 活动点 + 平滑置底恢复吸附）
    const scBtn = await renderTimeline(makeConv(10), base), mBtn = setupClampedScroll(scBtn, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    const smoothCalls: Array<ScrollToOptions | undefined> = []
    ;(scBtn as unknown as { scrollTo: (o?: ScrollToOptions) => void }).scrollTo = (o) => { smoothCalls.push(o); if (typeof o?.top === 'number') scBtn.scrollTop = o.top }
    exhaustInitial(raf); assert.ok(mounted!.host.querySelector('button[aria-label="Back to bottom"]') === null)
    scBtn.dispatchEvent(wheelUp()); mBtn.setTopSilent(960); await act(async () => scBtn.dispatchEvent(new Event('scroll')))
    assert.ok(mounted!.host.querySelector('button[aria-label="Back to bottom"]') === null)
    mBtn.setTopSilent(959); await act(async () => scBtn.dispatchEvent(new Event('scroll')))
    const btn = mounted!.host.querySelector<HTMLButtonElement>('.timeline-scroll-bottom-btn[aria-label="Back to bottom"]')!
    assert.ok(btn.closest('.timeline-container') && !btn.closest('.timeline-scroll') && btn.querySelector('svg.lucide-arrow-down') && !btn.querySelector('.timeline-scroll-bottom-dot'))
    await rerenderTimeline({ conv: workConv, entries: [...base, aEntry(3, '流')] }); assert.ok(mounted!.host.querySelector('.timeline-scroll-bottom-dot'))
    await rerenderTimeline({ conv: makeConv(10), entries: [...base, aEntry(3, '完')] }); assert.ok(mounted!.host.querySelector('.timeline-scroll-bottom-dot'))
    await actClick(mounted!.host.querySelector<HTMLButtonElement>('.timeline-scroll-bottom-btn')!)
    assert.deepEqual(smoothCalls, [{ top: 2000, behavior: 'smooth' }])
    assert.ok(mBtn.top() === 1200 && !mounted!.host.querySelector('button[aria-label="Back to bottom"]'))
    await rerenderTimeline({ conv: workConv, entries: [...base, aEntry(3, '新')] }); mBtn.setHeight(2500); innerRO().trigger(); assert.equal(mBtn.top(), 1700)

    // SWR 静默替换
    const four = [hEntry(1, '问 1'), aEntry(2, '答 1'), hEntry(3, '问 2'), aEntry(4, '答 2')]
    const scA = await renderTimeline(makeConv(10), four), mA = setupClampedScroll(scA, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    exhaustInitial(raf); mA.setHeight(2400)
    await rerenderTimeline({ conv: makeConv(10), entries: [...four.map((x) => ({ ...x })), aEntry(5, '重连')] }); assert.equal(mA.top(), 1600)

    const scB = await renderTimeline(makeConv(11), four), mB = setupClampedScroll(scB, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    exhaustInitial(raf); scB.dispatchEvent(wheelUp()); mB.setTopSilent(500); scB.dispatchEvent(new Event('scroll'))
    const row3 = mounted!.host.querySelector<HTMLElement>('[data-entry-id="3"]')!
    scB.getBoundingClientRect = () => makeRect({ top: 0, height: 800, width: 400 })
    row3.getBoundingClientRect = () => makeRect({ top: scB.querySelector('[data-entry-id="6"]') ? 260 : 140, height: 60 })
    await withElementFromPoint(row3, async () => {
      mB.setHeight(2300)
      await rerenderTimeline({ conv: makeConv(11), entries: [...four.map((x) => ({ ...x })), makeUserEntry('触发', { id: 6, data: { id: 'in-trig-6', text: '触发', origin: 'trigger' } })] })
      assert.equal(mB.top(), 620)
    })
  })

  test('布局收缩与流式回复交错时仍然跟随，用户上翻后保持阅读位置', async () => {
    const raf = installManualRaf()
    const conv = makeConv(10, { status: 'working' })
    const entries = [hEntry(1, '问'), aEntry(2, '答')]
    const scroller = await renderTimeline(conv, entries)
    const geometry = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    await act(async () => exhaustInitial(raf))
    assert.equal(geometry.top(), 1200)

    // A browser can clamp the scroll position during a shrink and deliver the scroll event after the next layout grows.
    await act(async () => {
      geometry.setHeight(2200)
      geometry.setTopSilent(900)
      scroller.dispatchEvent(new Event('scroll'))
      innerRO().trigger()
    })
    assert.equal(geometry.top(), 1400)

    await act(async () => {
      // A touch or scrollbar scroll can move up without a wheel or key event.
      geometry.setTopSilent(1000)
      scroller.dispatchEvent(new Event('scroll'))
      geometry.setHeight(2500)
      innerRO().trigger()
    })
    assert.equal(geometry.top(), 1000)

    await rerenderTimeline({ conv, entries: [...entries, hEntry(3, '继续')] })
    assert.equal(geometry.top(), 1700)
    await rerenderTimeline({ conv: makeConv(10), entries: [...entries, hEntry(3, '继续'), aEntry(4, '完成')] })
    await act(async () => { geometry.setHeight(2700); innerRO().trigger() })
    assert.equal(geometry.top(), 1900)
  })

  test('分页重挂载 bottom 补偿、在途合批未读计数、SSE 尾部生长保 top 与同 key 头部插入保 bottom', async () => {
    const raf = installManualRaf(), tail = [aEntry(20, '尾段开始'), aEntry(21, '尾段结论')]

    const p1 = await mountLivePaginated(makeConv(12, { lastEntryId: 21 }), tail, [hEntry(10, '发起'), aEntry(11, '早步骤'), ...tail], undefined)
    exhaustInitial(raf); p1.scroller.dispatchEvent(wheelUp()); p1.mock.setTopSilent(400); p1.scroller.dispatchEvent(new Event('scroll'))
    const initTurn = p1.host.querySelector<HTMLElement>('[data-turn-tail-id="21"]')!
    p1.scroller.getBoundingClientRect = () => makeRect({ top: 0, height: 800, width: 400 })
    initTurn.getBoundingClientRect = () => makeRect({ top: 120, height: 200 })
    await withElementFromPoint(initTurn, async () => {
      await actClick(p1.host.querySelector<HTMLButtonElement>('.timeline-load-older-btn')!)
      p1.mock.setHeight(2400)
      await act(async () => { p1.resolveOlder(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
      const remounted = p1.host.querySelector<HTMLElement>('[data-turn-tail-id="21"]')!
      assert.ok(remounted && remounted !== initTurn && remounted.dataset.entryId === '11')
      remounted.getBoundingClientRect = () => makeRect({ top: 180, height: 380 })
      await act(async () => raf.flush(2)); assert.equal(p1.mock.top(), 640)
    })

    const cur = [hEntry(10, '读问'), aEntry(11, '读答')], older = [hEntry(8, '历问'), aEntry(9, '历答')]
    const incoming = makeUserEntry('定时', { id: 12, data: { id: 'trigger-12', text: '定时', origin: 'trigger' } })
    const p2 = await mountLivePaginated(makeConv(99), cur, [...older, ...cur, incoming, aEntry(13, '新答')], undefined)
    const anchor = p2.host.querySelector<HTMLElement>('[data-entry-id="11"]')!
    let pageH = 0
    p2.scroller.getBoundingClientRect = () => makeRect({ top: 0, height: 800, width: 400 })
    anchor.getBoundingClientRect = () => makeRect({ top: 730 + pageH - p2.mock.top(), height: 220 })
    await withElementFromPoint(anchor, async () => {
      await act(async () => { exhaustInitial(raf); p2.scroller.dispatchEvent(wheelUp()); p2.mock.setTopSilent(700); p2.scroller.dispatchEvent(new Event('scroll')) })
      await actClick(p2.host.querySelector<HTMLButtonElement>('.timeline-load-older-btn')!)
      assert.ok(p2.host.querySelector('.timeline-scroll-bottom-btn') === null)
      await act(async () => p2.setEntries([...cur, incoming]))
      assert.equal(p2.host.querySelector('.timeline-scroll-bottom-btn--pill.has-unread')?.textContent, 'New updates')
      await act(async () => { pageH = 600; p2.mock.setHeight(2260); p2.resolveOlder() })
      await act(async () => raf.flush(2))
      assert.ok(p2.mock.top() === 1300 && /^2\b/.test(p2.host.querySelector('.timeline-scroll-bottom-btn--pill')?.textContent ?? ''))
    })

    const initA = [hEntry(1, '提问'), aEntry(2, '一段')]
    const scA = await renderTimeline(makeConv(13, { status: 'working' }), initA), mA = setupClampedScroll(scA, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    exhaustInitial(raf); scA.dispatchEvent(wheelUp()); mA.setTopSilent(500); scA.dispatchEvent(new Event('scroll'))
    const turnA = mounted!.host.querySelector<HTMLElement>('[data-turn-tail-id="2"]')!
    scA.getBoundingClientRect = () => makeRect({ top: 0, height: 800, width: 400 })
    let grown = false; turnA.getBoundingClientRect = () => makeRect({ top: 140, height: grown ? 360 : 140 })
    await withElementFromPoint(turnA, async () => {
      mA.setHeight(2400); grown = true
      await rerenderTimeline({ conv: makeConv(13, { status: 'working' }), entries: [...initA, aEntry(3, '二段')] })
      assert.ok(mounted!.host.querySelector('[data-turn-tail-id="3"]') === turnA && mA.top() === 500)
    })

    const newInput = hEntry(12, '继续')
    const pSent = await mountLivePaginated(makeConv(15), cur, [...older, ...cur, newInput], undefined)
    const sentAnchor = pSent.host.querySelector<HTMLElement>('[data-entry-id="11"]')!
    pSent.scroller.getBoundingClientRect = () => makeRect({ top: 0, height: 800, width: 400 })
    sentAnchor.getBoundingClientRect = () => makeRect({ top: 520 - pSent.mock.top(), height: 220 })
    await withElementFromPoint(sentAnchor, async () => {
      await act(async () => {
        exhaustInitial(raf)
        pSent.scroller.dispatchEvent(wheelUp())
        pSent.mock.setTopSilent(400)
        pSent.scroller.dispatchEvent(new Event('scroll'))
      })
      await actClick(pSent.host.querySelector<HTMLButtonElement>('.timeline-load-older-btn')!)
      await act(async () => { pSent.mock.setHeight(1900); pSent.setEntries([...cur, newInput]) })
      assert.equal(pSent.mock.top(), 1100)
      await act(async () => { pSent.mock.setHeight(2500); pSent.resolveOlder() })
      await act(async () => raf.flush(2))
      assert.equal(pSent.mock.top(), 1700)
    })

    const p3 = await mountLivePaginated(makeConv(14, { lastEntryId: 21 }), tail, [aEntry(11, '早 A'), ...tail], 'even-older')
    exhaustInitial(raf); p3.scroller.dispatchEvent(wheelUp()); p3.mock.setTopSilent(400); p3.scroller.dispatchEvent(new Event('scroll'))
    const turnB = p3.host.querySelector<HTMLElement>('[data-turn-tail-id="21"]')!
    p3.scroller.getBoundingClientRect = () => makeRect({ top: 0, height: 800, width: 400 })
    turnB.getBoundingClientRect = () => makeRect({ top: 120, height: 200 })
    await withElementFromPoint(turnB, async () => {
      await actClick(p3.host.querySelector<HTMLButtonElement>('.timeline-load-older-btn')!)
      p3.mock.setHeight(2400)
      await act(async () => { p3.resolveOlder(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
      const same = p3.host.querySelector<HTMLElement>('[data-turn-tail-id="21"]')!
      assert.ok(same === turnB && same.dataset.entryId === '11')
      same.getBoundingClientRect = () => makeRect({ top: 120, height: 400 })
      await act(async () => raf.flush(2)); assert.equal(p3.mock.top(), 600)
    })
  })
})
