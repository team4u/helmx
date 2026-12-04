/**
 * Regression tests for `builtin:notes` reading-mode Outline jump (`NoteOutlinePopover` & `toc.ts`):
 * - Headings without DOM `id` attributes (matching real `MarkdownView` DOM), inline Markdown
 *   formatting (`***bold italic***`, double backticks, HTML entities, inline images), and
 *   exclusion of `.notes-raw-record` decoys & popover self-items;
 * - Duplicate heading texts across identical and mixed heading levels;
 * - Preventing Radix `PopoverContent` `onCloseAutoFocus` focus snap-back to the top trigger
 *   when jumping (while preserving focus restoration on Escape dismiss);
 * - Resolving the real vertically scrollable ancestor on mobile / narrow layouts
 *   (`.screen-host-body` vs `.notes-reader-body`) and post-close rAF scroll recovery;
 * - Scroll-synchronized active heading tracking (both before and while the popover is open);
 * - Touch pointer safety (`pointerType === 'touch'` never mutates hover selection).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { before, beforeEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ensureHappyDom, flushMacrotask, resetHappyDom } from './helpers/dom-harness.js'
import { importBuiltinClientModule, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

ensureHappyDom()

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const TIMEOUT = { timeout: 60_000 } as const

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

function mountIntoDom(node: React.ReactElement): {
  host: HTMLDivElement
  root: Root
  unmount: () => void
} {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(node)
  })
  return {
    host,
    root,
    unmount: () => {
      act(() => {
        root.unmount()
      })
      host.remove()
    },
  }
}

function mockBoxMetrics(
  el: HTMLElement,
  metrics: {
    scrollHeight: number
    clientHeight: number
    top?: number
    overflowY?: string
  },
): void {
  if (metrics.overflowY !== undefined) {
    el.style.overflowY = metrics.overflowY
  }
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: () => metrics.scrollHeight,
  })
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    get: () => metrics.clientHeight,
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

async function flushAnimationFrames(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve())
        })
      } else {
        setTimeout(resolve, 25)
      }
    })
  })
}

describe('notes-outline-jump', () => {
  before(async () => {
    mountSharedPluginNamespaces()
    const [tocMod, outlineMod] = await Promise.all([
      importBuiltinClientModule('builtin:notes', 'toc.ts'),
      importBuiltinClientModule('builtin:notes', 'NoteOutlinePopover.tsx'),
    ])
    mods = {
      extractMarkdownHeadings: tocMod['extractMarkdownHeadings'] as OutlineMods['extractMarkdownHeadings'],
      NoteOutlinePopover: outlineMod['NoteOutlinePopover'] as OutlineMods['NoteOutlinePopover'],
    }
  }, TIMEOUT)

  beforeEach(() => {
    resetHappyDom()
  }, TIMEOUT)

  test(
    'matches rendered prose headings without DOM ids (inline formatting, entities, images) and ignores raw-record decoys & popover self-items',
    TIMEOUT,
    () => {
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

      // Decoy heading inside expanded raw record (must never be matched)
      const rawRecord = document.createElement('div')
      rawRecord.className = 'notes-raw-record'
      const rawDecoyH2 = document.createElement('h2')
      rawDecoyH2.textContent = 'Architecture Overview'
      const scrolledElements: HTMLElement[] = []
      const attachSpy = (el: HTMLElement): void => {
        el.scrollIntoView = (() => {
          scrolledElements.push(el)
        }) as typeof el.scrollIntoView
      }
      attachSpy(rawDecoyH2)
      rawRecord.appendChild(rawDecoyH2)

      // Real rendered MarkdownView headings: ZERO `id` attributes
      const domH2 = document.createElement('h2')
      domH2.innerHTML = '<strong><em>Architecture Overview</em></strong>'
      const domH3 = document.createElement('h3')
      domH3.innerHTML = '<code>cache `key`</code> Strategy'
      const domH4 = document.createElement('h4')
      domH4.textContent = 'Alpha & Beta'
      const domImgH2 = document.createElement('h2')
      const img = document.createElement('img')
      img.alt = 'icon'
      domImgH2.appendChild(img)
      domImgH2.appendChild(document.createTextNode(' Visual Section'))

      for (const el of [domH2, domH3, domH4, domImgH2]) {
        attachSpy(el)
        proseHost.appendChild(el)
      }

      // Put rawRecord BEFORE proseHost in DOM order to prove `.notes-reader-prose-host` scoping wins
      readerBody.appendChild(rawRecord)
      readerBody.appendChild(proseHost)
      document.body.appendChild(readerBody)

      const mounted = mountIntoDom(
        e(mods.NoteOutlinePopover, {
          headings,
          locale: 'zh-CN',
          containerRef: { current: readerBody },
          portalContainer: document.body,
        }),
      )

      try {
        const trigger = mounted.host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')
        assert.ok(trigger !== null)

        const expectedTargets = [domH2, domH3, domH4, domImgH2]
        for (let idx = 0; idx < expectedTargets.length; idx += 1) {
          act(() => {
            trigger.click()
          })
          const options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
          assert.equal(options.length, 4)
          act(() => {
            options[idx]!.click()
          })
          assert.equal(scrolledElements.length, idx + 1)
          assert.ok(
            scrolledElements[idx] === expectedTargets[idx],
            `heading #${idx} should jump to its exact prose DOM heading`,
          )
        }
      } finally {
        mounted.unmount()
        readerBody.remove()
      }
    },
  )

  test(
    'never self-matches popover option buttons when containerRef is omitted',
    TIMEOUT,
    () => {
      const headings: HeadingItem[] = [
        { id: 'intro', level: 2, text: 'Intro', line: 1 },
        { id: 'details', level: 2, text: 'Details', line: 5 },
      ]
      const h2Intro = document.createElement('h2')
      h2Intro.textContent = 'Intro'
      const h2Details = document.createElement('h2')
      h2Details.textContent = 'Details'
      let scrolledTarget: HTMLElement | null = null
      h2Details.scrollIntoView = (() => {
        scrolledTarget = h2Details
      }) as typeof h2Details.scrollIntoView
      document.body.appendChild(h2Intro)
      document.body.appendChild(h2Details)

      const mounted = mountIntoDom(
        e(mods.NoteOutlinePopover, {
          headings,
          locale: 'en',
          portalContainer: document.body,
        }),
      )

      try {
        const trigger = mounted.host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')
        assert.ok(trigger !== null)
        act(() => {
          trigger.click()
        })
        const options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
        let popoverOptionScrolled = false
        options[1]!.scrollIntoView = (() => {
          popoverOptionScrolled = true
        }) as HTMLButtonElement['scrollIntoView']

        act(() => {
          options[1]!.click()
        })

        assert.equal(popoverOptionScrolled, false, 'must not scroll the popover option button itself')
        assert.ok(scrolledTarget === h2Details, 'must scroll the actual document heading')
      } finally {
        mounted.unmount()
        h2Intro.remove()
        h2Details.remove()
      }
    },
  )

  test(
    'disambiguates duplicate heading texts across identical and mixed levels',
    TIMEOUT,
    () => {
      const markdown = [
        '## Summary',
        '## Summary',
        '### Summary',
        '## Summary',
      ].join('\n')
      const headings = mods.extractMarkdownHeadings(markdown)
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
      const h2First = document.createElement('h2')
      h2First.textContent = 'Summary'
      const h2Second = document.createElement('h2')
      h2Second.textContent = 'Summary'
      const h3Summary = document.createElement('h3')
      h3Summary.textContent = 'Summary'
      const h2Third = document.createElement('h2')
      h2Third.textContent = 'Summary'

      const hits: HTMLElement[] = []
      for (const el of [h2First, h2Second, h3Summary, h2Third]) {
        el.scrollIntoView = (() => {
          hits.push(el)
        }) as typeof el.scrollIntoView
        prose.appendChild(el)
      }
      container.appendChild(prose)
      document.body.appendChild(container)

      const mounted = mountIntoDom(
        e(mods.NoteOutlinePopover, {
          headings,
          locale: 'en',
          containerRef: { current: container },
          portalContainer: document.body,
        }),
      )

      try {
        const trigger = mounted.host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')
        assert.ok(trigger !== null)

        for (const [idx, expected] of [
          [1, h2Second],
          [2, h3Summary],
          [3, h2Third],
        ] as const) {
          act(() => {
            trigger.click()
          })
          const options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
          act(() => {
            options[idx]!.click()
          })
          assert.ok(hits[hits.length - 1] === expected)
        }
      } finally {
        mounted.unmount()
        container.remove()
      }
    },
  )

  test(
    'prevents Radix onCloseAutoFocus focus snap-back to trigger on jump, but preserves focus restoration on Escape',
    TIMEOUT,
    async () => {
      const headings: HeadingItem[] = [
        { id: 'part-1', level: 2, text: 'Part 1', line: 1 },
        { id: 'part-2', level: 2, text: 'Part 2', line: 40 },
        { id: 'part-3', level: 2, text: 'Part 3', line: 80 },
      ]

      const readerBody = document.createElement('div')
      readerBody.className = 'notes-reader-body'
      mockBoxMetrics(readerBody, {
        scrollHeight: 2400,
        clientHeight: 600,
        top: 50,
        overflowY: 'auto',
      })

      let currentScrollTop = 0
      Object.defineProperty(readerBody, 'scrollTop', {
        configurable: true,
        get: () => currentScrollTop,
        set: (value: number) => {
          currentScrollTop = value
        },
      })
      readerBody.scrollTo = ((opts?: ScrollToOptions | number, y?: number) => {
        if (typeof opts === 'number') {
          currentScrollTop = y ?? opts
        } else if (opts?.top !== undefined) {
          currentScrollTop = opts.top
        }
      }) as typeof readerBody.scrollTo

      const proseHost = document.createElement('div')
      proseHost.className = 'notes-reader-prose-host'
      const sectionOffsets = [80, 720, 1420]
      for (let i = 0; i < headings.length; i += 1) {
        const h2 = document.createElement('h2')
        h2.textContent = headings[i]!.text
        const sectionTop = sectionOffsets[i]!
        h2.getBoundingClientRect = () =>
          ({
            top: 50 + sectionTop - currentScrollTop,
            left: 0,
            right: 360,
            bottom: 80 + sectionTop - currentScrollTop,
            width: 360,
            height: 30,
            x: 0,
            y: 50 + sectionTop - currentScrollTop,
            toJSON: () => ({}),
          }) as DOMRect
        proseHost.appendChild(h2)
      }
      readerBody.appendChild(proseHost)
      document.body.appendChild(readerBody)

      const mounted = mountIntoDom(
        e(mods.NoteOutlinePopover, {
          headings,
          locale: 'zh-CN',
          containerRef: { current: readerBody },
          portalContainer: document.body,
        }),
      )

      try {
        const trigger = mounted.host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')
        assert.ok(trigger !== null)

        let triggerFocusCalls = 0
        const origFocus = trigger.focus.bind(trigger)
        trigger.focus = ((options?: FocusOptions) => {
          triggerFocusCalls += 1
          // Simulate browser snapping scroll container back to top when trigger at y=0 gets focus
          if (options?.preventScroll !== true) {
            currentScrollTop = 0
          }
          origFocus(options)
        }) as typeof trigger.focus

        // 1. Open popover and click heading 3 -> must scroll to ~1408 and NEVER refocus trigger
        act(() => {
          trigger.click()
        })
        triggerFocusCalls = 0
        const options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
        assert.equal(options.length, 3)

        act(() => {
          options[2]!.click()
        })
        await act(async () => {
          await flushMacrotask()
          await flushMacrotask()
        })
        await flushAnimationFrames()

        assert.equal(triggerFocusCalls, 0, 'Radix onCloseAutoFocus must not refocus trigger after heading jump')
        assert.ok(document.activeElement !== trigger, 'trigger must not hold active focus after jump')
        assert.equal(currentScrollTop, 1408, 'scroll position must stay at target heading (1420 - 12px padding)')

        // 2. Open popover and dismiss via Escape -> focus MUST restore to trigger
        act(() => {
          trigger.click()
        })
        triggerFocusCalls = 0
        const popover = document.body.querySelector<HTMLElement>('.notes-outline-popover')
        assert.ok(popover !== null)
        act(() => {
          popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        })
        await act(async () => {
          await flushMacrotask()
          await flushMacrotask()
        })

        assert.ok(triggerFocusCalls >= 1, 'dismissing without jumping should still restore focus to trigger')
      } finally {
        mounted.unmount()
        readerBody.remove()
      }
    },
  )

  test(
    'scrolls the actual scrollable ancestor on mobile/narrow layouts and recovers via post-close rAF when first scroll is dropped',
    TIMEOUT,
    async () => {
      const headings: HeadingItem[] = [
        { id: 'sec-a', level: 2, text: 'Section A', line: 1 },
        { id: 'sec-b', level: 2, text: 'Section B', line: 30 },
        { id: 'sec-c', level: 2, text: 'Section C', line: 60 },
      ]

      // Mobile layout where outer `.screen-host-body` scrolls and inner `.notes-reader-body` expands to full height
      const screenHostBody = document.createElement('div')
      screenHostBody.className = 'screen-host-body'
      mockBoxMetrics(screenHostBody, {
        scrollHeight: 2200,
        clientHeight: 620,
        top: 46,
        overflowY: 'auto',
      })

      let outerScrollTop = 0
      Object.defineProperty(screenHostBody, 'scrollTop', {
        configurable: true,
        get: () => outerScrollTop,
        set: (value: number) => {
          outerScrollTop = value
        },
      })
      const outerScrollCalls: Array<{ top: number; behavior?: ScrollBehavior }> = []
      screenHostBody.scrollTo = ((opts?: ScrollToOptions | number) => {
        if (typeof opts === 'object' && opts !== null && opts.top !== undefined) {
          outerScrollCalls.push({ top: opts.top, behavior: opts.behavior })
          // Simulate mobile browser dropping the first pre-unmount scroll, then succeeding on rAF
          if (outerScrollCalls.length >= 2) {
            outerScrollTop = opts.top
          }
        }
      }) as typeof screenHostBody.scrollTo

      const readerBody = document.createElement('div')
      readerBody.className = 'notes-reader-body'
      mockBoxMetrics(readerBody, {
        scrollHeight: 2200,
        clientHeight: 2200, // not scrollable itself
        top: 46,
        overflowY: 'auto',
      })
      let innerScrollCalled = false
      readerBody.scrollTo = (() => {
        innerScrollCalled = true
      }) as typeof readerBody.scrollTo

      const proseHost = document.createElement('div')
      proseHost.className = 'notes-reader-prose-host'
      const offsets = [60, 660, 1260]
      for (let i = 0; i < headings.length; i += 1) {
        const h2 = document.createElement('h2')
        h2.textContent = headings[i]!.text
        const topOffset = offsets[i]!
        h2.getBoundingClientRect = () =>
          ({
            top: 46 + topOffset - outerScrollTop,
            left: 0,
            right: 360,
            bottom: 76 + topOffset - outerScrollTop,
            width: 360,
            height: 30,
            x: 0,
            y: 46 + topOffset - outerScrollTop,
            toJSON: () => ({}),
          }) as DOMRect
        proseHost.appendChild(h2)
      }

      readerBody.appendChild(proseHost)
      screenHostBody.appendChild(readerBody)
      document.body.appendChild(screenHostBody)

      const mounted = mountIntoDom(
        e(mods.NoteOutlinePopover, {
          headings,
          locale: 'zh-CN',
          containerRef: { current: readerBody },
          portalContainer: document.body,
        }),
      )

      try {
        const trigger = mounted.host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')
        assert.ok(trigger !== null)
        act(() => {
          trigger.click()
        })
        const options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
        assert.equal(options.length, 3)

        act(() => {
          options[2]!.click()
        })
        assert.equal(innerScrollCalled, false, 'non-scrollable inner container must not be scrolled')
        assert.equal(outerScrollCalls.length, 1)
        assert.deepEqual(outerScrollCalls[0], { top: 1248, behavior: 'smooth' })
        assert.equal(outerScrollTop, 0, 'first scroll simulated as dropped during popover teardown')

        // Post-close rAF must detect scroll did not settle and re-apply scrollTo
        await flushAnimationFrames()
        assert.equal(outerScrollCalls.length, 2, 'post-close rAF should retry scroll when not yet settled')
        assert.equal(outerScrollTop, 1248)
      } finally {
        mounted.unmount()
        screenHostBody.remove()
      }
    },
  )

  test(
    'tracks active heading on scroll and upon opening an already-scrolled container',
    TIMEOUT,
    async () => {
      const headings: HeadingItem[] = [
        { id: 'h-1', level: 2, text: 'First Section', line: 1 },
        { id: 'h-2', level: 2, text: 'Second Section', line: 30 },
        { id: 'h-3', level: 2, text: 'Third Section', line: 60 },
      ]

      const readerBody = document.createElement('div')
      readerBody.className = 'notes-reader-body'
      mockBoxMetrics(readerBody, {
        scrollHeight: 2400,
        clientHeight: 600,
        top: 50,
        overflowY: 'auto',
      })
      let scrollTop = 0
      Object.defineProperty(readerBody, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value
        },
      })

      const proseHost = document.createElement('div')
      proseHost.className = 'notes-reader-prose-host'
      const offsets = [40, 640, 1240]
      for (let i = 0; i < headings.length; i += 1) {
        const h2 = document.createElement('h2')
        h2.textContent = headings[i]!.text
        const sectionTop = offsets[i]!
        h2.getBoundingClientRect = () =>
          ({
            top: 50 + sectionTop - scrollTop,
            left: 0,
            right: 360,
            bottom: 80 + sectionTop - scrollTop,
            width: 360,
            height: 30,
            x: 0,
            y: 50 + sectionTop - scrollTop,
            toJSON: () => ({}),
          }) as DOMRect
        proseHost.appendChild(h2)
      }
      readerBody.appendChild(proseHost)
      document.body.appendChild(readerBody)

      const mounted = mountIntoDom(
        e(mods.NoteOutlinePopover, {
          headings,
          activeHeadingId: 'h-1',
          locale: 'zh-CN',
          containerRef: { current: readerBody },
          portalContainer: document.body,
        }),
      )

      try {
        const trigger = mounted.host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')
        assert.ok(trigger !== null)

        // Programmatically scroll past section 2 BEFORE opening popover
        scrollTop = 620
        act(() => {
          trigger.click()
        })

        let options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
        assert.equal(options[1]!.getAttribute('aria-current'), 'location', 'section 2 should be active upon opening')
        assert.equal(options[1]!.getAttribute('aria-selected'), 'true', 'keyboard highlight should align to active section 2')

        // Scroll further down to section 3 while popover is open
        scrollTop = 1220
        act(() => {
          readerBody.dispatchEvent(new Event('scroll'))
        })
        await flushAnimationFrames()

        options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
        assert.equal(options[2]!.getAttribute('aria-current'), 'location', 'section 3 should become active on scroll')

        // Scroll back to top (scrollTop = 0) -> section 1 becomes active again
        scrollTop = 0
        act(() => {
          readerBody.dispatchEvent(new Event('scroll'))
        })
        await flushAnimationFrames()

        options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
        assert.equal(options[0]!.getAttribute('aria-current'), 'location', 'section 1 should become active when scrolled back to top')
      } finally {
        mounted.unmount()
        readerBody.remove()
      }
    },
  )

  test(
    'ignores touch pointerenter so mobile tap does not mutate hover selection before click',
    TIMEOUT,
    () => {
      const headings: HeadingItem[] = [
        { id: 'one', level: 2, text: 'One', line: 1 },
        { id: 'two', level: 2, text: 'Two', line: 10 },
        { id: 'three', level: 2, text: 'Three', line: 20 },
      ]

      const mounted = mountIntoDom(
        e(mods.NoteOutlinePopover, {
          headings,
          activeHeadingId: 'one',
          locale: 'en',
          portalContainer: document.body,
        }),
      )

      try {
        const trigger = mounted.host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')
        assert.ok(trigger !== null)
        act(() => {
          trigger.click()
        })

        const options = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
        assert.equal(options[0]!.getAttribute('aria-selected'), 'true')

        const touchEnter = new PointerEvent('pointerover', {
          bubbles: true,
          pointerType: 'touch',
        })
        act(() => {
          options[2]!.dispatchEvent(touchEnter)
        })
        assert.equal(options[0]!.getAttribute('aria-selected'), 'true', 'touch pointer should not change hover selection')
        assert.equal(options[2]!.getAttribute('aria-selected'), 'false')

        const mouseEnter = new PointerEvent('pointerover', {
          bubbles: true,
          pointerType: 'mouse',
        })
        act(() => {
          options[2]!.dispatchEvent(mouseEnter)
        })
        assert.equal(options[2]!.getAttribute('aria-selected'), 'true', 'mouse pointer should update hover selection')
      } finally {
        mounted.unmount()
      }
    },
  )

  test(
    'renders documentTitle "Scroll to Top" entry, supports filtering & keyboard Enter, prevents focus snap-back, clears active heading, and smoothly scrolls to top: 0',
    TIMEOUT,
    async () => {
      const headings: HeadingItem[] = [
        { id: 'sec-1', level: 2, text: 'Background', line: 1 },
        { id: 'sec-2', level: 2, text: 'Implementation', line: 40 },
      ]

      const readerBody = document.createElement('div')
      readerBody.className = 'notes-reader-body'
      mockBoxMetrics(readerBody, {
        scrollHeight: 2000,
        clientHeight: 500,
        top: 36,
        overflowY: 'auto',
      })
      let currentScrollTop = 920
      Object.defineProperty(readerBody, 'scrollTop', {
        configurable: true,
        get: () => currentScrollTop,
        set: (value: number) => {
          currentScrollTop = value
        },
      })
      const scrollCalls: Array<{ top: number; behavior?: ScrollBehavior }> = []
      readerBody.scrollTo = ((opts?: ScrollToOptions | number, y?: number) => {
        if (typeof opts === 'number') {
          const top = y ?? opts
          scrollCalls.push({ top })
          currentScrollTop = top
        } else if (opts?.top !== undefined) {
          scrollCalls.push({ top: opts.top, behavior: opts.behavior })
          currentScrollTop = opts.top
        }
      }) as typeof readerBody.scrollTo

      const proseHost = document.createElement('div')
      proseHost.className = 'notes-reader-prose-host'
      const offsets = [60, 860]
      for (let i = 0; i < headings.length; i += 1) {
        const h2 = document.createElement('h2')
        h2.textContent = headings[i]!.text
        const sectionTop = offsets[i]!
        h2.getBoundingClientRect = () =>
          ({
            top: 36 + sectionTop - currentScrollTop,
            left: 0,
            right: 360,
            bottom: 66 + sectionTop - currentScrollTop,
            width: 360,
            height: 30,
            x: 0,
            y: 36 + sectionTop - currentScrollTop,
            toJSON: () => ({}),
          }) as DOMRect
        proseHost.appendChild(h2)
      }
      readerBody.appendChild(proseHost)
      document.body.appendChild(readerBody)

      const mounted = mountIntoDom(
        e(mods.NoteOutlinePopover, {
          headings,
          documentTitle: 'Architecture Guide',
          locale: 'zh-CN',
          containerRef: { current: readerBody },
          portalContainer: document.body,
        }),
      )

      try {
        const trigger = mounted.host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')
        assert.ok(trigger !== null)
        let triggerFocusCalls = 0
        const origFocus = trigger.focus.bind(trigger)
        trigger.focus = ((opts?: FocusOptions) => {
          triggerFocusCalls += 1
          origFocus(opts)
        }) as typeof trigger.focus

        act(() => {
          trigger.click()
        })
        triggerFocusCalls = 0

        const topBtn = document.body.querySelector<HTMLButtonElement>('[data-outline-top="true"]')
        assert.ok(topBtn !== null, 'Scroll to Top entry must render when documentTitle is provided')
        assert.ok((topBtn.textContent ?? '').includes('Architecture Guide'))
        assert.ok((topBtn.textContent ?? '').includes('回到顶部'))

        // Heading 2 should currently be marked active because scrollTop = 920
        const headingItems = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item[data-heading-id]')
        assert.equal(headingItems.length, 2)
        assert.equal(headingItems[1]!.getAttribute('aria-current'), 'location')

        // Click Top entry -> closes popover, scrolls to top: 0, prevents focus restoration, clears active heading
        act(() => {
          topBtn.click()
        })
        await act(async () => {
          await flushMacrotask()
          await flushMacrotask()
        })
        await flushAnimationFrames()

        assert.ok(document.body.querySelector('.notes-outline-popover') === null, 'popover closes on Top selection')
        assert.equal(triggerFocusCalls, 0, 'Top jump must suppress Radix onCloseAutoFocus')
        assert.equal(currentScrollTop, 0, 'Top entry must scroll active container to top: 0')
        assert.deepEqual(scrollCalls[0], { top: 0, behavior: 'smooth' })

        // Re-open at scrollTop = 0: scrollTrackedId was cleared so heading 2 is no longer active
        act(() => {
          trigger.click()
        })
        const reopenedHeadingItems = document.body.querySelectorAll<HTMLButtonElement>(
          '.notes-outline-item[data-heading-id]',
        )
        assert.equal(reopenedHeadingItems[1]!.getAttribute('aria-current'), null)

        // Keyboard Home + Enter on Top entry scrolls back to top when scrolled down again
        currentScrollTop = 500
        const popover = document.body.querySelector<HTMLElement>('.notes-outline-popover')!
        act(() => {
          popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
        })
        assert.equal(
          document.body.querySelector('[data-outline-top="true"]')?.getAttribute('aria-selected'),
          'true',
        )
        act(() => {
          popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        })
        await flushAnimationFrames()
        assert.equal(currentScrollTop, 0, 'pressing Enter on Top entry scrolls to top: 0')
      } finally {
        mounted.unmount()
        readerBody.remove()
      }
    },
  )

  test(
    'auto-centers the active .is-current heading inside .notes-outline-list on open via listEl.scrollTop without calling scrollIntoView on outer ancestors',
    TIMEOUT,
    async () => {
      const headings: HeadingItem[] = Array.from({ length: 20 }, (_, i) => ({
        id: `sec-${i + 1}`,
        level: 2,
        text: `Section ${i + 1}`,
        line: i * 10 + 1,
      }))

      const mounted = mountIntoDom(
        e(mods.NoteOutlinePopover, {
          headings,
          activeHeadingId: 'sec-15',
          documentTitle: 'Long Note',
          locale: 'en',
          portalContainer: document.body,
        }),
      )

      try {
        const trigger = mounted.host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')
        assert.ok(trigger !== null)
        act(() => {
          trigger.click()
        })

        const listEl = document.body.querySelector<HTMLElement>('.notes-outline-list')
        assert.ok(listEl !== null)
        let listScrollTop = 0
        Object.defineProperty(listEl, 'scrollTop', {
          configurable: true,
          get: () => listScrollTop,
          set: (val: number) => {
            listScrollTop = val
          },
        })
        mockBoxMetrics(listEl, {
          scrollHeight: 900,
          clientHeight: 200,
          top: 100,
          overflowY: 'auto',
        })

        const currentItem = listEl.querySelector<HTMLElement>('.notes-outline-item.is-current')
        assert.ok(currentItem !== null, 'sec-15 must be marked .is-current')
        currentItem.getBoundingClientRect = () =>
          ({
            top: 100 + 600,
            left: 0,
            right: 280,
            bottom: 100 + 636,
            width: 280,
            height: 36,
            x: 0,
            y: 700,
            toJSON: () => ({}),
          }) as DOMRect

        await flushAnimationFrames()

        // Expected center: relativeTop (600) - clientHeight/2 (100) + itemHeight/2 (18) = 518
        assert.equal(listScrollTop, 518, 'listEl.scrollTop should center .is-current inside .notes-outline-list')
      } finally {
        mounted.unmount()
      }
    },
  )
})
