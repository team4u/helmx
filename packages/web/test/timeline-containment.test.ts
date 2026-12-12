import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import {
  OUTLINE_ACTIVE_LINE_PX,
  OUTLINE_BOTTOM_ZONE_PX,
  containmentClassName,
  estimateContainmentBucket,
  resolveActiveAnchorIndex,
  resolveCharsPerLine,
  resolveContainmentClass,
  resolveOutlineReadingBaseline,
  supportsTimelineContainment,
  timelineAnchorId,
} from '../src/conversation/timeline-containment-model.js'
import type { OutlineAnchor } from '../src/conversation/outline-model.js'
import { LazyMount } from '../src/ui/LazyMount.js'
import {
  buildTimelineItems,
  type AssistantTurn,
  type DividerItem,
  type HumanInputItem,
  type PluginCardItem,
  type ToolTrace,
} from '../src/conversation/timeline-model.js'
import { ConversationTimeline, type OutlineScrollRequest } from '../src/conversation/ConversationTimeline.js'
import { flushMacrotask, mountDomRoot, withMountedRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = []
  readonly root: Element | null
  readonly rootMargin: string
  readonly targets = new Set<Element>()
  disconnected = false
  constructor(
    private readonly cb: (entries: unknown[], observer: unknown) => void,
    options?: IntersectionObserverInit,
  ) {
    this.root = (options?.root ?? null) as Element | null
    this.rootMargin = options?.rootMargin ?? '0px'
    FakeIntersectionObserver.instances.push(this)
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
  deliver(entries: Array<{ target: Element; isIntersecting: boolean }>): void {
    this.cb(
      entries.map((entry) => ({ ...entry, intersectionRatio: entry.isIntersecting ? 1 : 0 })),
      this,
    )
  }
}

async function withFakeIO<T>(
  impl: typeof FakeIntersectionObserver | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
  const prev = [...FakeIntersectionObserver.instances]
  FakeIntersectionObserver.instances = []
  ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = impl
  try {
    return await fn()
  } finally {
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = saved
    FakeIntersectionObserver.instances = prev
  }
}

function installScrollGeometry(
  scroller: HTMLElement,
  geometry: { scrollHeight: number; clientHeight: number },
  headingTops: Map<Element, number>,
): { setScrollTop(top: number): number; scrollAndFlush(): Promise<void>; restore(): void } {
  let scrollTop = 0
  const maxTop = (): number => Math.max(0, geometry.scrollHeight - geometry.clientHeight)
  Object.defineProperties(scroller, {
    scrollHeight: { configurable: true, get: () => geometry.scrollHeight },
    clientHeight: { configurable: true, get: () => geometry.clientHeight },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, Math.min(v, maxTop()))
      },
    },
  })
  const orig = Element.prototype.getBoundingClientRect
  Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
    const base = headingTops.get(this)
    if (base !== undefined) {
      const top = base - scrollTop
      return {
        top,
        bottom: top + 28,
        left: 0,
        right: 0,
        width: 0,
        height: 28,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect
    }
    if (this === scroller) {
      return {
        top: 0,
        bottom: geometry.clientHeight,
        left: 0,
        right: 0,
        width: 0,
        height: geometry.clientHeight,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect
    }
    return orig.call(this)
  }
  return {
    setScrollTop: (top: number) => {
      scrollTop = Math.max(0, Math.min(top, maxTop()))
      return scrollTop
    },
    scrollAndFlush: async () => {
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'))
        await new Promise((r) => setTimeout(r, 50))
      })
    },
    restore: () => {
      Element.prototype.getBoundingClientRect = orig
    },
  }
}

const div = (id: string): DividerItem => ({ kind: 'divider', key: `divider:${id}`, entryId: id, divider: 'reset' })
const human = (id: string, text: string): HumanInputItem => ({
  kind: 'human',
  key: `human:${id}`,
  entryId: id,
  text,
  origin: 'human',
  fallback: false,
})
const tool = (key: string): ToolTrace => ({ key, toolName: 'bash', status: 'done', isError: false })
const turn = (id: string, text: string, extra: AssistantTurn['segments'] = []): AssistantTurn => ({
  kind: 'assistant',
  key: `turn:${id}`,
  entryIds: [id],
  segments: text === '' ? extra : [{ kind: 'text', key: `text:${id}`, text }, ...extra],
  live: false,
})
const noRelease = new Set<string>()
const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: '长会话', cwd: '/tmp', model: 'faux/model', completionSeq: 2, ...overrides })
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
const hasCvClass = (el: Element | null | undefined): boolean => el != null && /\btl-cv-/.test(el.className)

describe('timeline-containment', () => {
  let mounted: MountedDomRoot | undefined
  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
    document.body.innerHTML = ''
  })

  interface RenderOptions {
    conversation?: Partial<ConversationSummary>
    entries: ConversationEntry[]
    live?: ConversationLive
    highlightedEntry?: { conversationId: number; entryId: string } | null
    outlineScrollRequest?: OutlineScrollRequest | null
    onActiveOutlineChange?: (anchor: OutlineAnchor | undefined) => void
  }

  async function renderTimeline(opts: RenderOptions): Promise<{
    host: HTMLDivElement
    store: ReturnType<typeof makeTestStore>
    rerender: MountedDomRoot['rerender']
  }> {
    mounted?.unmount()
    const conv = makeConv(10, opts.conversation)
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { 10: { ...conv, entries: opts.entries } },
      ...(opts.highlightedEntry !== undefined ? { highlightedEntry: opts.highlightedEntry } : {}),
    })
    mounted = await mountDomRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(ConversationTimeline, {
          conversation: conv,
          detailEntries: opts.entries,
          onRequestEdit: () => {},
          ...(opts.live !== undefined ? { live: opts.live } : {}),
          ...(opts.outlineScrollRequest !== undefined ? { outlineScrollRequest: opts.outlineScrollRequest } : {}),
          ...(opts.onActiveOutlineChange !== undefined ? { onActiveOutlineChange: opts.onActiveOutlineChange } : {}),
        }),
      ),
    )
    return { host: mounted.host, store, rerender: mounted.rerender }
  }

  test('estimateContainmentBucket：按文本规模分桶，divider 最小、插件卡固定中等', () => {
    assert.equal(estimateContainmentBucket(div('9')), 'xs')
    assert.equal(estimateContainmentBucket(human('1', '你好')), 'sm')
    assert.equal(estimateContainmentBucket(human('2', 'x'.repeat(200))), 'sm')
    assert.equal(estimateContainmentBucket(human('3', 'x'.repeat(600))), 'md')
    assert.equal(estimateContainmentBucket(human('4', 'x'.repeat(4000))), 'lg')
    assert.equal(
      estimateContainmentBucket({
        ...human('5', '短'),
        attachments: [{ id: 'a1', name: 'f.png', mimeType: 'image/png', size: 10 }],
      }),
      'sm',
    )
    assert.equal(estimateContainmentBucket(turn('6', '简短回答')), 'sm')
    assert.equal(estimateContainmentBucket(turn('7', 'x'.repeat(6000))), 'lg')
    assert.equal(
      estimateContainmentBucket(
        turn(
          '8',
          '',
          [
            { kind: 'tool', key: 't1', tool: tool('t1') },
            { kind: 'step-group', key: 'g', stepCount: 1, steps: [{ kind: 'tool', tool: tool('t2') }] },
          ],
        ),
      ),
      'sm',
    )
    const card: PluginCardItem = {
      kind: 'plugin-card',
      key: 'card:1',
      entryId: '1',
      entry: { id: '1', kind: 'custom.card', data: {} },
      renderer: { pluginId: 'builtin:x', spec: {} as PluginCardItem['renderer']['spec'] },
    }
    assert.equal(estimateContainmentBucket(card), 'md')
  })

  test('containmentClassName 输出各分桶的 CSS 类名', () => {
    for (const bucket of ['xs', 'sm', 'md', 'lg'] as const) assert.equal(containmentClassName(bucket), `tl-cv-${bucket}`)
  })

  test('resolveContainmentClass：live 回合、排队输入、最新 assistant 回合、解除目标不隔离', () => {
    assert.equal(resolveContainmentClass(turn('1', '正文'), { releasedEntryIds: noRelease }, false), '')
    assert.match(resolveContainmentClass(turn('1', '正文'), { releasedEntryIds: noRelease }, true), /^tl-cv-/)
    assert.equal(resolveContainmentClass({ ...turn('2', '流式'), live: true }, { releasedEntryIds: noRelease }, true), '')
    assert.equal(
      resolveContainmentClass({ ...human('3', '排队'), queuedMode: 'followUp' }, { releasedEntryIds: noRelease }, true),
      '',
    )
    assert.equal(
      resolveContainmentClass(turn('4', '最新'), { releasedEntryIds: noRelease, latestAssistantKey: 'turn:4' }, true),
      '',
    )
    assert.match(
      resolveContainmentClass(turn('5', '更早'), { releasedEntryIds: noRelease, latestAssistantKey: 'turn:4' }, true),
      /^tl-cv-/,
    )
    assert.equal(resolveContainmentClass(human('6', '目标'), { releasedEntryIds: new Set(['6']) }, true), '')
    assert.equal(resolveContainmentClass(turn('7', '目标'), { releasedEntryIds: new Set(['7']) }, true), '')
  })

  test('timelineAnchorId：assistant 回合取首个持久化条目，其余取 entryId', () => {
    assert.equal(timelineAnchorId(turn('2', '正文')), '2')
    assert.equal(timelineAnchorId({ ...turn('2', '正文'), entryIds: [] }), 'turn:2')
    assert.equal(timelineAnchorId(human('1', '文本')), '1')
    assert.equal(timelineAnchorId(div('3')), '3')
  })

  test('resolveActiveAnchorIndex：取最后相交锚点，空集回退首锚点，无锚点返回 -1', () => {
    assert.equal(resolveActiveAnchorIndex(new Set(), 0), -1)
    assert.equal(resolveActiveAnchorIndex(new Set(), 4), 0)
    assert.equal(resolveActiveAnchorIndex(new Set([0, 2]), 5), 2)
    assert.equal(resolveActiveAnchorIndex(new Set([0, 1, 4]), 5), 4)
    assert.equal(resolveActiveAnchorIndex(new Set([9]), 5), 0)
  })

  test('resolveOutlineReadingBaseline：远离底部固定 96px，近底区线性展开到视口下缘，贴底时恰为视口高', () => {
    const vp = 800
    assert.equal(resolveOutlineReadingBaseline(OUTLINE_BOTTOM_ZONE_PX, vp), OUTLINE_ACTIVE_LINE_PX)
    assert.equal(resolveOutlineReadingBaseline(5000, vp), OUTLINE_ACTIVE_LINE_PX)
    assert.equal(resolveOutlineReadingBaseline(0, vp), vp)
    assert.equal(resolveOutlineReadingBaseline(-40, vp), vp)
    const mid = resolveOutlineReadingBaseline(OUTLINE_BOTTOM_ZONE_PX / 2, vp)
    assert.ok(Math.abs(mid - (OUTLINE_ACTIVE_LINE_PX + (vp - OUTLINE_ACTIVE_LINE_PX) / 2)) < 1e-9)
    let prev = resolveOutlineReadingBaseline(OUTLINE_BOTTOM_ZONE_PX, vp)
    for (let d = OUTLINE_BOTTOM_ZONE_PX - 1; d >= 0; d -= 1) {
      const next = resolveOutlineReadingBaseline(d, vp)
      assert.ok(next >= prev)
      prev = next
    }
    assert.equal(resolveOutlineReadingBaseline(0, Number.NaN), OUTLINE_ACTIVE_LINE_PX)
    assert.equal(resolveOutlineReadingBaseline(Number.NaN, vp), OUTLINE_ACTIVE_LINE_PX)
    assert.equal(resolveOutlineReadingBaseline(0, 50), 50)
    assert.ok(resolveOutlineReadingBaseline(OUTLINE_BOTTOM_ZONE_PX / 2, 50) <= OUTLINE_ACTIVE_LINE_PX)
  })

  test('supportsTimelineContainment：happy-dom 环境为 true；CSS 不可用时为 false', () => {
    assert.equal(supportsTimelineContainment(), true)
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'CSS')
    try {
      Object.defineProperty(globalThis, 'CSS', { value: undefined, configurable: true })
      assert.equal(supportsTimelineContainment(), false)
    } finally {
      if (descriptor !== undefined) Object.defineProperty(globalThis, 'CSS', descriptor)
    }
  })

  test('历史完成行按分桶获得渲染隔离类，divider 最小桶；最新 assistant 回合与空闲会话也真实渲染；DOM 全部保留', async () => {
    const { host } = await renderTimeline({
      entries: [
        humanEntry('1', '短消息'),
        assistantEntry('2', '# 标题\n\n正文'),
        humanEntry('3', 'x'.repeat(600)),
        assistantEntry('4', 'x'.repeat(6000)),
        { id: '5', kind: 'pi.reset', data: {} },
      ],
    })
    const rows = [...host.querySelectorAll<HTMLElement>('[data-entry-id]')]
    assert.equal(rows.length, 5)
    assert.match(rows[0]!.className, /\btl-cv-sm\b/)
    assert.match(rows[1]!.className, /\btl-cv-sm\b/)
    assert.match(rows[2]!.className, /\btl-cv-md\b/)
    assert.equal(hasCvClass(rows[3]), false)
    assert.match(rows[4]!.className, /\btl-cv-xs\b/)
  })

  test('live 流式回合与排队输入不隔离，历史人类行照常隔离；搜索高亮目标行解除隔离', async () => {
    const live: ConversationLive = {
      conversationId: 10,
      text: 'Generating的流式正文',
      tools: [],
      updatedAt: 5,
      queuedInputs: [{ id: 'q1', submissionId: 's1', text: '排队消息', mode: 'followUp', origin: 'human', createdAt: 1 }],
    }
    const entries = [humanEntry('1', '第一问'), assistantEntry('2', '第一答')]
    const { host } = await renderTimeline({ conversation: { status: 'working' }, entries, live })
    assert.equal(hasCvClass(host.querySelector('[data-entry-id="2"]')), false)
    assert.equal(hasCvClass(host.querySelector('[data-entry-id="queued:s1"]')), false)
    assert.equal(hasCvClass(host.querySelector('[data-entry-id="1"]')), true)

    const scrolled: HTMLElement[] = []
    const orig = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = function () {
      scrolled.push(this)
    }
    try {
      const { host: h2 } = await renderTimeline({
        conversation: { status: 'working' },
        entries,
        live,
        highlightedEntry: { conversationId: 10, entryId: '1' },
      })
      const highlighted = h2.querySelector<HTMLElement>('[data-entry-id="1"]')
      assert.equal(hasCvClass(highlighted), false)
      assert.ok(scrolled.some((el) => el === highlighted))
    } finally {
      HTMLElement.prototype.scrollIntoView = orig
    }
  })

  test('大纲定位：先解除目标行隔离，commit 后按 heading 序数精确滚动到对应标题', async () => {
    const entries = [
      humanEntry('1', '问'),
      assistantEntry('2', '# 一级\n正文A\n## 二级目标\n正文B\n### 三级\n正文C'),
      humanEntry('3', '再问'),
      assistantEntry('4', '最新回答'),
    ]
    const { host: h1 } = await renderTimeline({ entries })
    assert.equal(hasCvClass(h1.querySelector('[data-entry-id="2"]')), true)

    const scrolled: Array<{ el: HTMLElement; wrapperClass: string }> = []
    const activeCalls: Array<OutlineAnchor | undefined> = []
    const orig = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = function () {
      scrolled.push({ el: this, wrapperClass: this.closest('[data-entry-id]')?.className ?? '' })
    }
    try {
      const { host: h2 } = await renderTimeline({
        entries,
        outlineScrollRequest: { entryId: '2', headingIndex: 1, tick: 1 },
        onActiveOutlineChange: (a) => activeCalls.push(a),
      })
      const last = scrolled.at(-1)!
      assert.ok(last !== undefined)
      assert.equal(last.el.tagName.toLowerCase(), 'h2')
      assert.match(last.el.textContent ?? '', /二级目标/)
      assert.equal(/\btl-cv-/.test(last.wrapperClass), false)
      assert.match(h2.querySelector('[data-entry-id="2"]')?.className ?? '', /entry-highlighted/)
      assert.deepEqual(activeCalls.at(-1), { entryId: '2', headingIndex: 1 })
    } finally {
      HTMLElement.prototype.scrollIntoView = orig
    }
  })

  test('IO 路径：仅相交行参与激活计算，scroll 不触发任何 getBoundingClientRect', async () => {
    await withFakeIO(FakeIntersectionObserver, async () => {
      const activeCalls: Array<OutlineAnchor | undefined> = []
      const { host } = await renderTimeline({
        entries: [humanEntry('1', '一'), humanEntry('2', '二'), humanEntry('3', '三'), humanEntry('4', '四')],
        onActiveOutlineChange: (a) => activeCalls.push(a),
      })
      const io = FakeIntersectionObserver.instances.at(-1)!
      assert.ok(io && io.root?.classList.contains('timeline-scroll'))
      assert.match(io.rootMargin, /^0px 0px -\d+px 0px$/)
      assert.equal(io.targets.size, 4)

      const anchors = [...host.querySelectorAll<HTMLElement>('[data-entry-id]')]
      io.deliver(anchors.map((target, i) => ({ target, isIntersecting: i < 3 })))
      assert.deepEqual(activeCalls.at(-1), { entryId: '3' })
      io.deliver([{ target: anchors[3]!, isIntersecting: true }])
      assert.deepEqual(activeCalls.at(-1), { entryId: '4' })
      io.deliver([{ target: anchors[3]!, isIntersecting: false }])
      assert.deepEqual(activeCalls.at(-1), { entryId: '3' })

      const origGBCR = Element.prototype.getBoundingClientRect
      Element.prototype.getBoundingClientRect = (): DOMRect => {
        throw new Error('IO 路径不应触发 getBoundingClientRect')
      }
      try {
        host.querySelector('.timeline-scroll')!.dispatchEvent(new Event('scroll'))
      } finally {
        Element.prototype.getBoundingClientRect = origGBCR
      }
    })
  })

  test('IO 路径：锚点集合变化（加载更早历史）时重绑观察器且旧实例断开', async () => {
    await withFakeIO(FakeIntersectionObserver, async () => {
      const entries = [humanEntry('1', '一'), humanEntry('2', '二')]
      const { rerender } = await renderTimeline({ entries, onActiveOutlineChange: () => {} })
      assert.equal(FakeIntersectionObserver.instances.length, 1)
      const first = FakeIntersectionObserver.instances[0]!

      const conv = makeConv(10)
      const extended = [humanEntry('0', '更早'), ...entries]
      const store = makeTestStore({
        conversations: [conv],
        conversationDetails: { 10: { ...conv, entries: extended } },
      })
      const renderWith = (detailEntries: ConversationEntry[]) =>
        rerender(
          e(
            HostStoreProviders,
            { value: store },
            e(
              ConversationTimeline,
              { conversation: conv, detailEntries, onRequestEdit: () => {}, onActiveOutlineChange: () => {} },
            ),
          ),
        )
      await renderWith(extended)
      assert.equal(first.disconnected, true)
      const second = FakeIntersectionObserver.instances.at(-1)!
      assert.notEqual(second, first)
      assert.equal(second.targets.size, 3)

      const before = FakeIntersectionObserver.instances.length
      await renderWith(extended)
      assert.equal(FakeIntersectionObserver.instances.length, before)
    })
  })

  test('无 IO 环境退化路径：rAF 节流仅测量基线下方屏幕内的行，语义同 resolveActiveOutlineEntryId', async () => {
    await withFakeIO(undefined, async () => {
      const activeCalls: Array<OutlineAnchor | undefined> = []
      const { host } = await renderTimeline({
        entries: [humanEntry('1', '一'), humanEntry('2', '二'), humanEntry('3', '三')],
        onActiveOutlineChange: (a) => activeCalls.push(a),
      })
      await flushMacrotask(50)
      assert.deepEqual(activeCalls.at(-1), { entryId: '3' })
      const before = activeCalls.length
      host.querySelector('.timeline-scroll')!.dispatchEvent(new Event('scroll'))
      await flushMacrotask(50)
      assert.equal(activeCalls.length, before)
    })
  })

  test('大纲当前项粒度：同一回合内多个标题时激活锚点精确到当前读到的标题节，任一时刻只有一个', async () => {
    await withFakeIO(FakeIntersectionObserver, async () => {
      const activeCalls: Array<OutlineAnchor | undefined> = []
      const { host } = await renderTimeline({
        entries: [
          humanEntry('1', '问'),
          assistantEntry('2', '# 第一节\n正文一\n## 第二节\n正文二'),
          humanEntry('3', '追问'),
          assistantEntry('4', '后续很长的回答\n'.repeat(400)),
        ],
        onActiveOutlineChange: (a) => activeCalls.push(a),
      })
      const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
      const headings =
        [...host.querySelectorAll<HTMLElement>(
          '[data-entry-id="2"] .msg-ai-body h1, [data-entry-id="2"] .msg-ai-body h2'
        )]
      assert.equal(headings.length, 2)
      const geo = installScrollGeometry(
        scroller,
        { scrollHeight: 12000, clientHeight: 800 },
        new Map([[headings[0]!, 600], [headings[1]!, 900]]),
      )
      try {
        geo.setScrollTop(500)
        const wrappers = [...host.querySelectorAll<HTMLElement>('[data-entry-id]')]
        FakeIntersectionObserver.instances.at(-1)!.deliver(wrappers.map((target, i) => ({
          target,
          isIntersecting: i < 2,
        })))
        assert.deepEqual(activeCalls.at(-1), { entryId: '2' })

        geo.setScrollTop(510)
        await geo.scrollAndFlush()
        assert.deepEqual(activeCalls.at(-1), { entryId: '2', headingIndex: 0 })

        geo.setScrollTop(810)
        await geo.scrollAndFlush()
        assert.deepEqual(activeCalls.at(-1), { entryId: '2', headingIndex: 1 })

        geo.setScrollTop(0)
        await geo.scrollAndFlush()
        assert.deepEqual(activeCalls.at(-1), { entryId: '2' })
      } finally {
        geo.restore()
      }
    })
  })

  test('近底阅读基线展开：贴底时末节标题即使越不过 96px 也判定为当前项，远离底部后回退到前一节', async () => {
    await withFakeIO(FakeIntersectionObserver, async () => {
      const activeCalls: Array<OutlineAnchor | undefined> = []
      const { host } = await renderTimeline({
        entries: [humanEntry('1', '问'), assistantEntry('2', '# 第一节\n正文一\n## 尾节\n正文二')],
        onActiveOutlineChange: (a) => activeCalls.push(a),
      })
      const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
      const headings =
        [...host.querySelectorAll<HTMLElement>(
          '[data-entry-id="2"] .msg-ai-body h1, [data-entry-id="2"] .msg-ai-body h2'
        )]
      const geo = installScrollGeometry(
        scroller,
        { scrollHeight: 3000, clientHeight: 800 },
        new Map([[headings[0]!, 1600], [headings[1]!, 2300]]),
      )
      try {
        geo.setScrollTop(2200)
        const wrappers = [...host.querySelectorAll<HTMLElement>('[data-entry-id]')]
        FakeIntersectionObserver.instances.at(-1)!.deliver(wrappers.map((target) => ({ target, isIntersecting: true })))
        assert.deepEqual(activeCalls.at(-1), { entryId: '2', headingIndex: 1 })

        geo.setScrollTop(1700)
        await geo.scrollAndFlush()
        assert.deepEqual(activeCalls.at(-1), { entryId: '2', headingIndex: 0 })
      } finally {
        geo.restore()
      }
    })
  })

  test('大纲跳转锁定：被点击的节点在用户滚动接管前不被滚动派生判定覆盖（含贴底情形）', async () => {
    const origScroll = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = () => {}
    try {
      await withFakeIO(FakeIntersectionObserver, async () => {
        const activeCalls: Array<OutlineAnchor | undefined> = []
        const { host } = await renderTimeline({
          entries: [
            humanEntry('1', '问'),
            assistantEntry('2', '# 第一节\n正文一\n## 第二节\n正文二'),
            humanEntry('3', '追问'),
            assistantEntry('4', '收尾回答'),
          ],
          outlineScrollRequest: { entryId: '2', headingIndex: 1, tick: 1 },
          onActiveOutlineChange: (a) => activeCalls.push(a),
        })
        assert.deepEqual(activeCalls.at(-1), { entryId: '2', headingIndex: 1 })

        const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
        const headings =
          [...host.querySelectorAll<HTMLElement>(
            '[data-entry-id="2"] .msg-ai-body h1, [data-entry-id="2"] .msg-ai-body h2'
          )]
        const geo = installScrollGeometry(
          scroller,
          { scrollHeight: 2000, clientHeight: 800 },
          new Map([[headings[0]!, -300], [headings[1]!, 0]]),
        )
        try {
          geo.setScrollTop(1200)
          const io = FakeIntersectionObserver.instances.at(-1)!
          const wrappers = [...host.querySelectorAll<HTMLElement>('[data-entry-id]')]
          io.deliver(wrappers.map((target, i) => ({ target, isIntersecting: i < 3 })))
          await geo.scrollAndFlush()
          assert.deepEqual(activeCalls.at(-1), { entryId: '2', headingIndex: 1 })
          assert.equal(activeCalls.length, 1)

          await act(async () => {
            const wheel = new Event('wheel', { bubbles: true, cancelable: false })
            Object.defineProperty(wheel, 'deltaY', { value: 120 })
            scroller.dispatchEvent(wheel)
          })
          io.deliver([{ target: wrappers[3]!, isIntersecting: false }])
          assert.deepEqual(activeCalls.at(-1), { entryId: '3' })
        } finally {
          geo.restore()
        }
      })
    } finally {
      HTMLElement.prototype.scrollIntoView = origScroll
    }
  })

  test('buildTimelineItems 回归：隔离启用前后 items 锚点序列一致（大纲/搜索不受影响）', () => {
    const entries = [
      humanEntry('1', '第一问'),
      assistantEntry('2', '# A\n\n正文\n\n## B\n\n正文'),
      humanEntry('3', '第二问'),
      assistantEntry('4', '回答'),
    ]
    assert.deepEqual(buildTimelineItems(entries).map(timelineAnchorId), ['1', '2', '3', '4'])
  })

  test('resolveCharsPerLine 与窄屏估高：保留无参桌面默认 64，移动端宽度自动收窄避免估高偏矮', () => {
    assert.equal(resolveCharsPerLine(), 64)
    assert.equal(resolveCharsPerLine(undefined), 64)
    assert.equal(resolveCharsPerLine(0), 64)
    assert.equal(resolveCharsPerLine(1200), 64)
    assert.equal(resolveCharsPerLine(375), 23)
    assert.equal(resolveCharsPerLine(320), 20)

    const mediumHuman = human('m1', 'x'.repeat(200))
    assert.equal(estimateContainmentBucket(mediumHuman), 'sm')
    assert.equal(estimateContainmentBucket(mediumHuman, { containerWidthPx: 375 }), 'md')

    const longAssistant = turn('a1', 'x'.repeat(600))
    assert.equal(estimateContainmentBucket(longAssistant), 'md')
    assert.equal(estimateContainmentBucket(longAssistant, { containerWidthPx: 375 }), 'lg')

    assert.equal(
      resolveContainmentClass(longAssistant, { releasedEntryIds: noRelease, containerWidthPx: 375 }, true),
      'tl-cv-lg',
    )
    assert.equal(
      resolveContainmentClass(mediumHuman, { releasedEntryIds: noRelease, charsPerLine: 23 }, true),
      'tl-cv-md',
    )
  })

  test('LazyMount：无 IO 与 SSR 环境直出 children；有 IO 时近视口挂载且保持不卸载', async () => {
    await withFakeIO(undefined, async () => {
      const ssrHtml = renderToString(
        e(
          LazyMount,
          {
            fallback: e('span', { className: 'lazy-ph' }, 'waiting'),
            children: e('span', { className: 'lazy-real' }, 'mounted'),
          },
        ),
      )
      assert.ok(ssrHtml.includes('lazy-real') && !ssrHtml.includes('lazy-ph'))

      await withMountedRoot(
        e(
          LazyMount,
          { fallback: e('div', { className: 'lazy-ph' }), children: e('div', { className: 'lazy-real' }, 'ready') },
        ),
        async ({ host }) => {
          assert.ok(host.querySelector('.lazy-real') !== null)
        },
      )
    })

    await withFakeIO(FakeIntersectionObserver, async () => {
      let mountCount = 0
      let unmountCount = 0
      function Probe(): React.ReactNode {
        React.useEffect(() => {
          mountCount += 1
          return () => {
            unmountCount += 1
          }
        }, [])
        return e('div', { className: 'lazy-child' }, 'loaded')
      }

      await withMountedRoot(
        e(
          LazyMount,
          { minHeight: 100, fallback: e('div', { className: 'lazy-fallback' }, 'placeholder'), children: e(Probe) },
        ),
        async ({ host }) => {
          assert.ok(host.querySelector('.lazy-fallback') !== null && host.querySelector('.lazy-child') === null)
          assert.equal(mountCount, 0)
          const io = FakeIntersectionObserver.instances[0]!
          assert.equal(FakeIntersectionObserver.instances.length, 1)
          assert.equal(io.rootMargin, '400px 0px')

          const slotEl = host.querySelector('.lazy-mount')!
          await act(async () => io.deliver([{ target: slotEl, isIntersecting: true }]))
          assert.ok(host.querySelector('.lazy-child') !== null)
          assert.equal(mountCount, 1)
          assert.equal(io.disconnected, true)

          await act(async () => io.deliver([{ target: slotEl, isIntersecting: false }]))
          assert.ok(host.querySelector('.lazy-child') !== null && unmountCount === 0 && io.root === null)
        },
      )

      FakeIntersectionObserver.instances = []
      await withMountedRoot(
        e(
          'div',
          { className: 'custom-scroll-root' },
          e(LazyMount, {
            scrollRootSelector: '.custom-scroll-root',
            fallback: e('div', { className: 'lazy-fallback-custom' }, 'placeholder'),
            children: e('div', { className: 'lazy-child-custom' }, 'loaded'),
          }),
        ),
        async ({ host }) => {
          assert.equal(FakeIntersectionObserver.instances.length, 1)
          assert.ok(FakeIntersectionObserver.instances[0]!.root === host.querySelector('.custom-scroll-root'))
        },
      )
    })
  })

  test('MarkdownView 与 ConversationTimeline：远视口内联媒体、附件图片与代码块延迟 fetch 直到接近视口', async () => {
    const fetchedUrls: string[] = []
    await withFakeIO(FakeIntersectionObserver, async () => {
      await withFetchStub(
        async (input) => {
          fetchedUrls.push(String(input))
          return new Response(
            new Blob(['img'], { type: 'image/png' }),
            { status: 200, headers: { 'content-type': 'image/png' } },
          )
        },
        async () => {
          const { host } = await renderTimeline({
            entries: [
              {
                id: '1',
                kind: 'helmx.input',
                data: {
                  id: 'in-1',
                  text: '看附件图',
                  origin: 'human',
                  attachments: [{ id: 'att-img-1', name: 'shot.png', mimeType: 'image/png', size: 120 }],
                },
                createdAt: 1000,
              },
              assistantEntry('2', '正文\n\n![内联图](artifact:art-inline-1)\n\n```ts\nconst x = 1\n```'),
            ],
          })

          assert.equal(fetchedUrls.length, 0)
          assert.ok(host.querySelector('.attachment-image-thumb') === null)
          assert.ok(host.querySelector('.lazy-mount') !== null && host.querySelector('.lazy-mount-inline') !== null)

          for (const io of FakeIntersectionObserver.instances) {
            const list = [...io.targets].map((target) => ({ target, isIntersecting: true }))
            if (list.length > 0) await act(async () => io.deliver(list))
          }
          await flushMacrotask(20)
          assert.ok(fetchedUrls.some((u) => u.includes('att-img-1')))
          assert.ok(fetchedUrls.some((u) => u.includes('art-inline-1')))
          assert.ok(host.querySelector('.code-block-wrap') !== null)
          assert.ok(!(host.querySelector('.msg-ai-body')?.innerHTML ?? '').includes('lazy-mount'))
        },
      )
    })
  })
})
