import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { mountDomRoot, resetHappyDom, type MountedDomRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { ConversationTimeline, type OutlineScrollRequest } from '../src/conversation/ConversationTimeline.js'

const e = React.createElement

interface RenderOpts {
  entries: ConversationEntry[]
  convId?: number
  outlineScrollRequest?: OutlineScrollRequest | null
  highlightedEntry?: { conversationId: number; entryId: string } | null
}

describe('timeline-outline-calibration', () => {
  let mounted: MountedDomRoot | undefined
  let origScrollIntoView: ((...args: unknown[]) => void) | undefined
  let origGBCR: (() => DOMRect) | undefined
  let manualRaf: { flush(cycles: number): void; restore(): void } | undefined

  afterEach(async () => {
    if (mounted !== undefined) await mounted.unmount()
    mounted = undefined
    resetHappyDom()
    manualRaf?.restore()
    manualRaf = undefined
    if (origScrollIntoView !== undefined) {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView as never as (...args: unknown[]) => void
      origScrollIntoView = undefined
    }
    if (origGBCR !== undefined) {
      Element.prototype.getBoundingClientRect = origGBCR as never as (() => DOMRect)
      origGBCR = undefined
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
    const handle = {
      flush(cycles: number): void {
        for (let i = 0; i < cycles; i++) {
          if (queue.size === 0) return
          const callbacks = [...queue.values()]
          queue.clear()
          for (const cb of callbacks) cb(performance.now())
        }
      },
      restore(): void {
        globalThis.requestAnimationFrame = origRaf
        globalThis.cancelAnimationFrame = origCancel
        queue.clear()
      },
    }
    manualRaf = handle
    return handle
  }

  const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
    makeConversation({
      id,
      title: '校准会话',
      profileId: 'assistant',
      cwd: '/tmp',
      model: 'faux/model',
      completionSeq: 2,
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides,
    })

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

  function interceptScrollTop(el: HTMLElement): number[] {
    const writes: number[] = []
    let value = 0
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get: () => value,
      set: (next: number) => {
        value = next
        writes.push(next)
      },
    })
    return writes
  }

  function installDynamicRects(scroller: HTMLElement): Map<Element, () => number> {
    const map = new Map<Element, () => number>()
    const orig = Element.prototype.getBoundingClientRect
    origGBCR = orig as never as (() => DOMRect)
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      const getBase = map.get(this)
      if (getBase !== undefined) {
        const top = getBase() - scroller.scrollTop
        return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect
      }
      return orig.call(this)
    }
    return map
  }

  function stubScrollIntoView(): () => number {
    let calls = 0
    const orig = HTMLElement.prototype.scrollIntoView
    origScrollIntoView = orig as never as (...args: unknown[]) => void
    HTMLElement.prototype.scrollIntoView = function () {
      calls += 1
    }
    return () => calls
  }

  function buildElement(opts: RenderOpts): React.ReactElement {
    const conv = makeConv(opts.convId ?? 10)
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { [conv.id]: { ...conv, entries: opts.entries } },
      ...(opts.highlightedEntry !== undefined ? { highlightedEntry: opts.highlightedEntry } : {}),
    })
    return e(
      HostStoreProviders,
      { value: store },
      e(ConversationTimeline, {
        conversation: conv,
        detailEntries: opts.entries,
        onRequestEdit: () => {},
        ...(opts.outlineScrollRequest !== undefined ? { outlineScrollRequest: opts.outlineScrollRequest } : {}),
      }),
    )
  }

  async function renderTimeline(opts: RenderOpts): Promise<HTMLElement> {
    if (mounted === undefined) {
      mounted = await mountDomRoot(buildElement(opts))
    } else {
      await mounted.rerender(buildElement(opts))
    }
    return mounted.host
  }

  const HEADING_ENTRIES = [
    humanEntry('1', '问'),
    assistantEntry('2', '# 一级\n正文A\n## 二级目标\n正文B'),
  ]
  const REQUEST: OutlineScrollRequest = { entryId: '2', headingIndex: 1, tick: 1 }
  const correctionWrites = (writes: number[]): number[] => writes.filter((w) => w !== 0)

  test('平台判定后一次校正：静态残余偏差（回归现场 -49.625px）', async () => {
    const raf = installManualRaf()
    stubScrollIntoView()
    const host = await renderTimeline({ entries: HEADING_ENTRIES })
    const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
    const heading = host.querySelector<HTMLElement>('[data-entry-id="2"] h2')!
    assert.ok(scroller !== null && heading !== null)
    installDynamicRects(scroller).set(heading, () => -49.625)
    const writes = interceptScrollTop(scroller)

    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    raf.flush(10)
    assert.deepEqual(correctionWrites(writes), [-49.625])

    const countAfter = writes.length
    raf.flush(80)
    assert.equal(writes.length, countAfter)
  })

  test('晚发位移二次校正：首次平台校正后目标再次偏移仍被纠正', async () => {
    const raf = installManualRaf()
    stubScrollIntoView()
    const host = await renderTimeline({ entries: HEADING_ENTRIES })
    const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
    const heading = host.querySelector<HTMLElement>('[data-entry-id="2"] h2')!
    const writes = interceptScrollTop(scroller)
    let shifted = false
    installDynamicRects(scroller).set(heading, () => {
      if (!shifted && writes.includes(-20)) shifted = true
      return shifted ? -49.625 : -20
    })

    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    raf.flush(4)
    assert.deepEqual(correctionWrites(writes), [-20])
    raf.flush(10)
    assert.deepEqual(correctionWrites(writes), [-20, -49.625])
  })

  test('用户主动滚动取消：绝不与用户竞争滚动位置', async () => {
    const raf = installManualRaf()
    stubScrollIntoView()
    const host = await renderTimeline({ entries: HEADING_ENTRIES })
    const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
    const heading = host.querySelector<HTMLElement>('[data-entry-id="2"] h2')!
    const writes = interceptScrollTop(scroller)
    let drift = 0
    installDynamicRects(scroller).set(heading, () => -20 - (drift += 3))

    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    raf.flush(2)
    act(() => { scroller.dispatchEvent(new Event('wheel', { bubbles: true })) })
    raf.flush(80)
    assert.deepEqual(correctionWrites(writes), [])
  })

  test('下一定位请求作废在途校准：仅当前代执行校正', async () => {
    const raf = installManualRaf()
    stubScrollIntoView()
    const host = await renderTimeline({ entries: HEADING_ENTRIES })
    const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
    const heading = host.querySelector<HTMLElement>('[data-entry-id="2"] h2')!
    installDynamicRects(scroller).set(heading, () => -49.625)
    const writes = interceptScrollTop(scroller)

    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    raf.flush(6)
    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: { ...REQUEST, tick: 2 } })
    raf.flush(80)
    assert.equal(correctionWrites(writes).length, 1)
  })

  test('目标尚未加载时不消费 tick：请求保留，目标加载 commit 后处理', async () => {
    const calls = stubScrollIntoView()
    const host = await renderTimeline({ entries: [humanEntry('1', '问')], outlineScrollRequest: REQUEST })
    assert.equal(calls(), 0)
    assert.ok(host.querySelector('.entry-highlighted') === null)

    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    assert.equal(calls(), 1)
    assert.match(host.querySelector<HTMLElement>('[data-entry-id="2"]')!.className, /entry-highlighted/)

    await renderTimeline({ entries: HEADING_ENTRIES, outlineScrollRequest: REQUEST })
    assert.equal(calls(), 1)
  })

  test('搜索高亮定位复用校准：按目标中心线对容器中心一次校正', async () => {
    const raf = installManualRaf()
    stubScrollIntoView()
    const host = await renderTimeline({ entries: HEADING_ENTRIES })
    const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
    const targetRow = host.querySelector<HTMLElement>('[data-entry-id="1"]')!
    assert.ok(scroller !== null && targetRow !== null)
    const orig = Element.prototype.getBoundingClientRect
    origGBCR = orig as never as (() => DOMRect)
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      if (this === targetRow) {
        const top = -60 - scroller.scrollTop
        return {
          top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top, toJSON: () => ({}),
        } as DOMRect
      }
      if (this === scroller) {
        return {
          top: 0,
          bottom: 800,
          left: 0,
          right: 0,
          width: 0,
          height: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      }
      return orig.call(this)
    }
    const writes = interceptScrollTop(scroller)

    await renderTimeline({ entries: HEADING_ENTRIES, highlightedEntry: { conversationId: 10, entryId: '1' } })
    raf.flush(10)
    assert.deepEqual(correctionWrites(writes), [-440])
  })

  test('初始挂载即携带搜索高亮：校准不被生命周期 effect 误杀，晚发位移仍被校正', async () => {
    const raf = installManualRaf()
    stubScrollIntoView()
    const host = await renderTimeline({
      entries: HEADING_ENTRIES,
      highlightedEntry: { conversationId: 10, entryId: '2' },
    })
    const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
    const row = host.querySelector<HTMLElement>('[data-entry-id="2"]')!
    assert.ok(scroller !== null && row !== null)
    const writes = interceptScrollTop(scroller)
    let shifted = false
    installDynamicRects(scroller).set(row, () => {
      if (!shifted && writes.includes(-20)) shifted = true
      return shifted ? -49.625 : -20
    })

    raf.flush(4)
    assert.deepEqual(correctionWrites(writes), [-20])
    raf.flush(6)
    assert.deepEqual(correctionWrites(writes), [-20, -49.625])
    const settled = writes.length
    raf.flush(80)
    assert.equal(writes.length, settled)
  })

  test('换会话：旧会话在途校准被取消，新会话 ref 启动的校准不被误杀', async () => {
    const raf = installManualRaf()
    stubScrollIntoView()
    const host = await renderTimeline({
      entries: HEADING_ENTRIES,
      highlightedEntry: { conversationId: 10, entryId: '2' },
    })
    const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
    const row = host.querySelector<HTMLElement>('[data-entry-id="2"]')!
    const writes = interceptScrollTop(scroller)
    const rects = installDynamicRects(scroller)
    rects.set(row, () => -30)
    raf.flush(2)
    assert.deepEqual(correctionWrites(writes), [])

    await renderTimeline({
      convId: 11,
      entries: HEADING_ENTRIES,
      highlightedEntry: { conversationId: 11, entryId: '2' },
    })
    const newRow = host.querySelector<HTMLElement>('[data-entry-id="2"]')!
    rects.set(newRow, () => -49.625)
    raf.flush(8)
    assert.deepEqual(correctionWrites(writes), [-49.625])
    const settled = writes.length
    raf.flush(80)
    assert.equal(writes.length, settled)
  })
})
