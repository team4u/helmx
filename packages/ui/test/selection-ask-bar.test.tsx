import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act, useRef } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { ModalDialog, ScreenHostContext, SelectionAskBar, useSelectionAsk } from '../src/index.js'
import { actClick, actKey, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement
const EMOJI_RE = /\p{Extended_Pictographic}/u

afterEach(() => resetHappyDom())

describe('SelectionAskBar & useSelectionAsk', () => {
  test('registers SelectionAskBar and useSelectionAsk in UI_SHARED_EXPORTS and supports SSR', () => {
    const shared = UI_SHARED_EXPORTS as readonly string[]
    assert.ok(shared.includes('SelectionAskBar'))
    assert.ok(shared.includes('useSelectionAsk'))

    const html = renderToString(
      <SelectionAskBar
        open
        selectionText="Important excerpt"
        placement="floating"
        anchorRect={{ top: 120, bottom: 142, left: 240 }}
        locale="en"
        onAskSelection={() => {}}
      />,
    )
    assert.match(html, /data-helmx-selection-bar="true"/)
    assert.match(html, /data-placement="floating"/)
    assert.match(html, /Ask AI/)
    assert.ok(!EMOJI_RE.test(html))
  })

  test('renders floating 28px sm Ask AI action, clamps edges/top-flip, measures real width, supports bottom-dock dismiss, and preserves selection on pointerdown', async () => {
    const asked: string[] = []
    let dismissed = 0
    const onAskSelection = (text: string) => asked.push(text)
    const onDismiss = () => {
      dismissed += 1
    }

    await withMountedRoot(
      e(SelectionAskBar, { open: false, selectionText: 'Important insight', locale: 'zh-CN', onAskSelection }),
      ({ host }) => assert.equal(host.innerHTML, ''),
    )

    const origInnerWidth = window.innerWidth
    const origInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true })
    try {
      await withMountedRoot(
        e(SelectionAskBar, {
          open: true,
          selectionText: '  Important insight  ',
          placement: 'floating',
          anchorRect: { top: 120, bottom: 142, left: 240 },
          locale: 'zh-CN',
          askTitle: '问 AI (A)',
          onAskSelection,
          onDismiss,
        }),
        async ({ host, rerender }) => {
          const toolbar = host.querySelector<HTMLElement>('[data-helmx-selection-bar="true"]')!
          assert.equal(toolbar.getAttribute('data-placement'), 'floating')
          assert.ok(toolbar.className.includes('helmx-selection-ask-bar--floating'))
          assert.equal(toolbar.style.getPropertyValue('--helmx-sel-top'), '76px')
          assert.equal(toolbar.style.getPropertyValue('--helmx-sel-left'), '240px')
          assert.equal(toolbar.style.top, '')
          assert.equal(toolbar.style.left, '')

          const buttons = host.querySelectorAll<HTMLButtonElement>('button')
          assert.equal(buttons.length, 1)
          assert.ok(buttons[0]!.textContent?.includes('问 AI'))
          assert.equal(buttons[0]!.title, '问 AI (A)')
          assert.ok(!EMOJI_RE.test(host.textContent ?? ''))

          for (const btn of buttons) {
            const pdEvent = new Event('pointerdown', { bubbles: true, cancelable: true })
            act(() => void btn.dispatchEvent(pdEvent))
            assert.equal(pdEvent.defaultPrevented, true)
            const mdEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
            act(() => void btn.dispatchEvent(mdEvent))
            assert.equal(mdEvent.defaultPrevented, true)
          }

          await actClick(buttons[0]!)
          assert.deepEqual(asked, ['Important insight'])
          await actKey(document, 'Escape')
          assert.equal(dismissed, 1)

          await rerender(
            e(SelectionAskBar, {
              open: true,
              selectionText: 'Near top-right edge',
              placement: 'floating',
              anchorRect: { top: 20, bottom: 42, left: 980 },
              locale: 'zh-CN',
              onAskSelection,
              onDismiss,
            }),
          )
          const clampedToolbar = host.querySelector<HTMLElement>('[data-helmx-selection-bar="true"]')!
          assert.equal(clampedToolbar.style.getPropertyValue('--helmx-sel-top'), '50px')
          assert.equal(clampedToolbar.style.getPropertyValue('--helmx-sel-left'), '912px')

          await rerender(
            e(SelectionAskBar, {
              open: true,
              selectionText: 'Mobile touch selection',
              placement: 'bottom-dock',
              anchorRect: { top: 120, bottom: 142, left: 240 },
              locale: 'zh-CN',
              onAskSelection,
              onDismiss,
            }),
          )
          const dockToolbar = host.querySelector<HTMLElement>('[data-helmx-selection-bar="true"]')!
          assert.equal(dockToolbar.getAttribute('data-placement'), 'bottom-dock')
          assert.ok(dockToolbar.className.includes('helmx-selection-ask-bar--bottom-dock'))
          assert.equal(dockToolbar.style.getPropertyValue('--helmx-sel-top'), '')
          assert.equal(dockToolbar.style.getPropertyValue('--helmx-sel-left'), '')

          const dockButtons = host.querySelectorAll<HTMLButtonElement>('button')
          assert.equal(dockButtons.length, 2)
          const dismissPd = new Event('pointerdown', { bubbles: true, cancelable: true })
          act(() => {
            dockButtons[1]!.dispatchEvent(dismissPd)
            dockButtons[1]!.click()
          })
          assert.equal(dismissPd.defaultPrevented, true)
          assert.equal(dismissed, 2)
        },
      )
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true })
    }
  })

  test('stack-aware Escape: dismisses bar inside ModalDialog without closing modal, yields to popovers, inactive tabs, foreign panels, and IME', async () => {
    let modalClosed = 0
    let barDismissed = 0

    await withMountedRoot(
      <ModalDialog open inline title="Preview" onClose={() => { modalClosed += 1 }}>
        <div id="inside-modal">Preview body</div>
        <SelectionAskBar
          open
          selectionText="Selected line"
          locale="en"
          onAskSelection={() => {}}
          onDismiss={() => { barDismissed += 1 }}
        />
      </ModalDialog>,
      async ({ host, rerender }) => {
        // 1) With IME composition active, SelectionAskBar must ignore Escape (and ModalDialog ignores IME too).
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
        })
        assert.equal(barDismissed, 0)
        assert.equal(modalClosed, 0)

        // 2) Without higher popovers, Escape dismisses SelectionAskBar first without closing ModalDialog.
        const target = host.querySelector('#inside-modal')!
        await actKey(target, 'Escape')
        assert.equal(barDismissed, 1)
        assert.equal(modalClosed, 0, 'Escape while SelectionAskBar is open must not close owning ModalDialog')

        // 3) Once SelectionAskBar is closed, the next Escape closes ModalDialog as normal.
        await rerender(
          <ModalDialog open inline title="Preview" onClose={() => { modalClosed += 1 }}>
            <div id="inside-modal">Preview body</div>
            <SelectionAskBar
              open={false}
              selectionText=""
              locale="en"
              onAskSelection={() => {}}
              onDismiss={() => { barDismissed += 1 }}
            />
          </ModalDialog>,
        )
        await actKey(host.querySelector('#inside-modal')!, 'Escape')
        assert.equal(modalClosed, 1)
      },
    )

    // 4) With an open popover above SelectionAskBar, SelectionAskBar must yield Escape.
    let yieldedDismissed = 0
    await withMountedRoot(
      <SelectionAskBar
        open
        selectionText="Under popover"
        locale="en"
        onAskSelection={() => {}}
        onDismiss={() => { yieldedDismissed += 1 }}
      />,
      async () => {
        const popover = document.createElement('div')
        popover.className = 'helmx-popover-content'
        document.body.appendChild(popover)
        try {
          await actKey(document, 'Escape')
          assert.equal(yieldedDismissed, 0, 'SelectionAskBar must yield Escape when a popover is open above it')
        } finally {
          popover.remove()
        }
      },
    )

    // 5) Inactive screen tab must not intercept Escape.
    let hiddenDismissed = 0
    await withMountedRoot(
      <ScreenHostContext.Provider value={{ hosted: true, multiDocHosted: false, active: false }}>
        <SelectionAskBar
          open
          selectionText="Hidden tab quote"
          locale="en"
          onAskSelection={() => {}}
          onDismiss={() => { hiddenDismissed += 1 }}
        />
      </ScreenHostContext.Provider>,
      async () => {
        await actKey(document, 'Escape')
        assert.equal(hiddenDismissed, 0)
      },
    )

    // 6) Escape dispatched inside a foreign split panel must not dismiss this panel's bar.
    let panelDismissed = 0
    await withMountedRoot(
      <div>
        <div data-helmx-panel="primary">
          <SelectionAskBar
            open
            selectionText="Primary quote"
            locale="en"
            onAskSelection={() => {}}
            onDismiss={() => { panelDismissed += 1 }}
          />
        </div>
        <div data-helmx-panel="right">
          <button id="right-btn" type="button">Right</button>
        </div>
      </div>,
      async ({ host }) => {
        const rightBtn = host.querySelector<HTMLButtonElement>('#right-btn')!
        rightBtn.focus()
        await actKey(rightBtn, 'Escape')
        assert.equal(panelDismissed, 0)
      },
    )
  })

  test('useSelectionAsk anchors to first visible clientRect across multiline selection, suppresses drag flash, and dismisses floating bar only on ancestor scroll', async () => {
    const asked: Array<{ text: string; tag: string }> = []

    function Harness() {
      const containerRef = useRef<HTMLDivElement | null>(null)
      const selectionAsk = useSelectionAsk<{ text: string; tag: string }>({
        containerRef,
        enabled: true,
        extract: (_container, selection) => {
          const text = selection.toString().trim()
          return text !== '' ? { text, data: { text, tag: 'meta' } } : null
        },
      })
      return (
        <div>
          <div id="unrelated-scroller" />
          <div id="ancestor-scroller">
            <div ref={containerRef} id="prose" {...selectionAsk.containerProps}>
              <p id="line-1">First line end</p>
              <p id="line-2">Second line start</p>
            </div>
            <SelectionAskBar
              open={selectionAsk.open}
              selectionText={selectionAsk.text}
              placement={selectionAsk.placement}
              anchorRect={selectionAsk.anchorRect}
              locale="en"
              onAskSelection={() => {
                const payload = selectionAsk.data
                selectionAsk.clear(true)
                if (payload !== null) asked.push(payload)
              }}
              onDismiss={() => selectionAsk.clear(true)}
            />
          </div>
        </div>
      )
    }

    const origInnerWidth = window.innerWidth
    const origInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true })
    try {
      await withMountedRoot(e(Harness), async ({ host }) => {
        const prose = host.querySelector<HTMLElement>('#prose')!
        const line1 = host.querySelector<HTMLElement>('#line-1')!
        const line2 = host.querySelector<HTMLElement>('#line-2')!
        const ancestorScroller = host.querySelector<HTMLElement>('#ancestor-scroller')!
        const unrelatedScroller = host.querySelector<HTMLElement>('#unrelated-scroller')!

        const makeRect = (top: number, left: number, width: number, height: number): DOMRect =>
          ({
            top,
            left,
            width,
            height,
            bottom: top + height,
            right: left + width,
            x: left,
            y: top,
            toJSON: () => ({}),
          }) as DOMRect

        prose.getBoundingClientRect = () => makeRect(60, 40, 620, 400)

        const range = document.createRange()
        range.setStart(line1.firstChild!, 0)
        range.setEnd(line2.firstChild!, 6)
        // Multiline selection: line 1 fragment starts at x=560 (right edge), line 2 starts at x=40.
        // Bounding box would wrongly put left=40; getClientRects must anchor to line 1 (x=560).
        const rects = [makeRect(140, 560, 80, 20), makeRect(164, 40, 90, 20)]
        range.getClientRects = () =>
          ({
            length: rects.length,
            item: (idx: number) => rects[idx] ?? null,
            [Symbol.iterator]: function* () {
              yield* rects
            },
          }) as unknown as DOMRectList
        range.getBoundingClientRect = () => makeRect(140, 40, 600, 44)

        const sel = window.getSelection()!
        await act(async () => {
          sel.removeAllRanges()
          sel.addRange(range)
        })

        // During mouse drag (pointerdown before pointerup), selectionchange must not flash the floating bar.
        await act(async () => {
          const pd = new MouseEvent('pointerdown', { bubbles: true, button: 0 })
          Object.defineProperty(pd, 'pointerType', { value: 'mouse' })
          prose.dispatchEvent(pd)
          document.dispatchEvent(new Event('selectionchange'))
        })
        assert.ok(host.querySelector('[data-helmx-selection-bar="true"]') === null)

        // On pointerup, bar appears anchored at line 1's x=560 (top = 140 - 44 = 96).
        await act(async () => {
          window.dispatchEvent(new Event('pointerup'))
        })
        const bar = host.querySelector<HTMLElement>('[data-helmx-selection-bar="true"]')!
        assert.ok(bar !== null)
        assert.equal(bar.style.getPropertyValue('--helmx-sel-left'), '560px')
        assert.equal(bar.style.getPropertyValue('--helmx-sel-top'), '96px')

        // Scrolling an unrelated container must NOT dismiss the bar.
        await act(async () => {
          unrelatedScroller.dispatchEvent(new Event('scroll'))
        })
        assert.ok(host.querySelector('[data-helmx-selection-bar="true"]') !== null)

        // Scrolling an ancestor of the prose container MUST dismiss the floating bar.
        await act(async () => {
          ancestorScroller.dispatchEvent(new Event('scroll'))
        })
        assert.ok(host.querySelector('[data-helmx-selection-bar="true"]') === null)

        // Re-sync and click Ask AI: delivers extracted metadata and clears DOM selection.
        await act(async () => {
          document.dispatchEvent(new Event('selectionchange'))
        })
        const askBtn = host.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button')!
        await actClick(askBtn)
        assert.equal(asked.length, 1)
        assert.equal(asked[0]!.tag, 'meta')
        assert.equal(sel.rangeCount, 0)
      })
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true })
    }
  })
})
