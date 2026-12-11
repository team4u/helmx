/**
 * `<TabStrip>` & `tab-strip-model` tests:
 * - `UI_SHARED_EXPORTS` registration parity;
 * - Pure state machine transitions (preview replacement, dirty preview promotion,
 *   fixed-tab boundaries, close neighbor reconciliation, batch close with `skipDirty`,
 *   `pruneTabs`, `updateTabMeta` auto-pin & field clearing, `computeKeptAliveKeys`);
 * - SSR `renderToString` safety (`workspace` & `panel` variants);
 * - DOM interactions & a11y (zero nested `<button>`, roving `ArrowLeft`/`ArrowRight`/`Home`/`End`,
 *   non-interception of `Mod+W`/`Ctrl+W`, double-click pin, close button & middle-click close,
 *   auto-scroll active tab into view, `leading` slot, active-tab `...` actions menu,
 *   per-tab right-click & keyboard `ContextMenu`/`Shift+F10` coordinate menu including inactive
 *   background tabs with `closeShortcut` hidden, focus return, drag gating, overflow "All open tabs"
 *   popover, and localized labels).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React from 'react'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const {
  TabStrip,
  Badge,
  DropdownMenuItem,
  openTab,
  pinTab,
  activateTab,
  reorderTab,
  closeTab,
  closeOtherTabs,
  closeTabsToRight,
  closeAllClosableTabs,
  pruneTabs,
  updateTabMeta,
  computeKeptAliveKeys,
} = await import('../src/index.js')
import type { TabStripItem, TabStripState, TabSwitcherSection } from '../src/index.js'
import {
  computeAutoScrollStep,
  computeTabReorderGeometry,
  computeTabReorderOffsetX,
  type TabReorderSnapshotItem,
} from '../src/primitives/use-tab-strip-reorder.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

/**
 * Why: after a context menu item closes the menu, Radix `FocusScope` returns focus to the tab
 * button (`onCloseAutoFocus`) from a deferred `setTimeout(0)`. The menu is non-modal, so a focus
 * landing outside it dismisses it; if that stale focus return fires after the NEXT menu has
 * mounted, the next menu closes at once (seen as an empty menu on slow CI). Advancing one
 * macrotask inside `act` pins the ordering before the next interaction.
 */
async function settleContextMenuClose(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 0))
  })
}

test('TabStrip and tab-strip-model helpers are registered in UI_SHARED_EXPORTS', () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  for (const symbol of [
    'TabStrip',
    'openTab',
    'pinTab',
    'activateTab',
    'reorderTab',
    'closeTab',
    'closeOtherTabs',
    'closeTabsToRight',
    'closeAllClosableTabs',
    'pruneTabs',
    'updateTabMeta',
    'computeKeptAliveKeys',
  ]) {
    assert.ok(shared.includes(symbol), `UI_SHARED_EXPORTS must include ${symbol}`)
  }
})

test('tab-strip-model: openTab preview slot replacement, dirty preview promotion, and fixed-tab boundary', () => {
  const initial: TabStripState = {
    tabs: [
      { key: 'recent', label: 'Recent', fixed: true },
      { key: 'inbox', label: 'Inbox', fixed: true },
    ],
    activeKey: 'recent',
    mru: [],
  }

  // Opening a preview tab while the first fixed tab is active still inserts AFTER all fixed tabs.
  const s1 = openTab(initial, { key: 'a', label: 'Note A', icon: 'file-text' }, { mode: 'preview' })
  assert.deepEqual(
    s1.tabs.map((t) => [t.key, Boolean(t.fixed), Boolean(t.preview)]),
    [
      ['recent', true, false],
      ['inbox', true, false],
      ['a', false, true],
    ],
  )
  assert.equal(s1.activeKey, 'a')
  assert.deepEqual(s1.mru, ['a'])

  // Opening another preview tab replaces the clean preview slot in-place and updates MRU cleanly.
  const s2 = openTab(s1, { key: 'b', label: 'Note B' }, { mode: 'preview' })
  assert.deepEqual(
    s2.tabs.map((t) => [t.key, Boolean(t.preview)]),
    [
      ['recent', false],
      ['inbox', false],
      ['b', true],
    ],
  )
  assert.equal(s2.activeKey, 'b')
  assert.deepEqual(s2.mru, ['b'])

  // Opening a pinned tab inserts after active tab (never before fixed tabs).
  const s3 = openTab(s2, { key: 'c', label: 'Note C' }, { mode: 'pinned' })
  assert.deepEqual(
    s3.tabs.map((t) => [t.key, Boolean(t.preview)]),
    [
      ['recent', false],
      ['inbox', false],
      ['b', true],
      ['c', false],
    ],
  )
  assert.equal(s3.activeKey, 'c')
  assert.deepEqual(s3.mru, ['c', 'b'])

  // Re-opening an already-pinned tab in preview mode focuses it without demoting it back to preview.
  const s3b = openTab(s3, { key: 'c', label: 'Note C (updated)', statusTone: 'done' }, { mode: 'preview' })
  assert.equal(s3b.tabs.find((t) => t.key === 'c')?.preview, false)
  assert.equal(s3b.tabs.find((t) => t.key === 'c')?.label, 'Note C (updated)')
  assert.equal(s3b.tabs.find((t) => t.key === 'c')?.statusTone, 'done')

  // Re-opening an existing preview tab in pinned mode promotes it to pinned (`preview: false`).
  const s4 = openTab(s3, { key: 'b', label: 'Note B' }, { mode: 'pinned' })
  assert.equal(s4.tabs.find((t) => t.key === 'b')?.preview, false)
  assert.equal(s4.activeKey, 'b')
  assert.deepEqual(s4.mru, ['b', 'c'])

  // If an existing preview tab is manually marked dirty, opening a new preview tab promotes the dirty preview tab to pinned AND opens a fresh preview slot.
  const dirtyPreviewState: TabStripState = {
    tabs: [
      { key: 'recent', label: 'Recent', fixed: true },
      { key: 'draft', label: 'Draft', preview: true, dirty: true },
      { key: 'c', label: 'Note C', preview: false },
    ],
    activeKey: 'draft',
    mru: ['draft', 'c'],
  }
  const s5 = openTab(dirtyPreviewState, { key: 'd', label: 'Note D' }, { mode: 'preview' })
  assert.deepEqual(
    s5.tabs.map((t) => [t.key, Boolean(t.preview), Boolean(t.dirty)]),
    [
      ['recent', false, false],
      ['draft', false, true],
      ['d', true, false],
      ['c', false, false],
    ],
  )
  assert.equal(s5.activeKey, 'd')
  assert.deepEqual(s5.mru, ['d', 'draft', 'c'])

  // `insertAfterActive: false` appends at the end.
  const s6 = openTab(s5, { key: 'e', label: 'Note E' }, { mode: 'pinned', insertAfterActive: false })
  assert.deepEqual(
    s6.tabs.map((t) => t.key),
    ['recent', 'draft', 'd', 'c', 'e'],
  )
})

test('tab-strip-model: pinTab, activateTab, closeTab neighbor reconciliation, batch close, and pruneTabs', () => {
  const base: TabStripState = {
    tabs: [
      { key: 'recent', label: 'Recent', fixed: true },
      { key: 'a', label: 'A', preview: true },
      { key: 'b', label: 'B', dirty: true },
      { key: 'c', label: 'C' },
      { key: 'd', label: 'D' },
    ],
    activeKey: 'c',
    mru: ['c', 'b', 'a', 'd'],
  }

  // pinTab promotes preview -> false; no-op when already pinned or missing.
  const pinned = pinTab(base, 'a')
  assert.equal(pinned.tabs.find((t) => t.key === 'a')?.preview, false)
  assert.equal(pinTab(pinned, 'a'), pinned)
  assert.equal(pinTab(pinned, 'missing'), pinned)

  // activateTab updates activeKey + MRU (fixed tab never enters MRU; missing is no-op).
  const activated = activateTab(pinned, 'd')
  assert.equal(activated.activeKey, 'd')
  assert.deepEqual(activated.mru, ['d', 'c', 'b', 'a'])
  assert.equal(activateTab(activated, 'missing'), activated)
  const activatedFixed = activateTab(activated, 'recent')
  assert.equal(activatedFixed.activeKey, 'recent')
  assert.deepEqual(activatedFixed.mru, ['d', 'c', 'b', 'a'])

  // closeTab ignores fixed tabs & missing keys.
  assert.equal(closeTab(pinned, 'recent'), pinned)
  assert.equal(closeTab(pinned, 'missing'), pinned)

  // Closing active middle tab activates right neighbor (`c` -> `d`).
  const closedMiddle = closeTab(pinned, 'c')
  assert.equal(closedMiddle.activeKey, 'd')
  assert.deepEqual(closedMiddle.tabs.map((t) => t.key), ['recent', 'a', 'b', 'd'])
  assert.equal(closedMiddle.mru[0], 'd')

  // Closing active rightmost tab activates left neighbor (`d` -> `b`).
  const closedRightmost = closeTab(closedMiddle, 'd')
  assert.equal(closedRightmost.activeKey, 'b')
  assert.deepEqual(closedRightmost.tabs.map((t) => t.key), ['recent', 'a', 'b'])

  // Closing inactive tab keeps current activeKey.
  const closedInactive = closeTab(closedRightmost, 'a')
  assert.equal(closedInactive.activeKey, 'b')
  assert.deepEqual(closedInactive.tabs.map((t) => t.key), ['recent', 'b'])

  // closeOtherTabs skips dirty tabs by default and activates keepKey if active was closed.
  const othersDefault = closeOtherTabs(pinned, 'a')
  assert.deepEqual(othersDefault.tabs.map((t) => t.key), ['recent', 'a', 'b'])
  assert.equal(othersDefault.activeKey, 'a')
  const othersForce = closeOtherTabs(pinned, 'a', { skipDirty: false })
  assert.deepEqual(othersForce.tabs.map((t) => t.key), ['recent', 'a'])
  assert.equal(othersForce.activeKey, 'a')

  // closeTabsToRight skips dirty tabs by default and activates pivotKey when active was closed.
  const rightDefault = closeTabsToRight(pinned, 'a')
  assert.deepEqual(rightDefault.tabs.map((t) => t.key), ['recent', 'a', 'b'])
  assert.equal(rightDefault.activeKey, 'a')
  const rightForce = closeTabsToRight(pinned, 'a', { skipDirty: false })
  assert.deepEqual(rightForce.tabs.map((t) => t.key), ['recent', 'a'])

  // closeAllClosableTabs preserves fixed + dirty by default, or fixed-only when skipDirty=false.
  const allDefault = closeAllClosableTabs(pinned)
  assert.deepEqual(allDefault.tabs.map((t) => t.key), ['recent', 'b'])
  assert.equal(allDefault.activeKey, 'b')
  const allForce = closeAllClosableTabs(pinned, { skipDirty: false })
  assert.deepEqual(allForce.tabs.map((t) => t.key), ['recent'])
  assert.equal(allForce.activeKey, 'recent')

  // pruneTabs drops keys outside validKeys while preserving fixed + dirty (unless keepDirty=false).
  const prunedDefault = pruneTabs(pinned, new Set(['a', 'd']))
  assert.deepEqual(prunedDefault.tabs.map((t) => t.key), ['recent', 'a', 'b', 'd'])
  assert.equal(prunedDefault.activeKey, 'd', 'reconciles pruned activeKey c to right neighbor d')
  const prunedStrict = pruneTabs(pinned, new Set(['a']), { keepDirty: false })
  assert.deepEqual(prunedStrict.tabs.map((t) => t.key), ['recent', 'a'])
  assert.equal(prunedStrict.activeKey, 'a')
})

test('tab-strip-model: updateTabMeta auto-promotes dirty preview and computeKeptAliveKeys bounds clean MRU', () => {
  const initial: TabStripState = {
    tabs: [
      { key: 'recent', label: 'Recent', fixed: true },
      { key: 'a', label: 'Draft', preview: true, statusTone: 'working', statusLabel: 'Running' },
      { key: 'b', label: 'Clean 1' },
      { key: 'c', label: 'Clean 2' },
      { key: 'd', label: 'Clean 3' },
      { key: 'e', label: 'Protected' },
    ],
    activeKey: 'b',
    mru: ['b', 'c', 'd', 'e', 'a'],
  }

  // Setting dirty: true auto-promotes preview -> false.
  const dirtied = updateTabMeta(initial, 'a', { dirty: true, label: 'Draft *' })
  const tabA = dirtied.tabs.find((t) => t.key === 'a')!
  assert.equal(tabA.dirty, true)
  assert.equal(tabA.preview, false)
  assert.equal(tabA.label, 'Draft *')

  // Clearing optional metadata with explicit undefined works cleanly.
  const cleared = updateTabMeta(dirtied, 'a', { statusTone: undefined, statusLabel: undefined })
  const clearedA = cleared.tabs.find((t) => t.key === 'a')!
  assert.equal(clearedA.statusTone, undefined)
  assert.equal(clearedA.statusLabel, undefined)
  assert.equal(updateTabMeta(cleared, 'a', { statusTone: undefined }), cleared)

  // computeKeptAliveKeys keeps fixed (recent) + active (b) + dirty (a) + open protectedKeys (e) + top 1 clean from mru (c); evicts d and ignores closed protected key.
  const kept = computeKeptAliveKeys(cleared, {
    protectedKeys: new Set(['e', 'already-closed']),
    cleanMruLimit: 1,
  })
  assert.deepEqual([...kept].sort(), ['a', 'b', 'c', 'e', 'recent'])

  // cleanMruLimit: 0 keeps only fixed + active + dirty + protectedKeys.
  const keptZero = computeKeptAliveKeys(cleared, {
    protectedKeys: new Set(['e']),
    cleanMruLimit: 0,
  })
  assert.deepEqual([...keptZero].sort(), ['a', 'b', 'e', 'recent'])
})

test('TabStrip SSR renderToString renders both workspace and panel variants cleanly', () => {
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    { key: 'n1', label: 'Architecture', icon: 'file-text', preview: true, statusTone: 'background', statusLabel: 'Background running' },
    { key: 'n2', label: 'Sprint Plan', icon: 'message-square', dirty: true, statusTone: 'working', statusLabel: 'Running' },
    { key: 'n3', label: 'Draft Notes', icon: 'file-text', dirty: true },
  ]

  const workspaceHtml = renderToString(
    e(TabStrip, {
      items,
      activeKey: 'n2',
      variant: 'workspace',
      ariaLabel: 'Workspace tabs',
      onActivate: () => {},
      onClose: () => {},
      afterList: e('button', { type: 'button', className: 'test-after-list' }, '+'),
      trailing: e('span', { className: 'test-trailing' }, 'end'),
    }),
  )

  assert.match(workspaceHtml, /helmx-tab-strip-workspace/)
  assert.match(workspaceHtml, /role="tablist"/)
  assert.match(workspaceHtml, /aria-label="Workspace tabs"/)
  assert.match(workspaceHtml, /aria-selected="true"/)
  assert.match(workspaceHtml, /is-preview/)
  assert.match(workspaceHtml, /has-indicator/)
  assert.match(workspaceHtml, /helmx-tab-strip-dirty/)
  assert.match(workspaceHtml, /helmx-status-light-sm/)
  assert.match(workspaceHtml, /helmx-status-light-background/)
  assert.match(workspaceHtml, /status-dot-background/)
  assert.match(workspaceHtml, /title="Background running"/)
  assert.match(workspaceHtml, /helmx-status-light-working/)
  assert.match(workspaceHtml, /status-dot-working/)
  assert.match(workspaceHtml, /title="Running"/)
  assert.doesNotMatch(workspaceHtml, /helmx-sr-only/, 'decorative StatusLight inside tab button must not inject sr-only text')
  assert.match(workspaceHtml, /helmx-tab-strip-after-list/)
  assert.match(workspaceHtml, /helmx-tab-strip-trailing/)
  assert.doesNotMatch(workspaceHtml, /Close Recent/, 'fixed tab must not render a close button')

  // Verify single right-side indicator grammar in DOM: statusTone wins over dirty (never two dots),
  // no StatusLight left of icon/label on closable tabs, and non-closable tabs place dot after label.
  const ssrHost = document.createElement('div')
  ssrHost.innerHTML = workspaceHtml
  const stripRoot = ssrHost.querySelector<HTMLElement>('.helmx-tab-strip-workspace')!
  const stripChildren = [...stripRoot.children]
  const listIdx = stripChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-list'))
  const compactIdx = stripChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-compact'))
  const afterListIdx = stripChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-after-list'))
  const endIdx = stripChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-end'))
  assert.ok(
    listIdx >= 0 && compactIdx > listIdx && afterListIdx > compactIdx && endIdx > afterListIdx,
    'afterList must sit outside tablist, after compact trigger, and before end cluster',
  )
  assert.ok(
    stripRoot.querySelector('[role="tablist"] .test-after-list') === null,
    'afterList must not render inside role="tablist"',
  )
  const n2Item = ssrHost.querySelector<HTMLElement>('.helmx-tab-strip-item[data-tab-key="n2"]')!
  assert.ok(n2Item.querySelector('.helmx-tab-strip-trigger .helmx-status-light') === null, 'closable trigger must not render StatusLight on the left')
  assert.ok(n2Item.querySelector('.helmx-tab-strip-close .helmx-status-light-working') !== null, 'closable close slot renders StatusLight')
  assert.ok(n2Item.querySelector('.helmx-tab-strip-dirty') === null, 'statusTone takes priority over dirty — never two dots')
  const n3Item = ssrHost.querySelector<HTMLElement>('.helmx-tab-strip-item[data-tab-key="n3"]')!
  assert.ok(n3Item.querySelector('.helmx-tab-strip-close .helmx-tab-strip-dirty') !== null, 'dirty-only closable tab renders dirty dot in close slot')

  const panelHtml = renderToString(
    e(TabStrip, {
      items,
      activeKey: 'recent',
      variant: 'panel',
      ariaLabel: 'Notes tabs',
      onActivate: () => {},
    }),
  )
  assert.match(panelHtml, /helmx-tab-strip-panel/)
  assert.match(panelHtml, /data-variant="panel"/)
  ssrHost.innerHTML = panelHtml
  const panelN2Trigger = ssrHost.querySelector<HTMLElement>('.helmx-tab-strip-item[data-tab-key="n2"] .helmx-tab-strip-trigger')!
  const panelChildren = [...panelN2Trigger.children]
  const labelIdx = panelChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-label'))
  const statusIdx = panelChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-status'))
  assert.ok(labelIdx >= 0 && statusIdx > labelIdx, 'non-closable tab places status dot after label')
})

test('TabStrip DOM: zero nested buttons, roving keyboard nav, Mod+W ignored, click/dblclick/close/middle-click, and auto-scroll', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const activated: string[] = []
  const pinned: string[] = []
  const closed: string[] = []
  const scrolledKeys: string[] = []

  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', fixed: true },
    { key: 'preview-1', label: 'Preview Note', preview: true },
    { key: 'dirty-1', label: 'Editing Note', dirty: true, statusTone: 'blocked' },
  ]

  const divProto = Object.getPrototypeOf(host) as { scrollIntoView?: unknown }
  const htmlProto = Object.getPrototypeOf(divProto) as { scrollIntoView?: unknown }
  const elemProto = Object.getPrototypeOf(htmlProto) as { scrollIntoView?: unknown }
  const hadDivScroll = Object.hasOwn(divProto, 'scrollIntoView')
  const origDivScroll = divProto.scrollIntoView
  const hadHtmlScroll = Object.hasOwn(htmlProto, 'scrollIntoView')
  const origHtmlScroll = htmlProto.scrollIntoView
  const hadElemScroll = Object.hasOwn(elemProto, 'scrollIntoView')
  const origElemScroll = elemProto.scrollIntoView
  divProto.scrollIntoView = function (this: Element) {
    const k = this.getAttribute('data-tab-key')
    if (k) scrolledKeys.push(k)
  }

  try {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'preview-1',
          variant: 'workspace',
          ariaLabel: 'Open workspace tabs',
          onActivate: (k) => activated.push(k),
          onPin: (k) => pinned.push(k),
          onClose: (k) => closed.push(k),
        }),
      )
    })

    // Zero nested <button> anywhere in the rendered tree.
    const buttons = Array.from(host.querySelectorAll('button'))
    assert.ok(buttons.length >= 5, 'expected tab buttons + close buttons + overflow button')
    for (const btn of buttons) {
      assert.ok(btn.querySelector('button') === null, 'must never render nested <button>')
    }

    // Active tab was auto-scrolled into view.
    assert.deepEqual(scrolledKeys, ['preview-1'])

    const tabButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    assert.equal(tabButtons.length, 3)
    assert.equal(tabButtons[0]!.tabIndex, -1)
    assert.equal(tabButtons[1]!.tabIndex, 0)
    assert.equal(tabButtons[2]!.tabIndex, -1)
    assert.equal(tabButtons[1]!.getAttribute('aria-selected'), 'true')

    // Roving keyboard navigation: ArrowRight -> dirty-1, ArrowRight wraps -> recent, End -> dirty-1, Home -> recent, ArrowLeft wraps -> dirty-1.
    await act(async () => {
      tabButtons[1]!.focus()
      tabButtons[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === tabButtons[2])
    assert.equal(tabButtons[2]!.tabIndex, 0)
    assert.equal(tabButtons[1]!.tabIndex, -1)

    await act(async () => {
      tabButtons[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === tabButtons[0], 'ArrowRight wraps to first tab')

    await act(async () => {
      tabButtons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === tabButtons[2], 'ArrowLeft wraps to last tab')

    await act(async () => {
      tabButtons[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === tabButtons[0], 'Home jumps to first tab')

    await act(async () => {
      tabButtons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === tabButtons[2], 'End jumps to last tab')

    // Browser-reserved Ctrl+W / Meta+W and Alt+ArrowLeft are never intercepted.
    const ctrlW = new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true, cancelable: true })
    const metaW = new KeyboardEvent('keydown', { key: 'w', metaKey: true, bubbles: true, cancelable: true })
    const altLeft = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true })
    await act(async () => {
      tabButtons[2]!.dispatchEvent(ctrlW)
      tabButtons[2]!.dispatchEvent(metaW)
      tabButtons[2]!.dispatchEvent(altLeft)
    })
    assert.equal(ctrlW.defaultPrevented, false)
    assert.equal(metaW.defaultPrevented, false)
    assert.equal(altLeft.defaultPrevented, false)
    assert.equal(closed.length, 0)

    // Click activates tab; double-click pins preview tab only.
    await act(async () => {
      tabButtons[0]!.click()
      tabButtons[0]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      tabButtons[1]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      tabButtons[2]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    assert.deepEqual(activated, ['recent'])
    assert.deepEqual(pinned, ['preview-1'])

    // Close button calls onClose without activating; fixed tab has no close button.
    const closePreviewBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close Preview Note"]')!
    assert.ok(closePreviewBtn !== null)
    assert.ok(host.querySelector('button[aria-label="Close Recent"]') === null)
    await act(async () => {
      closePreviewBtn.click()
    })
    assert.deepEqual(closed, ['preview-1'])
    assert.deepEqual(activated, ['recent'], 'clicking close must not fire onActivate')

    // Middle-click (button === 1): suppresses autoscroll via mousedown preventDefault and closes non-fixed tab on auxclick; ignores fixed tab.
    const dirtyItemEl = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="dirty-1"]')!
    const fixedItemEl = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="recent"]')!
    const middleDown = new MouseEvent('mousedown', { button: 1, bubbles: true, cancelable: true })
    const middleAux = new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })
    const fixedAux = new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })
    await act(async () => {
      dirtyItemEl.dispatchEvent(middleDown)
      dirtyItemEl.dispatchEvent(middleAux)
      fixedItemEl.dispatchEvent(fixedAux)
    })
    assert.equal(middleDown.defaultPrevented, true)
    assert.deepEqual(closed, ['preview-1', 'dirty-1'])

    // Active tab change triggers scrollIntoView and stays safe when scrollIntoView is absent.
    scrolledKeys.length = 0
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'dirty-1',
          variant: 'workspace',
          ariaLabel: 'Open workspace tabs',
          onActivate: (k) => activated.push(k),
          onClose: (k) => closed.push(k),
        }),
      )
    })
    assert.deepEqual(scrolledKeys, ['dirty-1'])

    divProto.scrollIntoView = undefined
    htmlProto.scrollIntoView = undefined
    elemProto.scrollIntoView = undefined
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'recent',
          variant: 'workspace',
          ariaLabel: 'Open workspace tabs',
          onActivate: (k) => activated.push(k),
          onClose: (k) => closed.push(k),
        }),
      )
    })
    assert.deepEqual(scrolledKeys, ['dirty-1'])
  } finally {
    if (hadDivScroll) divProto.scrollIntoView = origDivScroll
    else delete divProto.scrollIntoView
    if (hadHtmlScroll) htmlProto.scrollIntoView = origHtmlScroll
    else delete htmlProto.scrollIntoView
    if (hadElemScroll) elemProto.scrollIntoView = origElemScroll
    else delete elemProto.scrollIntoView
    act(() => root.unmount())
    host.remove()
  }
})

test('TabStrip DOM: per-tab contextmenu, active-tab "..." actions menu and overflow "All open tabs" popover work with custom labels', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const events: string[] = []
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', fixed: true },
    { key: 't1', label: 'Alpha', preview: true },
    { key: 't2', label: 'Beta', dirty: true, statusTone: 'done', statusLabel: 'Completed' },
    { key: 't3', label: 'Gamma', dirty: true },
  ]

  const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const origScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth')
  Object.defineProperties(HTMLElement.prototype, {
    clientWidth: { configurable: true, get: () => 200 },
    scrollWidth: { configurable: true, get: () => 480 },
  })

  const customLabels = {
    close: '关闭',
    closeOthers: '关闭其他',
    closeToRight: '关闭右侧',
    closeAll: '全部关闭',
    pin: '固定页签',
    allTabs: '全部已打开页签',
    openTabsCount: (count: number) => `共 ${count} 个页签`,
    tabActions: '页签操作',
  }

  try {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 't1',
          variant: 'panel',
          ariaLabel: 'Notes tabs',
          onActivate: (k) => events.push(`activate:${k}`),
          onPin: (k) => events.push(`pin:${k}`),
          onClose: (k) => events.push(`close:${k}`),
          onCloseOthers: (k) => events.push(`closeOthers:${k}`),
          onCloseToRight: (k) => events.push(`closeToRight:${k}`),
          onCloseAll: () => events.push('closeAll'),
          labels: customLabels,
        }),
      )
    })

    const stripRoot = host.querySelector<HTMLDivElement>('.helmx-tab-strip')!
    assert.equal(stripRoot.getAttribute('data-overflowing'), 'true')
    assert.equal(stripRoot.getAttribute('data-multi-tabs'), 'true')

    // 1. Right-click (`contextmenu`) on active tab `t1` opens coordinate menu with custom labels;
    //    Shift+Right-click bypasses interception so the browser native menu remains reachable.
    const t1Item = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t1"]')!
    const t1Btn = t1Item.querySelector<HTMLButtonElement>('button[role="tab"]')!
    const shiftCtxEv = new MouseEvent('contextmenu', {
      clientX: 120,
      clientY: 20,
      button: 2,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      t1Item.dispatchEvent(shiftCtxEv)
    })
    assert.equal(shiftCtxEv.defaultPrevented, false, 'Shift+Right-click passes through to browser native menu')
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

    const ctxEv = new MouseEvent('contextmenu', {
      clientX: 120,
      clientY: 20,
      button: 2,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      t1Item.dispatchEvent(ctxEv)
    })
    assert.equal(ctxEv.defaultPrevented, true)
    assert.equal(t1Item.getAttribute('data-context-menu-open'), 'true')
    const ctxLabels = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).map(
      (el) => el.textContent?.trim(),
    )
    assert.deepEqual(ctxLabels, ['固定页签', '关闭', '关闭其他', '关闭右侧', '全部关闭'])
    const ctxMenuEl = document.body.querySelector<HTMLElement>('[role="menu"]')!
    await act(async () => {
      ctxMenuEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await settleContextMenuClose()
    assert.equal(t1Item.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === t1Btn, 'closing tab context menu restores focus to tab button')

    // 2. Active-tab `...` actions menu for preview tab `t1` exposes Pin, Close, Close Others, Close to Right, Close All.
    const stripMenuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')!
    assert.ok(stripMenuBtn !== null)
    assert.equal(stripMenuBtn.getAttribute('aria-haspopup'), 'menu')
    assert.equal(stripMenuBtn.getAttribute('aria-label'), '页签操作')

    await act(async () => {
      stripMenuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const menuItems = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    const menuLabels = menuItems.map((el) => el.textContent?.trim())
    assert.deepEqual(menuLabels, ['固定页签', '关闭', '关闭其他', '关闭右侧', '全部关闭'])

    // Click "固定页签" -> fires onPin('t1') and closes menu.
    await act(async () => {
      menuItems[0]!.click()
    })
    assert.deepEqual(events, ['pin:t1'])
    await settleContextMenuClose()

    // Switch active tab to fixed tab `recent` -> hides Pin and Close, keeps batch actions in `...` menu.
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'recent',
          variant: 'panel',
          ariaLabel: 'Notes tabs',
          onActivate: (k) => events.push(`activate:${k}`),
          onPin: (k) => events.push(`pin:${k}`),
          onClose: (k) => events.push(`close:${k}`),
          onCloseOthers: (k) => events.push(`closeOthers:${k}`),
          onCloseToRight: (k) => events.push(`closeToRight:${k}`),
          onCloseAll: () => events.push('closeAll'),
          labels: customLabels,
        }),
      )
    })
    const recentMenuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')!
    await act(async () => {
      recentMenuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const fixedMenuItems = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    assert.deepEqual(
      fixedMenuItems.map((el) => el.textContent?.trim()),
      ['关闭其他', '关闭右侧', '全部关闭'],
    )
    await act(async () => {
      fixedMenuItems[1]!.click()
    })
    assert.deepEqual(events, ['pin:t1', 'closeToRight:recent'])
    await settleContextMenuClose()

    // 3. Click overflow "All open tabs" button -> opens Popover listing all open tabs with status/dirty/close buttons.
    const overflowBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-overflow-btn')!
    assert.equal(overflowBtn.getAttribute('aria-label'), '全部已打开页签')
    await act(async () => {
      overflowBtn.click()
    })

    const popover = document.body.querySelector<HTMLElement>('.helmx-tab-strip-popover')!
    assert.ok(popover !== null, 'overflow popover should open')
    assert.ok(popover.textContent?.includes('共 4 个页签'))
    assert.ok(popover.querySelector('.helmx-tab-strip-popover-leading .helmx-status-light') === null, 'overflow popover leading keeps icon only')
    assert.ok(popover.querySelector('.popover-item-trailing .helmx-status-light-done .status-dot-done') !== null, 'overflow popover renders statusTone in trailing')
    assert.ok(popover.querySelector('.popover-item-trailing .helmx-tab-strip-dirty') !== null, 'overflow popover renders dirty-only dot in trailing')

    // Ensure zero nested <button> inside the popover too.
    for (const btn of Array.from(popover.querySelectorAll('button'))) {
      assert.ok(btn.querySelector('button') === null, 'popover must have zero nested <button>')
    }

    // Close button inside popover fires onClose without activating.
    const popoverCloseBeta = popover.querySelector<HTMLButtonElement>('button[aria-label="关闭 Beta"]')!
    assert.ok(popoverCloseBeta !== null)
    await act(async () => {
      popoverCloseBeta.click()
    })
    assert.deepEqual(events, ['pin:t1', 'closeToRight:recent', 'close:t2'])

    // Clicking a tab row inside popover activates it and closes the popover.
    const popoverItems = Array.from(popover.querySelectorAll<HTMLButtonElement>('.helmx-tab-strip-popover-item'))
    const gammaBtn = popoverItems.find((b) => b.textContent?.includes('Gamma'))!
    await act(async () => {
      gammaBtn.click()
    })
    assert.deepEqual(events, ['pin:t1', 'closeToRight:recent', 'close:t2', 'activate:t3'])
    assert.ok(document.body.querySelector('.helmx-tab-strip-popover') === null, 'popover closes after activating a tab')
  } finally {
    act(() => root.unmount())
    host.remove()
    if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
    if (origScrollWidth) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', origScrollWidth)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollWidth
  }
})

test('TabStrip DOM: renderMenuItems renders custom items in active-tab actions menu with separator semantics', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const events: string[] = []
  const itemsOnlyStandby: TabStripItem[] = [
    { key: 'agent:assistant', label: 'New topic · Assistant', fixed: true },
  ]

  try {
    // 1. Sole fixed tab with built-in batch callbacks (all disabled) + custom renderMenuItems:
    //    active-tab `...` menu must remain openable, render custom items first,
    //    and separate custom items from built-in items with a separator.
    await act(async () => {
      root.render(
        e(TabStrip, {
          items: itemsOnlyStandby,
          activeKey: 'agent:assistant',
          variant: 'workspace',
          ariaLabel: 'Workspace tabs',
          onActivate: (k) => events.push(`activate:${k}`),
          onCloseOthers: (k) => events.push(`closeOthers:${k}`),
          onCloseToRight: (k) => events.push(`closeToRight:${k}`),
          onCloseAll: () => events.push('closeAll'),
          renderMenuItems: (item, closeMenu) =>
            e(
              DropdownMenuItem,
              {
                icon: 'columns',
                onSelect: () => {
                  closeMenu()
                  events.push(`split:${item.key}`)
                },
              },
              'Split right',
            ),
        }),
      )
    })

    // Active-tab menu (`...`) button renders even when only 1 fixed tab exists because renderMenuItems supplies an item.
    const stripMenuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')!
    assert.ok(stripMenuBtn !== null, 'active-tab menu button renders when renderMenuItems supplies items')
    await act(async () => {
      stripMenuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const activeMenuItems = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    assert.deepEqual(
      activeMenuItems.map((el) => el.textContent?.trim()),
      ['Split right', 'Close Others', 'Close Tabs to the Right', 'Close All'],
    )
    assert.equal(document.body.querySelectorAll('[role="separator"]').length, 1, 'separator divides custom and built-in sections')
    await act(async () => {
      activeMenuItems[0]!.click()
    })
    assert.deepEqual(events, ['split:agent:assistant'])
    assert.equal(document.body.querySelectorAll('[role="menuitem"]').length, 0, 'closeMenu closes active-tab dropdown')

    await settleContextMenuClose()

    // Right-clicking the sole fixed tab with custom renderMenuItems opens its coordinate menu cleanly.
    const standbyItemEl = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="agent:assistant"]')!
    const ctxEv = new MouseEvent('contextmenu', {
      clientX: 40,
      clientY: 20,
      button: 2,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      standbyItemEl.dispatchEvent(ctxEv)
    })
    assert.equal(ctxEv.defaultPrevented, true)
    assert.deepEqual(
      Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).map((el) => el.textContent?.trim()),
      ['Split right', 'Close Others', 'Close Tabs to the Right', 'Close All'],
    )
    await act(async () => {
      document.body.querySelector<HTMLElement>('[role="menu"]')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    await settleContextMenuClose()

    // 2. Strip with NO built-in close/pin/batch callbacks: custom items render without any trailing separator,
    //    and switching to a tab for which renderMenuItems returns null hides the `...` trigger instead of opening an empty menu.
    const multiItems: TabStripItem[] = [
      { key: 'a', label: 'Alpha' },
      { key: 'b', label: 'Beta' },
    ]
    const renderSelectiveMenuItems = (item: TabStripItem, closeMenu: () => void) =>
      item.key === 'a'
        ? e(
            DropdownMenuItem,
            {
              onSelect: () => {
                closeMenu()
                events.push(`custom:${item.key}`)
              },
            },
            'Custom Action',
          )
        : null

    await act(async () => {
      root.render(
        e(TabStrip, {
          items: multiItems,
          activeKey: 'a',
          variant: 'workspace',
          ariaLabel: 'Workspace tabs',
          onActivate: () => {},
          renderMenuItems: renderSelectiveMenuItems,
        }),
      )
    })

    const stripBtn2 = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')!
    assert.ok(stripBtn2 !== null)
    await act(async () => {
      stripBtn2.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    assert.deepEqual(
      Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).map((el) => el.textContent?.trim()),
      ['Custom Action'],
    )
    assert.equal(document.body.querySelectorAll('[role="separator"]').length, 0, 'no separator when built-in items are absent')
    await act(async () => {
      document.body.querySelector<HTMLElement>('[role="menuitem"]')!.click()
    })
    assert.deepEqual(events, ['split:agent:assistant', 'custom:a'])

    await settleContextMenuClose()

    await act(async () => {
      root.render(
        e(TabStrip, {
          items: multiItems,
          activeKey: 'b',
          variant: 'workspace',
          ariaLabel: 'Workspace tabs',
          onActivate: () => {},
          renderMenuItems: renderSelectiveMenuItems,
        }),
      )
    })
    assert.ok(
      host.querySelector('.helmx-tab-strip-menu-btn') === null,
      'active-tab menu button hides when active tab has no built-in or custom actions',
    )
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabStrip leading slot renders before tablist in SSR and DOM without breaking roving keyboard nav', async () => {
  const items: TabStripItem[] = [
    { key: 'a', label: 'Alpha', fixed: true },
    { key: 'b', label: 'Beta' },
  ]
  const leadingNode = e('button', { type: 'button', className: 'test-leading-btn' }, 'Back')

  const ssrHtml = renderToString(
    e(TabStrip, {
      items,
      activeKey: 'a',
      variant: 'panel',
      ariaLabel: 'Panel tabs',
      leading: leadingNode,
      onActivate: () => {},
    }),
  )
  const leadingIdx = ssrHtml.indexOf('helmx-tab-strip-leading')
  const tablistIdx = ssrHtml.indexOf('role="tablist"')
  assert.ok(leadingIdx !== -1 && tablistIdx !== -1 && leadingIdx < tablistIdx, 'leading slot renders before tablist in SSR')

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'a',
          variant: 'panel',
          ariaLabel: 'Panel tabs',
          leading: leadingNode,
          onActivate: () => {},
        }),
      )
    })
    const leadingEl = host.querySelector<HTMLElement>('.helmx-tab-strip-leading')!
    const tablistEl = host.querySelector<HTMLElement>('[role="tablist"]')!
    assert.ok(leadingEl !== null && tablistEl !== null)
    assert.ok(leadingEl.nextElementSibling === tablistEl, 'leading slot sits immediately before tablist in DOM')

    const tabButtons = Array.from(tablistEl.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    await act(async () => {
      tabButtons[0]!.focus()
      tabButtons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === tabButtons[1], 'roving keyboard navigation stays scoped to tabs when leading slot is present')
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabStrip with empty activeKey exposes Close All only and never invokes renderMenuItems on background tab 0', async () => {
  const items: TabStripItem[] = [
    { key: 'a', label: 'Alpha' },
    { key: 'b', label: 'Beta' },
  ]
  const customMenuCalledFor: string[] = []
  let closeAllCalls = 0

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: '',
          variant: 'panel',
          ariaLabel: 'Panel tabs',
          onActivate: () => {},
          onClose: () => {},
          onCloseOthers: () => {},
          onCloseAll: () => {
            closeAllCalls += 1
          },
          renderMenuItems: (item) => {
            customMenuCalledFor.push(item.key)
            return e('div', null, `Custom ${item.key}`)
          },
        }),
      )
    })

    assert.deepEqual(customMenuCalledFor, [], 'inactive strip must not build custom menu items for background tab 0')
    assert.equal(host.querySelectorAll('[role="tab"][aria-selected="true"]').length, 0)
    const menuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')
    assert.ok(menuBtn !== null, 'Close All menu stays available when background tabs are open')

    await act(async () => {
      menuBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
      menuBtn.click()
    })
    const menuItems = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    assert.deepEqual(
      menuItems.map((el) => el.textContent?.trim()),
      ['Close All'],
      'inactive strip menu only exposes Close All',
    )
    await act(async () => {
      menuItems[0]!.click()
    })
    assert.equal(closeAllCalls, 1)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabStrip mobile compact trigger: ←firstFixed back button, active label/dirty/preview, unmatched activeKey count fallback, and opens TabSwitcherDialog', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const events: string[] = []
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    { key: 'n1', label: 'Architecture', icon: 'file-text', preview: true, subtitle: 'docs/arch.md' },
    { key: 'n2', label: 'Sprint Plan', icon: 'message-square', dirty: true, statusTone: 'working', statusLabel: 'Running' },
  ]

  try {
    // 1. Active non-fixed tab: shows ←Recent back button + active label/dirty/status (and NO numeric count pill inside compact trigger).
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'n2',
          variant: 'panel',
          ariaLabel: 'Notes tabs',
          onActivate: (k) => events.push(`activate:${k}`),
          onClose: (k) => events.push(`close:${k}`),
          onPin: (k) => events.push(`pin:${k}`),
          onCloseOthers: (k) => events.push(`closeOthers:${k}`),
          onCloseAll: () => events.push('closeAll'),
        }),
      )
    })

    const compactWrap = host.querySelector<HTMLDivElement>('.helmx-tab-strip-compact')!
    assert.ok(compactWrap !== null, 'compact wrapper must be rendered')

    // Zero nested <button> in compact mode.
    for (const btn of Array.from(compactWrap.querySelectorAll('button'))) {
      assert.ok(btn.querySelector('button') === null, 'compact controls must have zero nested <button>')
    }

    const backBtn = compactWrap.querySelector<HTMLButtonElement>('.helmx-tab-strip-compact-back')!
    assert.ok(backBtn !== null, '←firstFixed button renders when items[0].fixed && activeKey !== items[0].key')
    assert.equal(backBtn.getAttribute('aria-label'), 'Recent')

    const triggerBtn = compactWrap.querySelector<HTMLButtonElement>('.helmx-tab-strip-compact-trigger')!
    assert.ok(triggerBtn !== null)
    assert.equal(triggerBtn.getAttribute('aria-haspopup'), 'dialog')
    assert.equal(triggerBtn.querySelector('.helmx-tab-strip-compact-label')?.textContent, 'Sprint Plan')
    assert.ok(triggerBtn.querySelector('.helmx-tab-strip-dirty') === null, 'statusTone takes priority over dirty in compact trigger')
    assert.ok(triggerBtn.querySelector('.helmx-status-light-working') !== null)
    const compactChildren = [...triggerBtn.children]
    const compactLabelIdx = compactChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-compact-label'))
    const compactStatusIdx = compactChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-status'))
    const compactChevronIdx = compactChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-compact-chevron'))
    assert.ok(
      compactLabelIdx >= 0 && compactStatusIdx > compactLabelIdx && compactChevronIdx > compactStatusIdx,
      'compact trigger places StatusLight after label and before chevron',
    )
    assert.ok(triggerBtn.querySelector('.helmx-tab-strip-overflow-count') === null, 'compact trigger omits numeric count pill')

    // Clicking ←Recent activates first fixed tab directly.
    await act(async () => {
      backBtn.click()
    })
    assert.deepEqual(events, ['activate:recent'])

    // Clicking compact trigger opens <TabSwitcherDialog> (with stable tab ordering & working close/activate).
    await act(async () => {
      triggerBtn.click()
    })
    const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
    assert.ok(dialog !== null, 'clicking compact trigger opens TabSwitcherDialog')
    assert.ok(dialog.querySelector('.helmx-tab-switcher-footer') === null, 'compact TabSwitcherDialog renders no footer bar')
    const compactMoreBtn = dialog.querySelector<HTMLButtonElement>('.helmx-tab-switcher-more-btn')!
    assert.ok(compactMoreBtn !== null, 'compact TabSwitcherDialog exposes batch close actions in header `...` menu when >= 2 closable tabs exist')
    await act(async () => {
      compactMoreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const compactMenuLabels = Array.from(
      document.body.querySelectorAll<HTMLElement>('.helmx-tab-switcher-menu [role="menuitem"]'),
    ).map((el) => el.textContent?.trim())
    assert.deepEqual(compactMenuLabels, ['Close Others', 'Close All'])
    // Close dropdown menu before activating tab row.
    await act(async () => {
      compactMoreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const rowKeys = Array.from(dialog.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row')).map((el) =>
      el.getAttribute('data-tab-key'),
    )
    assert.deepEqual(rowKeys, ['recent', 'n1', 'n2'], 'compact switcher preserves stable horizontal tab order')

    // Activate 'n1' from dialog -> fires onActivate and closes dialog.
    const n1Btn = dialog.querySelector<HTMLButtonElement>('.helmx-tab-switcher-row[data-tab-key="n1"] .helmx-tab-switcher-item')!
    await act(async () => {
      n1Btn.click()
    })
    assert.deepEqual(events, ['activate:recent', 'activate:n1'])
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, 'switcher closes after selecting a tab')

    // 2. When activeKey === firstFixed.key, ←firstFixed button is omitted.
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'recent',
          variant: 'panel',
          ariaLabel: 'Notes tabs',
          onActivate: (k) => events.push(`activate:${k}`),
        }),
      )
    })
    assert.ok(host.querySelector('.helmx-tab-strip-compact-back') === null, '←firstFixed hidden when already on first fixed tab')
    assert.equal(host.querySelector('.helmx-tab-strip-compact-label')?.textContent, 'Recent')

    // 3. When activeKey does not match any item, compact trigger displays labels.openTabsCount(items.length).
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: '',
          variant: 'panel',
          ariaLabel: 'Notes tabs',
          onActivate: (k) => events.push(`activate:${k}`),
          labels: {
            openTabsCount: (count) => `共 ${count} 个页签`,
          },
        }),
      )
    })
    assert.equal(host.querySelector('.helmx-tab-strip-compact-label')?.textContent, '共 3 个页签')
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('tab-strip-model: openTab and updateTabMeta preserve and clear optional subtitle', () => {
  const s0: TabStripState = { tabs: [], activeKey: '', mru: [] }
  const s1 = openTab(s0, { key: 'doc-1', label: 'Spec', subtitle: 'docs/spec.md' })
  assert.equal(s1.tabs[0]?.subtitle, 'docs/spec.md')

  const s2 = updateTabMeta(s1, 'doc-1', { subtitle: 'docs/spec-v2.md' })
  assert.equal(s2.tabs[0]?.subtitle, 'docs/spec-v2.md')

  const s3 = updateTabMeta(s2, 'doc-1', { subtitle: undefined })
  assert.equal(s3.tabs[0]?.subtitle, undefined)
  assert.equal(updateTabMeta(s3, 'doc-1', { subtitle: undefined }), s3)
})

test('TabStrip compactSections: renders extra sections in TabSwitcherDialog with trailing badges, click selection, cross-section keyboard nav, and unified search filtering', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const activated: string[] = []
  const selectedPanels: string[] = []
  const selectedTools: string[] = []

  const items: TabStripItem[] = [
    { key: 'tab-1', label: 'Artifacts', icon: 'paperclip' },
    { key: 'tab-2', label: '#11 Subagent', icon: 'message-square', subtitle: 'worker' },
  ]

  const compactSections: TabSwitcherSection[] = [
    {
      label: 'Workbench',
      items: [
        {
          key: 'panel-changes',
          label: 'Changes',
          icon: 'file-diff',
          title: 'Git workspace diff',
          subtitle: '3 modified files',
          trailing: e(Badge, { tone: 'warn' }, 3),
        },
        {
          key: 'panel-tasks',
          label: 'Tasks',
          icon: 'git-branch',
          trailing: e(Badge, { tone: 'accent' }, 2),
        },
      ],
      onSelect: (key) => selectedPanels.push(key),
    },
    {
      label: 'Utilities',
      items: [
        { key: 'util-logs', label: 'Logs', icon: 'terminal', subtitle: 'runtime output' },
        { key: 'util-metrics', label: 'Metrics', icon: 'activity' },
      ],
      onSelect: (key) => selectedTools.push(key),
    },
  ]

  try {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'tab-1',
          variant: 'panel',
          ariaLabel: 'Right panel tabs',
          onActivate: (k) => activated.push(k),
          compactSections,
        }),
      )
    })

    const triggerBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-compact-trigger')!
    assert.ok(triggerBtn !== null)

    // 1. Open dialog: renders primary tabs + extra sections with icons, subtitles, and trailing badges.
    //    Total count = 2 open tabs + 4 section items = 6 >= 6 (default threshold), so search box renders.
    await act(async () => {
      triggerBtn.click()
    })

    const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
    assert.ok(dialog !== null, 'TabSwitcherDialog opens')
    const sectionLabels = Array.from(dialog.querySelectorAll<HTMLElement>('.helmx-tab-switcher-section-label')).map(
      (el) => el.textContent?.trim(),
    )
    assert.deepEqual(sectionLabels, ['Workbench', 'Utilities'])

    const changesRow = dialog.querySelector<HTMLElement>('.helmx-tab-switcher-row[data-section-item-key="panel-changes"]')!
    assert.ok(changesRow !== null)
    assert.ok(changesRow.querySelector('svg.lucide-file-diff') !== null)
    assert.equal(changesRow.querySelector('.helmx-tab-switcher-trailing .badge')?.textContent?.trim(), '3')
    assert.equal(changesRow.querySelector('.helmx-tab-switcher-subtitle')?.textContent?.trim(), '3 modified files')

    // Zero nested <button> anywhere in the dialog.
    for (const btn of Array.from(dialog.querySelectorAll('button'))) {
      assert.ok(btn.querySelector('button') === null, 'dialog must have zero nested <button>')
    }

    // 2. Clicking an extra section item invokes section.onSelect and closes the dialog.
    const tasksBtn = dialog.querySelector<HTMLButtonElement>(
      '.helmx-tab-switcher-row[data-section-item-key="panel-tasks"] .helmx-tab-switcher-item',
    )!
    await act(async () => {
      tasksBtn.click()
    })
    assert.deepEqual(selectedPanels, ['panel-tasks'])
    assert.deepEqual(activated, [])
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, 'dialog closes on section click')

    // 3. Reopen and test cross-section keyboard navigation: ArrowDown across primary -> extra section -> Enter.
    await act(async () => {
      triggerBtn.click()
    })
    const dialog2 = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
    assert.ok(dialog2 !== null)
    const searchInput = dialog2.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
    assert.ok(searchInput !== null, 'totalCount (2 + 4 = 6) triggers search box')

    // Initial active highlight is index 0 ('tab-1').
    assert.equal(
      dialog2.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key'),
      'tab-1',
    )
    // ArrowDown x 2 lands on 'panel-changes' (flat index 2).
    await act(async () => {
      searchInput.focus()
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.equal(
      dialog2.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-section-item-key'),
      'panel-changes',
    )
    // End jumps to last item in second extra section ('util-metrics'); Enter selects it and closes dialog.
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    assert.equal(
      dialog2.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-section-item-key'),
      'util-metrics',
    )
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.deepEqual(selectedTools, ['util-metrics'])
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, 'Enter on extra section closes dialog')

    // 4. Reopen and verify search filters across primary tabs AND extraSections (matching label, title, subtitle).
    await act(async () => {
      triggerBtn.click()
    })
    const dialog3 = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
    const searchInput3 = dialog3.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
    const setInputValue = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }

    // Match title 'Git workspace diff' -> primary empty, Utilities empty, only Workbench > Changes shown; no EmptyState.
    await act(async () => {
      setInputValue(searchInput3, 'workspace diff')
    })
    assert.equal(dialog3.querySelectorAll('.helmx-tab-switcher-row[data-tab-key]').length, 0)
    assert.deepEqual(
      Array.from(dialog3.querySelectorAll<HTMLElement>('.helmx-tab-switcher-section-label')).map((el) => el.textContent?.trim()),
      ['Workbench'],
    )
    assert.deepEqual(
      Array.from(dialog3.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row[data-section-item-key]')).map((el) =>
        el.getAttribute('data-section-item-key'),
      ),
      ['panel-changes'],
    )
    assert.ok(dialog3.querySelector('.empty-state') === null, 'EmptyState omitted when extraSection still has matches')
    // Highlight auto-targets flat index 0 (the matched extraSection item) and Enter selects it.
    assert.equal(
      dialog3.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-section-item-key'),
      'panel-changes',
    )

    // Non-matching query hides both primary and all extraSections -> renders EmptyState.
    await act(async () => {
      setInputValue(searchInput3, 'zzz-no-match')
    })
    assert.equal(dialog3.querySelectorAll('.helmx-tab-switcher-row').length, 0)
    assert.equal(dialog3.querySelectorAll('.helmx-tab-switcher-section').length, 0)
    assert.ok(dialog3.querySelector('.empty-state') !== null, 'EmptyState renders when both primary and extraSections are empty')

    // Match subtitle 'runtime output' -> selects util-logs on Enter.
    await act(async () => {
      setInputValue(searchInput3, 'runtime output')
    })
    await act(async () => {
      searchInput3.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.deepEqual(selectedTools, ['util-metrics', 'util-logs'])
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabStrip dismisses compact TabSwitcherDialog, overflow Popover, and actions DropdownMenu on popstate, hashchange, and visible=false', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const items: TabStripItem[] = [
    { key: 'a', label: 'Alpha', preview: true },
    { key: 'b', label: 'Beta' },
    { key: 'c', label: 'Gamma' },
  ]

  const renderStrip = async (visible = true) => {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'a',
          variant: 'panel',
          visible,
          ariaLabel: 'Panel tabs',
          onActivate: () => {},
          onPin: () => {},
          onClose: () => {},
          onCloseOthers: () => {},
          onCloseAll: () => {},
        }),
      )
    })
  }

  try {
    await renderStrip(true)

    // 1. Compact <TabSwitcherDialog>: closes on popstate, hashchange, and visible=false (and stays closed when visible returns true).
    const compactTrigger = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-compact-trigger')!
    assert.ok(compactTrigger !== null)

    await act(async () => {
      compactTrigger.click()
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, 'compact switcher closes on popstate')

    await act(async () => {
      compactTrigger.click()
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('hashchange'))
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, 'compact switcher closes on hashchange')

    await act(async () => {
      compactTrigger.click()
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
    await renderStrip(false)
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, 'compact switcher closes when visible=false')
    await renderStrip(true)
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, 'compact switcher stays closed when visible returns true')

    // 2. Overflow `[▾ N]` Popover: closes on popstate, hashchange, and visible=false.
    const overflowBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-overflow-btn')!
    assert.ok(overflowBtn !== null)

    await act(async () => {
      overflowBtn.click()
    })
    assert.ok(document.body.querySelector('.helmx-tab-strip-popover') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
    })
    assert.ok(document.body.querySelector('.helmx-tab-strip-popover') === null, 'overflow popover closes on popstate')

    await act(async () => {
      overflowBtn.click()
    })
    assert.ok(document.body.querySelector('.helmx-tab-strip-popover') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('hashchange'))
    })
    assert.ok(document.body.querySelector('.helmx-tab-strip-popover') === null, 'overflow popover closes on hashchange')

    await act(async () => {
      overflowBtn.click()
    })
    assert.ok(document.body.querySelector('.helmx-tab-strip-popover') !== null)
    await renderStrip(false)
    assert.ok(document.body.querySelector('.helmx-tab-strip-popover') === null, 'overflow popover closes when visible=false')
    await renderStrip(true)
    assert.ok(document.body.querySelector('.helmx-tab-strip-popover') === null, 'overflow popover stays closed when visible returns true')

    // 3. Active-tab `···` DropdownMenu: closes on popstate, hashchange, and visible=false.
    const menuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')!
    assert.ok(menuBtn !== null)

    await act(async () => {
      menuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    assert.ok(document.body.querySelector('[role="menu"]') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
    })
    assert.ok(document.body.querySelector('[role="menu"]') === null, 'tab actions menu closes on popstate')
    await settleContextMenuClose()

    await act(async () => {
      menuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    assert.ok(document.body.querySelector('[role="menu"]') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('hashchange'))
    })
    assert.ok(document.body.querySelector('[role="menu"]') === null, 'tab actions menu closes on hashchange')
    await settleContextMenuClose()

    await act(async () => {
      menuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    assert.ok(document.body.querySelector('[role="menu"]') !== null)
    await renderStrip(false)
    assert.ok(document.body.querySelector('[role="menu"]') === null, 'tab actions menu closes when visible=false')
    await settleContextMenuClose()
    await renderStrip(true)
    assert.ok(document.body.querySelector('[role="menu"]') === null, 'tab actions menu stays closed when visible returns true')
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabStrip overflow Popover renders read-only group headers only when >= threshold and >= 2 groups', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const items: TabStripItem[] = [
    { key: 'c/1', label: 'Chat 1' },
    { key: 'c/2', label: 'Chat 2' },
    { key: 'n/1', label: 'arch.md' },
    { key: 'n/2', label: 'plan.md' },
  ]
  const overflowGroups = [
    { id: 'conversations', label: 'Conversations', itemKeys: ['c/1', 'c/2'] },
    { id: 'notes', label: 'Notes', itemKeys: ['n/1', 'n/2'] },
  ]

  try {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'c/1',
          variant: 'workspace',
          ariaLabel: 'Workspace tabs',
          overflowGroups,
          onActivate: () => {},
          onClose: () => {},
        }),
      )
    })

    const overflowBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-overflow-btn')!
    assert.ok(overflowBtn !== null)
    await act(async () => {
      overflowBtn.click()
    })

    const groupHeaders = Array.from(
      document.body.querySelectorAll<HTMLElement>('.helmx-tab-strip-popover-group-header'),
    )
    assert.equal(groupHeaders.length, 2)
    assert.deepEqual(
      groupHeaders.map((el) => el.querySelector('.helmx-tab-strip-popover-group-label')?.textContent),
      ['Conversations', 'Notes'],
    )
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabStrip closeShortcut: active tab close tooltip & menu Close show shortcut, inactive tab omits shortcut and aria-label stays clean', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const items: TabStripItem[] = [
    { key: 'c/1', label: 'Active Chat' },
    { key: 'c/2', label: 'Inactive Chat' },
  ]

  try {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'c/1',
          variant: 'workspace',
          ariaLabel: 'Workspace tabs',
          closeShortcut: 'Alt+W',
          onActivate: () => {},
          onClose: () => {},
          onCloseAll: () => {},
        }),
      )
    })

    const activeClose = host.querySelector<HTMLButtonElement>('[data-tab-key="c/1"] .helmx-tab-strip-close')!
    const inactiveClose = host.querySelector<HTMLButtonElement>('[data-tab-key="c/2"] .helmx-tab-strip-close')!
    assert.ok(activeClose !== null && inactiveClose !== null)
    // aria-label stays clean (no desktop shortcut pollution for screen readers)
    assert.equal(activeClose.getAttribute('aria-label'), 'Close Active Chat')
    assert.equal(inactiveClose.getAttribute('aria-label'), 'Close Inactive Chat')
    // Native browser title is suppressed because Radix Tooltip wraps the button
    assert.equal(activeClose.getAttribute('title'), null)

    // Focus-visible opens Radix Tooltip on active tab close button with shortcut
    await act(async () => {
      activeClose.focus()
    })
    assert.equal(
      document.body.querySelector('.helmx-tooltip-content')?.textContent,
      'Close (Alt+W)',
      'active tab close tooltip includes closeShortcut',
    )

    // Switching focus to inactive tab close button shows plain Close without shortcut
    await act(async () => {
      activeClose.blur()
      inactiveClose.focus()
    })
    assert.equal(
      document.body.querySelector('.helmx-tooltip-content')?.textContent,
      'Close',
      'inactive tab close tooltip must omit active-tab closeShortcut',
    )

    // Open tab actions `...` menu -> Close item renders <Kbd>Alt+W</Kbd>
    const menuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')!
    assert.ok(menuBtn !== null)
    await act(async () => {
      menuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const menuItems = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    const closeMenuItem = menuItems.find((el) => (el.textContent ?? '').includes('Close') && !(el.textContent ?? '').includes('All'))
    assert.ok(closeMenuItem !== undefined, 'Close menu item renders')
    assert.equal(closeMenuItem.querySelector('.helmx-kbd')?.textContent, 'Alt+W')
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('tab-strip-model: reorderTab moves non-fixed tabs, guards fixed boundary, and preserves activeKey/mru/preview', () => {
  const initial: TabStripState = {
    tabs: [
      { key: 'fixed-1', label: 'Fixed 1', fixed: true },
      { key: 'a', label: 'A', preview: false },
      { key: 'b', label: 'B', preview: true },
      { key: 'c', label: 'C', preview: false },
    ],
    activeKey: 'a',
    mru: ['a', 'c', 'b'],
  }

  // Move preview tab 'b' to the end without auto-pinning or altering activeKey/mru.
  const s1 = reorderTab(initial, 'b', 3)
  assert.deepEqual(s1.tabs.map((t) => t.key), ['fixed-1', 'a', 'c', 'b'])
  assert.equal(s1.tabs[3]?.preview, true, 'reorderTab must not auto-pin preview tabs')
  assert.equal(s1.activeKey, 'a')
  assert.deepEqual(s1.mru, ['a', 'c', 'b'])

  // Moving before fixed tabs clamps to firstNonFixedIndex (1).
  const s2 = reorderTab(s1, 'b', 0)
  assert.deepEqual(s2.tabs.map((t) => t.key), ['fixed-1', 'b', 'a', 'c'])
  assert.equal(s2.tabs[1]?.preview, true)

  // Clamping above upper bound lands at last index.
  const s3 = reorderTab(s2, 'b', 99)
  assert.deepEqual(s3.tabs.map((t) => t.key), ['fixed-1', 'a', 'c', 'b'])

  // Fixed tabs cannot be moved, and no-op / unknown / non-finite moves return the exact same state ref.
  assert.equal(reorderTab(s3, 'fixed-1', 2), s3)
  assert.equal(reorderTab(s3, 'missing', 2), s3)
  assert.equal(reorderTab(s3, 'a', 1), s3)
  assert.equal(reorderTab(s3, 'a', Number.NaN), s3)
  assert.equal(reorderTab(s3, 'a', Number.POSITIVE_INFINITY), s3)
})

test('tab-strip-reorder geometry: unequal widths cross cleanly without oscillation and conserve pixel space', () => {
  // Variable-width panel tabs: A(0..80), B(82..282), C(284..364), gap = 2
  const movable: TabReorderSnapshotItem[] = [
    { key: 'a', index: 0, left: 0, width: 80 },
    { key: 'b', index: 1, left: 82, width: 200 },
    { key: 'c', index: 2, left: 284, width: 80 },
  ]

  // Drag wide B (w=200) left over narrow A (w=80, midpoint=40): B.left crosses 40 at dx = -43 (within minDx = -82)
  const bStay = computeTabReorderGeometry(movable, 1, -40)
  assert.equal(bStay.targetIndex, 1)
  const bCross = computeTabReorderGeometry(movable, 1, -43)
  assert.equal(bCross.targetIndex, 0)
  assert.equal(bCross.shift, 202)
  assert.equal(
    computeTabReorderOffsetX({ fromKey: 'b', fromIndex: 1, targetIndex: 0, dx: bCross.dx, shift: bCross.shift }, 0),
    202,
    'narrow A shifts right by B.width + gap = 202px so [0..200] opens exactly for B',
  )

  // Drag narrow A (w=80) right over wide B (midpoint=182) and C (midpoint=324):
  // A.right starts at 80 -> crosses B.midpoint at dx > 102, crosses C.midpoint at dx > 244, clamped at maxDx = 284
  assert.equal(computeTabReorderGeometry(movable, 0, 100).targetIndex, 0)
  assert.equal(computeTabReorderGeometry(movable, 0, 103).targetIndex, 1)
  const aToEnd = computeTabReorderGeometry(movable, 0, 400)
  assert.equal(aToEnd.dx, 284, 'clamps dragged tab within movable right boundary')
  assert.equal(aToEnd.targetIndex, 2)
  assert.equal(aToEnd.shift, 82)
  assert.equal(
    computeTabReorderOffsetX({ fromKey: 'a', fromIndex: 0, targetIndex: 2, dx: aToEnd.dx, shift: aToEnd.shift }, 1),
    -82,
  )
  assert.equal(
    computeTabReorderOffsetX({ fromKey: 'a', fromIndex: 0, targetIndex: 2, dx: aToEnd.dx, shift: aToEnd.shift }, 2),
    -82,
  )

  // Edge auto-scroll steps: left edge negative, right edge positive, zero when outside or at bounds
  assert.ok(computeAutoScrollStep(10, 0, 300, 50, 200) < 0)
  assert.equal(computeAutoScrollStep(10, 0, 300, 0, 200), 0)
  assert.ok(computeAutoScrollStep(290, 0, 300, 50, 200) > 0)
  assert.equal(computeAutoScrollStep(290, 0, 300, 200, 200), 0)
  assert.equal(computeAutoScrollStep(150, 0, 300, 50, 200), 0)
})

test('TabStrip pointer reorder: mouse drag commits once with scrollLeft compensation, suppresses trailing click, ignores touch/fixed/close, and survives live metadata updates', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const activated: string[] = []
  const reordered: Array<[string, number]> = []
  const closed: string[] = []

  const baseItems: TabStripItem[] = [
    { key: 'fixed', label: 'Fixed', fixed: true },
    { key: 't1', label: 'Tab 1' },
    { key: 't2', label: 'Tab 2' },
    { key: 't3', label: 'Tab 3' },
  ]

  const stubGeometry = (): HTMLDivElement => {
    const listEl = host.querySelector<HTMLDivElement>('.helmx-tab-strip-list')!
    listEl.getBoundingClientRect = () =>
      ({ left: 0, right: 400, top: 0, bottom: 40, width: 400, height: 40, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    const widths: Record<string, [number, number]> = {
      fixed: [0, 80],
      t1: [82, 100],
      t2: [184, 100],
      t3: [286, 100],
    }
    for (const [key, [left, width]] of Object.entries(widths)) {
      const el = host.querySelector<HTMLDivElement>(`.helmx-tab-strip-item[data-tab-key="${key}"]`)!
      el.getBoundingClientRect = () =>
        ({
          left: left - listEl.scrollLeft,
          right: left + width - listEl.scrollLeft,
          top: 0,
          bottom: 40,
          width,
          height: 40,
          x: left - listEl.scrollLeft,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect
    }
    return listEl
  }

  const renderStrip = async (items: TabStripItem[], activeKey = 't1'): Promise<void> => {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey,
          variant: 'workspace',
          ariaLabel: 'Reorderable tabs',
          onActivate: (key: string) => activated.push(key),
          onReorder: (fromKey: string, toIndex: number) => reordered.push([fromKey, toIndex]),
          onClose: (key: string) => closed.push(key),
        }),
      )
    })
  }

  try {
    await renderStrip(baseItems, 't1')
    const listEl = stubGeometry()
    const stripEl = host.querySelector<HTMLDivElement>('.helmx-tab-strip')!
    const t2Item = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t2"]')!
    const t2Btn = t2Item.querySelector<HTMLButtonElement>('[role="tab"]')!

    // 1. Touch pointer is ignored (preserves native horizontal scrolling on touch screens).
    await act(async () => {
      t2Item.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, pointerType: 'touch', clientX: 200, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 350, clientY: 20, bubbles: true }))
    })
    assert.equal(stripEl.getAttribute('data-reordering'), null)
    await act(async () => {
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, pointerType: 'touch', clientX: 350, clientY: 20, bubbles: true }))
    })
    assert.deepEqual(reordered, [])

    // 2. Fixed tab and close button pointerdown are ignored.
    const fixedItem = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="fixed"]')!
    const t2Close = t2Item.querySelector<HTMLButtonElement>('.helmx-tab-strip-close')!
    await act(async () => {
      fixedItem.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 2, pointerType: 'mouse', clientX: 40, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 2, pointerType: 'mouse', clientX: 250, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2, pointerType: 'mouse', clientX: 250, clientY: 20, bubbles: true }))
      t2Close.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 3, pointerType: 'mouse', clientX: 275, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 3, pointerType: 'mouse', clientX: 360, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3, pointerType: 'mouse', clientX: 360, clientY: 20, bubbles: true }))
    })
    assert.deepEqual(reordered, [])

    // 3. Mouse drag on background tab t2 -> right over t3 (including scrollLeft compensation)
    //    AND live statusTone/label refresh mid-drag does NOT cancel the drag!
    await act(async () => {
      t2Item.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 4, pointerType: 'mouse', clientX: 220, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 4, pointerType: 'mouse', clientX: 260, clientY: 20, bubbles: true }))
    })
    assert.equal(stripEl.getAttribute('data-reordering'), 'true')
    assert.equal(t2Item.getAttribute('data-dragging'), 'true')

    // Live metadata update mid-drag (same keys, different statusTone/label) must preserve drag state.
    await renderStrip(
      baseItems.map((item) => (item.key === 't1' ? { ...item, label: 'Tab 1 (working)', statusTone: 'working' } : item)),
      't1',
    )
    assert.equal(stripEl.getAttribute('data-reordering'), 'true', 'live metadata refresh must not abort drag')

    // Simulate list scrollLeft +40px while dragging right -> dx = (270 - 220) + 40 = +90 -> t2 right edge (284+90=374) > t3 midpoint (336) -> targetIndex = 3
    listEl.scrollLeft = 40
    await act(async () => {
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 4, pointerType: 'mouse', clientX: 270, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 4, pointerType: 'mouse', clientX: 270, clientY: 20, bubbles: true }))
      // Browser synthetic trailing click right after pointerup must be suppressed (background drag does not activate t2).
      t2Btn.click()
    })
    assert.deepEqual(reordered, [['t2', 3]])
    assert.deepEqual(activated, [], 'dragging a background tab must not trigger onActivate')
    assert.equal(stripEl.getAttribute('data-reordering'), null)

    // Subsequent normal click after macrotask tick still activates normally (click suppression never leaks).
    await settleContextMenuClose()
    await act(async () => {
      t2Btn.click()
    })
    assert.deepEqual(activated, ['t2'])

    // 4. Escape cancels active drag without invoking onReorder.
    listEl.scrollLeft = 0
    await act(async () => {
      t2Item.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 5, pointerType: 'mouse', clientX: 220, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 5, pointerType: 'mouse', clientX: 310, clientY: 20, bubbles: true }))
    })
    assert.equal(stripEl.getAttribute('data-reordering'), 'true')
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 5, pointerType: 'mouse', clientX: 310, clientY: 20, bubbles: true }))
    })
    assert.equal(stripEl.getAttribute('data-reordering'), null)
    assert.equal(reordered.length, 1, 'Escape must cancel reorder')

    // 5. Structural removal of a tab mid-drag aborts cleanly.
    await act(async () => {
      t2Item.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 6, pointerType: 'mouse', clientX: 220, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 6, pointerType: 'mouse', clientX: 310, clientY: 20, bubbles: true }))
    })
    assert.equal(stripEl.getAttribute('data-reordering'), 'true')
    await renderStrip(baseItems.filter((item) => item.key !== 't3'), 't1')
    assert.equal(stripEl.getAttribute('data-reordering'), null, 'structural key removal must abort drag')
    assert.equal(closed.length, 0)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabStrip keyboard reorder: Alt+Shift+ArrowLeft/Right reorders non-fixed tabs, guards fixed boundary, and keeps focus on moved tab', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  let state: TabStripState = {
    tabs: [
      { key: 'fixed', label: 'Fixed', fixed: true },
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B' },
      { key: 'c', label: 'C' },
    ],
    activeKey: 'a',
    mru: ['a', 'b', 'c'],
  }

  const renderStateful = async (): Promise<void> => {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items: state.tabs,
          activeKey: state.activeKey,
          variant: 'workspace',
          ariaLabel: 'Keyboard reorder tabs',
          onActivate: () => {},
          onReorder: (fromKey: string, toIndex: number) => {
            state = reorderTab(state, fromKey, toIndex)
            root.render(
              e(TabStrip, {
                items: state.tabs,
                activeKey: state.activeKey,
                variant: 'workspace',
                ariaLabel: 'Keyboard reorder tabs',
                onActivate: () => {},
                onReorder: (k: string, idx: number) => {
                  state = reorderTab(state, k, idx)
                },
              }),
            )
          },
        }),
      )
    })
  }

  try {
    await renderStateful()
    const bBtn = host.querySelector<HTMLButtonElement>('[role="tab"][data-tab-key="b"]')!
    await act(async () => {
      bBtn.focus()
      bBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, shiftKey: true, bubbles: true, cancelable: true }))
    })
    assert.deepEqual(state.tabs.map((t) => t.key), ['fixed', 'a', 'c', 'b'])
    const movedB = host.querySelector<HTMLButtonElement>('[role="tab"][data-tab-key="b"]')!
    assert.ok(document.activeElement === movedB, 'focus stays on moved tab after keyboard reorder')

    // Attempting to move 'a' left past fixed boundary does nothing.
    const aBtn = host.querySelector<HTMLButtonElement>('[role="tab"][data-tab-key="a"]')!
    await act(async () => {
      aBtn.focus()
      aBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, shiftKey: true, bubbles: true, cancelable: true }))
    })
    assert.deepEqual(state.tabs.map((t) => t.key), ['fixed', 'a', 'c', 'b'])
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabStrip click tolerance: sub-threshold drift activates normally, slight horizontal drift without crossing a slot still activates once, and round-trip drag across a slot does not activate', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const activated: string[] = []
  const reordered: Array<[string, number]> = []

  const items: TabStripItem[] = [
    { key: 'fixed', label: 'Fixed', fixed: true },
    { key: 't1', label: 'Tab 1' },
    { key: 't2', label: 'Tab 2' },
    { key: 't3', label: 'Tab 3' },
  ]

  const stubGeometry = (): void => {
    const listEl = host.querySelector<HTMLDivElement>('.helmx-tab-strip-list')!
    listEl.getBoundingClientRect = () =>
      ({ left: 0, right: 400, top: 0, bottom: 40, width: 400, height: 40, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    const widths: Record<string, [number, number]> = {
      fixed: [0, 80],
      t1: [82, 100],
      t2: [184, 100],
      t3: [286, 100],
    }
    for (const [key, [left, width]] of Object.entries(widths)) {
      const el = host.querySelector<HTMLDivElement>(`.helmx-tab-strip-item[data-tab-key="${key}"]`)!
      el.getBoundingClientRect = () =>
        ({
          left: left - listEl.scrollLeft,
          right: left + width - listEl.scrollLeft,
          top: 0,
          bottom: 40,
          width,
          height: 40,
          x: left - listEl.scrollLeft,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect
    }
  }

  try {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 't1',
          variant: 'workspace',
          ariaLabel: 'Click tolerance tabs',
          onActivate: (key: string) => activated.push(key),
          onReorder: (fromKey: string, toIndex: number) => reordered.push([fromKey, toIndex]),
        }),
      )
    })
    stubGeometry()
    const stripEl = host.querySelector<HTMLDivElement>('.helmx-tab-strip')!
    const t2Item = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t2"]')!
    const t2Btn = t2Item.querySelector<HTMLButtonElement>('[role="tab"]')!

    // 1. Sub-threshold horizontal drift (7px < 8px) never enters drag mode and activates on click.
    await act(async () => {
      t2Item.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 10, pointerType: 'mouse', clientX: 220, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 10, pointerType: 'mouse', clientX: 227, clientY: 20, bubbles: true }))
    })
    assert.equal(stripEl.getAttribute('data-reordering'), null)
    await act(async () => {
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 10, pointerType: 'mouse', clientX: 227, clientY: 20, bubbles: true }))
      t2Btn.click()
    })
    assert.deepEqual(activated, ['t2'])
    assert.deepEqual(reordered, [])

    // 2. Slight horizontal drift past threshold (12px >= 8px) without crossing any neighbor midpoint
    //    activates on pointerup even when pointer capture prevents synthetic click from reaching the button.
    await act(async () => {
      t2Item.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 11, pointerType: 'mouse', clientX: 220, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 11, pointerType: 'mouse', clientX: 232, clientY: 20, bubbles: true }))
    })
    assert.equal(stripEl.getAttribute('data-reordering'), 'true')
    await act(async () => {
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 11, pointerType: 'mouse', clientX: 232, clientY: 20, bubbles: true }))
    })
    assert.equal(stripEl.getAttribute('data-reordering'), null)
    assert.deepEqual(activated, ['t2', 't2'], 'slight drift without slot crossing still activates the tab')
    assert.deepEqual(reordered, [])

    // 3. If a trailing synthetic click also fires on the button after slight-drift activation,
    //    click suppression prevents double activation.
    await settleContextMenuClose()
    await act(async () => {
      t2Item.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 12, pointerType: 'mouse', clientX: 220, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 12, pointerType: 'mouse', clientX: 232, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 12, pointerType: 'mouse', clientX: 232, clientY: 20, bubbles: true }))
      t2Btn.click()
    })
    assert.deepEqual(activated, ['t2', 't2', 't2'], 'trailing click is suppressed so onActivate runs once')

    // 4. Vertical drag-out beyond abort threshold (|dy| > 48px) does not activate on release.
    await settleContextMenuClose()
    await act(async () => {
      t2Item.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 13, pointerType: 'mouse', clientX: 220, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 13, pointerType: 'mouse', clientX: 232, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 13, pointerType: 'mouse', clientX: 232, clientY: 90, bubbles: true }))
      t2Btn.click()
    })
    assert.equal(activated.length, 3, 'vertical pull-off release must not activate the tab')

    // 5. Dragging across a neighbor midpoint and returning to original slot neither reorders nor activates.
    await settleContextMenuClose()
    await act(async () => {
      t2Item.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 14, pointerType: 'mouse', clientX: 220, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 14, pointerType: 'mouse', clientX: 290, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 14, pointerType: 'mouse', clientX: 225, clientY: 20, bubbles: true }))
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 14, pointerType: 'mouse', clientX: 225, clientY: 20, bubbles: true }))
      t2Btn.click()
    })
    assert.equal(activated.length, 3, 'round-trip drag across a neighbor slot must not activate background tab')
    assert.deepEqual(reordered, [])
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabStrip keyboard standard: close button tabIndex=-1, Delete/Backspace closes closable tab, overflow popover supports vertical arrow nav', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const closed: string[] = []
  const items: TabStripItem[] = [
    { key: 'home', label: 'Home', fixed: true },
    { key: 'a', label: 'Tab A' },
    { key: 'b', label: 'Tab B' },
  ]

  try {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 'a',
          ariaLabel: 'Workspace tabs',
          onActivate: () => {},
          onClose: (k) => closed.push(k),
        }),
      )
    })

    // All close buttons keep tabIndex=-1 so roving ArrowLeft/ArrowRight is never broken
    const closeBtns = Array.from(host.querySelectorAll<HTMLButtonElement>('.helmx-tab-strip-close'))
    assert.equal(closeBtns.length, 2)
    assert.ok(closeBtns.every((b) => b.tabIndex === -1), 'tab close buttons stay tabIndex=-1')

    const tabBtns = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    // Delete on fixed tab is ignored
    await act(async () => {
      tabBtns[0]!.focus()
      tabBtns[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))
    })
    assert.deepEqual(closed, [])

    // Delete / Backspace on closable tab closes it
    await act(async () => {
      tabBtns[1]!.focus()
      tabBtns[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))
      tabBtns[2]!.focus()
      tabBtns[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))
    })
    assert.deepEqual(closed, ['a', 'b'])

    // Overflow [▾ N] popover supports vertical arrow navigation + ArrowRight to close button
    const overflowBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-overflow-btn')!
    await act(async () => {
      overflowBtn.click()
    })
    const popItems = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.helmx-tab-strip-popover-item'))
    assert.equal(popItems.length, 3)
    act(() => {
      popItems[0]!.focus()
    })
    await act(async () => {
      popItems[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === popItems[1], 'ArrowDown moves focus in overflow popover')
    await act(async () => {
      popItems[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === popItems[2])
    await act(async () => {
      popItems[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === popItems[1])
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('TabStrip context menu: background tab hides closeShortcut, computes per-tab actions, supports keyboard (0,0) anchor, restores focus, and respects empty/reorder gates', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const events: string[] = []
  const items: TabStripItem[] = [
    { key: 'fixed', label: 'Fixed', fixed: true },
    { key: 't1', label: 'Active Tab' },
    { key: 't2', label: 'Background Preview', preview: true },
    { key: 't3', label: 'Last Tab' },
  ]

  const stubGeometry = (): void => {
    const listEl = host.querySelector<HTMLDivElement>('.helmx-tab-strip-list')!
    listEl.getBoundingClientRect = () =>
      ({ left: 0, right: 480, top: 0, bottom: 36, width: 480, height: 36, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    const rects: Record<string, [number, number]> = {
      fixed: [0, 80],
      t1: [82, 110],
      t2: [194, 130],
      t3: [326, 110],
    }
    for (const [key, [left, width]] of Object.entries(rects)) {
      const itemEl = host.querySelector<HTMLDivElement>(`.helmx-tab-strip-item[data-tab-key="${key}"]`)!
      const btnEl = itemEl.querySelector<HTMLButtonElement>('button[role="tab"]')!
      const rect = () =>
        ({
          left,
          right: left + width,
          top: 4,
          bottom: 36,
          width,
          height: 32,
          x: left,
          y: 4,
          toJSON: () => ({}),
        }) as DOMRect
      itemEl.getBoundingClientRect = rect
      btnEl.getBoundingClientRect = rect
    }
  }

  const renderStrip = async (overrides: Partial<Parameters<typeof TabStrip>[0]> = {}): Promise<void> => {
    await act(async () => {
      root.render(
        e(TabStrip, {
          items,
          activeKey: 't1',
          variant: 'workspace',
          ariaLabel: 'Workspace tabs',
          closeShortcut: 'Alt+W',
          onActivate: (k: string) => events.push(`activate:${k}`),
          onReorder: (k: string, idx: number) => events.push(`reorder:${k}:${idx}`),
          onPin: (k: string) => events.push(`pin:${k}`),
          onClose: (k: string) => events.push(`close:${k}`),
          onCloseOthers: (k: string) => events.push(`closeOthers:${k}`),
          onCloseToRight: (k: string) => events.push(`closeToRight:${k}`),
          onCloseAll: () => events.push('closeAll'),
          renderMenuItems: (item: TabStripItem, closeMenu: () => void) =>
            e(
              DropdownMenuItem,
              {
                onSelect: () => {
                  closeMenu()
                  events.push(`split:${item.key}`)
                },
              },
              `Split ${item.label}`,
            ),
          ...overrides,
        }),
      )
    })
  }

  try {
    await renderStrip()
    stubGeometry()

    const t1Item = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t1"]')!
    const t2Item = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t2"]')!
    const t2Btn = t2Item.querySelector<HTMLButtonElement>('button[role="tab"]')!

    // 1. Right-clicking inactive background tab `t2` computes menu for `t2`, marks `t2` (not `t1`),
    //    and MUST HIDE `closeShortcut` (Alt+W) so users aren't misled into closing `t1`.
    await act(async () => {
      t2Item.dispatchEvent(
        new MouseEvent('contextmenu', { clientX: 220, clientY: 18, button: 2, bubbles: true, cancelable: true }),
      )
    })
    assert.equal(t2Item.getAttribute('data-context-menu-open'), 'true')
    assert.equal(t1Item.getAttribute('data-context-menu-open'), null)
    const bgMenuItems = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    assert.deepEqual(
      bgMenuItems.map((el) => el.textContent?.trim()),
      ['Split Background Preview', 'Keep Open', 'Close', 'Close Others', 'Close Tabs to the Right', 'Close All'],
    )
    const bgCloseItem = bgMenuItems.find((el) => el.textContent?.trim() === 'Close')!
    assert.ok(
      bgCloseItem.querySelector('.helmx-kbd') === null,
      'background tab Close menu item must hide active-tab closeShortcut (Alt+W)',
    )

    // Clicking "Split Background Preview" targets `t2` and restores focus to `t2`'s button[role="tab"]
    await act(async () => {
      bgMenuItems[0]!.click()
    })
    await settleContextMenuClose()
    assert.deepEqual(events, ['split:t2'])
    assert.equal(t2Item.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === t2Btn, 'focus returns to background tab button[role="tab"]')

    // 2. Right-clicking active tab `t1` DOES display closeShortcut (Alt+W) on Close item
    await act(async () => {
      t1Item.dispatchEvent(
        new MouseEvent('contextmenu', { clientX: 110, clientY: 18, button: 2, bubbles: true, cancelable: true }),
      )
    })
    const activeCloseItem = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (el) => (el.textContent ?? '').includes('Close') && !(el.textContent ?? '').includes('Others') && !(el.textContent ?? '').includes('Right') && !(el.textContent ?? '').includes('All'),
    )!
    assert.equal(activeCloseItem.querySelector('.helmx-kbd')?.textContent, 'Alt+W')
    await act(async () => {
      document.body.querySelector<HTMLElement>('[role="menu"]')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    await settleContextMenuClose()

    // 3. Keyboard Shift+F10 / ContextMenu (`clientX: 0, clientY: 0`) on `t2` anchors at t2's rect bottom-left (194, 36)
    await act(async () => {
      t2Btn.focus()
      t2Btn.dispatchEvent(
        new MouseEvent('contextmenu', { clientX: 0, clientY: 0, button: 0, shiftKey: true, bubbles: true, cancelable: true }),
      )
    })
    const kbAnchor = document.body.querySelector<HTMLElement>('.helmx-context-menu-anchor')!
    assert.ok(kbAnchor !== null)
    assert.equal(kbAnchor.style.getPropertyValue('--helmx-context-x'), '194px')
    assert.equal(kbAnchor.style.getPropertyValue('--helmx-context-y'), '36px')

    // visible=false dismisses open context menu
    await renderStrip({ visible: false })
    assert.ok(document.body.querySelector('[role="menu"]') === null)
    await settleContextMenuClose()
    await renderStrip({ visible: true })
    stubGeometry()

    // 4. While dragging to reorder (`isReordering === true`), right-click is NOT intercepted
    const t2ItemAgain = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t2"]')!
    await act(async () => {
      t2ItemAgain.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, pointerId: 31, pointerType: 'mouse', clientX: 220, clientY: 18, bubbles: true }),
      )
      window.dispatchEvent(
        new PointerEvent('pointermove', { pointerId: 31, pointerType: 'mouse', clientX: 260, clientY: 18, bubbles: true }),
      )
    })
    assert.equal(host.querySelector('.helmx-tab-strip')?.getAttribute('data-reordering'), 'true')
    const dragCtxEv = new MouseEvent('contextmenu', { clientX: 260, clientY: 18, button: 2, bubbles: true, cancelable: true })
    await act(async () => {
      t2ItemAgain.dispatchEvent(dragCtxEv)
    })
    assert.equal(dragCtxEv.defaultPrevented, false, 'must not intercept contextmenu while dragging to reorder')
    assert.ok(document.body.querySelector('[role="menu"]') === null)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 31, pointerType: 'mouse', clientX: 260, clientY: 18, bubbles: true }))
    })

    // 5. Tab with zero renderable menu items does NOT intercept right-click
    await renderStrip({
      items: [{ key: 'only-fixed', label: 'Only Fixed', fixed: true }],
      activeKey: 'only-fixed',
      onPin: undefined,
      onClose: undefined,
      onCloseOthers: undefined,
      onCloseToRight: undefined,
      onCloseAll: undefined,
      renderMenuItems: undefined,
    })
    const soleFixed = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="only-fixed"]')!
    const emptyCtxEv = new MouseEvent('contextmenu', { clientX: 40, clientY: 18, button: 2, bubbles: true, cancelable: true })
    await act(async () => {
      soleFixed.dispatchEvent(emptyCtxEv)
    })
    assert.equal(emptyCtxEv.defaultPrevented, false, 'tab with zero menu items must not intercept contextmenu')
    assert.ok(document.body.querySelector('[role="menu"]') === null)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
