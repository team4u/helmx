/**
 * `<TabCountButton>` & `<TabSwitcherDialog>` tests:
 * - `<TabCountButton>`: SSR + DOM rendering, 0 / 1..99 / 99+ formatting,
 *   top-right decorative StatusLight corner dot, active state (`aria-pressed` + `.is-active`),
 *   accessible label/title, onClick, and ref forwarding;
 * - `<TabSwitcherDialog>`: SSR inline safety, stable tab ordering, active-row center scroll on open, `<SearchBox surface="frameless">`
 *   threshold (`>= 6` default & custom `searchThreshold`), zero `<input type="search">`,
 *   NEVER auto-focuses search on coarse/mobile viewports, focuses search on desktop,
 *   restores opener focus on close (`useDialogFocusReturn`), zero nested `<button>`,
 *   sibling close/pin triggers (omitted on fixed tabs, keep dialog open on close),
 *   keyboard navigation (`ArrowDown`/`ArrowUp`/`Home`/`End`/`Enter`/layered `Escape`),
 *   and `headerActions` / `menuItems` slots.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { Activity } from 'react'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const {
  TabCountButton,
  TabSwitcherDialog,
  Button,
  DropdownMenuItem,
  Screen,
  ScreenFrame,
  ScreenHostContext,
  ScreenTopbarTrailingContext,
  useScreenTabHost,
  useScreenSidebarHosted,
} = await import('../src/index.js')
import type {
  TabStripItem,
  ScreenTabMetaUpdate,
  ScreenBeforeTabCloseHandler,
  StatusLightTone,
} from '../src/index.js'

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

test('TabCountButton SSR and DOM: count formatting (0, 1..99, 99+), corner StatusLight, active state, and click', async () => {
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

test('TabSwitcherDialog SSR inline renders rows, metadata, headerActions, and header actions menu cleanly', () => {
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    { key: 't1', label: 'Draft Spec', icon: 'file-text', preview: true, subtitle: 'docs/spec.md' },
    { key: 't2', label: 'Build Fix', icon: 'message-square', dirty: true, statusTone: 'blocked', statusLabel: 'Needs approval' },
    { key: 't3', label: 'Scratchpad', icon: 'file-text', dirty: true },
  ]

  const html = renderToString(
    e(TabSwitcherDialog, {
      open: true,
      inline: true,
      onOpenChange: () => {},
      title: 'Workspace Tabs',
      items,
      activeKey: 't2',
      onActivate: () => {},
      onClose: () => {},
      onPin: () => {},
      headerActions: e(Button, { size: 'sm', variant: 'primary' }, 'New Topic'),
      menuItems: e(DropdownMenuItem, { onSelect: () => {} }, 'Close All'),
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
  assert.match(html, /helmx-tab-switcher-more-btn/)
  assert.match(html, /aria-label="Tab actions"/)
  assert.doesNotMatch(html, /helmx-tab-switcher-footer/, 'no bottom footer bar is rendered')
  assert.doesNotMatch(html, /helmx-tab-switcher-search/, 'search is hidden when items.length < 6')
  assert.doesNotMatch(html, /Close Recent/, 'fixed tab must not render a close button')

  // Empty fragment menuItems must not emit an empty `...` trigger.
  const emptyMenuHtml = renderToString(
    e(TabSwitcherDialog, {
      open: true,
      inline: true,
      onOpenChange: () => {},
      items,
      activeKey: 't2',
      onActivate: () => {},
      menuItems: e(React.Fragment, null, false, null),
    }),
  )
  assert.doesNotMatch(emptyMenuHtml, /helmx-tab-switcher-more-btn/, 'empty menuItems fragment omits `...` trigger')

  const host = document.createElement('div')
  host.innerHTML = html
  const t2Row = host.querySelector<HTMLElement>('.helmx-tab-switcher-row[data-tab-key="t2"]')!
  assert.ok(t2Row.querySelector('.helmx-tab-switcher-leading .helmx-status-light') === null, 'leading keeps icon only')
  assert.ok(t2Row.querySelector('.helmx-tab-switcher-dirty') === null, 'statusTone takes priority over dirty')
  const t2Trailing = t2Row.querySelector<HTMLElement>('.helmx-tab-switcher-trailing')!
  const t2TrailingClasses = [...t2Trailing.children].map((el) => el.classList[0])
  assert.deepEqual(t2TrailingClasses, ['helmx-status-light'], 'trailing holds the status dot only; the active row relies on its highlight and aria-current, no check mark')
  assert.ok(t2Row.classList.contains('is-active'), 'active row is marked by highlight')
  assert.equal(t2Row.querySelector('.helmx-tab-switcher-item')?.getAttribute('aria-current'), 'true', 'active row stays announced via aria-current')
  assert.ok(t2Row.querySelector('.helmx-tab-switcher-item .lucide-check') === null, 'active row shows no check mark inside the item (highlight + aria-current carry the state)')
  assert.ok(host.querySelector('.helmx-tab-switcher-active-mark') === null, 'the active check mark element is gone from the list')

  const t3Row = host.querySelector<HTMLElement>('.helmx-tab-switcher-row[data-tab-key="t3"]')!
  assert.ok(t3Row.querySelector('.helmx-tab-switcher-title-line .helmx-tab-switcher-dirty') === null, 'no mid-title dirty dot')
  assert.ok(t3Row.querySelector('.helmx-tab-switcher-trailing .helmx-tab-switcher-dirty') !== null, 'dirty-only dot renders right-aligned in trailing')
  // Alignment invariant: Pin sits BEFORE indicator; fixed tabs reserve the close-slot placeholder when any tab is closable.
  const recentRow = host.querySelector<HTMLElement>('.helmx-tab-switcher-row[data-tab-key="recent"]')!
  assert.ok(recentRow.querySelector('.helmx-tab-switcher-row-actions .helmx-tab-switcher-close-placeholder') !== null, 'fixed tab reserves close-slot width so status dots align across fixed and closable rows')
  const t1Row = host.querySelector<HTMLElement>('.helmx-tab-switcher-row[data-tab-key="t1"]')!
  assert.deepEqual(
    [...t1Row.children].map((el) => el.classList[0]),
    ['helmx-tab-switcher-item', 'btn', 'helmx-tab-switcher-row-actions'],
    'preview tab places Pin button before the single close slot rightmost',
  )
  assert.deepEqual(
    [...t2Row.children].map((el) => el.classList[0]),
    ['helmx-tab-switcher-item', 'helmx-tab-switcher-trailing', 'helmx-tab-switcher-row-actions'],
    'status indicator renders right before the fixed single close slot',
  )
})

test('TabSwitcherDialog DOM: stable order, active center scroll on open, search >= 6, mobile no-autoFocus, desktop autoFocus, filtering, keyboard nav, close/pin without nested buttons, and focus return', async () => {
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
        onActivate: (key) => events.push(`activate:${key}`),
        onClose: (key) => events.push(`close:${key}`),
        onPin: (key) => events.push(`pin:${key}`),
        headerActions: e(Button, { size: 'sm', variant: 'secondary', onClick: () => events.push('newTopic') }, 'New Topic'),
        menuItems: e(DropdownMenuItem, { onSelect: () => events.push('reopen') }, 'Reopen last closed'),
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

    const scrollCalls: Array<{ key: string | null; block: unknown }> = []
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, arg?: boolean | ScrollIntoViewOptions) {
      scrollCalls.push({
        key: this.getAttribute('data-tab-key'),
        block: typeof arg === 'object' && arg !== null ? arg.block : arg,
      })
    }

    try {
    await renderOpen(true)
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 30))
    })

    const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
    assert.ok(dialog !== null, 'dialog renders when open')
    assert.ok(
      scrollCalls.some((call) => call.key === 'b' && call.block === 'center'),
      'opening switcher centers the active tab row into view',
    )

    const searchInput = dialog.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
    assert.ok(searchInput !== null, 'search renders when items.length >= 6')
    assert.equal(searchInput.type, 'text', 'SearchBox never uses native type="search"')
    assert.ok(document.activeElement !== searchInput, 'search input MUST NOT auto-focus on mobile / coarse touch viewports')
    assert.ok(document.activeElement === dialog, 'dialog container receives focus on mobile open')

    // Zero nested <button> anywhere inside the dialog.
    for (const btn of Array.from(dialog.querySelectorAll('button'))) {
      assert.ok(btn.querySelector('button') === null, 'TabSwitcherDialog must have zero nested <button>')
    }

    // Stable tab ordering matches `items` order directly (never reshuffles on activation).
    const orderedKeys = Array.from(dialog.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row')).map((el) =>
      el.getAttribute('data-tab-key'),
    )
    assert.deepEqual(orderedKeys, ['recent', 'a', 'b', 'c', 'd', 'e'])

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

    // Header `...` menu opens cleanly above the dialog and invokes menuItems callbacks.
    const moreBtn = dialog.querySelector<HTMLButtonElement>('.helmx-tab-switcher-more-btn')!
    assert.ok(moreBtn !== null, 'header `...` button renders when menuItems are provided')
    assert.ok(dialog.querySelector('.helmx-tab-switcher-footer') === null, 'no bottom footer bar is rendered')
    await act(async () => {
      moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const reopenMenuItem = document.body.querySelector<HTMLElement>('.helmx-tab-switcher-menu [role="menuitem"]')!
    assert.ok(reopenMenuItem !== null, 'header `...` dropdown menu renders menu items')
    assert.equal(reopenMenuItem.textContent, 'Reopen last closed')
    await act(async () => {
      reopenMenuItem.click()
    })
    assert.deepEqual(events, ['pin:a', 'close:a', 'reopen'])

    // Keyboard nav from dialog container: initial highlight is active tab 'b' (index 2); ArrowDown -> 'c' (index 3), End -> 'e' (index 5), Home -> 'recent' (index 0), Enter activates 'recent' and closes.
    assert.equal(dialog.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key'), 'b')
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.equal(dialog.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key'), 'c')
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    assert.equal(dialog.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key'), 'e')
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    })
    assert.equal(dialog.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key'), 'recent')
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.deepEqual(events, ['pin:a', 'close:a', 'reopen', 'activate:recent', 'openChange:false'])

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
      HTMLElement.prototype.scrollIntoView = origScrollIntoView
    }
  } finally {
    restoreViewport()
    act(() => root.unmount())
    host.remove()
  }
})

test('TabSwitcherDialog auto-closes on popstate and hashchange while open, tracks latest onOpenChange, and unbinds when closed', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const items: TabStripItem[] = [
    { key: 'a', label: 'Alpha' },
    { key: 'b', label: 'Beta' },
  ]
  const calls: string[] = []

  const renderDialog = async (open: boolean, tag: string) => {
    await act(async () => {
      root.render(
        e(TabSwitcherDialog, {
          open,
          onOpenChange: (next) => {
            calls.push(`${tag}:${String(next)}`)
          },
          title: 'Open Tabs',
          items,
          activeKey: 'a',
          onActivate: () => {},
        }),
      )
    })
  }

  try {
    // 1. While closed, popstate / hashchange must NOT invoke onOpenChange.
    await renderDialog(false, 'closed')
    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
      window.dispatchEvent(new Event('hashchange'))
    })
    assert.deepEqual(calls, [], 'closed dialog must not listen to popstate/hashchange')

    // 2. Open dialog, swap onOpenChange callback identity via re-render, then fire popstate -> latest callback receives false.
    await renderDialog(true, 'v1')
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
    await renderDialog(true, 'v2')
    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
    })
    assert.deepEqual(calls, ['v2:false'], 'popstate calls latest onOpenChange(false)')

    // 3. Fire hashchange while open -> calls latest onOpenChange(false).
    await renderDialog(true, 'v3')
    await act(async () => {
      window.dispatchEvent(new Event('hashchange'))
    })
    assert.deepEqual(calls, ['v2:false', 'v3:false'], 'hashchange calls latest onOpenChange(false)')

    // 4. Transition to closed -> listeners are removed cleanly.
    await renderDialog(false, 'afterClose')
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null)
    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
      window.dispatchEvent(new Event('hashchange'))
    })
    assert.deepEqual(calls, ['v2:false', 'v3:false'], 'listeners unbind cleanly when dialog closes')
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('ScreenFrame renders ScreenTopbarTrailingContext control in .pane-actions and allows explicit suppression', () => {
  // Even when ScreenFrame has zero actions and zero topbarEnd, inherited topbarTrailing renders in .pane-actions.
  const html = renderToString(
    e(
      ScreenTopbarTrailingContext.Provider,
      {
        value: e(TabCountButton, {
          count: 3,
          ariaLabel: '3 open tabs',
        }),
      },
      e(ScreenFrame, { title: 'Empty Center' }, e('div', null, 'Body')),
    ),
  )
  assert.match(html, /pane-actions/)
  assert.match(html, /helmx-tab-count-btn/)
  assert.match(html, /aria-label="3 open tabs"/)

  // Explicit `topbarTrailing={null}` suppresses inherited trailing controls (e.g. split panes).
  const suppressedHtml = renderToString(
    e(
      ScreenTopbarTrailingContext.Provider,
      {
        value: e(TabCountButton, {
          count: 3,
          ariaLabel: '3 open tabs',
        }),
      },
      e(ScreenFrame, { title: 'Split Pane', topbarTrailing: null }, e('div', null, 'Body')),
    ),
  )
  assert.doesNotMatch(suppressedHtml, /helmx-tab-count-btn/)
  assert.doesNotMatch(suppressedHtml, /pane-actions/)
})

test('Screen tab bridge: useScreenTabHost, dynamic tab meta & beforeClose survive <Activity mode="hidden"> while sidebar claim releases', async () => {
  assert.ok(
    (UI_SHARED_EXPORTS as readonly string[]).includes('useScreenTabHost'),
    'UI_SHARED_EXPORTS must include useScreenTabHost',
  )

  const host = document.createElement('div')
  const sidebarSlot = document.createElement('div')
  document.body.appendChild(host)
  document.body.appendChild(sidebarSlot)
  const root = createRoot(host)

  const metaUpdates: ScreenTabMetaUpdate[] = []
  const guardEvents: Array<'registered' | 'cleared'> = []
  const state: {
    activeGuard: ScreenBeforeTabCloseHandler | null
    capturedTabHost: ReturnType<typeof useScreenTabHost> | null
    capturedSidebarHosted: boolean
  } = {
    activeGuard: null,
    capturedTabHost: null,
    capturedSidebarHosted: false,
  }
  const sidebarClaims: Array<{ claimed: boolean; label?: string }> = []
  let pinCalls = 0
  const closeCalls: Array<{ force?: boolean } | undefined> = []

  function DemoDocScreen({
    title,
    dirty,
    guardEnabled,
    guardResult,
  }: {
    title: string
    dirty: boolean
    guardEnabled: boolean
    guardResult: boolean
  }) {
    state.capturedTabHost = useScreenTabHost()
    state.capturedSidebarHosted = useScreenSidebarHosted().hosted
    return e(
      Screen,
      {
        title: 'Notes',
        tabTitle: title,
        tabIcon: 'file-text',
        tabTooltip: `docs/${title}.md`,
        tabDirty: dirty,
        onBeforeTabClose: guardEnabled ? () => guardResult : undefined,
        sidebar: e('div', { className: 'demo-sidebar-tree' }, 'Tree'),
      },
      e('div', null, title),
    )
  }

  function renderHost({
    mode,
    active,
    title,
    dirty,
    guardEnabled,
    guardResult,
  }: {
    mode: 'visible' | 'hidden'
    active: boolean
    title: string
    dirty: boolean
    guardEnabled: boolean
    guardResult: boolean
  }) {
    return (
      <ScreenHostContext.Provider
        value={{
          hosted: true,
          multiDocHosted: true,
          active,
          sidebarSlot: active ? sidebarSlot : null,
          onSidebarClaimChange: (claimed, label) => sidebarClaims.push({ claimed, label }),
          onTabMetaChange: (meta) => metaUpdates.push(meta),
          setBeforeTabClose: (handler) => {
            state.activeGuard = handler
            guardEvents.push(handler !== null ? 'registered' : 'cleared')
          },
          onPinTab: () => {
            pinCalls += 1
          },
          onCloseTab: (opts) => {
            closeCalls.push(opts)
          },
        }}
      >
        <Activity mode={mode}>
          <DemoDocScreen
            title={title}
            dirty={dirty}
            guardEnabled={guardEnabled}
            guardResult={guardResult}
          />
        </Activity>
      </ScreenHostContext.Provider>
    )
  }

  try {
    // 1. Visible mount: pushes tab meta, registers close guard, claims sidebar, exposes pinTab/closeTab.
    await act(async () => {
      root.render(
        renderHost({
          mode: 'visible',
          active: true,
          title: 'Spec',
          dirty: true,
          guardEnabled: true,
          guardResult: false,
        }),
      )
    })

    assert.equal(state.capturedTabHost?.multiDocHosted, true)
    assert.equal(state.capturedTabHost?.active, true)
    assert.equal(state.capturedSidebarHosted, true)
    assert.deepEqual(metaUpdates, [
      { title: 'Spec', icon: 'file-text', tooltip: 'docs/Spec.md', dirty: true },
    ])
    assert.deepEqual(guardEvents, ['registered'])
    assert.equal(await state.activeGuard?.(), false)
    assert.deepEqual(sidebarClaims, [{ claimed: true, label: 'Notes' }])
    assert.ok(sidebarSlot.querySelector('.demo-sidebar-tree') !== null)

    state.capturedTabHost?.pinTab?.()
    state.capturedTabHost?.closeTab?.({ force: true })
    assert.equal(pinCalls, 1)
    assert.deepEqual(closeCalls, [{ force: true }])

    // 2. Transition to <Activity mode="hidden"> + active=false:
    //    - Sidebar claim MUST be released;
    //    - tabMeta and beforeClose guard MUST NOT be cleared by effect cleanup!
    await act(async () => {
      root.render(
        renderHost({
          mode: 'hidden',
          active: false,
          title: 'Spec',
          dirty: true,
          guardEnabled: true,
          guardResult: false,
        }),
      )
    })

    assert.equal(sidebarClaims[sidebarClaims.length - 1]?.claimed, false, 'hiding Activity releases sidebar claim')
    assert.equal(metaUpdates.length, 1, 'hiding Activity must NOT clear tabMeta in cleanup')
    assert.deepEqual(guardEvents, ['registered'], 'hiding Activity must NOT unregister beforeClose guard')
    assert.equal(await state.activeGuard?.(), false, 'hidden dirty tab close guard still vetoes close')

    // 3. Return to visible and explicitly remove onBeforeTabClose -> clears guard cleanly.
    await act(async () => {
      root.render(
        renderHost({
          mode: 'visible',
          active: true,
          title: 'Spec v2',
          dirty: false,
          guardEnabled: false,
          guardResult: true,
        }),
      )
    })

    assert.equal(metaUpdates[metaUpdates.length - 1]?.title, 'Spec v2')
    assert.equal(metaUpdates[metaUpdates.length - 1]?.dirty, false)
    assert.equal(state.activeGuard, null, 'explicitly passing onBeforeTabClose=undefined clears close guard')
    assert.equal(guardEvents[guardEvents.length - 1], 'cleared')
  } finally {
    act(() => root.unmount())
    host.remove()
    sidebarSlot.remove()
  }
})

test('<Screen> forwards tabStatusTone/tabStatusLabel, clears via null, and pushes background updates while hidden in <Activity mode="hidden">', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const metaUpdates: ScreenTabMetaUpdate[] = []
  let setBackgroundStatus: ((next: { tone: StatusLightTone | null; label?: string }) => void) | null = null

  function LiveStatusScreen({
    initialTone,
    initialLabel,
  }: {
    initialTone: StatusLightTone | null
    initialLabel?: string
  }) {
    const [status, setStatus] = React.useState<{ tone: StatusLightTone | null; label?: string }>({
      tone: initialTone,
      label: initialLabel,
    })
    setBackgroundStatus = setStatus
    return e(
      Screen,
      {
        title: 'Terminal',
        tabTitle: 'bash',
        tabStatusTone: status.tone,
        tabStatusLabel: status.label,
      },
      e('div', null, status.tone ?? 'idle'),
    )
  }

  function renderHost(mode: 'visible' | 'hidden', active: boolean) {
    return (
      <ScreenHostContext.Provider
        value={{
          hosted: true,
          multiDocHosted: true,
          active,
          onTabMetaChange: (meta) => metaUpdates.push(meta),
        }}
      >
        <Activity mode={mode}>
          <LiveStatusScreen initialTone="working" initialLabel="工作中" />
        </Activity>
      </ScreenHostContext.Provider>
    )
  }

  try {
    await act(async () => {
      root.render(renderHost('visible', true))
    })
    assert.equal(metaUpdates.length, 1)
    assert.equal(metaUpdates[0]?.statusTone, 'working')
    assert.equal(metaUpdates[0]?.statusLabel, '工作中')

    // Hide inside <Activity mode="hidden"> without changing props: no duplicate/clearing push
    await act(async () => {
      root.render(renderHost('hidden', false))
    })
    assert.equal(metaUpdates.length, 1, 'hiding Activity must preserve statusTone without re-pushing')

    // Background update while hidden: working -> done lights up the tab immediately
    await act(async () => {
      setBackgroundStatus?.({ tone: 'done', label: '已完成' })
    })
    assert.equal(metaUpdates.at(-1)?.statusTone, 'done')
    assert.equal(metaUpdates.at(-1)?.statusLabel, '已完成')

    // Transitioning back to idle via null explicitly clears statusTone even while hidden
    await act(async () => {
      setBackgroundStatus?.({ tone: null, label: undefined })
    })
    assert.equal(metaUpdates.at(-1)?.statusTone, null)
    assert.equal(metaUpdates.at(-1)?.statusLabel, undefined)

    // Returning visible does not clear or regress the cleared null status
    await act(async () => {
      root.render(renderHost('visible', true))
    })
    assert.equal(metaUpdates.at(-1)?.statusTone, null)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabSwitcherDialog adaptive semantic groups: threshold gating, deduplicated subtitles, directory/close-group actions, search hiding close-group, and cross-group keyboard nav', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const events: string[] = []
  const items: TabStripItem[] = [
    { key: 'c/1', label: 'Chat One', icon: 'message-square', subtitle: 'Assistant' },
    { key: 'c/2', label: 'Chat Two', icon: 'message-square', subtitle: 'Coder' },
    { key: 'n/1', label: 'arch.md', icon: 'file-text', subtitle: 'Notes · docs' },
    { key: 'n/2', label: 'plan.md', icon: 'file-text', subtitle: 'Notes · docs' },
    { key: 's/1', label: 'Models', icon: 'key' },
  ]
  const groups = [
    {
      id: 'conversations',
      label: 'Conversations',
      icon: 'message-square' as const,
      itemKeys: ['c/1', 'c/2'],
      onCloseGroup: () => events.push('closeGroup:conversations'),
    },
    {
      id: 'notes',
      label: 'Notes',
      icon: 'book-open' as const,
      itemKeys: ['n/1', 'n/2'],
      directoryLabel: 'Directory',
      onOpenDirectory: () => events.push('dir:notes'),
      onCloseGroup: () => events.push('closeGroup:notes'),
    },
    {
      id: 'settings',
      label: 'Settings',
      icon: 'settings' as const,
      itemKeys: ['s/1'],
      onCloseGroup: () => events.push('closeGroup:settings'),
    },
  ]

  try {
    // 1. Below threshold (3 items) -> stays flat with zero group headers
    await act(async () => {
      root.render(
        e(TabSwitcherDialog, {
          open: true,
          inline: true,
          onOpenChange: (next) => events.push(`open:${next}`),
          items: items.slice(0, 3),
          activeKey: 'c/1',
          groups,
          groupThreshold: 4,
          onActivate: (key) => events.push(`activate:${key}`),
          onClose: (key) => events.push(`close:${key}`),
        }),
      )
    })
    assert.equal(host.querySelectorAll('.helmx-tab-switcher-group-header').length, 0)

    // 2. At/above threshold (5 items across 3 groups) -> renders grouped headers & deduplicated subtitles
    await act(async () => {
      root.render(
        e(TabSwitcherDialog, {
          open: true,
          inline: true,
          onOpenChange: (next) => events.push(`open:${next}`),
          items,
          activeKey: 'c/1',
          groups,
          groupThreshold: 4,
          searchThreshold: 5,
          getGroupedItemSubtitle: (item) =>
            item.key.startsWith('n/') ? 'docs' : item.subtitle,
          onActivate: (key) => events.push(`activate:${key}`),
          onClose: (key) => events.push(`close:${key}`),
        }),
      )
    })

    const groupEls = Array.from(host.querySelectorAll<HTMLElement>('.helmx-tab-switcher-group'))
    assert.deepEqual(
      groupEls.map((el) => el.getAttribute('data-group-id')),
      ['conversations', 'notes', 'settings'],
    )
    // Subtitle inside Notes group is deduplicated ('docs' instead of 'Notes · docs')
    const n1Sub = host.querySelector('[data-tab-key="n/1"] .helmx-tab-switcher-subtitle')?.textContent
    assert.equal(n1Sub, 'docs')

    // Close-group button renders on groups with >= 2 closable items, omitted on 1-item Settings group
    assert.ok(host.querySelector('[data-group-id="conversations"] .helmx-tab-switcher-group-close') !== null)
    assert.ok(host.querySelector('[data-group-id="notes"] .helmx-tab-switcher-group-close') !== null)
    assert.ok(host.querySelector('[data-group-id="settings"] .helmx-tab-switcher-group-close') === null)

    // Clicking group close fires callback without closing dialog
    const closeNotesBtn = host.querySelector<HTMLButtonElement>('[data-group-id="notes"] .helmx-tab-switcher-group-close')!
    await act(async () => {
      closeNotesBtn.click()
    })
    assert.deepEqual(events, ['closeGroup:notes'])

    // Clicking directory button fires onOpenDirectory and closes dialog
    events.length = 0
    const dirBtn = host.querySelector<HTMLButtonElement>('[data-group-id="notes"] .helmx-tab-switcher-group-dir-btn')!
    assert.equal(dirBtn.textContent?.trim(), 'Directory')
    await act(async () => {
      dirBtn.click()
    })
    assert.deepEqual(events, ['dir:notes', 'open:false'])

    // Keyboard navigation crosses group boundary (c/1 -> c/2 -> n/1 -> Enter)
    events.length = 0
    const dialogContent = host.querySelector<HTMLElement>('.helmx-tab-switcher')!
    await act(async () => {
      dialogContent.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    await act(async () => {
      dialogContent.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    await act(async () => {
      dialogContent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    assert.deepEqual(events, ['activate:n/1', 'open:false'])

    // Typing a search query hides close-group buttons so hidden tabs cannot be closed accidentally
    const searchInput = host.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
    assert.ok(searchInput !== null)
    await act(async () => {
      const nativeSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      nativeSet.call(searchInput, 'md')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    assert.equal(host.querySelectorAll('.helmx-tab-switcher-group-close').length, 0)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabSwitcherDialog forwards portalContainer and onCloseAutoFocus to Radix dialog', async () => {
  const host = document.createElement('div')
  const portalTarget = document.createElement('div')
  portalTarget.className = 'custom-portal-shell'
  document.body.appendChild(host)
  document.body.appendChild(portalTarget)
  const root = createRoot(host)
  let closeAutoFocusCalls = 0

  try {
    await act(async () => {
      root.render(
        e(TabSwitcherDialog, {
          open: true,
          onOpenChange: () => {},
          portalContainer: portalTarget,
          onCloseAutoFocus: (event: Event) => {
            event.preventDefault()
            closeAutoFocusCalls += 1
          },
          items: [{ key: 'c/1', label: 'Topic 1' }],
          activeKey: 'c/1',
          onActivate: () => {},
        }),
      )
    })

    const switcher = portalTarget.querySelector<HTMLElement>('.helmx-tab-switcher')
    assert.ok(switcher !== null, 'dialog portals inside the supplied portalContainer')

    await act(async () => {
      root.render(
        e(TabSwitcherDialog, {
          open: false,
          onOpenChange: () => {},
          portalContainer: portalTarget,
          onCloseAutoFocus: (event: Event) => {
            event.preventDefault()
            closeAutoFocusCalls += 1
          },
          items: [{ key: 'c/1', label: 'Topic 1' }],
          activeKey: 'c/1',
          onActivate: () => {},
        }),
      )
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    assert.ok(closeAutoFocusCalls >= 1, 'onCloseAutoFocus hook is forwarded when dialog closes')
  } finally {
    act(() => root.unmount())
    host.remove()
    portalTarget.remove()
  }
})

test('TabSwitcherDialog keyboard standard: unified Enter with highlighted item, Delete/Backspace closes closable tab, search box combobox + aria-activedescendant', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const restoreViewport = mockViewport({ coarse: false, width: 1280 })
  const activated: string[] = []
  const closed: string[] = []

  const items: TabStripItem[] = [
    { key: 'home', label: 'Home', fixed: true },
    { key: 't1', label: 'Alpha' },
    { key: 't2', label: 'Beta' },
    { key: 't3', label: 'Gamma' },
    { key: 't4', label: 'Delta' },
    { key: 't5', label: 'Epsilon' },
  ]

  try {
    await act(async () => {
      root.render(
        e(TabSwitcherDialog, {
          open: true,
          onOpenChange: () => {},
          items,
          activeKey: 't1',
          onActivate: (k) => activated.push(k),
          onClose: (k) => closed.push(k),
        }),
      )
    })

    const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
    const searchInput = dialog.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
    assert.equal(searchInput.getAttribute('role'), 'combobox')
    const activeDescId = searchInput.getAttribute('aria-activedescendant')
    assert.ok(activeDescId !== null && activeDescId.length > 0)
    assert.equal(document.getElementById(activeDescId)?.getAttribute('data-tab-key'), 't1')

    // ArrowDown highlights 't2', Delete closes highlighted closable tab 't2'
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.equal(
      document.getElementById(searchInput.getAttribute('aria-activedescendant') ?? '')?.getAttribute('data-tab-key'),
      't2',
    )
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))
    })
    assert.deepEqual(closed, ['t2'])

    // Home highlights fixed tab 'home' -> Delete/Backspace does not close it
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    })
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))
    })
    assert.deepEqual(closed, ['t2'])

    // Unified Enter: even when focus is on another row button, Enter activates the highlighted row ('t3')
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    const firstRowBtn = dialog.querySelector<HTMLButtonElement>('.helmx-tab-switcher-item')!
    act(() => {
      firstRowBtn.focus()
    })
    await act(async () => {
      firstRowBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.deepEqual(activated, ['t3'], 'Enter inside list activates highlighted item')
  } finally {
    restoreViewport()
    act(() => root.unmount())
    host.remove()
  }
})
