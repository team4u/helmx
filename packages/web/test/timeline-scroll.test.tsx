import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { useConversationDetail } from '../src/lib/store-context.js'
import { ConversationTimeline } from '../src/conversation/ConversationTimeline.js'
import { actClick, mountDomRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  targets = new Set<Element>()
  disconnected = false
  constructor(public callback: (entries: ResizeObserverEntry[]) => void) {
    FakeResizeObserver.instances.push(this)
  }
  observe(target: Element): void {
    this.targets.add(target)
  }
  unobserve(target: Element): void {
    this.targets.delete(target)
  }
  disconnect(): void {
    this.disconnected = true
    this.targets.clear()
  }
  trigger(): void {
    this.callback([])
  }
}

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: '滚动测试会话', cwd: '/tmp', model: 'faux/model', completionSeq: 2, ...overrides })
const humanEntry = (id: string, text: string): ConversationEntry => ({
  id,
  kind: 'helmx.input',
  data: { id: `in-${id}`, text, origin: 'human' },
  createdAt: 1000,
})
const assistantEntry = (id: string, text: string): ConversationEntry => ({
  id,
  kind: 'pi.assistant',
  model: [{ role: 'assistant', content: [{ type: 'text', text }] }],
})
const wheelUpEvent = (): Event => {
  const ev = new Event('wheel', { bubbles: true, cancelable: false })
  Object.defineProperty(ev, 'deltaY', { value: -120 })
  return ev
}

interface ClampedScrollMock {
  writes: number[]
  top(): number
  height(): number
  setTopSilent(v: number): void
  setHeight(v: number): void
  setClientHeight(v: number): void
}

function setupClampedScroll(
  el: HTMLElement,
  initial: { scrollHeight: number; clientHeight: number; scrollTop: number },
): ClampedScrollMock {
  const writes: number[] = []
  let { scrollHeight, clientHeight, scrollTop } = initial
  const maxTop = (): number => Math.max(0, scrollHeight - clientHeight)
  const clampOnResize = (): void => {
    const clamped = Math.min(scrollTop, maxTop())
    if (clamped !== scrollTop) {
      scrollTop = clamped
      el.dispatchEvent(new Event('scroll'))
    }
  }
  Object.defineProperties(el, {
    scrollHeight: {
      configurable: true,
      get: () => scrollHeight,
      set: (v: number) => {
        scrollHeight = v
        clampOnResize()
      },
    },
    clientHeight: {
      configurable: true,
      get: () => clientHeight,
      set: (v: number) => {
        clientHeight = v
        clampOnResize()
      },
    },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => {
        const next = Math.max(0, Math.min(v, maxTop()))
        if (next === scrollTop) return
        scrollTop = next
        writes.push(next)
        el.dispatchEvent(new Event('scroll'))
      },
    },
  })
  return {
    writes,
    top: () => scrollTop,
    height: () => scrollHeight,
    setTopSilent: (v: number) => {
      scrollTop = Math.max(0, Math.min(v, maxTop()))
    },
    setHeight: (v: number) => Reflect.set(el, 'scrollHeight', v),
    setClientHeight: (v: number) => Reflect.set(el, 'clientHeight', v),
  }
}

describe('timeline-scroll', () => {
  let mounted: MountedDomRoot | undefined
  let manualRaf: { flush(cycles: number): void; restore(): void } | undefined
  let savedResizeObserver: unknown

  beforeEach(() => {
    savedResizeObserver = globalThis.ResizeObserver
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver
    FakeResizeObserver.instances = []
  })

  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
    document.body.innerHTML = ''
    manualRaf?.restore()
    manualRaf = undefined
    FakeResizeObserver.instances = []
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = savedResizeObserver
  })

  function installManualRaf(): { flush(cycles: number): void; restore(): void } {
    const origRaf = globalThis.requestAnimationFrame
    const origCancel = globalThis.cancelAnimationFrame
    const queue = new Map<number, FrameRequestCallback>()
    let nextId = 1
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      const id = nextId++
      queue.set(id, cb)
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number): void => {
      queue.delete(id)
    }) as typeof cancelAnimationFrame
    manualRaf = {
      flush(cycles: number): void {
        for (let i = 0; i < cycles; i += 1) {
          if (queue.size === 0) return
          const cbs = [...queue.values()]
          queue.clear()
          for (const cb of cbs) cb(performance.now())
        }
      },
      restore(): void {
        globalThis.requestAnimationFrame = origRaf
        globalThis.cancelAnimationFrame = origCancel
        queue.clear()
      },
    }
    return manualRaf
  }

  const buildEl = (conv: ConversationSummary, entries: ConversationEntry[], live?: ConversationLive) => {
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { [conv.id]: { ...conv, entries } },
    })
    return e(
      HostStoreProviders,
      { value: store },
      e(
        ConversationTimeline,
        {
          conversation: conv,
          detailEntries: entries,
          onRequestEdit: () => {},
          ...(live !== undefined ? { live } : {}),
        },
      ),
    )
  }

  async function renderTimeline(conv: ConversationSummary, entries: ConversationEntry[]): Promise<HTMLElement> {
    mounted?.unmount()
    mounted = await mountDomRoot(buildEl(conv, entries))
    return mounted.host.querySelector<HTMLElement>('.timeline-scroll')!
  }

  const rerenderTimeline =
    (opts: { conv?: ConversationSummary; entries?: ConversationEntry[]; live?: ConversationLive } = {}) =>
    mounted!.rerender(buildEl(
      opts.conv ?? makeConv(10, { status: 'working' }),
      opts.entries ?? [humanEntry('1', '问'), assistantEntry('2', '答')],
      opts.live,
    ))

  const innerResizeObserver = (): FakeResizeObserver => {
    const ro = FakeResizeObserver.instances.find(
      (inst) => !inst.disconnected && [...inst.targets].some((t) => t.classList.contains('timeline-inner')),
    )!
    assert.ok(ro !== undefined)
    return ro
  }

  const exhaustInitialWindow = (raf: { flush(cycles: number): void }): void => {
    raf.flush(4)
    raf.flush(60)
  }

  test('已结算静止会话（idle）：用户上滚后 ResizeObserver 触发时绝不强行将 scrollTop 置底', async () => {
    const scroller = await renderTimeline(makeConv(10), [humanEntry('1', '问'), assistantEntry('2', '答')])
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 1200 })

    scroller.dispatchEvent(wheelUpEvent())
    mock.setTopSilent(600)
    scroller.dispatchEvent(new Event('scroll'))
    innerResizeObserver().trigger()
    assert.equal(mock.writes.length, 0)
    assert.equal(mock.top(), 600)
  })

  test('主动上滚微小位移（即使在离底 80px 死区内）：物理输入即刻脱离贴底，不被下一次 Resize 弹回到底端', async () => {
    const scroller = await renderTimeline(
      makeConv(10, { status: 'working' }),
      [humanEntry('1', '问'), assistantEntry('2', '答')],
    )
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 1200 })

    scroller.dispatchEvent(new Event('scroll'))
    scroller.dispatchEvent(wheelUpEvent())
    mock.setTopSilent(1185)
    scroller.dispatchEvent(new Event('scroll'))

    mock.setHeight(2050)
    innerResizeObserver().trigger()
    assert.equal(mock.writes.length, 0)
    assert.equal(mock.top(), 1185)
  })

  test('活跃生成态（working）在底端贴底时：随高度变动自动跟随到底端（浏览器一致截断）', async () => {
    const scroller = await renderTimeline(
      makeConv(10, { status: 'working' }),
      [humanEntry('1', '问'), assistantEntry('2', '答')],
    )
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 1200 })
    scroller.dispatchEvent(new Event('scroll'))
    mock.setHeight(2100)
    innerResizeObserver().trigger()
    assert.equal(mock.top(), 1300)
  })

  test('working 竞态回归：wheel 上滚后 RO 先于 scroll 事件到达时不得把位置贴回底部', async () => {
    const scroller = await renderTimeline(
      makeConv(10, { status: 'working' }),
      [humanEntry('1', '问'), assistantEntry('2', '答')],
    )
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 1200 })
    const ro = innerResizeObserver()

    scroller.dispatchEvent(wheelUpEvent())
    mock.setTopSilent(960)
    mock.setHeight(2500)
    ro.trigger()
    assert.equal(mock.writes.length, 0)
    assert.equal(mock.top(), 960)

    scroller.dispatchEvent(new Event('scroll'))
    assert.equal(mock.top(), 960)

    scroller.scrollTop = 1700
    assert.equal(mock.top(), 1700)
    mock.setHeight(2600)
    ro.trigger()
    assert.equal(mock.top(), 1800)
  })

  test('初始窗口结束后：无用户输入的内容收缩被 clamp 到新底部不释放贴底，回涨后 working 继续跟底', async () => {
    const raf = installManualRaf()
    const conv = makeConv(10, { status: 'working' })
    const scroller = await renderTimeline(conv, [humanEntry('1', '问'), assistantEntry('2', '答')])
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    exhaustInitialWindow(raf)
    assert.deepEqual(mock.writes, [1200])

    mock.setHeight(1800)
    assert.equal(mock.top(), 1000)
    innerResizeObserver().trigger()
    assert.equal(mock.top(), 1000)

    mock.setHeight(2100)
    innerResizeObserver().trigger()
    assert.equal(mock.top(), 1300)

    await rerenderTimeline({
      conv,
      entries: [humanEntry('1', '问'), assistantEntry('2', '答')],
      live: { conversationId: 10, text: '流式回答第一段', tools: [], updatedAt: 5 },
    })
    mock.setHeight(2300)
    innerResizeObserver().trigger()
    assert.equal(mock.top(), 1500)
  })

  test('用户 wheel 上滚脱离后：布局收缩 clamp 到新底部不得自动恢复贴底，随后增长不跟随；idle 保护持续', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline(
      makeConv(10, { status: 'working' }),
      [humanEntry('1', '问'), assistantEntry('2', '答')],
    )
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    exhaustInitialWindow(raf)
    assert.deepEqual(mock.writes, [1200])

    scroller.dispatchEvent(wheelUpEvent())
    mock.setTopSilent(1150)
    scroller.dispatchEvent(new Event('scroll'))
    assert.equal(mock.writes.length, 1)

    mock.setHeight(1900)
    assert.equal(mock.top(), 1100)
    mock.setHeight(2400)
    innerResizeObserver().trigger()
    assert.equal(mock.writes.length, 1)
    assert.equal(mock.top(), 1100)

    await rerenderTimeline({
      conv: makeConv(10, { status: 'idle' }),
      entries: [humanEntry('1', '问'), assistantEntry('2', '答'), assistantEntry('3', '完整回答')],
    })
    mock.setHeight(2600)
    innerResizeObserver().trigger()
    assert.equal(mock.writes.length, 1)
    assert.equal(mock.top(), 1100)
  })

  test('跟底 RO 观察滚动容器自身：working 贴底时视口缩小维持贴底，idle/用户脱离时同样 resize 不吸回', async () => {
    const raf = installManualRaf()
    const conv = makeConv(10, { status: 'working' })
    const scroller = await renderTimeline(conv, [humanEntry('1', '问'), assistantEntry('2', '答')])
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    exhaustInitialWindow(raf)
    assert.deepEqual(mock.writes, [1200])

    const ro = innerResizeObserver()
    assert.ok(ro.targets.has(scroller))
    mock.setClientHeight(500)
    ro.trigger()
    assert.equal(mock.top(), 1500)

    await rerenderTimeline({
      conv: makeConv(10, { status: 'idle' }),
      entries: [humanEntry('1', '问'), assistantEntry('2', '答'), assistantEntry('3', '完整回答')],
    })
    mock.setClientHeight(800)
    assert.equal(mock.top(), 1200)
    mock.setClientHeight(500)
    innerResizeObserver().trigger()
    assert.equal(mock.top(), 1200)

    await rerenderTimeline({ conv, entries: [humanEntry('1', '问'), assistantEntry('2', '答')] })
    scroller.dispatchEvent(wheelUpEvent())
    mock.setTopSilent(1400)
    scroller.dispatchEvent(new Event('scroll'))
    mock.setClientHeight(800)
    assert.equal(mock.top(), 1200)
    mock.setClientHeight(500)
    innerResizeObserver().trigger()
    assert.equal(mock.top(), 1200)
  })

  test('回到底部按钮：距底 <=240px 隐藏、>240px 浮现，带生成/未读活动点，点击平滑置底并恢复跟底吸附', async () => {
    const raf = installManualRaf()
    const baseEntries = [humanEntry('1', '问'), assistantEntry('2', '答')]
    const scroller = await renderTimeline(makeConv(10, { status: 'idle' }), baseEntries)
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    const smoothCalls: Array<ScrollToOptions | undefined> = []
    ;(scroller as unknown as { scrollTo: (opts?: ScrollToOptions) => void }).scrollTo = (opts) => {
      smoothCalls.push(opts)
      if (typeof opts?.top === 'number') scroller.scrollTop = opts.top
    }

    exhaustInitialWindow(raf)
    assert.ok(mounted!.host.querySelector('button[aria-label="Back to bottom"]') === null)

    scroller.dispatchEvent(wheelUpEvent())
    mock.setTopSilent(960)
    await act(async () => scroller.dispatchEvent(new Event('scroll')))
    assert.ok(mounted!.host.querySelector('button[aria-label="Back to bottom"]') === null)

    mock.setTopSilent(959)
    await act(async () => scroller.dispatchEvent(new Event('scroll')))
    const btn = mounted!.host.querySelector<HTMLButtonElement>(
      '.timeline-scroll-bottom-btn[aria-label="Back to bottom"]'
    )!
    assert.ok(btn !== null && btn.closest('.timeline-container') !== null && btn.closest('.timeline-scroll') === null)
    assert.ok(btn.querySelector('svg.lucide-arrow-down') !== null)
    assert.ok(btn.querySelector('.timeline-scroll-bottom-dot') === null)

    await rerenderTimeline({
      conv: makeConv(10, { status: 'working' }),
      entries: [...baseEntries, assistantEntry('3', '流式追加一段')],
    })
    assert.ok(mounted!.host.querySelector('.timeline-scroll-bottom-btn .timeline-scroll-bottom-dot') !== null)
    await rerenderTimeline({
      conv: makeConv(10, { status: 'idle' }),
      entries: [...baseEntries, assistantEntry('3', '完整追加回答')],
    })
    assert.ok(mounted!.host.querySelector('.timeline-scroll-bottom-btn .timeline-scroll-bottom-dot') !== null)

    await actClick(mounted!.host.querySelector<HTMLButtonElement>('.timeline-scroll-bottom-btn')!)
    assert.equal(smoothCalls.length, 1)
    assert.equal(smoothCalls[0]?.behavior, 'smooth')
    assert.equal(smoothCalls[0]?.top, 2000)
    assert.equal(mock.top(), 1200)
    assert.ok(mounted!.host.querySelector('button[aria-label="Back to bottom"]') === null)

    await rerenderTimeline({
      conv: makeConv(10, { status: 'working' }),
      entries: [...baseEntries, assistantEntry('3', '新一轮流式生成')],
    })
    mock.setHeight(2500)
    innerResizeObserver().trigger()
    assert.equal(mock.top(), 1700)
  })

  test('SWR 静默替换：贴底用户保持贴底，已上滑用户维持 scrollAnchor 不跳回底部且后台 trigger/agent 不抢滚动', async () => {
    const raf = installManualRaf()
    const baseEntries: ConversationEntry[] = [
      humanEntry('1', '问 1'),
      assistantEntry('2', '答 1'),
      humanEntry('3', '问 2'),
      assistantEntry('4', '答 2'),
    ]

    const scrollerA = await renderTimeline(makeConv(10, { status: 'idle' }), baseEntries)
    const mockA = setupClampedScroll(scrollerA, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    exhaustInitialWindow(raf)
    assert.equal(mockA.top(), 1200)
    mockA.setHeight(2400)
    await rerenderTimeline({
      conv: makeConv(10, { status: 'idle' }),
      entries: [...baseEntries.map((x) => ({ ...x })), assistantEntry('5', '重连补回的新回答')],
    })
    assert.equal(mockA.top(), 1600)

    const scrollerB = await renderTimeline(makeConv(11, { status: 'idle' }), baseEntries)
    const mockB = setupClampedScroll(scrollerB, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    exhaustInitialWindow(raf)
    assert.equal(mockB.top(), 1200)
    scrollerB.dispatchEvent(wheelUpEvent())
    mockB.setTopSilent(500)
    scrollerB.dispatchEvent(new Event('scroll'))

    const row3 = mounted!.host.querySelector<HTMLElement>('[data-entry-id="3"]')!
    scrollerB.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 0, width: 400, height: 800 } as DOMRect)
    row3.getBoundingClientRect = () => {
      const top = scrollerB.querySelector('[data-entry-id="6"]') !== null ? 260 : 140
      return { top, bottom: top + 60 } as DOMRect
    }
    const origFromPoint = document.elementFromPoint
    document.elementFromPoint = () => row3
    try {
      mockB.setHeight(2300)
      const triggerEntry: ConversationEntry = {
        id: '6',
        kind: 'helmx.input',
        data: { id: 'in-trig-6', text: '后台触发任务', origin: 'trigger' },
        createdAt: 2000,
      }
      await rerenderTimeline({
        conv: makeConv(11, { status: 'idle' }),
        entries: [...baseEntries.map((x) => ({ ...x })), triggerEntry],
      })
      assert.equal(mockB.top(), 620)
    } finally {
      document.elementFromPoint = origFromPoint
    }
  })

  async function mountLivePaginated(
    conv: ConversationSummary,
    initialEntries: ConversationEntry[],
    nextEntries: ConversationEntry[],
    nextCursor: string | undefined,
  ): Promise<{ host: HTMLDivElement; scroller: HTMLElement; mock: ClampedScrollMock; resolveOlder: () => void; setEntries: (entries: ConversationEntry[]) => void }> {
    mounted?.unmount()
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { [conv.id]: { ...conv, entries: initialEntries, nextCursor: 'earlier-page' } },
    })
    const gate = deferred<void>()
    ;(store.actions as unknown as { loadEarlierEntries: (id: number) => Promise<void> }).loadEarlierEntries =
      async (id) => {
      await gate.promise
      store.updateLive((state) => ({
        ...state,
        conversationDetails: { ...state.conversationDetails, [id]: { ...conv, entries: nextEntries, nextCursor } },
      }))
    }
    function LiveTimeline(): React.ReactNode {
      const detail = useConversationDetail(conv.id)
      return e(
        ConversationTimeline,
        { conversation: conv, detailEntries: detail?.entries ?? [], onRequestEdit: () => {} },
      )
    }
    mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(LiveTimeline)))
    const scroller = mounted.host.querySelector<HTMLElement>('.timeline-scroll')!
    const mock = setupClampedScroll(scroller, { scrollHeight: 1600, clientHeight: 800, scrollTop: 0 })
    return {
      host: mounted.host,
      scroller,
      mock,
      resolveOlder: () => gate.resolve(),
      setEntries: (entries) => store.updateLive((state) => ({
        ...state,
        conversationDetails: { ...state.conversationDetails, [conv.id]: { ...conv, entries, nextCursor: 'earlier-page' } },
      })),
    }
  }

  test('加载巨型回合更早步骤引起 turn:root -> turn:human:... 重挂载时，经 data-turn-tail-id 与 bottom 补偿保持阅读锚点', async () => {
    const raf = installManualRaf()
    const tailOnlyEntries = [assistantEntry('20', '尾段开始'), assistantEntry('21', '尾段结论')]
    const fullTurnEntries = [humanEntry('10', '发起巨型回合'), assistantEntry('11', '更早步骤 A'), ...tailOnlyEntries]
    const { host, scroller, mock, resolveOlder } = await mountLivePaginated(
      makeConv(12, { status: 'idle', lastEntryId: 21 }),
      tailOnlyEntries,
      fullTurnEntries,
      undefined,
    )
    exhaustInitialWindow(raf)
    scroller.dispatchEvent(wheelUpEvent())
    mock.setTopSilent(400)
    scroller.dispatchEvent(new Event('scroll'))

    const initialTurnEl = host.querySelector<HTMLElement>('[data-turn-tail-id="21"]')!
    assert.ok(initialTurnEl !== null && initialTurnEl.dataset.entryId === '20')
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 0, width: 400, height: 800 } as DOMRect)
    initialTurnEl.getBoundingClientRect = () => ({ top: 120, bottom: 320 } as DOMRect)

    const origFromPoint = document.elementFromPoint
    document.elementFromPoint = () => initialTurnEl
    try {
      await actClick(host.querySelector<HTMLButtonElement>('.timeline-load-older-btn')!)
      mock.setHeight(2400)
      await act(async () => {
        resolveOlder()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      const remountedTurnEl = host.querySelector<HTMLElement>('[data-turn-tail-id="21"]')!
      assert.ok(remountedTurnEl !== null && remountedTurnEl !== initialTurnEl &&
        remountedTurnEl.dataset.entryId === '11')
      remountedTurnEl.getBoundingClientRect = () => ({ top: 180, bottom: 560 } as DOMRect)
      await act(async () => raf.flush(2))
      assert.equal(mock.top(), 640)
    } finally {
      document.elementFromPoint = origFromPoint
    }
  })

  test('分页请求在途时合批展示前插历史与尾部消息，恢复锚点后仍保留真实未读计数', async () => {
    const raf = installManualRaf()
    const current = [humanEntry('10', '阅读中的问题'), assistantEntry('11', '阅读中的回答')]
    const older = [humanEntry('8', '历史提问'), assistantEntry('9', '历史回答')]
    const incoming: ConversationEntry = {
      id: '12', kind: 'helmx.input', data: { id: 'trigger-12', text: '定时更新', origin: 'trigger' },
    }
    const { host, mock, scroller, resolveOlder, setEntries } = await mountLivePaginated(
      makeConv(99, { status: 'idle' }), current, [...older, ...current, incoming, assistantEntry('13', '新回答')], undefined,
    )
    const anchor = host.querySelector<HTMLElement>('[data-entry-id="11"]')!
    const original = document.elementFromPoint
    document.elementFromPoint = () => anchor
    let pageHeight = 0
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 0, width: 400, height: 800 } as DOMRect)
    anchor.getBoundingClientRect = () => ({ top: 730 + pageHeight - mock.top(), bottom: 950 + pageHeight - mock.top() } as DOMRect)
    try {
      await act(async () => {
        exhaustInitialWindow(raf)
        scroller.dispatchEvent(wheelUpEvent())
        mock.setTopSilent(700)
        scroller.dispatchEvent(new Event('scroll'))
      })
      await actClick(host.querySelector<HTMLButtonElement>('.timeline-load-older-btn')!)
      assert.ok(host.querySelector('.timeline-scroll-bottom-btn') === null)
      await act(async () => setEntries([...current, incoming]))
      assert.equal(host.querySelector('.timeline-scroll-bottom-btn--pill.has-unread')?.textContent, 'New updates')
      await act(async () => {
        pageHeight = 600
        mock.setHeight(2260)
        resolveOlder()
      })
      await act(async () => raf.flush(2))
      assert.equal(mock.top(), 1300)
      assert.match(host.querySelector('.timeline-scroll-bottom-btn--pill')?.textContent ?? '', /^2\b/)
    } finally {
      document.elementFromPoint = original
    }
  })

  test('已连接助手回合因 SSE 尾部生长时保持 top 稳定不向下推；无边界巨型回合上翻同 key 头部插入时按 bottom 补偿', async () => {
    const raf = installManualRaf()
    const initialEntries = [humanEntry('1', '提问'), assistantEntry('2', '第一段回答')]
    const scrollerA = await renderTimeline(makeConv(13, { status: 'working' }), initialEntries)
    const mockA = setupClampedScroll(scrollerA, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    exhaustInitialWindow(raf)
    scrollerA.dispatchEvent(wheelUpEvent())
    mockA.setTopSilent(500)
    scrollerA.dispatchEvent(new Event('scroll'))

    const turnElA = mounted!.host.querySelector<HTMLElement>('[data-turn-tail-id="2"]')!
    assert.ok(turnElA !== null)
    scrollerA.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 0, width: 400, height: 800 } as DOMRect)
    let sseGrown = false
    turnElA.getBoundingClientRect = () => ({ top: 140, bottom: sseGrown ? 500 : 280 } as DOMRect)

    const origFromPoint = document.elementFromPoint
    document.elementFromPoint = () => turnElA
    try {
      mockA.setHeight(2400)
      sseGrown = true
      await rerenderTimeline({
        conv: makeConv(13, { status: 'working' }),
        entries: [...initialEntries, assistantEntry('3', 'SSE 追加第二段')],
      })
      assert.ok(mounted!.host.querySelector<HTMLElement>('[data-turn-tail-id="3"]') === turnElA)
      assert.equal(mockA.top(), 500)
    } finally {
      document.elementFromPoint = origFromPoint
    }

    const tailEntries = [assistantEntry('20', '尾段步骤 B'), assistantEntry('21', '尾段结论')]
    const { host, scroller: scrollerB, mock: mockB, resolveOlder } = await mountLivePaginated(
      makeConv(14, { status: 'idle', lastEntryId: 21 }),
      tailEntries,
      [assistantEntry('11', '更早步骤 A'), ...tailEntries],
      'even-older',
    )
    exhaustInitialWindow(raf)
    scrollerB.dispatchEvent(wheelUpEvent())
    mockB.setTopSilent(400)
    scrollerB.dispatchEvent(new Event('scroll'))

    const turnElB = host.querySelector<HTMLElement>('[data-turn-tail-id="21"]')!
    assert.ok(turnElB !== null && turnElB.dataset.entryId === '20')
    scrollerB.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 0, width: 400, height: 800 } as DOMRect)
    turnElB.getBoundingClientRect = () => ({ top: 120, bottom: 320 } as DOMRect)

    document.elementFromPoint = () => turnElB
    try {
      await actClick(host.querySelector<HTMLButtonElement>('.timeline-load-older-btn')!)
      mockB.setHeight(2400)
      await act(async () => {
        resolveOlder()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      const sameTurnElB = host.querySelector<HTMLElement>('[data-turn-tail-id="21"]')!
      assert.ok(sameTurnElB === turnElB && sameTurnElB.dataset.entryId === '11')
      sameTurnElB.getBoundingClientRect = () => ({ top: 120, bottom: 520 } as DOMRect)
      await act(async () => raf.flush(2))
      assert.equal(mockB.top(), 600)
    } finally {
      document.elementFromPoint = origFromPoint
    }
  })
})
