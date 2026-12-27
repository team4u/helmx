import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { act, createElement as e } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import { useConversationDetail } from '../src/lib/store-context.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { useTimelineView } from '../src/conversation/use-timeline-view.js'
import { useTimelineScroll } from '../src/conversation/use-timeline-scroll.js'
import { withEntryWindow } from '../src/conversation/entry-window-model.js'
import { actClick, makeRect, stubScrollIntoView } from './helpers/dom-harness.js'
import { withFetchJson, withFetchStub, jsonOk, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred, makeUserEntry, stubStoreActions } from './helpers/fixtures.js'
import { HostStoreProviders, withStoreRoot } from './helpers/host-store.js'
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
    scroller.getBoundingClientRect = () => makeRect({ top: 0, height: 800, width: 400 })
    return {
      host, scroller, mock: setupClampedScroll(scroller, { scrollHeight: 1600, clientHeight: 800, scrollTop: 0 }),
      resolveOlder: () => gate.resolve(),
      setEntries: (entries: ConversationEntry[]) => store.updateLive((s) => ({ ...s, conversationDetails: { ...s.conversationDetails, [conv.id]: { ...conv, entries, nextCursor: 'earlier-page' } } })),
    }
  }

  test('上一轮按阅读位置跳过插话和后台汇报，连续点击无需等待滚动完成', async () => {
    const calls = stubScrollIntoView()
    const entries = [hEntry(1, '设计'), aEntry(2, '建议'), hEntry(3, '执行'),
      { ...hEntry(5, '汇报'), data: { text: '汇报', origin: 'agent' } }, aEntry(6, '已完成'),
      hEntry(7, '清理'), hEntry(8, '补充'), aEntry(9, '结果')]
      .map(entry => ({ ...entry, readingTurnId: entry.id >= 7 ? 7 : entry.id >= 3 ? 3 : 1 }))
    await renderTimeline({ entries })
    const button = () => timeline.host.querySelector<HTMLButtonElement>('.timeline-previous-turn')!
    await actClick(button())
    await actClick(button())
    assert.deepEqual(calls.map(el => el.dataset.entryId), ['3', '1'])
  })

  test('上一轮跨过窗口外的自动汇报，直接取回问题与最终回答', async () => {
    const scrolls = stubScrollIntoView()
    const conv = makeConv(10)
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 10: {
      ...conv, entries: [hEntry(287434, '最新问题'), aEntry(287487, '最新结果')], nextCursor: 'older',
    } } })
    function Timeline() {
      const detail = useConversationDetail(conv.id)!
      return <ConversationTimeline conversation={conv} detailEntries={detail.entries} onRequestEdit={() => {}} />
    }
    const host = await mount(<HostStoreProviders value={store}><Timeline /></HostStoreProviders>)
    await withFetchJson({ 'GET /api/conversations/10': (call: RecordedFetchCall) => {
      const query = new URLSearchParams(call.search)
      if (query.get('view') === 'outline') return { ...conv, entries: [], outline: [
        { entryId: 285539, origin: 'human', question: '你派子代理实现', answerEntryId: 287388, answer: '已修复。' },
        { entryId: 287389, origin: 'agent', question: '汇报' },
        { entryId: 287434, origin: 'human', question: '最新问题' },
      ] }
      return { ...conv, entries: [hEntry(285539, '你派子代理实现'), aEntry(287388, '已修复。最终结果。')], newerCursor: 'forward' }
    } }, async ({ calls }) => {
      await actClick(host.querySelector<HTMLButtonElement>('.timeline-previous-turn')!)
      assert.deepEqual(calls.map(call => {
        const query = new URLSearchParams(call.search)
        return [query.get('view'), query.get('aroundEntryId')]
      }), [['outline', '287434'], ['dialogue', '285539']])
      assert.deepEqual(scrolls.map(el => el.dataset.entryId), ['285539'])
      assert.ok(host.textContent?.includes('已修复。最终结果。'))
    })
  })

  test('回到最新时取消向上预取，迟到的旧页不改变窗口', async () => {
    const raf = installManualRaf()
    const conv = makeConv(10)
    const entries = [hEntry(10, '当前的问题'), aEntry(11, '最新回复')]
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 10: { ...conv, entries, nextCursor: 'earlier' } } })
    const host = await mount(<HostStoreProviders value={store}>
      <ConversationTimeline conversation={conv} detailEntries={entries} readingActive onRequestEdit={() => {}} />
    </HostStoreProviders>)
    const geometry = setupClampedScroll(host.querySelector<HTMLElement>('.timeline-scroll')!)
    exhaustInitial(raf)
    const page = deferred<Response>()
    await withFetchStub(() => page.promise, async () => {
      geometry.wheelTo(100)
      assert.ok(store.requests.inFlight('history:10'))
      await actClick(host.querySelector('.timeline-scroll-bottom-btn'))
      await act(async () => page.resolve(jsonOk({ ...conv, entries: [hEntry(1, 'old')] })))
      assert.ok(store.getConversationDetail(10)?.entries === entries)
    })
  })

  test('从深链跳回首问后，较早历史只有自动汇报时隐藏上一轮', async () => {
    stubScrollIntoView()
    const conv = makeConv(10)
    const entries = [hEntry(10, 'first'), aEntry(11, 'first result'), hEntry(20, 'last')]
    const store = makeTestStore({ conversations: [conv], highlightedEntry: { conversationId: 10, entryId: 20 },
      conversationDetails: { 10: { ...conv, entries, nextCursor: 'earlier' } } })
    const host = await mount(<HostStoreProviders value={store}>
      <ConversationTimeline conversation={conv} detailEntries={entries} readingActive onRequestEdit={() => {}} />
    </HostStoreProviders>)
    const prev = () => host.querySelector('.timeline-previous-turn')
    await actClick(prev())
    assert.ok(!store.getNavSlice().highlightedEntry)
    await withFetchJson({ 'GET /api/conversations/10': { ...conv, entries: [], outline: [{ entryId: 1, origin: 'agent' }] } }, async () => {
      await actClick(prev())
      assert.ok(!prev())
    })
  })

  test('上翻靠近顶部时预取一页，重复滚动不会再发起请求', async () => {
    const raf = installManualRaf()
    const conv = makeConv(10)
    const entries = [hEntry(11, '最近一问')]
    const gate = deferred<void>()
    let reads = 0
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 10: { ...conv, entries, nextCursor: 'older' } },
      actionOverrides: { loadEarlierEntries: async () => { reads++; await gate.promise } } })
    const host = await mount(<HostStoreProviders value={store}>
      <ConversationTimeline conversation={conv} detailEntries={entries} readingActive onRequestEdit={() => {}} />
    </HostStoreProviders>)
    const geometry = setupClampedScroll(host.querySelector<HTMLElement>('.timeline-scroll')!)
    exhaustInitial(raf)
    geometry.wheelTo(720)
    assert.equal(reads, 0)
    geometry.wheelTo(120)
    geometry.wheelTo(80)
    assert.equal(reads, 1)
    await act(async () => gate.resolve())
  })

  test.each([true, false])('恢复请求返回时只允许仍在等待的视图回到最新（用户中断 %s）', async interrupted => {
    const raf = installManualRaf()
    const conv = makeConv(10)
    const entries = [hEntry(11, '最近一问')]
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 10: { ...conv, entries } } })
    store.uiState.set({ owner: 'host', key: 'reading-position', scopeKey: 'conv:10' }, { entryId: 2, offset: -16, savedAtEntryId: 10 })
    const gate = deferred<'missing'>()
    let signal: AbortSignal | undefined
    stubStoreActions(store, { loadConversationAroundEntry: async (_id, _entryId, options) => {
      signal = options?.signal
      return gate.promise
    } })
    const host = await mount(<HostStoreProviders value={store}>
      <ConversationTimeline conversation={conv} detailEntries={entries} readingActive onRequestEdit={() => {}} />
    </HostStoreProviders>)
    const el = host.querySelector<HTMLElement>('.timeline-scroll')!
    const geometry = setupClampedScroll(el, { scrollTop: 300 })
    assert.ok(signal && el.hasAttribute('data-restoring-position'))
    if (interrupted) geometry.wheelTo(125)
    assert.equal(signal.aborted, interrupted)
    await act(async () => gate.resolve('missing'))
    raf.flush(5)
    assert.ok(!el.hasAttribute('data-restoring-position'))
    assert.equal(geometry.top(), interrupted ? 125 : 1200)
    assert.equal(el.hasAttribute('data-following-bottom'), !interrupted)
  })

  test('共享条目的插话分片只定位并高亮最终回答', async () => {
    const calls = stubScrollIntoView()
    const conv = makeConv(10)
    const entries = [hEntry(1, '问题'), hEntry(2, '插话'), aEntry(3, '最后一段')]
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 10: { ...conv, entries } },
      highlightedEntry: { conversationId: 10, entryId: 3 } })
    const chunk = (key: string, isFinalChunk: boolean) => ({ kind: 'assistant' as const, key, turnKey: 'turn:a', entryIds: [3], live: false, isFinalChunk,
      segments: [{ kind: 'text' as const, key: 'text:0', response: { state: 'settled' as const }, text: isFinalChunk ? '最后一段' : '前段' }] })
    const host = await mount(<HostStoreProviders value={store}>
      <ConversationTimeline conversation={conv} detailEntries={entries} onRequestEdit={() => {}} timelineItems={[chunk('turn:a', false),
        { kind: 'human', key: 'steer', entryId: 2, origin: 'human', text: '插话', fallback: false }, chunk('turn:b', true)]} />
    </HostStoreProviders>)
    assert.equal(calls.at(-1)?.dataset.entryId, 'turn:b')
    assert.deepEqual([...host.querySelectorAll<HTMLElement>('.entry-highlighted')].map(row => row.dataset.entryId), ['turn:b'])
  })

  test('用户打断未加载的大纲跳转，后续同目标的新请求仍可定位', async () => {
    const raf = installManualRaf()
    const calls = stubScrollIntoView()
    const entries = [hEntry(1, '问题')]
    const request = { entryId: '2', headingIndex: 0, tick: 1 }
    const scroll = await renderTimeline({ entries, outlineScrollRequest: request })
    scroll.wheelTo(400)
    const loaded = [...entries, aEntry(2, '# 目标')]
    await rerenderTimeline({ entries: loaded, outlineScrollRequest: request })
    raf.flush(8)
    assert.equal(calls.length, 0)
    assert.equal(scroll.top(), 400)
    await rerenderTimeline({ entries: loaded, outlineScrollRequest: { ...request, tick: 2 } })
    assert.deepEqual(calls.map(node => node.textContent), ['目标'])
  })

  test('定位继承上下文只展开一次，手动折回保留边界位置', async () => {
    const raf = installManualRaf()
    const calls = stubScrollIntoView()
    const conv = makeConv(10, { ownedBy: 'helmx', forkedFrom: { conversationId: 1, entryId: 2 } })
    const entries = [hEntry(1, '之前'), aEntry(2, '# 继承'), hEntry(3, '当前')]
    const scroll = await renderTimeline({ conv, entries, outlineScrollRequest: { entryId: '2', headingIndex: 0, tick: 1 } })
    assert.ok(calls.length === 1 && calls[0]!.textContent === '继承')
    scroll.wheelTo(420)
    const boundary = timeline.host.querySelector<HTMLElement>('.fork-context-boundary')!
    boundary.getBoundingClientRect = () => makeRect({ top: (boundary.dataset.forkContextState === 'expanded' ? 500 : 200) - scroll.top() })
    await actClick(boundary.querySelector('button.helmx-timeline-row-body'))
    raf.flush(6)
    assert.equal(boundary.dataset.forkContextState, 'collapsed')
    assert.equal(scroll.top(), 120)
    assert.equal(calls.length, 1)
  })

  test('切换会话后旧分页返回不清除当前会话的加载状态', async () => {
    const first = makeConv(10), second = makeConv(11)
    const entries = [hEntry(1, '问题')]
    const detail = (conv: ConversationSummary) => ({ ...conv, entries, nextCursor: 'older' })
    const store = makeTestStore({ conversations: [first, second], conversationDetails: { 10: detail(first), 11: detail(second) } })
    const old = deferred<void>(), current = deferred<void>()
    stubStoreActions(store, { loadEarlierEntries: id => id === 10 ? old.promise : current.promise })
    const reader = (conv: ConversationSummary) => <ConversationTimeline conversation={conv} detailEntries={entries} onRequestEdit={() => {}} />
    await withStoreRoot(store, reader(first), async ({ host, rerender }) => {
      const button = () => host.querySelector<HTMLButtonElement>('.timeline-load-older-btn')!
      const idleLabel = button().textContent
      await actClick(button())
      assert.notEqual(button().textContent, idleLabel)
      await rerender(reader(second))
      assert.equal(button().textContent, idleLabel)
      await actClick(button())
      await act(async () => old.resolve())
      assert.notEqual(button().textContent, idleLabel)
      await act(async () => current.resolve())
      assert.equal(button().textContent, idleLabel)
    })
  })

  test('补读到最新页不把已加载的历史计作新消息，继续阅读后才重新跟随', async () => {
    const raf = installManualRaf()
    const conv = makeConv(10)
    const entries = [hEntry(1, '历史'), aEntry(2, '答')]
    const detail = withEntryWindow({ ...conv, entries }, { anchors: [], bytes: 10, newerTrimmed: true, overflow: false })
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 10: detail } })
    stubStoreActions(store, { loadNewerEntries: async () => {
      store.updateLive(s => ({ ...s, conversationDetails: { 10: { ...conv, entries: [...entries, hEntry(3, '新一页')] } } }))
    } })
    function Reader() {
      const current = useConversationDetail(10)!
      return <ConversationTimeline conversation={conv} detailEntries={current.entries} readingActive onRequestEdit={() => {}} />
    }
    const host = await mount(<HostStoreProviders value={store}><Reader /></HostStoreProviders>)
    const scroll = setupClampedScroll(host.querySelector<HTMLElement>('.timeline-scroll')!)
    exhaustInitial(raf)
    scroll.wheelTo(480)
    await actClick(host.querySelector('[data-timeline-newer-gap] button'))
    assert.ok(!host.querySelector('[data-timeline-newer-gap]') && !host.querySelector('.has-unread'))
    assert.equal(scroll.top(), 480)
    act(() => { scroll.scroller.scrollTop = 1200 })
    scroll.setHeight(2400)
    innerRO().trigger()
    assert.equal(scroll.top(), 1600)
  })

  test('当前读者收到插话时保留位置，自己发送时恢复跟随', async () => {
    const raf = installManualRaf()
    const conv = makeConv(10, { status: 'working' })
    const entries = [hEntry(1, '问'), aEntry(2, '答')]
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 10: { ...conv, entries } } })
    const reader = (detailEntries: ConversationEntry[], sendingPending = false) =>
      <ConversationTimeline conversation={conv} detailEntries={detailEntries} sendingPending={sendingPending} readingActive onRequestEdit={() => {}} />
    await withStoreRoot(store, reader(entries), async ({ host, rerender }) => {
      const geometry = setupClampedScroll(host.querySelector<HTMLElement>('.timeline-scroll')!)
      exhaustInitial(raf)
      geometry.wheelTo(400)
      const withInput = [...entries, hEntry(3, '插话')]
      await rerender(reader(withInput))
      assert.equal(geometry.top(), 400)
      assert.ok(host.querySelector('.timeline-scroll-bottom-btn.has-unread'))
      await rerender(reader(withInput, true))
      assert.equal(geometry.top(), 1200)
      assert.ok(!host.querySelector('.timeline-scroll-bottom-btn'))
    })
  })

  test.each(['wheel', 'pointer', 'none'])('等待更早一页期间继续向上读，前插后收到 %s 仍补偿当前行', async input => {
    const raf = installManualRaf()
    const current = [hEntry(10, '问题'), aEntry(11, '回答')]
    const page = await mountLivePaginated(makeConv(10), current, [hEntry(9, '早先'), ...current], undefined)
    exhaustInitial(raf)
    page.mock.wheelTo(400)
    const row = page.host.querySelector<HTMLElement>('[data-entry-id="10"]')!
    row.getBoundingClientRect = () => makeRect({ top: 240 - page.mock.top() + (page.host.querySelector('[data-entry-id="9"]') ? 150 : 0), height: 200 })
    await withElementFromPoint(row, async () => {
      await actClick(page.host.querySelector('.timeline-load-older-btn'))
      page.mock.wheelTo(220)
      await act(async () => page.resolveOlder())
      if (input === 'wheel') page.mock.wheelUp()
      if (input === 'pointer') act(() => { page.scroller.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse' })) })
      raf.flush(3)
      assert.equal(page.mock.top(), 370)
    })
  })

  test.each([undefined, 'turn:human:id:steer'])('a newly mounted timeline restores the selected fragment of a saved entry (%s)', async chunk => {
    const raf = installManualRaf()
    const conv = makeConv(10)
    const entries = [hEntry(1, 'earlier'), aEntry(2, 'resume here')]
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 10: { ...conv, entries } } })
    store.uiState.set({ owner: 'host', key: 'reading-position', scopeKey: 'conv:10' }, { entryId: 2, offset: -16, savedAtEntryId: 2, chunk })
    let scroller: HTMLElement | null = null
    function CachedTimeline() {
      const view = useTimelineView([], conv, { tailTrimmed: true })
      const scroll = useTimelineScroll({ conversation: conv, detailEntries: entries, view, detailsReady: true, readingActive: true })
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
    const conversation = makeConv(10)
    const entries = [aEntry(2, 'answer'), aEntry(3, 'card')]
    const store = makeTestStore({ conversations: [conversation], conversationDetails: { 10: { ...conversation, entries } } })
    let processHeight = 640, cardHeight = 600, width = 600
    let geometry: ReturnType<typeof setupClampedScroll>
    function ReadingTimeline() {
      const view = useTimelineView([], conversation, { tailTrimmed: false })
      const scroll = useTimelineScroll({ conversation, detailEntries: entries, view, detailsReady: true, readingActive: true })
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

  test('滚动事件到来前的等高流式更新不能吞掉回到底部的位移', async () => {
    const raf = installManualRaf()
    const conv = makeConv(10, { status: 'working' })
    const entries = [hEntry(1, '问'), aEntry(2, '答')]
    const geometry = await renderTimeline({ conv, entries })
    exhaustInitial(raf)
    geometry.wheelTo(600)
    geometry.setTopSilent(1200)
    await rerenderTimeline({ conv, entries, live: { conversationId: 10, text: '新的帧', tools: [], updatedAt: 5 } })
    geometry.notifyScroll()
    geometry.setHeight(2400)
    innerRO().trigger()
    assert.equal(geometry.top(), 1600)
    assert.ok(geometry.scroller.hasAttribute('data-following-bottom'))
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

  test.each([
    { id: 12, prepend: [hEntry(10, '发起'), aEntry(11, '早步骤')], cursor: undefined, remount: true, top: 180, height: 380, expected: 640 },
    { id: 14, prepend: [aEntry(11, '早 A')], cursor: 'even-older', remount: false, top: 120, height: 400, expected: 600 },
  ])('分页头部插入保 bottom（重挂载 $remount）', async ({ id, prepend, cursor, remount, top, height, expected }) => {
    const raf = installManualRaf()
    const tail = [aEntry(20, '尾段开始'), aEntry(21, '尾段结论')]
    const page = await mountLivePaginated(makeConv(id, { lastEntryId: 21 }), tail, [...prepend, ...tail], cursor)
    exhaustInitial(raf)
    page.mock.wheelTo(400)
    const turn = () => page.host.querySelector<HTMLElement>('[data-turn-tail-id="21"]')!
    const before = turn()
    before.getBoundingClientRect = () => makeRect({ top: 120, height: 200 })
    await withElementFromPoint(before, async () => {
      await actClick(page.host.querySelector('.timeline-load-older-btn'))
      page.mock.setHeight(2400)
      await act(async () => { page.resolveOlder(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
      const after = turn()
      assert.ok(after && (before !== after) === remount && after.dataset.entryId === '11')
      after.getBoundingClientRect = () => makeRect({ top, height })
      await act(async () => raf.flush(2))
      assert.equal(page.mock.top(), expected)
    })
  })

  test('分页在途合批未读计数、SSE 尾部生长保 top 与新输入跟底', async () => {
    const raf = installManualRaf()
    const cur = [hEntry(10, '读问'), aEntry(11, '读答')], older = [hEntry(8, '历问'), aEntry(9, '历答')]
    const incoming = makeUserEntry('定时', { id: 12, data: { id: 'trigger-12', text: '定时', origin: 'trigger' } })
    const p2 = await mountLivePaginated(makeConv(99), cur, [...older, ...cur, incoming, aEntry(13, '新答')], undefined)
    const anchor = p2.host.querySelector<HTMLElement>('[data-entry-id="11"]')!
    anchor.getBoundingClientRect = () => {
      const pageHeight = p2.host.querySelector('[data-entry-id="8"]') ? 600 : 0
      return makeRect({ top: 730 + pageHeight - p2.mock.top(), height: 220 })
    }
    await withElementFromPoint(anchor, async () => {
      await act(async () => { exhaustInitial(raf); p2.mock.wheelTo(700) })
      await actClick(p2.host.querySelector<HTMLButtonElement>('.timeline-load-older-btn')!)
      assert.ok(p2.host.querySelector('.timeline-scroll-bottom-btn') === null)
      await act(async () => p2.setEntries([...cur, incoming]))
      assert.equal(p2.host.querySelector('.timeline-scroll-bottom-btn--pill.has-unread')?.textContent, 'New updates')
      await act(async () => { p2.mock.setHeight(2260); p2.resolveOlder() })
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

  })
})
