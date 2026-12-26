import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { act, createElement as e } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import { useConversationDetail } from '../src/lib/store-context.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { useTimelineScroll } from '../src/conversation/use-timeline-scroll.js'
import { actClick, makeRect } from './helpers/dom-harness.js'
import { deferred, makeUserEntry, stubStoreActions } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'
import { aEntry, hEntry, installManualRaf, makeConv, setupClampedScroll, timelineScrollHarness } from './helpers/timeline-scroll.js'


async function withElementFromPoint<T>(target: Element | null, fn: () => Promise<T>): Promise<T> {
  const orig = document.elementFromPoint; document.elementFromPoint = () => target
  try { return await fn() } finally { document.elementFromPoint = orig }
}

describe('timeline-scroll', () => {
  const timeline = timelineScrollHarness()
  const { mount, renderTimeline, rerenderTimeline, innerRO } = timeline
  const exhaustInitial = (raf: { flush(n: number): void }) => { raf.flush(4); raf.flush(60) }

  async function mountLivePaginated(conv: ConversationSummary, initialEntries: ConversationEntry[], nextEntries: ConversationEntry[], nextCursor: string | undefined) {
    const store = makeTestStore({ conversations: [conv], conversationDetails: { [conv.id]: { ...conv, entries: initialEntries, nextCursor: 'earlier-page' } } })
    const gate = deferred<void>()
    stubStoreActions(store, {
      loadEarlierEntries: async (id) => { await gate.promise; store.updateLive((s) => ({ ...s, conversationDetails: { ...s.conversationDetails, [id]: { ...conv, entries: nextEntries, nextCursor } } })) },
    })
    function LiveTimeline() { const detail = useConversationDetail(conv.id); return e(ConversationTimeline, { conversation: conv, detailEntries: detail?.entries ?? [], onRequestEdit: () => {} }) }
    const host = await mount(e(HostStoreProviders, { value: store }, e(LiveTimeline)))
    const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
    return {
      host, scroller, mock: setupClampedScroll(scroller, { scrollHeight: 1600, clientHeight: 800, scrollTop: 0 }),
      resolveOlder: () => gate.resolve(),
      setEntries: (entries: ConversationEntry[]) => store.updateLive((s) => ({ ...s, conversationDetails: { ...s.conversationDetails, [conv.id]: { ...conv, entries, nextCursor: 'earlier-page' } } })),
    }
  }

  test.each([undefined, 'turn:human:id:steer'])('a newly mounted timeline restores the selected fragment of a saved entry (%s)', async chunk => {
    const raf = installManualRaf()
    const conv = makeConv(10)
    const entries = [hEntry(1, 'earlier'), aEntry(2, 'resume here')]
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 10: { ...conv, entries } } })
    store.uiState.set({ owner: 'host', key: 'reading-position', scopeKey: 'conv:10' }, { entryId: 2, offset: -16, savedAtEntryId: 2, chunk })
    let scroller: HTMLElement | null = null
    function CachedTimeline() {
      const scroll = useTimelineScroll({ conversationId: 10, detailEntries: entries, visibleItems: [], detailsReady: true,
        contentFingerprint: '', renderedTailFingerprint: '', lastHumanKey: undefined, anchorSignature: '1\n2', highlightedEntry: null,
        fetchEarlierEntries: async () => {}, readingActive: true, tailTrimmed: true,
      })
      return e('div', { ref: (el: HTMLDivElement | null) => {
        scroll.scrollRef.current = el
        if (el && el !== scroller) {
          scroller = el
          setupClampedScroll(el, { scrollHeight: 2400, clientHeight: 400, scrollTop: 0 })
          el.getBoundingClientRect = () => makeRect({ top: 100, height: 400 })
        }
      } }, e('div', { ref: scroll.innerRef, className: 'timeline-inner' },
        chunk && e('div', { 'data-entry-id': 'turn:human:id:first', 'data-entry-ids': '2' }, 'before steer'),
        e('div', { 'data-entry-id': chunk ?? '2', 'data-entry-ids': '2', ref: (row: HTMLDivElement | null) => {
        if (row) row.getBoundingClientRect = () => makeRect({ top: 760 - (scroller?.scrollTop ?? 0), height: 220 })
      } }, 'resume here')))
    }
    const host = await mount(e(HostStoreProviders, { value: store }, e(CachedTimeline)))
    const viewport = host.firstElementChild as HTMLElement
    await act(() => { raf.flush(12); innerRO().trigger() })
    assert.equal(viewport.scrollTop, 676)
    assert.ok(!viewport.hasAttribute('data-following-bottom'))
    timeline.resetMount()
    store.dispose()
  })

  test('过程从展开变为一行后重开仍停在建议卡片，后续布局变化只补偿卡片上方的位移', async () => {
    const raf = installManualRaf()
    const store = makeTestStore()
    const entries = [aEntry(2, 'answer'), aEntry(3, 'card')]
    let processHeight = 640, cardHeight = 600, width = 600
    let geometry: ReturnType<typeof setupClampedScroll>
    function ReadingTimeline() {
      const scroll = useTimelineScroll({ conversationId: 10, detailEntries: entries, visibleItems: [], detailsReady: true,
        contentFingerprint: '', renderedTailFingerprint: '', lastHumanKey: undefined, anchorSignature: '2', highlightedEntry: null,
        fetchEarlierEntries: async () => {}, readingActive: true,
      })
      return <div ref={(el) => {
        scroll.scrollRef.current = el
        if (!el || geometry?.scroller === el) return
        geometry = setupClampedScroll(el, { scrollHeight: 4000, clientHeight: 400 })
        Object.defineProperty(el, 'clientWidth', { get: () => width })
        el.getBoundingClientRect = () => makeRect({ top: 100, height: 400, width })
        el.querySelector<HTMLElement>('[data-entry-id]')!.getBoundingClientRect = () => makeRect({ top: 700 - el.scrollTop, height: processHeight + 400 + cardHeight })
        el.querySelector<HTMLElement>('[data-answer-block="1"]')!.getBoundingClientRect = () => makeRect({ top: 1100 + processHeight - el.scrollTop, height: cardHeight, width })
      }}>
        <div ref={scroll.innerRef} className="timeline-inner">
          <div data-entry-id="2" data-entry-ids="2,3"><div className="msg-ai-block">
            <div data-answer-block="0">answer</div><div data-answer-block="1"><button>card</button></div>
          </div></div>
        </div>
      </div>
    }
    const open = () => mount(<HostStoreProviders value={store}><ReadingTimeline /></HostStoreProviders>)
    const first = await open()
    await withElementFromPoint(first.querySelector('button'), async () => {
      await act(() => { exhaustInitial(raf); geometry.wheelTo(1940); raf.flush(2) })
      timeline.resetMount()
    })
    processHeight = 30
    cardHeight = 32
    const second = await open()
    await withElementFromPoint(second.querySelector('button'), async () => {
      await act(() => { raf.flush(60); cardHeight = 600; innerRO().trigger(); raf.flush(8) })
      assert.equal(geometry.top(), 1330)
      await act(() => { processHeight += 15; raf.flush(6) })
      assert.deepEqual(geometry.writes, [1061, 1330, 1345])
      // The initial calibration must yield to a new width before it settles.
      await act(() => { width = 300; cardHeight = 1200; innerRO().trigger(); raf.flush(60) })
      assert.equal(geometry.top(), 1645)
      await act(() => { geometry.wheelTo(1100); raf.flush(2) })
      const range = document.createRange()
      range.selectNodeContents(second.querySelector('button')!)
      const selection = document.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      // A pending frame must not replace the pre-resize anchor before ResizeObserver runs.
      await act(() => { geometry.notifyScroll(); processHeight += 80; raf.flush(1); innerRO().trigger(); raf.flush(2) })
      await act(() => { cardHeight += 400; innerRO().trigger(); raf.flush(2) })
      assert.deepEqual(geometry.writes, [1061, 1330, 1345, 1645, 1180])
      assert.equal(selection.toString(), 'card')
      selection.removeAllRanges()
      await act(() => { geometry.wheelTo(1250); innerRO().trigger(); raf.flush(2) })
      assert.equal(geometry.top(), 1250)
      // Expanding a visible disclosure should leave the control in view.
      await act(() => { geometry.wheelTo(1090); raf.flush(2); processHeight += 300; innerRO().trigger() })
      assert.equal(geometry.top(), 1090)
    })
    timeline.resetMount()
    store.dispose()
  })

  test('resizing a detached conversation keeps the visible entry at the same viewport offset', async () => {
    const raf = installManualRaf()
    const scroll = await renderTimeline({ conv: makeConv(10), entries: [hEntry(1, 'question'), aEntry(2, 'answer')] },
      { scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 })
    const { scroller } = scroll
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

  test('展开记录轻触上滑后保持原位，内容增高可回到最新并继续跟随', async () => {
    await renderTimeline({ conv: makeConv(10, { status: 'working' }), entries: [hEntry(1, '执行')], live: {
      conversationId: 10, text: '', updatedAt: 1, tools: [{ callId: 'one', toolName: 'shell', input: { command: 'pnpm build' }, status: 'running' }],
    } })
    await actClick(timeline.host.querySelector('[data-process-toggle]'))
    const viewport = timeline.host.querySelector<HTMLElement>('.trace-process-limited')!
    const scroll = setupClampedScroll(viewport, { scrollHeight: 576, clientHeight: 276 })
    const observer = innerRO('.trace-process-limited')
    observer.trigger()
    assert.equal(scroll.top(), 300)
    const touch = (type: string, clientY: number) => viewport.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientY }] }))
    act(() => { touch('touchstart', 100); touch('touchmove', 106); scroll.setTopSilent(294); scroll.notifyScroll() })
    scroll.setHeight(608)
    observer.trigger()
    assert.equal(scroll.top(), 294)
    await actClick(timeline.host.querySelector('.trace-process-latest button'))
    assert.equal(scroll.top(), 332)
    scroll.setHeight(640)
    observer.trigger()
    assert.equal(scroll.top(), 364)
  })

  test('跟底、脱离、收缩 clamp、视口 resize 与回到底部按钮/SWR 静默替换', async () => {
    const raf = installManualRaf(), base = [hEntry(1, '问'), aEntry(2, '答')], workConv = makeConv(10, { status: 'working' })

    // idle 上滚后 RO 不置底；80px 死区内 wheel 即刻脱离；working 贴底跟随与 wheel/RO 竞态
    const mIdle = await renderTimeline({ conv: makeConv(10), entries: base }, { scrollTop: 1200 })
    mIdle.wheelTo(600); innerRO().trigger()
    assert.deepEqual([mIdle.writes.length, mIdle.top()], [0, 600])

    const mDead = await renderTimeline({ conv: workConv, entries: base }, { scrollTop: 1200 })
    mDead.notifyScroll(); mDead.wheelTo(1185)
    mDead.setHeight(2050); innerRO().trigger(); assert.deepEqual([mDead.writes.length, mDead.top()], [0, 1185])

    const mWork = await renderTimeline({ conv: workConv, entries: base }, { scrollTop: 1200 })
    mWork.notifyScroll(); mWork.setHeight(2100); innerRO().trigger(); assert.equal(mWork.top(), 1300)
    const roW = innerRO()
    mWork.wheelUp(); mWork.setTopSilent(960); mWork.setHeight(2500); roW.trigger(); assert.equal(mWork.top(), 960)
    mWork.notifyScroll(); assert.equal(mWork.top(), 960)
    act(() => { mWork.scroller.scrollTop = 1700 }); mWork.setHeight(2600); roW.trigger(); assert.equal(mWork.top(), 1800)

    const inspecting = await renderTimeline({ conv: workConv, entries: [hEntry(1, '问'), {
      id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'check' }, { type: 'text', text: '答' }] }],
    }] })
    exhaustInitial(raf)
    const process = timeline.host.querySelector<HTMLButtonElement>('[data-process-toggle="shell"]')!
    await actClick(process)
    await actClick(process)
    inspecting.wheelTo(800)
    await act(() => { inspecting.scroller.scrollTop = 1200 })
    inspecting.setHeight(2350); innerRO().trigger()
    assert.equal(inspecting.top(), 1550)

    // 无用户输入收缩 clamp 维持贴底 + 视口 resize 跟随 + wheel 脱离后保护
    const m1 = await renderTimeline({ conv: workConv, entries: base })
    exhaustInitial(raf); assert.deepEqual(m1.writes, [1200])
    m1.setHeight(1800); innerRO().trigger(); assert.equal(m1.top(), 1000)
    m1.setHeight(2100); innerRO().trigger(); assert.equal(m1.top(), 1300)
    await rerenderTimeline({ conv: workConv, entries: base, live: { conversationId: 10, text: '流式', tools: [], updatedAt: 5 } })
    m1.setHeight(2300); innerRO().trigger(); assert.equal(m1.top(), 1500)
    assert.ok(innerRO().targets.has(m1.scroller)); m1.setClientHeight(500); innerRO().trigger(); assert.equal(m1.top(), 1800)
    await rerenderTimeline({ conv: makeConv(10, { status: 'idle' }), entries: [...base, aEntry(3, '完')] })
    m1.setClientHeight(800); m1.setClientHeight(500); innerRO().trigger(); assert.equal(m1.top(), 1800)

    const m2 = await renderTimeline({ conv: workConv, entries: base })
    exhaustInitial(raf); m2.wheelTo(1150)
    m2.setHeight(1900); m2.setHeight(2400); innerRO().trigger(); assert.deepEqual([m2.writes.length, m2.top()], [1, 1100])
    await rerenderTimeline({ conv: makeConv(10, { status: 'idle' }), entries: [...base, aEntry(3, '完')] })
    m2.setHeight(2600); innerRO().trigger(); assert.deepEqual([m2.writes.length, m2.top()], [1, 1100])

    // 回到底部按钮（240px 阈值 + 活动点 + 平滑置底恢复吸附）
    const mBtn = await renderTimeline({ conv: makeConv(10), entries: base })
    const smoothCalls: Array<ScrollToOptions | undefined> = []
    ;(mBtn.scroller as unknown as { scrollTo: (o?: ScrollToOptions) => void }).scrollTo = (o) => { smoothCalls.push(o); if (typeof o?.top === 'number') mBtn.scroller.scrollTop = o.top }
    exhaustInitial(raf); assert.ok(timeline.host.querySelector('button[aria-label="Back to bottom"]') === null)
    await act(async () => mBtn.wheelTo(960))
    assert.ok(timeline.host.querySelector('button[aria-label="Back to bottom"]') === null)
    mBtn.setTopSilent(959); await act(async () => mBtn.notifyScroll())
    const btn = timeline.host.querySelector<HTMLButtonElement>('.timeline-scroll-bottom-btn[aria-label="Back to bottom"]')!
    assert.ok(btn.closest('.timeline-container') && !btn.closest('.timeline-scroll') && btn.querySelector('svg.lucide-arrow-down') && !btn.querySelector('.timeline-scroll-bottom-dot'))
    await rerenderTimeline({ conv: workConv, entries: [...base, aEntry(3, '流')] }); assert.ok(timeline.host.querySelector('.timeline-scroll-bottom-dot'))
    await rerenderTimeline({ conv: makeConv(10), entries: [...base, aEntry(3, '完')] }); assert.ok(timeline.host.querySelector('.timeline-scroll-bottom-dot'))
    await actClick(timeline.host.querySelector<HTMLButtonElement>('.timeline-scroll-bottom-btn')!)
    assert.deepEqual(smoothCalls, [{ top: 2000, behavior: 'smooth' }])
    assert.ok(mBtn.top() === 1200 && !timeline.host.querySelector('button[aria-label="Back to bottom"]'))
    await rerenderTimeline({ conv: workConv, entries: [...base, aEntry(3, '新')] }); mBtn.setHeight(2500); innerRO().trigger(); assert.equal(mBtn.top(), 1700)

    // SWR 静默替换
    const four = [hEntry(1, '问 1'), aEntry(2, '答 1'), hEntry(3, '问 2'), aEntry(4, '答 2')]
    const mA = await renderTimeline({ conv: makeConv(10), entries: four })
    exhaustInitial(raf); mA.setHeight(2400)
    await rerenderTimeline({ conv: makeConv(10), entries: [...four.map((x) => ({ ...x })), aEntry(5, '重连')] }); assert.equal(mA.top(), 1600)

    const mB = await renderTimeline({ conv: makeConv(11), entries: four })
    exhaustInitial(raf); mB.wheelTo(500)
    const row3 = timeline.host.querySelector<HTMLElement>('[data-entry-id="3"]')!
    mB.scroller.getBoundingClientRect = () => makeRect({ top: 0, height: 800, width: 400 })
    row3.getBoundingClientRect = () => makeRect({ top: mB.scroller.querySelector('[data-entry-id="6"]') ? 260 : 140, height: 60 })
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
    const geometry = await renderTimeline({ conv, entries })
    await act(async () => exhaustInitial(raf))
    assert.equal(geometry.top(), 1200)

    // A browser can clamp the scroll position during a shrink and deliver the scroll event after the next layout grows.
    await act(async () => {
      geometry.setHeight(2200)
      geometry.setTopSilent(900)
      geometry.notifyScroll()
      innerRO().trigger()
    })
    assert.equal(geometry.top(), 1400)

    await act(async () => {
      // A touch or scrollbar scroll can move up without a wheel or key event.
      geometry.setTopSilent(1000)
      geometry.notifyScroll()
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
    exhaustInitial(raf); p1.mock.wheelTo(400)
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
      await act(async () => { exhaustInitial(raf); p2.mock.wheelTo(700) })
      await actClick(p2.host.querySelector<HTMLButtonElement>('.timeline-load-older-btn')!)
      assert.ok(p2.host.querySelector('.timeline-scroll-bottom-btn') === null)
      await act(async () => p2.setEntries([...cur, incoming]))
      assert.equal(p2.host.querySelector('.timeline-scroll-bottom-btn--pill.has-unread')?.textContent, 'New updates')
      await act(async () => { pageH = 600; p2.mock.setHeight(2260); p2.resolveOlder() })
      await act(async () => raf.flush(2))
      assert.ok(p2.mock.top() === 1300 && /^2\b/.test(p2.host.querySelector('.timeline-scroll-bottom-btn--pill')?.textContent ?? ''))
    })

    const initA = [hEntry(1, '提问'), aEntry(2, '一段')]
    const mA = await renderTimeline({ conv: makeConv(13, { status: 'working' }), entries: initA })
    exhaustInitial(raf); mA.wheelTo(500)
    const turnA = timeline.host.querySelector<HTMLElement>('[data-turn-tail-id="2"]')!
    mA.scroller.getBoundingClientRect = () => makeRect({ top: 0, height: 800, width: 400 })
    let grown = false; turnA.getBoundingClientRect = () => makeRect({ top: 140, height: grown ? 360 : 140 })
    await withElementFromPoint(turnA, async () => {
      mA.setHeight(2400); grown = true
      await rerenderTimeline({ conv: makeConv(13, { status: 'working' }), entries: [...initA, aEntry(3, '二段')] })
      assert.ok(timeline.host.querySelector('[data-turn-tail-id="3"]') === turnA && mA.top() === 500)
    })

    const newInput = hEntry(12, '继续')
    const pSent = await mountLivePaginated(makeConv(15), cur, [...older, ...cur, newInput], undefined)
    const sentAnchor = pSent.host.querySelector<HTMLElement>('[data-entry-id="11"]')!
    pSent.scroller.getBoundingClientRect = () => makeRect({ top: 0, height: 800, width: 400 })
    sentAnchor.getBoundingClientRect = () => makeRect({ top: 520 - pSent.mock.top(), height: 220 })
    await withElementFromPoint(sentAnchor, async () => {
      await act(async () => {
        exhaustInitial(raf)
        pSent.mock.wheelTo(400)
      })
      await actClick(pSent.host.querySelector<HTMLButtonElement>('.timeline-load-older-btn')!)
      await act(async () => { pSent.mock.setHeight(1900); pSent.setEntries([...cur, newInput]) })
      assert.equal(pSent.mock.top(), 1100)
      await act(async () => { pSent.mock.setHeight(2500); pSent.resolveOlder() })
      await act(async () => raf.flush(2))
      assert.equal(pSent.mock.top(), 1700)
    })

    const p3 = await mountLivePaginated(makeConv(14, { lastEntryId: 21 }), tail, [aEntry(11, '早 A'), ...tail], 'even-older')
    exhaustInitial(raf); p3.mock.wheelTo(400)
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
