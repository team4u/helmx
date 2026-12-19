/**
 * Regression tests for `builtin:notes` reading-mode Outline jump (`NoteOutlinePopover` & `toc.ts`).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { actClick, actKey, actType, ensureHappyDom, flushMacrotask, makeRect, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { importBuiltinClientModule, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

ensureHappyDom()
const e = React.createElement
interface HeadingItem { id: string; level: 2 | 3 | 4; text: string; line: number }
let mods: { extractMarkdownHeadings: (md: string) => HeadingItem[]; NoteOutlinePopover: React.ComponentType<Record<string, unknown>> }

const mkHeadings = (texts: string[], step = 30): HeadingItem[] =>
  texts.map((text, i) => ({ id: text.toLowerCase().replace(/\s+/g, '-'), level: 2, text, line: i * step + 1 }))
const mockBox = (el: HTMLElement, m: { scrollHeight: number; clientHeight: number; top?: number; overflowY?: string }) => {
  if (m.overflowY) el.style.overflowY = m.overflowY
  Object.defineProperties(el, { scrollHeight: { configurable: true, get: () => m.scrollHeight }, clientHeight: { configurable: true, get: () => m.clientHeight } })
  el.getBoundingClientRect = () => makeRect(360, m.clientHeight, { top: m.top ?? 0 })
}
const attachScrollTop = (el: HTMLElement, initial = 0) => {
  let value = initial
  Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => value, set: (v: number) => { value = v } })
  return { get: () => value, set: (v: number) => void (value = v) }
}
const appendHeadings = (host: HTMLElement, headings: HeadingItem[], offsets: number[], baseTop: number, getScroll: () => number) => {
  headings.forEach((h, i) => {
    const el = Object.assign(document.createElement('h2'), { textContent: h.text })
    el.getBoundingClientRect = () => makeRect(360, 30, { top: baseTop + offsets[i]! - getScroll() })
    host.appendChild(el)
  })
}
const flushRaf = () => act(async () => new Promise<void>((r) => typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => requestAnimationFrame(() => r())) : setTimeout(r, 25)))
const getTrigger = (host: ParentNode): HTMLButtonElement => { const t = host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]'); assert.ok(t !== null); return t }
const getOptions = () => document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')

function createReaderBox(opts: { headings: HeadingItem[]; offsets: number[]; scrollHeight: number; clientHeight: number; top: number; initialScroll?: number }) {
  const readerBody = Object.assign(document.createElement('div'), { className: 'notes-reader-body' })
  mockBox(readerBody, { scrollHeight: opts.scrollHeight, clientHeight: opts.clientHeight, top: opts.top, overflowY: 'auto' })
  const scroll = attachScrollTop(readerBody, opts.initialScroll ?? 0)
  const scrollCalls: Array<{ top: number; behavior?: ScrollBehavior }> = []
  readerBody.scrollTo = ((arg?: ScrollToOptions | number, y?: number) => {
    if (typeof arg === 'number') { const top = y ?? arg; scrollCalls.push({ top }); scroll.set(top) }
    else if (arg?.top !== undefined) { scrollCalls.push({ top: arg.top, behavior: arg.behavior }); scroll.set(arg.top) }
  }) as typeof readerBody.scrollTo
  const proseHost = Object.assign(document.createElement('div'), { className: 'notes-reader-prose-host' })
  appendHeadings(proseHost, opts.headings, opts.offsets, opts.top, scroll.get)
  readerBody.appendChild(proseHost); document.body.appendChild(readerBody)
  return { readerBody, proseHost, scroll, scrollCalls }
}

describe('notes-outline-jump', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [tocMod, outlineMod] = await Promise.all([importBuiltinClientModule('builtin:notes', 'toc.ts'), importBuiltinClientModule('builtin:notes', 'NoteOutlinePopover.tsx')])
    mods = { extractMarkdownHeadings: tocMod['extractMarkdownHeadings'] as typeof mods.extractMarkdownHeadings, NoteOutlinePopover: outlineMod['NoteOutlinePopover'] as typeof mods.NoteOutlinePopover }
  })
  beforeEach(() => resetHappyDom())

  test('matches rendered prose headings without DOM ids (inline formatting, entities, images) and ignores raw-record decoys & popover self-items', async () => {
    const headings = mods.extractMarkdownHeadings('# Document Title\n## ***Architecture Overview***\n### ``cache `key` `` Strategy\n#### Alpha &amp; Beta\n## ![icon](badge.png) Visual Section')
    assert.deepEqual(headings.map((h) => h.text), ['Document Title', 'Architecture Overview', 'cache `key` Strategy', 'Alpha & Beta', 'icon Visual Section'])

    const readerBody = Object.assign(document.createElement('div'), { className: 'notes-reader-body' })
    const proseHost = Object.assign(document.createElement('div'), { className: 'notes-reader-prose-host' })
    const rawRecord = Object.assign(document.createElement('div'), { className: 'notes-raw-record' })
    const scrolled: HTMLElement[] = []
    const spy = <T extends HTMLElement>(el: T): T => { el.scrollIntoView = (() => void scrolled.push(el)) as typeof el.scrollIntoView; return el }
    rawRecord.appendChild(spy(Object.assign(document.createElement('h2'), { textContent: 'Architecture Overview' })))
    const domImgH2 = document.createElement('h2'); domImgH2.append(Object.assign(document.createElement('img'), { alt: 'icon' }), document.createTextNode(' Visual Section'))
    const expected = [
      Object.assign(document.createElement('h1'), { textContent: 'Document Title' }),
      Object.assign(document.createElement('h2'), { innerHTML: '<strong><em>Architecture Overview</em></strong>' }),
      Object.assign(document.createElement('h3'), { innerHTML: '<code>cache `key`</code> Strategy' }),
      Object.assign(document.createElement('h4'), { textContent: 'Alpha & Beta' }), domImgH2,
    ].map(spy)
    proseHost.append(...expected); readerBody.append(rawRecord, proseHost); document.body.appendChild(readerBody)
    try {
      await withMountedRoot(e(mods.NoteOutlinePopover, { headings, locale: 'zh-CN', containerRef: { current: readerBody }, portalContainer: document.body }), async ({ host }) => {
        for (let i = 0; i < expected.length; i += 1) {
          await actClick(getTrigger(host))
          const opts = getOptions(); assert.equal(opts.length, expected.length)
          await actClick(opts[i]); assert.ok(scrolled.length === i + 1 && scrolled[i] === expected[i])
        }
      })
    } finally { readerBody.remove() }
  })

  test('never self-matches popover option buttons when containerRef is omitted', async () => {
    const headings = mkHeadings(['Intro', 'Details'], 4)
    const [h2Intro, h2Details] = [Object.assign(document.createElement('h2'), { textContent: 'Intro' }), Object.assign(document.createElement('h2'), { textContent: 'Details' })]
    let scrolledTarget: HTMLElement | null = null
    h2Details.scrollIntoView = (() => void (scrolledTarget = h2Details)) as typeof h2Details.scrollIntoView
    document.body.append(h2Intro, h2Details)
    try {
      await withMountedRoot(e(mods.NoteOutlinePopover, { headings, locale: 'en', portalContainer: document.body }), async ({ host }) => {
        await actClick(getTrigger(host))
        const opts = getOptions(); let selfScrolled = false
        opts[1]!.scrollIntoView = (() => void (selfScrolled = true)) as HTMLButtonElement['scrollIntoView']
        await actClick(opts[1]); assert.ok(!selfScrolled && scrolledTarget === h2Details)
      })
    } finally { h2Intro.remove(); h2Details.remove() }
  })

  test('disambiguates duplicate heading texts across identical and mixed levels', async () => {
    const headings = mods.extractMarkdownHeadings('## Summary\n## Summary\n### Summary\n## Summary')
    assert.deepEqual(headings.map((h) => [h.id, h.level]), [['summary', 2], ['summary-1', 2], ['summary-2', 3], ['summary-3', 2]])
    const container = document.createElement('div'); const prose = Object.assign(document.createElement('div'), { className: 'notes-reader-prose-host' })
    const hits: HTMLElement[] = []
    const els = (['h2', 'h2', 'h3', 'h2'] as const).map((tag) => {
      const el = Object.assign(document.createElement(tag), { textContent: 'Summary' })
      el.scrollIntoView = (() => void hits.push(el)) as typeof el.scrollIntoView; prose.appendChild(el); return el
    })
    container.appendChild(prose); document.body.appendChild(container)
    try {
      await withMountedRoot(e(mods.NoteOutlinePopover, { headings, locale: 'en', containerRef: { current: container }, portalContainer: document.body }), async ({ host }) => {
        for (const idx of [1, 2, 3]) { await actClick(getTrigger(host)); await actClick(getOptions()[idx]); assert.ok(hits.at(-1) === els[idx]) }
      })
    } finally { container.remove() }
  })

  test('prevents Radix onCloseAutoFocus focus snap-back to trigger on jump, but preserves focus restoration on Escape', async () => {
    const headings = mkHeadings(['Part 1', 'Part 2', 'Part 3'], 40)
    const { readerBody, scroll } = createReaderBox({ headings, offsets: [80, 720, 1420], scrollHeight: 2400, clientHeight: 600, top: 50 })
    try {
      await withMountedRoot(e(mods.NoteOutlinePopover, { headings, locale: 'zh-CN', containerRef: { current: readerBody }, portalContainer: document.body }), async ({ host }) => {
        const trigger = getTrigger(host); let focusCalls = 0; const origFocus = trigger.focus.bind(trigger)
        trigger.focus = ((opts?: FocusOptions) => { focusCalls += 1; if (opts?.preventScroll !== true) scroll.set(0); origFocus(opts) }) as typeof trigger.focus
        await actClick(trigger); focusCalls = 0
        assert.equal(getOptions().length, 3); await actClick(getOptions()[2])
        await flushMacrotask(); await flushMacrotask(); await flushRaf()
        assert.ok(focusCalls === 0 && document.activeElement !== trigger && scroll.get() === 1408)

        await actClick(trigger); focusCalls = 0
        await actKey(document.body.querySelector<HTMLElement>('.notes-outline-popover'), 'Escape')
        await flushMacrotask(); await flushMacrotask(); assert.ok(focusCalls >= 1)
      })
    } finally { readerBody.remove() }
  })

  test('scrolls the actual scrollable ancestor on mobile/narrow layouts and recovers via post-close rAF when first scroll is dropped', async () => {
    const headings = mkHeadings(['Section A', 'Section B', 'Section C'])
    const screenHostBody = Object.assign(document.createElement('div'), { className: 'screen-host-body' })
    mockBox(screenHostBody, { scrollHeight: 2200, clientHeight: 620, top: 46, overflowY: 'auto' })
    const outerScroll = attachScrollTop(screenHostBody, 0)
    const outerCalls: Array<{ top: number; behavior?: ScrollBehavior }> = []
    screenHostBody.scrollTo = ((opts?: ScrollToOptions | number) => {
      if (typeof opts === 'object' && opts !== null && opts.top !== undefined) { outerCalls.push({ top: opts.top, behavior: opts.behavior }); if (outerCalls.length >= 2) outerScroll.set(opts.top) }
    }) as typeof screenHostBody.scrollTo
    const readerBody = Object.assign(document.createElement('div'), { className: 'notes-reader-body' })
    mockBox(readerBody, { scrollHeight: 2200, clientHeight: 2200, top: 46, overflowY: 'auto' })
    let innerCalled = false; readerBody.scrollTo = (() => void (innerCalled = true)) as typeof readerBody.scrollTo
    const proseHost = Object.assign(document.createElement('div'), { className: 'notes-reader-prose-host' })
    appendHeadings(proseHost, headings, [60, 660, 1260], 46, outerScroll.get)
    readerBody.appendChild(proseHost); screenHostBody.appendChild(readerBody); document.body.appendChild(screenHostBody)
    try {
      await withMountedRoot(e(mods.NoteOutlinePopover, { headings, locale: 'zh-CN', containerRef: { current: readerBody }, portalContainer: document.body }), async ({ host }) => {
        await actClick(getTrigger(host)); const opts = getOptions(); assert.equal(opts.length, 3)
        act(() => opts[2]!.click())
        assert.ok(!innerCalled && outerScroll.get() === 0); assert.deepEqual(outerCalls, [{ top: 1248, behavior: 'smooth' }])
        await flushRaf(); assert.ok(outerCalls.length === 2 && outerScroll.get() === 1248)
      })
    } finally { screenHostBody.remove() }
  })

  test('tracks active heading on scroll and upon opening an already-scrolled container', async () => {
    const headings: HeadingItem[] = [{ id: 'h-1', level: 2, text: 'First Section', line: 1 }, { id: 'h-2', level: 2, text: 'Second Section', line: 30 }, { id: 'h-3', level: 2, text: 'Third Section', line: 60 }]
    const { readerBody, scroll } = createReaderBox({ headings, offsets: [40, 640, 1240], scrollHeight: 2400, clientHeight: 600, top: 50 })
    try {
      await withMountedRoot(e(mods.NoteOutlinePopover, { headings, activeHeadingId: 'h-1', locale: 'zh-CN', containerRef: { current: readerBody }, portalContainer: document.body }), async ({ host }) => {
        scroll.set(620); await actClick(getTrigger(host))
        assert.ok(getOptions()[1]!.getAttribute('aria-current') === 'location' && getOptions()[1]!.closest('[role=treeitem]')?.getAttribute('aria-selected') === 'true')
        for (const [pos, idx] of [[1800, 2], [0, 0]] as const) {
          scroll.set(pos); act(() => void readerBody.dispatchEvent(new Event('scroll'))); await flushRaf()
          assert.equal(getOptions()[idx]!.getAttribute('aria-current'), 'location')
        }
      })
    } finally { readerBody.remove() }
  })

  test('ignores touch pointerenter so mobile tap does not mutate hover selection before click', async () => {
    await withMountedRoot(e(mods.NoteOutlinePopover, { headings: mkHeadings(['One', 'Two', 'Three'], 10), activeHeadingId: 'one', locale: 'en', portalContainer: document.body }), async ({ host }) => {
      await actClick(getTrigger(host)); const opts = getOptions()
      assert.equal(opts[0]!.closest('[role=treeitem]')?.getAttribute('aria-selected'), 'true')
      act(() => void opts[2]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' })))
      assert.ok(opts[0]!.closest('[role=treeitem]')?.getAttribute('aria-selected') === 'true' && opts[2]!.closest('[role=treeitem]')?.getAttribute('aria-selected') === 'false')
      act(() => void opts[2]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })))
      assert.equal(opts[2]!.closest('[role=treeitem]')?.getAttribute('aria-selected'), 'true')
    })
  })

  test('renders documentTitle "Scroll to Top" entry, supports keyboard Home/Enter, prevents focus snap-back, clears active heading, and smoothly scrolls to top: 0', async () => {
    const headings = mkHeadings(['Background', 'Implementation'], 40)
    const { readerBody, scroll, scrollCalls } = createReaderBox({ headings, offsets: [60, 860], scrollHeight: 2000, clientHeight: 500, top: 36, initialScroll: 920 })
    try {
      await withMountedRoot(e(mods.NoteOutlinePopover, { headings, documentTitle: 'Architecture Guide', locale: 'zh-CN', containerRef: { current: readerBody }, portalContainer: document.body }), async ({ host }) => {
        const trigger = getTrigger(host); let focusCalls = 0; const origFocus = trigger.focus.bind(trigger)
        trigger.focus = ((opts?: FocusOptions) => { focusCalls += 1; origFocus(opts) }) as typeof trigger.focus
        await actClick(trigger); focusCalls = 0
        const topBtn = document.body.querySelector<HTMLButtonElement>('[data-outline-top="true"]')!
        assert.ok((topBtn.textContent ?? '').includes('Architecture Guide') && (topBtn.textContent ?? '').includes('回到顶部'))
        const items = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item[data-heading-id]')
        assert.ok(items.length === 2 && items[1]!.getAttribute('aria-current') === 'location')

        await actClick(topBtn); await flushMacrotask(); await flushMacrotask(); await flushRaf()
        assert.ok(document.body.querySelector('.notes-outline-popover') === null && focusCalls === 0 && scroll.get() === 0)
        assert.deepEqual(scrollCalls[0], { top: 0, behavior: 'smooth' })

        await actClick(trigger)
        assert.equal(document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item[data-heading-id]')[1]!.getAttribute('aria-current'), null)
        scroll.set(500); const popover = document.body.querySelector<HTMLElement>('.notes-outline-popover')!
        await actKey(popover, 'Home'); assert.equal(document.body.querySelector('[data-outline-top="true"]')?.closest('[role=treeitem]')?.getAttribute('aria-selected'), 'true')
        await actKey(popover, 'Enter'); await flushRaf(); assert.equal(scroll.get(), 0)
      })
    } finally { readerBody.remove() }
  })

  test('auto-centers the active .is-current heading inside .notes-outline-list on open via listEl.scrollTop', async () => {
    const headings: HeadingItem[] = Array.from({ length: 20 }, (_, i) => ({ id: `sec-${i + 1}`, level: 2, text: `Section ${i + 1}`, line: i * 10 + 1 }))
    await withMountedRoot(e(mods.NoteOutlinePopover, { headings, activeHeadingId: 'sec-15', documentTitle: 'Long Note', locale: 'en', portalContainer: document.body }), async ({ host }) => {
      act(() => getTrigger(host).click())
      const listEl = document.body.querySelector<HTMLElement>('.notes-outline-list')!
      const listScroll = attachScrollTop(listEl, 0); mockBox(listEl, { scrollHeight: 900, clientHeight: 200, top: 100, overflowY: 'auto' })
      const cur = listEl.querySelector<HTMLElement>('.notes-outline-item.is-current')!; assert.ok(cur !== null)
      cur.getBoundingClientRect = () => makeRect(280, 36, { top: 700 })
      await flushRaf(); assert.equal(listScroll.get(), 518)
      listScroll.set(100)
      await act(async () => { listEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })); await flushRaf() })
      assert.equal(listScroll.get(), 100)
    })
  })

  test('folds a branch locally and searches hidden headings with their ancestors', async () => {
    const [overview, details, summary] = mkHeadings(['Overview', 'Details', 'Summary'])
    const headings = [overview!, { ...details!, level: 4 }, summary!]
    const jumps: string[] = []
    await withMountedRoot(e(mods.NoteOutlinePopover, {
      headings, activeHeadingId: 'details', locale: 'en', portalContainer: document.body,
      onSelectHeading: (heading: HeadingItem) => { jumps.push(heading.id); return true },
    }), async ({ host }) => {
      await actClick(getTrigger(host))
      const branch = getOptions()[0]!.closest('[role=treeitem]')!
      const toggle = branch.querySelector<HTMLButtonElement>('[data-outline-toggle]')!
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      await actClick(toggle)
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      assert.deepEqual([...getOptions()].map((row) => [row.textContent, row.getAttribute('aria-current')]), [['Overview', 'location'], ['Summary', null]])
      await actKey(getOptions()[0], 'ArrowDown')
      assert.ok(document.activeElement === getOptions()[1])
      const search = document.querySelector<HTMLInputElement>('.notes-outline-popover input')!
      await actType(search, 'Details')
      assert.deepEqual([...getOptions()].map((row) => [row.textContent, row.closest('[role=treeitem]')?.getAttribute('aria-level')]), [['Overview', '1'], ['Details', '2']])
      await actKey(search, 'Enter')
      assert.deepEqual(jumps, ['details'])
      await actClick(getTrigger(host))
      assert.deepEqual([...getOptions()].map((row) => [row.textContent, row.getAttribute('aria-current')]), [['Overview', null], ['Details', 'location'], ['Summary', null]])
      await actClick(getOptions()[0]!.closest('[role=treeitem]')!.querySelector<HTMLButtonElement>('[data-outline-toggle]'))
      assert.deepEqual([...getOptions()].map((row) => row.textContent), ['Overview', 'Summary'])
    })
  })

  test('responds to host toggle-outline (Mod+G) shortcut for owning panel, claims cancelable event, and stamps outline popover attribute', async () => {
    const send = async (panel: string) => { const ev = new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-outline', panel }, cancelable: true }); await act(async () => { window.dispatchEvent(ev) }); return ev }
    await withMountedRoot(e('div', { 'data-helmx-panel': 'primary' }, e(mods.NoteOutlinePopover, { headings: mkHeadings(['Intro', 'Details'], 4), documentTitle: 'Shortcut Note', locale: 'en', portalContainer: document.body })), async ({ host }) => {
      assert.ok(getTrigger(host).title.includes('G'))
      assert.ok(!(await send('split')).defaultPrevented && document.body.querySelector('.notes-outline-popover') === null)
      assert.equal((await send('primary')).defaultPrevented, true)
      assert.equal(document.body.querySelector<HTMLElement>('.notes-outline-popover')?.getAttribute('data-helmx-outline-popover'), 'true')
      assert.ok((await send('primary')).defaultPrevented && document.body.querySelector('.notes-outline-popover') === null)
    })
  })

  test('keeps keyboard selection stable against late scroll updates and stationary mouse hover', async () => {
    const headings = mkHeadings(['Overview', 'Architecture Details', 'Verification'], 20)
    const { readerBody, scroll } = createReaderBox({ headings, offsets: [40, 320, 680], scrollHeight: 1400, clientHeight: 400, top: 36, initialScroll: 0 })
    try {
      await withMountedRoot(e(mods.NoteOutlinePopover, { headings, documentTitle: 'Spec Doc', locale: 'zh-CN', containerRef: { current: readerBody }, portalContainer: document.body }), async ({ host }) => {
        await actClick(getTrigger(host))
        const popover = document.body.querySelector<HTMLElement>('.notes-outline-popover')!
        const opts = Array.from(popover.querySelectorAll<HTMLButtonElement>('.notes-outline-item'))
        assert.equal(opts.length, 4)

        await actKey(popover, 'ArrowDown')
        assert.equal(opts[2]!.closest('[role=treeitem]')?.getAttribute('aria-selected'), 'true')

        // Late scroll event from the document while popover is open must not yank keyboard selection back.
        scroll.set(700)
        await act(async () => { readerBody.dispatchEvent(new Event('scroll')); await flushRaf() })
        assert.equal(opts[2]!.closest('[role=treeitem]')?.getAttribute('aria-selected'), 'true')

        // Synthetic pointerenter from stationary mouse during keyboard navigation must not steal selection.
        await act(async () => {
          opts[0]!.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse', clientX: 80, clientY: 120, bubbles: false }))
        })
        assert.equal(opts[2]!.closest('[role=treeitem]')?.getAttribute('aria-selected'), 'true')

        // Real mouse displacement unlocks hover and syncs the hovered row.
        await act(async () => {
          opts[1]!.dispatchEvent(new MouseEvent('mousemove', { clientX: 84, clientY: 120, bubbles: true }))
        })
        assert.equal(opts[1]!.closest('[role=treeitem]')?.getAttribute('aria-selected'), 'true')
      })
    } finally { readerBody.remove() }
  })
})
