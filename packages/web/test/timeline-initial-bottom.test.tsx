import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { ConversationTimeline, type OutlineScrollRequest } from '../src/conversation/ConversationTimeline.js'
import { mountDomRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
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
  makeConversation(id, { title: '初始贴底会话', cwd: '/tmp', model: 'faux/model', completionSeq: 2, ...overrides })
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

describe('timeline-initial-bottom', () => {
  let mounted: MountedDomRoot | undefined
  let manualRaf: { flush(cycles: number): void; restore(): void } | undefined
  let origScrollIntoView: ((...args: unknown[]) => void) | undefined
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
    if (origScrollIntoView !== undefined) {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView as never as (...args: unknown[]) => void
      origScrollIntoView = undefined
    }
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

  function stubScrollIntoView(): () => HTMLElement[] {
    const calls: HTMLElement[] = []
    origScrollIntoView = HTMLElement.prototype.scrollIntoView as never as (...args: unknown[]) => void
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      calls.push(this)
    }
    return () => calls
  }

  const innerResizeObserver = (): FakeResizeObserver => {
    const ro = FakeResizeObserver.instances.find((inst) =>
      [...inst.targets].some((t) => t.classList.contains('timeline-inner')),
    )!
    assert.ok(ro !== undefined)
    return ro
  }

  interface RenderOpts {
    conv?: ConversationSummary
    entries?: ConversationEntry[]
    live?: ConversationLive
    detailsReady?: boolean
    nextCursor?: string
    highlightedEntry?: { conversationId: number; entryId: string } | null
    outlineScrollRequest?: OutlineScrollRequest | null
    strict?: boolean
  }

  const buildElement = (opts: RenderOpts) => {
    const conv = opts.conv ?? makeConv(10)
    const entries = opts.entries ?? [humanEntry('1', '问'), assistantEntry('2', '答')]
    const store = makeTestStore({
      conversations: [conv],
      ...(opts.detailsReady === false
        ? {}
        : { conversationDetails: { [conv.id]: {
          ...conv,
          entries,
          ...(opts.nextCursor ? { nextCursor: opts.nextCursor } : {}),
        } } }),
      ...(opts.highlightedEntry !== undefined ? { highlightedEntry: opts.highlightedEntry } : {}),
    })
    const wrapped = e(
      HostStoreProviders,
      { value: store },
      e(ConversationTimeline, {
        conversation: conv,
        detailEntries: entries,
        onRequestEdit: () => {},
        ...(opts.live !== undefined ? { live: opts.live } : {}),
        ...(opts.outlineScrollRequest !== undefined ? { outlineScrollRequest: opts.outlineScrollRequest } : {}),
      }),
    )
    return opts.strict ? e(React.StrictMode, null, wrapped) : wrapped
  }

  const renderTimeline = async (opts: RenderOpts = {}): Promise<HTMLElement> => {
    mounted = await mountDomRoot(buildElement(opts))
    return mounted.host.querySelector<HTMLElement>('.timeline-scroll')!
  }
  const rerenderTimeline = (opts: RenderOpts) => mounted!.rerender(buildElement(opts))

  test('idle 会话初始多次高度增长：一次性窗口真正跟底（StrictMode 重演不吞窗口）', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline({ strict: true })
    assert.ok(scroller !== null)
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })

    raf.flush(4)
    assert.deepEqual(mock.writes, [1200])
    mock.setHeight(2200)
    raf.flush(4)
    assert.deepEqual(mock.writes, [1200, 1400])
    mock.setHeight(2400)
    raf.flush(4)
    assert.deepEqual(mock.writes, [1200, 1400, 1600])
    assert.equal(mock.top(), 1600)
  })

  test('数据延迟就绪：loading mount 不启动窗口（不空转耗尽），就绪后正常启动', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline({ detailsReady: false, entries: [] })
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })

    raf.flush(320)
    assert.equal(mock.writes.length, 0)

    await rerenderTimeline({ entries: [humanEntry('1', '问'), assistantEntry('2', '答')] })
    assert.deepEqual(mock.writes, [1200])
    mock.setHeight(2200)
    raf.flush(4)
    assert.deepEqual(mock.writes, [1200, 1400])
  })

  test('物理输入先于 scroll 到达：初始窗口立即取消并释放贴底，RO 不得拉回；rerender 不重启', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline({ conv: makeConv(10, { status: 'working' }) })
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4)
    assert.deepEqual(mock.writes, [1200])

    scroller.dispatchEvent(wheelUpEvent())
    mock.setTopSilent(960)
    mock.setHeight(2500)
    innerResizeObserver().trigger()
    raf.flush(10)
    assert.equal(mock.top(), 960)
    assert.deepEqual(mock.writes, [1200])

    await rerenderTimeline({
      conv: makeConv(10, { status: 'working' }),
      entries: [humanEntry('1', '问'), assistantEntry('2', '答'), assistantEntry('3', '新答案')],
    })
    mock.setHeight(3000)
    raf.flush(10)
    assert.deepEqual(mock.writes, [1200])
    assert.equal(mock.top(), 960)
  })

  test('布局收缩（浏览器 clamp 下调 scrollTop + scroll 事件）不误取消初始跟底，随后增长仍被追赶', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline()
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4)
    assert.deepEqual(mock.writes, [1200])

    mock.setHeight(1800)
    assert.equal(mock.top(), 1000)
    raf.flush(3)
    assert.equal(mock.top(), 1000)

    mock.setHeight(2000)
    raf.flush(4)
    assert.deepEqual(mock.writes, [1200, 1200])
    assert.equal(mock.top(), 1200)
  })

  test('窗口稳定收敛后：idle 会话恢复原有保护，不再追底（RO 亦不写入）', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline()
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4)
    assert.deepEqual(mock.writes, [1200])
    raf.flush(60)
    assert.equal(mock.top(), 1200)

    mock.setHeight(3000)
    raf.flush(20)
    assert.deepEqual(mock.writes, [1200])
    innerResizeObserver().trigger()
    assert.deepEqual(mock.writes, [1200])
    assert.equal(mock.top(), 1200)
  })

  test('硬上界：连续高度增长的校正次数封顶，不无限 rAF', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline()
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4)
    assert.equal(mock.writes.length, 1)

    for (let i = 1; i <= 12; i += 1) {
      mock.setHeight(2000 + 200 * i)
      raf.flush(5)
    }
    assert.equal(mock.writes.length, 8)
    mock.setHeight(6000)
    raf.flush(10)
    assert.equal(mock.writes.length, 8)
  })

  test('合法空会话：窗口正常收敛退出，无写入、不空转', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline({ entries: [], detailsReady: true })
    const mock = setupClampedScroll(scroller, { scrollHeight: 500, clientHeight: 800, scrollTop: 0 })
    raf.flush(80)
    assert.equal(mock.writes.length, 0)
    assert.equal(mock.top(), 0)
    mock.setHeight(900)
    raf.flush(10)
    assert.equal(mock.writes.length, 0)
  })

  test('搜索高亮优先（StrictMode）：重挂后继续居中校准，普通 rerender 不重复定位', async () => {
    const raf = installManualRaf()
    const scrollIntoViewCalls = stubScrollIntoView()
    const scroller = await renderTimeline({ strict: true, highlightedEntry: { conversationId: 10, entryId: '2' } })
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })

    const calls = scrollIntoViewCalls()
    assert.ok(calls.length >= 2)
    assert.equal(calls[0]!.dataset.entryId, '2')
    assert.equal(mock.writes.length, 0)

    const row = mounted!.host.querySelector<HTMLElement>('[data-entry-id="2"]')!
    scroller.getBoundingClientRect = () => ({ top: 0, height: 800 } as DOMRect)
    row.getBoundingClientRect = () => ({ top: 500 - mock.top(), height: 200 } as DOMRect)
    raf.flush(4)
    assert.equal(mock.top(), 200)
    assert.deepEqual(mock.writes, [200])
    raf.flush(60)

    const callCount = calls.length
    await rerenderTimeline({ strict: true, highlightedEntry: { conversationId: 10, entryId: '2' } })
    assert.equal(calls.length, callCount)
    mock.setHeight(2500)
    raf.flush(10)
    assert.deepEqual(mock.writes, [200])
    assert.match(row.className, /entry-highlighted/)
  })

  test('大纲定位优先（StrictMode）：定位目的地不被初始贴底抢走，窗口不启动', async () => {
    const raf = installManualRaf()
    const scrollIntoViewCalls = stubScrollIntoView()
    const scroller = await renderTimeline({
      strict: true,
      entries: [humanEntry('1', '问'), assistantEntry('2', '# 一级\n正文A\n## 二级目标\n正文B')],
      outlineScrollRequest: { entryId: '2', headingIndex: 1, tick: 1 },
    })
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })

    const calls = scrollIntoViewCalls()
    assert.ok(calls.length >= 1)
    assert.equal(calls.at(-1)!.tagName.toLowerCase(), 'h2')
    assert.match(calls.at(-1)!.textContent ?? '', /二级目标/)
    assert.equal(mock.writes.length, 0)
    raf.flush(30)
    mock.setHeight(2500)
    raf.flush(10)
    assert.equal(mock.writes.length, 0)
    assert.equal(mock.top(), 0)
  })

  test('键盘激活加载更早消息：主动取消初始校准，历史补偿完成后不再被拉回', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline({ nextCursor: 'older' })
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4)
    mock.setTopSilent(300)

    const button = [...scroller.querySelectorAll('button')].find((el) => el.textContent === 'Load earlier messages')!
    assert.ok(button)
    await act(async () => {
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      button.click()
    })
    raf.flush(2)
    assert.equal(mock.top(), 300)
    mock.setHeight(2600)
    raf.flush(20)
    assert.equal(mock.top(), 300)
  })

  test('空会话首次发送：即使曾向上滚轮，新增 human 输入仍恢复工作态跟底', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline({ entries: [] })
    const mock = setupClampedScroll(scroller, { scrollHeight: 500, clientHeight: 800, scrollTop: 0 })
    scroller.dispatchEvent(wheelUpEvent())
    mock.setHeight(2000)
    await rerenderTimeline({ conv: makeConv(10, { status: 'working' }) })
    assert.equal(mock.top(), 1200)
    mock.setHeight(2200)
    innerResizeObserver().trigger()
    raf.flush(10)
    assert.equal(mock.top(), 1400)
  })

  test('卸载取消 rAF 与监听：卸载后 flush 无任何残留写入', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline()
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4)
    assert.deepEqual(mock.writes, [1200])

    mounted!.unmount()
    mounted = undefined
    mock.setHeight(3000)
    raf.flush(10)
    assert.deepEqual(mock.writes, [1200])
  })

  test('换会话（同实例复用）：旧窗口取消，新会话获得全新的一次性窗口', async () => {
    const raf = installManualRaf()
    const scroller = await renderTimeline({ conv: makeConv(10) })
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4)
    assert.deepEqual(mock.writes, [1200])

    await rerenderTimeline({ conv: makeConv(11), entries: [humanEntry('11', '问11'), assistantEntry('12', '答11')] })
    assert.deepEqual(mock.writes, [1200])
    mock.setHeight(2400)
    raf.flush(4)
    assert.deepEqual(mock.writes, [1200, 1600])
    assert.equal(mock.top(), 1600)
  })

  test('A/B/A 换会话且初始窗口结束后续聊：新增 human 恢复跟底，Composer 收起的 clamp 下调不释放贴底，流式 live 继续跟随', async () => {
    const raf = installManualRaf()
    const entriesA = [humanEntry('1', '问'), assistantEntry('2', '答')]
    const scroller = await renderTimeline({ conv: makeConv(10), entries: entriesA })
    const mock = setupClampedScroll(scroller, { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 })
    raf.flush(4)
    assert.deepEqual(mock.writes, [1200])
    raf.flush(60)

    await rerenderTimeline({ conv: makeConv(11), entries: [humanEntry('11', '问11'), assistantEntry('12', '答11')] })
    raf.flush(64)
    await rerenderTimeline({ conv: makeConv(10), entries: entriesA })
    raf.flush(64)

    scroller.dispatchEvent(wheelUpEvent())
    mock.setTopSilent(1000)
    scroller.dispatchEvent(new Event('scroll'))
    assert.equal(mock.writes.length, 1)

    mock.setClientHeight(500)
    await rerenderTimeline({ conv: makeConv(10, { status: 'working' }), entries: [...entriesA, humanEntry('3', '追问')] })
    assert.equal(mock.top(), 1500)

    mock.setClientHeight(800)
    assert.equal(mock.top(), 1200)

    mock.setHeight(2600)
    innerResizeObserver().trigger()
    assert.equal(mock.top(), 1800)

    await rerenderTimeline({
      conv: makeConv(10, { status: 'working' }),
      entries: [...entriesA, humanEntry('3', '追问')],
      live: { conversationId: 10, text: '流式回答第一段', tools: [], updatedAt: 5 },
    })
    mock.setHeight(2800)
    innerResizeObserver().trigger()
    assert.equal(mock.top(), 2000)

    await rerenderTimeline({
      conv: makeConv(10, { status: 'working' }),
      entries: [...entriesA, humanEntry('3', '追问')],
      live: { conversationId: 10, text: '流式回答第一段，继续输出更多内容', tools: [], updatedAt: 6 },
    })
    mock.setHeight(3000)
    innerResizeObserver().trigger()
    assert.equal(mock.top(), 2200)
  })
})
