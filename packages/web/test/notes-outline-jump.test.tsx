/**
 * Regression tests for `builtin:notes` reading-mode Outline jump (`NoteOutlinePopover` & `toc.ts`).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { actClick, actKey, ensureHappyDom, flushMacrotask, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { importBuiltinClientModule, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

ensureHappyDom()

const e = React.createElement

interface HeadingItem {
  id: string
  level: 2 | 3 | 4
  text: string
  line: number
}

interface OutlineMods {
  extractMarkdownHeadings: (markdown: string) => HeadingItem[]
  NoteOutlinePopover: React.ComponentType<Record<string, unknown>>
}

let mods: OutlineMods

function mockBoxMetrics(
  el: HTMLElement,
  metrics: { scrollHeight: number; clientHeight: number; top?: number; overflowY?: string },
): void {
  if (metrics.overflowY !== undefined) el.style.overflowY = metrics.overflowY
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, get: () => metrics.scrollHeight },
    clientHeight: { configurable: true, get: () => metrics.clientHeight },
  })
  const rectTop = metrics.top ?? 0
  el.getBoundingClientRect = () =>
    ({
      top: rectTop,
      left: 0,
      right: 360,
      bottom: rectTop + metrics.clientHeight,
      width: 360,
      height: metrics.clientHeight,
      x: 0,
      y: rectTop,
      toJSON: () => ({}),
    }) as DOMRect
}

function attachScrollTopProperty(el: HTMLElement, initial = 0): { get: () => number; set: (v: number) => void } {
  let value = initial
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => value,
    set: (next: number) => {
      value = next
    },
  })
  return { get: () => value, set: (v: number) => void (value = v) }
}

function appendPositionedHeadings(
  proseHost: HTMLElement,
  headings: HeadingItem[],
  offsets: number[],
  baseTop: number,
  getScrollTop: () => number,
): void {
  for (let i = 0; i < headings.length; i += 1) {
    const h2 = document.createElement('h2')
    h2.textContent = headings[i]!.text
    const sectionTop = offsets[i]!
    h2.getBoundingClientRect = () => {
      const top = baseTop + sectionTop - getScrollTop()
      return {
        top,
        left: 0,
        right: 360,
        bottom: top + 30,
        width: 360,
        height: 30,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect
    }
    proseHost.appendChild(h2)
  }
}

async function flushAnimationFrames(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      } else {
        setTimeout(resolve, 25)
      }
    })
  })
}

const getTrigger = (host: ParentNode): HTMLButtonElement => {
  const trigger = host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')
  assert.ok(trigger !== null)
  return trigger
}

describe('notes-outline-jump', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [tocMod, outlineMod] = await Promise.all([
      importBuiltinClientModule('builtin:notes', 'toc.ts'),
      importBuiltinClientModule('builtin:notes', 'NoteOutlinePopover.tsx'),
    ])
    mods = {
      extractMarkdownHeadings: tocMod['extractMarkdownHeadings'] as OutlineMods['extractMarkdownHeadings'],
      NoteOutlinePopover: outlineMod['NoteOutlinePopover'] as OutlineMods['NoteOutlinePopover'],
    }
  })

  beforeEach(() => resetHappyDom())

  test('matches rendered prose headings without DOM ids (inline formatting, entities, images) and ignores raw-record decoys & popover self-items', async () => {
    const markdown = [
      '# Document Title',
      '## ***Architecture Overview***',
      '### ``cache `key` `` Strategy',
      '#### Alpha &amp; Beta',
      '## ![icon](badge.png) Visual Section',
    ].join('\n')

    const headings = mods.extractMarkdownHeadings(markdown)
    assert.equal(headings.length, 4)
    assert.equal(headings[0]!.text, 'Architecture Overview')
    assert.equal(headings[1]!.text, 'cache `key` Strategy')
    assert.equal(headings[2]!.text, 'Alpha &amp; Beta')

    const readerBody = document.createElement('div')
    readerBody.className = 'notes-reader-body'
    const proseHost = document.createElement('div')
    proseHost.className = 'notes-reader-prose-host'
    const rawRecord = document.createElement('div')
    rawRecord.className = 'notes-raw-record'
    const rawDecoyH2 = document.createElement('h2')
    rawDecoyH2.textContent = 'Architecture Overview'
    const scrolledElements: HTMLElement[] = []
    const attachSpy = (el: HTMLElement): void => {
      el.scrollIntoView = (() => void scrolledElements.push(el)) as typeof el.scrollIntoView
    }
    attachSpy(rawDecoyH2)
    rawRecord.appendChild(rawDecoyH2)

    const domH2 = document.createElement('h2')
    domH2.innerHTML = '<strong><em>Architecture Overview</em></strong>'
    const domH3 = document.createElement('h3')
    domH3.innerHTML = '<code>cache `key`</code> Strategy'
    const domH4 = document.createElement('h4')
    domH4.textContent = 'Alpha & Beta'
    const domImgH2 = document.createElement('h2')
    const img = document.createElement('img')
    img.alt = 'icon'
    domImgH2.append(img, document.createTextNode(' Visual Section'))

    const expectedTargets = [domH2, domH3, domH4, domImgH2]
    for (const el of expectedTargets) {
      attachSpy(el)
      proseHost.appendChild(el)
    }
    readerBody.append(rawRecord, proseHost)
    document.body.appendChild(readerBody)

    try {
      await withMountedRoot(
        e(mods.NoteOutlinePopover, {
          headings,
          locale: 'zh-CN',
          containerRef: { current: readerBody },
          portalContainer: document.body,
        }),
        async ({ host }) => {
          const trigger = getTrigger(host)
          for (let idx = 0; idx < expectedTargets.length; idx += 1) {
            await actClick(trigger)
            const options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
            assert.equal(options.length, 4)
            await actClick(options[idx])
            assert.equal(scrolledElements.length, idx + 1)
            assert.ok(scrolledElements[idx] === expectedTargets[idx])
          }
        },
      )
    } finally {
      readerBody.remove()
    }
  })

  test('never self-matches popover option buttons when containerRef is omitted', async () => {
    const headings: HeadingItem[] = [
      { id: 'intro', level: 2, text: 'Intro', line: 1 },
      { id: 'details', level: 2, text: 'Details', line: 5 },
    ]
    const h2Intro = document.createElement('h2')
    h2Intro.textContent = 'Intro'
    const h2Details = document.createElement('h2')
    h2Details.textContent = 'Details'
    let scrolledTarget: HTMLElement | null = null
    h2Details.scrollIntoView = (() => void (scrolledTarget = h2Details)) as typeof h2Details.scrollIntoView
    document.body.append(h2Intro, h2Details)

    try {
      await withMountedRoot(
        e(mods.NoteOutlinePopover, { headings, locale: 'en', portalContainer: document.body }),
        async ({ host }) => {
          await actClick(getTrigger(host))
          const options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
          let popoverOptionScrolled = false
          options[1]!.scrollIntoView = (() => void (popoverOptionScrolled = true)) as HTMLButtonElement['scrollIntoView']
          await actClick(options[1])
          assert.equal(popoverOptionScrolled, false)
          assert.ok(scrolledTarget === h2Details)
        },
      )
    } finally {
      h2Intro.remove()
      h2Details.remove()
    }
  })

  test('disambiguates duplicate heading texts across identical and mixed levels', async () => {
    const headings = mods.extractMarkdownHeadings('## Summary\n## Summary\n### Summary\n## Summary')
    assert.deepEqual(
      headings.map((h) => [h.id, h.level]),
      [
        ['summary', 2],
        ['summary-2', 2],
        ['summary-3', 3],
        ['summary-4', 2],
      ],
    )

    const container = document.createElement('div')
    const prose = document.createElement('div')
    prose.className = 'notes-reader-prose-host'
    const hits: HTMLElement[] = []
    const els = (['h2', 'h2', 'h3', 'h2'] as const).map((tag) => {
      const el = document.createElement(tag)
      el.textContent = 'Summary'
      el.scrollIntoView = (() => void hits.push(el)) as typeof el.scrollIntoView
      prose.appendChild(el)
      return el
    })
    container.appendChild(prose)
    document.body.appendChild(container)

    try {
      await withMountedRoot(
        e(
          mods.NoteOutlinePopover,
          { headings, locale: 'en', containerRef: { current: container }, portalContainer: document.body },
        ),
        async ({ host }) => {
          const trigger = getTrigger(host)
          for (const idx of [1, 2, 3]) {
            await actClick(trigger)
            await actClick(document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')[idx])
            assert.ok(hits.at(-1) === els[idx])
          }
        },
      )
    } finally {
      container.remove()
    }
  })

  test('prevents Radix onCloseAutoFocus focus snap-back to trigger on jump, but preserves focus restoration on Escape', async () => {
    const headings: HeadingItem[] = [
      { id: 'part-1', level: 2, text: 'Part 1', line: 1 },
      { id: 'part-2', level: 2, text: 'Part 2', line: 40 },
      { id: 'part-3', level: 2, text: 'Part 3', line: 80 },
    ]
    const readerBody = document.createElement('div')
    readerBody.className = 'notes-reader-body'
    mockBoxMetrics(readerBody, { scrollHeight: 2400, clientHeight: 600, top: 50, overflowY: 'auto' })
    const scroll = attachScrollTopProperty(readerBody, 0)
    readerBody.scrollTo = ((opts?: ScrollToOptions | number, y?: number) => {
      if (typeof opts === 'number') scroll.set(y ?? opts)
      else if (opts?.top !== undefined) scroll.set(opts.top)
    }) as typeof readerBody.scrollTo

    const proseHost = document.createElement('div')
    proseHost.className = 'notes-reader-prose-host'
    appendPositionedHeadings(proseHost, headings, [80, 720, 1420], 50, scroll.get)
    readerBody.appendChild(proseHost)
    document.body.appendChild(readerBody)

    try {
      await withMountedRoot(
        e(
          mods.NoteOutlinePopover,
          { headings, locale: 'zh-CN', containerRef: { current: readerBody }, portalContainer: document.body },
        ),
        async ({ host }) => {
          const trigger = getTrigger(host)
          let triggerFocusCalls = 0
          const origFocus = trigger.focus.bind(trigger)
          trigger.focus = ((options?: FocusOptions) => {
            triggerFocusCalls += 1
            if (options?.preventScroll !== true) scroll.set(0)
            origFocus(options)
          }) as typeof trigger.focus

          await actClick(trigger)
          triggerFocusCalls = 0
          const options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
          assert.equal(options.length, 3)
          await actClick(options[2])
          await flushMacrotask()
          await flushMacrotask()
          await flushAnimationFrames()

          assert.equal(triggerFocusCalls, 0)
          assert.ok(document.activeElement !== trigger)
          assert.equal(scroll.get(), 1408)

          await actClick(trigger)
          triggerFocusCalls = 0
          await actKey(document.body.querySelector<HTMLElement>('.notes-outline-popover'), 'Escape')
          await flushMacrotask()
          await flushMacrotask()
          assert.ok(triggerFocusCalls >= 1)
        },
      )
    } finally {
      readerBody.remove()
    }
  })

  test('scrolls the actual scrollable ancestor on mobile/narrow layouts and recovers via post-close rAF when first scroll is dropped', async () => {
    const headings: HeadingItem[] = [
      { id: 'sec-a', level: 2, text: 'Section A', line: 1 },
      { id: 'sec-b', level: 2, text: 'Section B', line: 30 },
      { id: 'sec-c', level: 2, text: 'Section C', line: 60 },
    ]
    const screenHostBody = document.createElement('div')
    screenHostBody.className = 'screen-host-body'
    mockBoxMetrics(screenHostBody, { scrollHeight: 2200, clientHeight: 620, top: 46, overflowY: 'auto' })
    const outerScroll = attachScrollTopProperty(screenHostBody, 0)
    const outerScrollCalls: Array<{ top: number; behavior?: ScrollBehavior }> = []
    screenHostBody.scrollTo = ((opts?: ScrollToOptions | number) => {
      if (typeof opts === 'object' && opts !== null && opts.top !== undefined) {
        outerScrollCalls.push({ top: opts.top, behavior: opts.behavior })
        if (outerScrollCalls.length >= 2) outerScroll.set(opts.top)
      }
    }) as typeof screenHostBody.scrollTo

    const readerBody = document.createElement('div')
    readerBody.className = 'notes-reader-body'
    mockBoxMetrics(readerBody, { scrollHeight: 2200, clientHeight: 2200, top: 46, overflowY: 'auto' })
    let innerScrollCalled = false
    readerBody.scrollTo = (() => void (innerScrollCalled = true)) as typeof readerBody.scrollTo

    const proseHost = document.createElement('div')
    proseHost.className = 'notes-reader-prose-host'
    appendPositionedHeadings(proseHost, headings, [60, 660, 1260], 46, outerScroll.get)
    readerBody.appendChild(proseHost)
    screenHostBody.appendChild(readerBody)
    document.body.appendChild(screenHostBody)

    try {
      await withMountedRoot(
        e(
          mods.NoteOutlinePopover,
          { headings, locale: 'zh-CN', containerRef: { current: readerBody }, portalContainer: document.body },
        ),
        async ({ host }) => {
          await actClick(getTrigger(host))
          const options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
          assert.equal(options.length, 3)
          act(() => options[2]!.click())
          assert.equal(innerScrollCalled, false)
          assert.equal(outerScrollCalls.length, 1)
          assert.deepEqual(outerScrollCalls[0], { top: 1248, behavior: 'smooth' })
          assert.equal(outerScroll.get(), 0)

          await flushAnimationFrames()
          assert.equal(outerScrollCalls.length, 2)
          assert.equal(outerScroll.get(), 1248)
        },
      )
    } finally {
      screenHostBody.remove()
    }
  })

  test('tracks active heading on scroll and upon opening an already-scrolled container', async () => {
    const headings: HeadingItem[] = [
      { id: 'h-1', level: 2, text: 'First Section', line: 1 },
      { id: 'h-2', level: 2, text: 'Second Section', line: 30 },
      { id: 'h-3', level: 2, text: 'Third Section', line: 60 },
    ]
    const readerBody = document.createElement('div')
    readerBody.className = 'notes-reader-body'
    mockBoxMetrics(readerBody, { scrollHeight: 2400, clientHeight: 600, top: 50, overflowY: 'auto' })
    const scroll = attachScrollTopProperty(readerBody, 0)
    const proseHost = document.createElement('div')
    proseHost.className = 'notes-reader-prose-host'
    appendPositionedHeadings(proseHost, headings, [40, 640, 1240], 50, scroll.get)
    readerBody.appendChild(proseHost)
    document.body.appendChild(readerBody)

    try {
      await withMountedRoot(
        e(mods.NoteOutlinePopover, {
          headings,
          activeHeadingId: 'h-1',
          locale: 'zh-CN',
          containerRef: { current: readerBody },
          portalContainer: document.body,
        }),
        async ({ host }) => {
          scroll.set(620)
          await actClick(getTrigger(host))
          let options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
          assert.equal(options[1]!.getAttribute('aria-current'), 'location')
          assert.equal(options[1]!.getAttribute('aria-selected'), 'true')

          scroll.set(1220)
          act(() => void readerBody.dispatchEvent(new Event('scroll')))
          await flushAnimationFrames()
          options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
          assert.equal(options[2]!.getAttribute('aria-current'), 'location')

          scroll.set(0)
          act(() => void readerBody.dispatchEvent(new Event('scroll')))
          await flushAnimationFrames()
          options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
          assert.equal(options[0]!.getAttribute('aria-current'), 'location')
        },
      )
    } finally {
      readerBody.remove()
    }
  })

  test('ignores touch pointerenter so mobile tap does not mutate hover selection before click', async () => {
    const headings: HeadingItem[] = [
      { id: 'one', level: 2, text: 'One', line: 1 },
      { id: 'two', level: 2, text: 'Two', line: 10 },
      { id: 'three', level: 2, text: 'Three', line: 20 },
    ]
    await withMountedRoot(
      e(mods.NoteOutlinePopover, { headings, activeHeadingId: 'one', locale: 'en', portalContainer: document.body }),
      async ({ host }) => {
        await actClick(getTrigger(host))
        const options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
        assert.equal(options[0]!.getAttribute('aria-selected'), 'true')

        act(() => void options[2]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' })))
        assert.equal(options[0]!.getAttribute('aria-selected'), 'true')
        assert.equal(options[2]!.getAttribute('aria-selected'), 'false')

        act(() => void options[2]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })))
        assert.equal(options[2]!.getAttribute('aria-selected'), 'true')
      },
    )
  })

  test('renders documentTitle "Scroll to Top" entry, supports filtering & keyboard Enter, prevents focus snap-back, clears active heading, and smoothly scrolls to top: 0', async () => {
    const headings: HeadingItem[] = [
      { id: 'sec-1', level: 2, text: 'Background', line: 1 },
      { id: 'sec-2', level: 2, text: 'Implementation', line: 40 },
    ]
    const readerBody = document.createElement('div')
    readerBody.className = 'notes-reader-body'
    mockBoxMetrics(readerBody, { scrollHeight: 2000, clientHeight: 500, top: 36, overflowY: 'auto' })
    const scroll = attachScrollTopProperty(readerBody, 920)
    const scrollCalls: Array<{ top: number; behavior?: ScrollBehavior }> = []
    readerBody.scrollTo = ((opts?: ScrollToOptions | number, y?: number) => {
      if (typeof opts === 'number') {
        const top = y ?? opts
        scrollCalls.push({ top })
        scroll.set(top)
      } else if (opts?.top !== undefined) {
        scrollCalls.push({ top: opts.top, behavior: opts.behavior })
        scroll.set(opts.top)
      }
    }) as typeof readerBody.scrollTo

    const proseHost = document.createElement('div')
    proseHost.className = 'notes-reader-prose-host'
    appendPositionedHeadings(proseHost, headings, [60, 860], 36, scroll.get)
    readerBody.appendChild(proseHost)
    document.body.appendChild(readerBody)

    try {
      await withMountedRoot(
        e(mods.NoteOutlinePopover, {
          headings,
          documentTitle: 'Architecture Guide',
          locale: 'zh-CN',
          containerRef: { current: readerBody },
          portalContainer: document.body,
        }),
        async ({ host }) => {
          const trigger = getTrigger(host)
          let triggerFocusCalls = 0
          const origFocus = trigger.focus.bind(trigger)
          trigger.focus = ((opts?: FocusOptions) => {
            triggerFocusCalls += 1
            origFocus(opts)
          }) as typeof trigger.focus

          await actClick(trigger)
          triggerFocusCalls = 0
          const topBtn = document.body.querySelector<HTMLButtonElement>('[data-outline-top="true"]')!
          assert.ok((topBtn.textContent ?? '').includes('Architecture Guide') && (topBtn.textContent ?? '').includes('回到顶部'))

          const headingItems = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item[data-heading-id]')
          assert.equal(headingItems.length, 2)
          assert.equal(headingItems[1]!.getAttribute('aria-current'), 'location')

          await actClick(topBtn)
          await flushMacrotask()
          await flushMacrotask()
          await flushAnimationFrames()

          assert.ok(document.body.querySelector('.notes-outline-popover') === null)
          assert.equal(triggerFocusCalls, 0)
          assert.equal(scroll.get(), 0)
          assert.deepEqual(scrollCalls[0], { top: 0, behavior: 'smooth' })

          await actClick(trigger)
          assert.equal(
            document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item[data-heading-id]')[1]!.getAttribute('aria-current'),
            null,
          )

          scroll.set(500)
          const popover = document.body.querySelector<HTMLElement>('.notes-outline-popover')!
          await actKey(popover, 'Home')
          assert.equal(document.body.querySelector('[data-outline-top="true"]')?.getAttribute('aria-selected'), 'true')
          await actKey(popover, 'Enter')
          await flushAnimationFrames()
          assert.equal(scroll.get(), 0)
        },
      )
    } finally {
      readerBody.remove()
    }
  })

  test('auto-centers the active .is-current heading inside .notes-outline-list on open via listEl.scrollTop without calling scrollIntoView on outer ancestors', async () => {
    const headings: HeadingItem[] = Array.from({ length: 20 }, (_, i) => ({
      id: `sec-${i + 1}`,
      level: 2,
      text: `Section ${i + 1}`,
      line: i * 10 + 1,
    }))
    await withMountedRoot(
      e(mods.NoteOutlinePopover, {
        headings,
        activeHeadingId: 'sec-15',
        documentTitle: 'Long Note',
        locale: 'en',
        portalContainer: document.body,
      }),
      async ({ host }) => {
        act(() => getTrigger(host).click())
        const listEl = document.body.querySelector<HTMLElement>('.notes-outline-list')!
        const listScroll = attachScrollTopProperty(listEl, 0)
        mockBoxMetrics(listEl, { scrollHeight: 900, clientHeight: 200, top: 100, overflowY: 'auto' })

        const currentItem = listEl.querySelector<HTMLElement>('.notes-outline-item.is-current')!
        assert.ok(currentItem !== null)
        currentItem.getBoundingClientRect = () =>
          ({
            top: 700,
            left: 0,
            right: 280,
            bottom: 736,
            width: 280,
            height: 36,
            x: 0,
            y: 700,
            toJSON: () => ({}),
          }) as DOMRect

        await flushAnimationFrames()
        assert.equal(listScroll.get(), 518)
      },
    )
  })

  test('responds to host toggle-outline (Mod+G) shortcut for owning panel, claims cancelable event, and stamps outline popover attribute', async () => {
    const headings: HeadingItem[] = [
      { id: 'intro', level: 2, text: 'Intro', line: 1 },
      { id: 'details', level: 2, text: 'Details', line: 5 },
    ]
    await withMountedRoot(
      e(
        'div',
        { 'data-helmx-panel': 'primary' },
        e(mods.NoteOutlinePopover, {
          headings,
          documentTitle: 'Shortcut Note',
          locale: 'en',
          portalContainer: document.body,
        }),
      ),
      async ({ host }) => {
        const trigger = getTrigger(host)
        assert.ok(trigger.title.includes('G'))

        const wrongPanelEv = new CustomEvent('helmx:shortcut', {
          detail: { action: 'toggle-outline', panel: 'split' },
          cancelable: true,
        })
        await act(async () => {
          window.dispatchEvent(wrongPanelEv)
        })
        assert.equal(wrongPanelEv.defaultPrevented, false)
        assert.ok(document.body.querySelector('.notes-outline-popover') === null)

        const openEv = new CustomEvent('helmx:shortcut', {
          detail: { action: 'toggle-outline', panel: 'primary' },
          cancelable: true,
        })
        await act(async () => {
          window.dispatchEvent(openEv)
        })
        assert.equal(openEv.defaultPrevented, true)
        const popover = document.body.querySelector<HTMLElement>('.notes-outline-popover')
        assert.ok(popover !== null)
        assert.equal(popover.getAttribute('data-helmx-outline-popover'), 'true')

        const closeEv = new CustomEvent('helmx:shortcut', {
          detail: { action: 'toggle-outline', panel: 'primary' },
          cancelable: true,
        })
        await act(async () => {
          window.dispatchEvent(closeEv)
        })
        assert.equal(closeEv.defaultPrevented, true)
        assert.ok(document.body.querySelector('.notes-outline-popover') === null)
      },
    )
  })
})
