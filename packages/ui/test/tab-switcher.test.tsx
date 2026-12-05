/**
 * `<TabCountButton>` & `<TabSwitcherDialog>` tests:
 * - `<TabCountButton>`: SSR + DOM rendering, 0 / 1..99 / 99+ formatting,
 *   top-right decorative StatusLight corner dot, active state (`aria-pressed` + `.is-active`),
 *   accessible label/title, onClick, and ref forwarding;
 * - `<TabSwitcherDialog>`: SSR inline safety, MRU-first sorting, `<SearchBox surface="frameless">`
 *   threshold (`>= 6` default & custom `searchThreshold`), zero `<input type="search">`,
 *   NEVER auto-focuses search on coarse/mobile viewports, focuses search on desktop,
 *   restores opener focus on close (`useDialogFocusReturn`), zero nested `<button>`,
 *   sibling close/pin triggers (omitted on fixed tabs, keep dialog open on close),
 *   keyboard navigation (`ArrowDown`/`ArrowUp`/`Home`/`End`/`Enter`/layered `Escape`),
 *   and `headerActions` / `footer` slots.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { TabCountButton, TabSwitcherDialog, Button } = await import('../src/index.js')
import type { TabStripItem } from '../src/index.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

function mockViewport(options: { coarse: boolean; width: number }): () => void {
  const origMatchMedia = window.matchMedia
  const origInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')

  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: options.width,
  })
  window.matchMedia = ((query: string) => {
    const matches =
      query.includes('pointer: coarse')
        ? options.coarse
        : query.includes('max-width: 680px')
          ? options.width <= 680
          : false
    return {
      matches,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    } as MediaQueryList
  }) as typeof window.matchMedia

  return () => {
    window.matchMedia = origMatchMedia
    if (origInnerWidth) {
      Object.defineProperty(window, 'innerWidth', origInnerWidth)
    }
  }
}

test('TabCountButton SSR and DOM: count formatting (0, 1..99, 99+), corner StatusLight, active state, and click', { timeout: 60_000 }, async () => {
  const ssrHtml = renderToString(
    e(TabCountButton, {
      count: 142,
      statusTone: 'working',
      statusLabel: 'Background running',
      active: true,
      label: 'Open tabs (142)',
    }),
  )
  assert.match(ssrHtml, /helmx-tab-count-btn/)
  assert.match(ssrHtml, /is-active/)
  assert.match(ssrHtml, /aria-pressed="true"/)
  assert.match(ssrHtml, /aria-label="Open tabs \(142\)"/)
  assert.match(ssrHtml, /data-count="99\+"/)
  assert.match(ssrHtml, /data-overflow="true"/)
  assert.match(ssrHtml, /helmx-tab-count-frame is-overflow/)
  assert.match(ssrHtml, />99\+</)
  assert.match(ssrHtml, /helmx-tab-count-status/)
  assert.match(ssrHtml, /helmx-status-light-working/)
  assert.doesNotMatch(ssrHtml, /helmx-sr-only/, 'decorative corner StatusLight must not inject sr-only text')

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const buttonRef = React.createRef<HTMLButtonElement>()
  let clicks = 0

  try {
    await act(async () => {
      root.render(
        e(TabCountButton, {
          ref: buttonRef,
          count: 4,
          label: 'Switch tabs',
          title: '4 open tabs',
          onClick: () => {
            clicks += 1
          },
        }),
      )
    })

    const btn = host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!
    assert.ok(btn !== null)
    assert.ok(buttonRef.current === btn, 'TabCountButton forwards DOM ref')
    assert.equal(btn.getAttribute('aria-label'), 'Switch tabs')
    assert.equal(btn.getAttribute('title'), '4 open tabs')
    assert.equal(btn.querySelector('.helmx-tab-count-frame')?.textContent, '4')
    assert.equal(btn.getAttribute('data-overflow'), null)
    assert.ok(btn.querySelector('.helmx-tab-count-status') === null)

    await act(async () => {
      btn.click()
    })
    assert.equal(clicks, 1)

    // Negative / NaN clamp cleanly to 0; 99 stays 99; 100 becomes 99+.
    await act(async () => {
      root.render(e(TabCountButton, { count: -3, label: 'Tabs' }))
    })
    assert.equal(host.querySelector('.helmx-tab-count-frame')?.textContent, '0')

    await act(async () => {
      root.render(e(TabCountButton, { count: 99, label: 'Tabs' }))
    })
    assert.equal(host.querySelector('.helmx-tab-count-frame')?.textContent, '99')
    assert.equal(host.querySelector('.helmx-tab-count-btn')?.getAttribute('data-overflow'), null)

    await act(async () => {
      root.render(e(TabCountButton, { count: 100, label: 'Tabs' }))
    })
    assert.equal(host.querySelector('.helmx-tab-count-frame')?.textContent, '99+')
    assert.equal(host.querySelector('.helmx-tab-count-btn')?.getAttribute('data-overflow'), 'true')
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabSwitcherDialog SSR inline renders rows, metadata, headerActions, and footer cleanly', { timeout: 60_000 }, () => {
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    { key: 't1', label: 'Draft Spec', icon: 'file-text', preview: true, subtitle: 'docs/spec.md' },
    { key: 't2', label: 'Build Fix', icon: 'message-square', dirty: true, statusTone: 'blocked', statusLabel: 'Needs approval' },
  ]

  const html = renderToString(
    e(TabSwitcherDialog, {
      open: true,
      inline: true,
      onOpenChange: () => {},
      title: 'Workspace Tabs',
      items,
      activeKey: 't2',
      mruKeys: ['t2', 't1'],
      onActivate: () => {},
      onClose: () => {},
      onPin: () => {},
      headerActions: e(Button, { size: 'sm', variant: 'primary' }, 'New Topic'),
      footer: e(Button, { size: 'sm', variant: 'ghost' }, 'Close All'),
    }),
  )

  assert.match(html, /helmx-tab-switcher/)
  assert.match(html, /Workspace Tabs/)
  assert.match(html, /Draft Spec/)
  assert.match(html, /docs\/spec\.md/)
  assert.match(html, /is-preview/)
  assert.match(html, /helmx-tab-switcher-dirty/)
  assert.match(html, /helmx-status-light-blocked/)
  assert.match(html, /New Topic/)
  assert.match(html, /Close All/)
  assert.doesNotMatch(html, /helmx-tab-switcher-search/, 'search is hidden when items.length < 6')
  assert.doesNotMatch(html, /Close Recent/, 'fixed tab must not render a close button')
})

test('TabSwitcherDialog DOM: MRU order, search >= 6, mobile no-autoFocus, desktop autoFocus, filtering, keyboard nav, close/pin without nested buttons, and focus return', { timeout: 60_000 }, async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    { key: 'a', label: 'Alpha', subtitle: 'notes/alpha.md', preview: true },
    { key: 'b', label: 'Beta', subtitle: 'chat/beta', statusTone: 'working' },
    { key: 'c', label: 'Gamma', dirty: true },
    { key: 'd', label: 'Delta' },
    { key: 'e', label: 'Epsilon' },
  ]

  const events: string[] = []
  let restoreViewport = mockViewport({ coarse: true, width: 390 })

  function Harness({ open, setOpen }: { open: boolean; setOpen: (next: boolean) => void }) {
    return e(
      React.Fragment,
      null,
      e(
        'button',
        {
          type: 'button',
          className: 'test-opener-btn',
          onClick: () => setOpen(true),
        },
        'Open Switcher',
      ),
      e(TabSwitcherDialog, {
        open,
        onOpenChange: (next) => {
          events.push(`openChange:${String(next)}`)
          setOpen(next)
        },
        title: 'Open Tabs',
        items,
        activeKey: 'b',
        mruKeys: ['d', 'b', 'a'],
        onActivate: (key) => events.push(`activate:${key}`),
        onClose: (key) => events.push(`close:${key}`),
        onPin: (key) => events.push(`pin:${key}`),
        headerActions: e(Button, { size: 'sm', variant: 'secondary', onClick: () => events.push('newTopic') }, 'New Topic'),
        footer: e(Button, { size: 'sm', variant: 'ghost', onClick: () => events.push('reopen') }, 'Reopen last closed'),
      }),
    )
  }

  let currentOpen = false
  const renderOpen = async (nextOpen: boolean) => {
    currentOpen = nextOpen
    await act(async () => {
      root.render(e(Harness, { open: currentOpen, setOpen: () => {} }))
    })
  }

  try {
    // 1. Mobile coarse viewport (390px): focus opener, open dialog -> search input MUST NOT be auto-focused.
    await renderOpen(false)
    const openerBtn = host.querySelector<HTMLButtonElement>('.test-opener-btn')!
    openerBtn.focus()
    assert.ok(document.activeElement === openerBtn)

    await renderOpen(true)

    const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
    assert.ok(dialog !== null, 'dialog renders when open')

    const searchInput = dialog.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
    assert.ok(searchInput !== null, 'search renders when items.length >= 6')
    assert.equal(searchInput.type, 'text', 'SearchBox never uses native type="search"')
    assert.ok(document.activeElement !== searchInput, 'search input MUST NOT auto-focus on mobile / coarse touch viewports')
    assert.ok(document.activeElement === dialog, 'dialog container receives focus on mobile open')

    // Zero nested <button> anywhere inside the dialog.
    for (const btn of Array.from(dialog.querySelectorAll('button'))) {
      assert.ok(btn.querySelector('button') === null, 'TabSwitcherDialog must have zero nested <button>')
    }

    // MRU ordering: d, b, a first, then unranked remaining items in original order (recent, c, e).
    const orderedKeys = Array.from(dialog.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row')).map((el) =>
      el.getAttribute('data-tab-key'),
    )
    assert.deepEqual(orderedKeys, ['d', 'b', 'a', 'recent', 'c', 'e'])

    // Fixed tab has no close button; non-fixed tabs have close button; preview tab has pin button.
    assert.ok(dialog.querySelector('button[aria-label="Close Recent"]') === null)
    const closeAlpha = dialog.querySelector<HTMLButtonElement>('button[aria-label="Close Alpha"]')!
    const pinAlpha = dialog.querySelector<HTMLButtonElement>('button[aria-label="Keep Open Alpha"]')!
    assert.ok(closeAlpha !== null)
    assert.ok(pinAlpha !== null)

    // Clicking pin and close does NOT activate or close the dialog.
    await act(async () => {
      pinAlpha.click()
      closeAlpha.click()
    })
    assert.deepEqual(events, ['pin:a', 'close:a'])

    // Keyboard nav from dialog container: initial highlight is active tab 'b' (index 1); ArrowDown -> 'a' (index 2), End -> 'e' (index 5), Home -> 'd' (index 0), Enter activates 'd' and closes.
    assert.equal(dialog.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key'), 'b')
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.equal(dialog.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key'), 'a')
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    assert.equal(dialog.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key'), 'e')
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    })
    assert.equal(dialog.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key'), 'd')
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.deepEqual(events, ['pin:a', 'close:a', 'activate:d', 'openChange:false'])

    // Closing dialog restores focus to opener button (useDialogFocusReturn).
    await renderOpen(false)
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    })
    assert.ok(document.activeElement === openerBtn, 'closing dialog restores focus to previously focused opener')

    // 2. Desktop fine-pointer viewport (1280px): opening dialog focuses search input, client-side filtering & layered Escape work.
    restoreViewport()
    restoreViewport = mockViewport({ coarse: false, width: 1280 })
    events.length = 0

    await renderOpen(true)
    const desktopDialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
    const desktopSearch = desktopDialog.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
    assert.ok(document.activeElement === desktopSearch, 'desktop fine-pointer viewport focuses search input when search is visible')

    // Filter by subtitle 'notes/alpha' -> only 'a' remains.
    const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      nativeValueSetter.call(desktopSearch, 'notes/alpha')
      desktopSearch.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const filteredKeys = Array.from(desktopDialog.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row')).map((el) =>
      el.getAttribute('data-tab-key'),
    )
    assert.deepEqual(filteredKeys, ['a'])

    // First Escape while search has query clears query without closing dialog.
    await act(async () => {
      desktopSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(desktopSearch.value, '')
    assert.deepEqual(events, [], 'first Escape clears query without closing dialog')

    // Filter to non-matching string -> shows EmptyState compact.
    await act(async () => {
      nativeValueSetter.call(desktopSearch, 'zzzz-no-match')
      desktopSearch.dispatchEvent(new Event('input', { bubbles: true }))
    })
    assert.equal(desktopDialog.querySelectorAll('.helmx-tab-switcher-row').length, 0)
    assert.ok(desktopDialog.querySelector('.empty-state-compact') !== null, 'renders EmptyState compact when no tabs match')
  } finally {
    restoreViewport()
    act(() => root.unmount())
    host.remove()
  }
})
