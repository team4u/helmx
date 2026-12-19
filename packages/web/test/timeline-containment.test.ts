import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import {
  containmentClassName, estimateContainmentBucket, resolveCharsPerLine, resolveContainmentClass,
  supportsTimelineContainment, timelineAnchorId,
} from '../src/conversation/timeline-containment-model.js'
import type { OutlineAnchor } from '../src/conversation/outline-model.js'
import { LazyMount } from '../src/ui/LazyMount.js'
import { buildTimelineItems, type AssistantTurn, type DividerItem, type HumanInputItem, type PluginCardItem, type ToolTrace } from '../src/conversation/timeline-model.js'
import type { OutlineScrollRequest } from '../src/conversation/ConversationTimeline.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { actClick, flushMacrotask, makeRect, mountDomRoot, waitForCondition, withMountedRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { makeAssistantEntry, makeConversation, makeUserEntry } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement

class FakeIO {
  static instances: FakeIO[] = []
  readonly root: Element | null
  readonly rootMargin: string
  readonly targets = new Set<Element>()
  disconnected = false
  constructor(private readonly cb: (entries: unknown[], observer: unknown) => void, options?: IntersectionObserverInit) {
    this.root = (options?.root ?? null) as Element | null
    this.rootMargin = options?.rootMargin ?? '0px'
    FakeIO.instances.push(this)
  }
  observe(t: Element) { this.targets.add(t) }
  unobserve(t: Element) { this.targets.delete(t) }
  disconnect() { this.disconnected = true; this.targets.clear() }
  deliver(entries: Array<{ target: Element; isIntersecting: boolean }>) { this.cb(entries.map((x) => ({ ...x, intersectionRatio: x.isIntersecting ? 1 : 0 })), this) }
}

async function withFakeIO<T>(impl: typeof FakeIO | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
  const prev = [...FakeIO.instances]; FakeIO.instances = []
  ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = impl
  try { return await fn() } finally { (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = saved; FakeIO.instances = prev }
}

function installScrollGeometry(sc: HTMLElement, geo: { scrollHeight: number; clientHeight: number }, headingTops: Map<Element, number>) {
  let scrollTop = 0
  const maxTop = () => Math.max(0, geo.scrollHeight - geo.clientHeight)
  Object.defineProperties(sc, {
    scrollHeight: { configurable: true, get: () => geo.scrollHeight },
    clientHeight: { configurable: true, get: () => geo.clientHeight },
    scrollTop: { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = Math.max(0, Math.min(v, maxTop())) } },
  })
  const orig = Element.prototype.getBoundingClientRect
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const b = headingTops.get(this)
    return b !== undefined ? makeRect({ top: b - scrollTop, height: 28 }) : this === sc ? makeRect({ top: 0, height: geo.clientHeight }) : orig.call(this)
  }
  return {
    setScrollTop: (t: number) => (scrollTop = Math.max(0, Math.min(t, maxTop()))),
    scrollAndFlush: () => act(async () => { sc.dispatchEvent(new Event('scroll')); await flushMacrotask(50) }),
    restore: () => { Element.prototype.getBoundingClientRect = orig },
  }
}

const div = (id: number): DividerItem => ({ kind: 'divider', key: `divider:${id}`, entryId: id, divider: 'reset' })
const human = (id: number, text: string): HumanInputItem => ({ kind: 'human', key: `human:${id}`, entryId: id, text, origin: 'human', fallback: false })
const tool = (key: string): ToolTrace => ({ key, toolName: 'bash', status: 'done', isError: false })
const turn = (id: number, text: string, extra: AssistantTurn['segments'] = []): AssistantTurn =>
  ({ kind: 'assistant', key: `turn:${id}`, entryIds: [id], segments: text === '' ? extra : [{ kind: 'text', key: `text:${id}`, text }, ...extra], live: false })
const noRelease = new Set<string>()
const hEntry = (id: number, text: string) => makeUserEntry(text, { id, createdAt: 1000 })
const aEntry = (id: number, text: string) => makeAssistantEntry(text, { id })
const hasCv = (el: Element | null | undefined) => el != null && /\btl-cv-/.test(el.className)

describe('timeline-containment', () => {
  let mounted: MountedDomRoot | undefined
  afterEach(() => { mounted?.unmount(); mounted = undefined; document.body.innerHTML = '' })

  async function renderTimeline(opts: {
    conversation?: Partial<ConversationSummary>; entries: ConversationEntry[]; live?: ConversationLive
    highlightedEntry?: { conversationId: number; entryId: number } | null; outlineScrollRequest?: OutlineScrollRequest | null; onActiveOutlineChange?: (a: OutlineAnchor | undefined) => void
  }) {
    mounted?.unmount()
    const conv = makeConversation(10, { title: '长会话', cwd: '/tmp', model: 'faux/model', completionSeq: 2, ...opts.conversation })
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 10: { ...conv, entries: opts.entries } }, ...(opts.highlightedEntry !== undefined ? { highlightedEntry: opts.highlightedEntry } : {}) })
    const tree = (detailEntries: ConversationEntry[]) => e(HostStoreProviders, { value: store }, e(ConversationTimeline, {
      conversation: conv, detailEntries, onRequestEdit: () => {}, ...(opts.live ? { live: opts.live } : {}),
      ...(opts.outlineScrollRequest !== undefined ? { outlineScrollRequest: opts.outlineScrollRequest } : {}),
      ...(opts.onActiveOutlineChange ? { onActiveOutlineChange: opts.onActiveOutlineChange } : {}),
    }))
    mounted = await mountDomRoot(tree(opts.entries))
    return { host: mounted.host, rerenderEntries: (next: ConversationEntry[]) => mounted!.rerender(tree(next)) }
  }

  test('纯模型：分桶、窄屏估高、解除隔离、锚点推导与 CSS 支持', () => {
    const card: PluginCardItem = { kind: 'plugin-card', key: 'card:1', entryId: 1, entry: { id: 1, kind: 'custom.card', data: {} }, renderer: { pluginId: 'builtin:x', spec: {} as PluginCardItem['renderer']['spec'] } }
    assert.deepEqual([
      estimateContainmentBucket(div(9)), estimateContainmentBucket(human(1, '你好')), estimateContainmentBucket(human(2, 'x'.repeat(200))),
      estimateContainmentBucket(human(3, 'x'.repeat(600))), estimateContainmentBucket(human(4, 'x'.repeat(4000))),
      estimateContainmentBucket({ ...human(5, '短'), attachments: [{ id: 'a1', name: 'f.png', mimeType: 'image/png', size: 10 }] }),
      estimateContainmentBucket(turn(6, '短')), estimateContainmentBucket(turn(7, 'x'.repeat(6000))),
      estimateContainmentBucket(turn(8, '', [{ kind: 'tool', key: 't1', tool: tool('t1') }, { kind: 'step-group', key: 'g', stepCount: 1, steps: [{ kind: 'tool', tool: tool('t2') }] }])),
      estimateContainmentBucket(card),
    ], ['xs', 'sm', 'sm', 'md', 'lg', 'md', 'sm', 'lg', 'sm', 'md'])

    assert.deepEqual((['xs', 'sm', 'md', 'lg'] as const).map(containmentClassName), ['tl-cv-xs', 'tl-cv-sm', 'tl-cv-md', 'tl-cv-lg'])
    assert.equal(resolveContainmentClass(turn(1, '正'), { releasedEntryIds: noRelease }, false), '')
    assert.match(resolveContainmentClass(turn(1, '正'), { releasedEntryIds: noRelease }, true), /^tl-cv-/)
    assert.equal(resolveContainmentClass({ ...turn(2, '流'), live: true }, { releasedEntryIds: noRelease }, true), '')
    assert.equal(resolveContainmentClass({ ...human(3, '排'), queuedMode: 'followUp' }, { releasedEntryIds: noRelease }, true), '')
    assert.equal(resolveContainmentClass(turn(4, '新'), { releasedEntryIds: noRelease, latestAssistantKey: 'turn:4' }, true), '')
    assert.match(resolveContainmentClass(turn(5, '早'), { releasedEntryIds: noRelease, latestAssistantKey: 'turn:4' }, true), /^tl-cv-/)
    assert.equal(resolveContainmentClass(human(6, '目'), { releasedEntryIds: new Set(['6']) }, true), '')
    assert.equal(resolveContainmentClass(turn(7, '目'), { releasedEntryIds: new Set(['7']) }, true), '')

    assert.deepEqual([timelineAnchorId(turn(2, '正')), timelineAnchorId({ ...turn(2, '正'), entryIds: [] }), timelineAnchorId(human(1, '文')), timelineAnchorId(div(3))], ['2', 'turn:2', '1', '3'])
    assert.deepEqual(buildTimelineItems([hEntry(1, '一'), aEntry(2, '# A\n\n## B'), hEntry(3, '二'), aEntry(4, '答')]).map(timelineAnchorId), ['1', '2', '3', '4'])
    assert.deepEqual([resolveCharsPerLine(), resolveCharsPerLine(undefined), resolveCharsPerLine(0), resolveCharsPerLine(1200), resolveCharsPerLine(375), resolveCharsPerLine(320)], [64, 64, 64, 64, 23, 20])
    assert.equal(resolveContainmentClass(turn(1, 'x'.repeat(600)), { releasedEntryIds: noRelease, containerWidthPx: 375 }, true), 'tl-cv-lg')
    assert.equal(resolveContainmentClass(human(1, 'x'.repeat(200)), { releasedEntryIds: noRelease, charsPerLine: 23 }, true), 'tl-cv-md')

    assert.equal(supportsTimelineContainment(), true)
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'CSS')
    try { Object.defineProperty(globalThis, 'CSS', { value: undefined, configurable: true }); assert.equal(supportsTimelineContainment(), false) } finally { if (desc) Object.defineProperty(globalThis, 'CSS', desc) }
  })

  test('DOM 渲染隔离类、搜索高亮与大纲定位解隔离、同回合多标题、滚动末尾与跳转锁定', async () => {
    const { host } = await renderTimeline({ entries: [hEntry(1, '短'), aEntry(2, '# 标题\n\n正'), hEntry(3, 'x'.repeat(600)), aEntry(4, 'x'.repeat(6000)), { id: 5, kind: 'pi.reset', data: {} }] })
    const rows = [...host.querySelectorAll<HTMLElement>('[data-entry-id]')]
    assert.ok(rows.length === 5 && /\btl-cv-sm\b/.test(rows[0]!.className) && /\btl-cv-sm\b/.test(rows[1]!.className) && /\btl-cv-md\b/.test(rows[2]!.className) && !hasCv(rows[3]) && /\btl-cv-xs\b/.test(rows[4]!.className))

    const live: ConversationLive = { conversationId: 10, text: '流式', tools: [], updatedAt: 5, queuedInputs: [{ id: 'q1', submissionId: 1, text: '排队', mode: 'followUp', origin: 'human', createdAt: 1 }] }
    const base = [hEntry(1, '一问'), aEntry(2, '一答')]
    const { host: hLive } = await renderTimeline({ conversation: { status: 'working' }, entries: base, live })
    assert.deepEqual([hasCv(hLive.querySelector('[data-entry-id="2"]')), hasCv(hLive.querySelector('[data-entry-id="queued:1"]')), hasCv(hLive.querySelector('[data-entry-id="1"]'))], [false, false, true])

    const scrolled: Array<{ el: HTMLElement; cls: string }> = []
    const origScroll = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = function () { scrolled.push({ el: this, cls: this.closest('[data-entry-id]')?.className ?? '' }) }
    try {
      const { host: hHi } = await renderTimeline({ conversation: { status: 'working' }, entries: base, live, highlightedEntry: { conversationId: 10, entryId: 1 } })
      const hiEl = hHi.querySelector<HTMLElement>('[data-entry-id="1"]')
      assert.ok(!hasCv(hiEl) && scrolled.some((s) => s.el === hiEl))

      const oEntries = [hEntry(1, '问'), aEntry(2, '# 一级\n## 二级目标\n### 三级'), hEntry(3, '再问'), aEntry(4, '最新')]
      assert.equal(hasCv((await renderTimeline({ entries: oEntries })).host.querySelector('[data-entry-id="2"]')), true)
      const activeCalls: Array<OutlineAnchor | undefined> = []
      const { host: hJump } = await renderTimeline({ entries: oEntries, outlineScrollRequest: { entryId: '2', headingIndex: 1, tick: 1 }, onActiveOutlineChange: (a) => activeCalls.push(a) })
      assert.ok(scrolled.at(-1)!.el.tagName.toLowerCase() === 'h2' && /二级目标/.test(scrolled.at(-1)!.el.textContent ?? '') && !/\btl-cv-/.test(scrolled.at(-1)!.cls))
      assert.ok(/entry-highlighted/.test(hJump.querySelector('[data-entry-id="2"]')?.className ?? ''))
      assert.deepEqual(activeCalls.at(-1), { entryId: '2', headingIndex: 1 })
    } finally { HTMLElement.prototype.scrollIntoView = origScroll }

    const changes: Array<OutlineAnchor | undefined> = []
    const entries = [hEntry(1, '问'), aEntry(2, '# 一节\n## 尾节'), hEntry(3, '追问')]
    const { host: readingHost } = await renderTimeline({
      entries, outlineScrollRequest: { entryId: '2', headingIndex: 0, tick: 1 }, onActiveOutlineChange: (anchor) => changes.push(anchor),
    })
    const scroller = readingHost.querySelector<HTMLElement>('.timeline-scroll')!
    const [question, reply, followUp] = [...readingHost.querySelectorAll('[data-entry-id]')]
    const [first, last] = [...reply!.querySelectorAll('h1, h2')]
    const geometry = installScrollGeometry(scroller, { scrollHeight: 3000, clientHeight: 800 }, new Map([
      [question!, 0], [reply!, 1500], [first!, 1600], [last!, 2500], [followUp!, 3100],
    ]))
    try {
      geometry.setScrollTop(2200)
      await geometry.scrollAndFlush()
      assert.deepEqual(changes.at(-1), { entryId: '2', headingIndex: 0 })
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }))
      geometry.setScrollTop(2200)
      await geometry.scrollAndFlush()
      assert.deepEqual(changes.at(-1), { entryId: '2', headingIndex: 1 })
      geometry.setScrollTop(2198)
      await geometry.scrollAndFlush()
      assert.deepEqual(changes.at(-1), { entryId: '2', headingIndex: 0 })
      geometry.setScrollTop(0)
      await geometry.scrollAndFlush()
      assert.deepEqual(changes.at(-1), { entryId: '1' })
    } finally { geometry.restore() }
  })

  test('loads the complete input and its omitted attachments only when expanded', async () => {
    const preview = { id: 'in-1', text: '预览…', origin: 'human', truncated: true }
    const entry = makeUserEntry(preview.text, { id: 1, data: preview })
    const text = '完整消息正文'
    const { truncated: _truncated, ...data } = preview
    const fullEntry = makeUserEntry(text, { id: 1, data: {
      ...data, text, attachments: [{ id: 'art-1', name: 'details.txt', mimeType: 'text/plain', size: 120 }],
    } })
    const fetched: string[] = []
    await withFetchStub(async (input) => {
      fetched.push(String(input))
      return Response.json(fullEntry)
    }, async () => {
      const { host } = await renderTimeline({ entries: [entry] })
      assert.equal(fetched.length, 0)
      const expand = [...host.querySelectorAll('.msg-human-pill button')].find(button => button.textContent === 'Show full message')
      await actClick(expand)
      await waitForCondition(() => host.querySelector('.msg-human-pill')?.textContent === text)
      assert.equal(host.querySelector('.msg-attachments-wrap .attachment-chip-name')?.textContent, 'details.txt')
      assert.deepEqual(fetched.map(url => new URL(url, 'http://localhost').pathname), ['/api/conversations/10/entries/1'])
    })
  })

  test('LazyMount 与时间线远视口内联媒体/附件图/代码块延迟加载', async () => {
    await withFakeIO(undefined, async () => {
      const ssr = renderToString(e(LazyMount, { fallback: e('span', { className: 'lazy-ph' }, 'w'), children: e('span', { className: 'lazy-real' }, 'm') }))
      assert.ok(ssr.includes('lazy-real') && !ssr.includes('lazy-ph'))
      await withMountedRoot(e(LazyMount, { fallback: e('div'), children: e('div', { className: 'lazy-real' }, 'ok') }), ({ host }) => assert.ok(host.querySelector('.lazy-real')))
    })

    await withFakeIO(FakeIO, async () => {
      let mounts = 0, unmounts = 0
      function Probe() { React.useEffect(() => { mounts += 1; return () => { unmounts += 1 } }, []); return e('div', { className: 'lazy-child' }, 'loaded') }
      await withMountedRoot(e(LazyMount, { minHeight: 100, fallback: e('div', { className: 'lazy-fallback' }), children: e(Probe) }), async ({ host }) => {
        assert.ok(host.querySelector('.lazy-fallback') && !host.querySelector('.lazy-child')); assert.equal(mounts, 0)
        const io = FakeIO.instances[0]!; assert.equal(io.rootMargin, '400px 0px')
        const slot = host.querySelector('.lazy-mount')!
        await act(async () => io.deliver([{ target: slot, isIntersecting: true }]))
        assert.ok(host.querySelector('.lazy-child') && io.disconnected); assert.equal(mounts, 1)
        await act(async () => io.deliver([{ target: slot, isIntersecting: false }]))
        assert.ok(host.querySelector('.lazy-child') && io.root === null); assert.equal(unmounts, 0)
      })

      FakeIO.instances = []
      await withMountedRoot(e('div', { className: 'custom-scroll-root' }, e(LazyMount, { scrollRootSelector: '.custom-scroll-root', fallback: e('div'), children: e('div') })), ({ host }) => {
        assert.ok(FakeIO.instances[0]!.root === host.querySelector('.custom-scroll-root'))
      })

      const fetched: string[] = []
      await withFetchStub(async (input) => {
        const url = String(input)
        const firstAttachmentRequest = url.includes('att-img-1') && !fetched.includes(url)
        fetched.push(url)
        if (firstAttachmentRequest) return new Response('Temporarily unavailable', { status: 503 })
        return new Response(new Blob(['img'], { type: 'image/png' }), { headers: { 'content-type': 'image/png' } })
      }, async () => {
        const { host } = await renderTimeline({
          entries: [
            makeUserEntry('', { id: 1, createdAt: 1000, data: { id: 'in-1', text: '', origin: 'human', attachments: [
              { id: 'att-img-1', name: 'shot.png', mimeType: 'image/png', size: 120 },
              { id: 'att-img-2', name: 'landscape.png', mimeType: 'image/png', size: 240 },
            ] } }),
            aEntry(2, '正文\n\n![内联图](artifact:art-inline-1)\n\n```ts\nconst x = 1\n```'),
          ],
        })
        const images = host.querySelector('.msg-attachments-wrap')!
        const footer = images.nextElementSibling
        assert.ok(footer !== null && footer.matches('.msg-human-footer'))
        assert.equal(footer.querySelectorAll('.msg-time-meta').length, 1)
        assert.equal(images.querySelectorAll('.lazy-mount-inline').length, 2)
        assert.ok(fetched.length === 0 && !host.querySelector('.attachment-image-thumb') && host.querySelector('.lazy-mount'))
        for (const io of FakeIO.instances) { const list = [...io.targets].map((target) => ({ target, isIntersecting: true })); if (list.length > 0) await act(async () => io.deliver(list)) }
        await waitForCondition(() => images.querySelector('.timeline-attachment-image-status button') !== null)
        assert.ok(fetched.some((u) => u.includes('att-img-1')) && fetched.some((u) => u.includes('art-inline-1')) && host.querySelector('.code-block-wrap') && !(host.querySelector('.msg-ai-body')?.innerHTML ?? '').includes('lazy-mount'))
        const retry = images.querySelector('.timeline-attachment-image-status button')!
        assert.equal(retry.textContent, 'Retry')
        await actClick(retry)
        await waitForCondition(() => images.querySelectorAll('img').length === 2)
        assert.deepEqual([...images.querySelectorAll('img')].map(image => image.alt), ['shot.png', 'landscape.png'])
        assert.equal(fetched.filter((url) => url.includes('att-img-1')).length, 2)
      })
    })
  })
})
