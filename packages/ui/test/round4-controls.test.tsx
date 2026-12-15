/**
 * @helmx/ui standard primitives unit + DOM interaction tests:
 * MasterDetail, ScreenSection (static + uncontrolled/controlled collapsible),
 * BatchBar, PopoverHeader/PopoverItem, and useListKeyboardNav.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { actClick, actKey, actRender, actType, mockViewport, mustQuery, resetHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { BatchBar, CompletionPopoverShell, MasterDetail, Popover, PopoverHeader, PopoverItem, ScreenSection, UiLocaleProvider, scrollListItemIntoView, useListKeyboardNav } from '../src/index.js'

const e = React.createElement
afterEach(() => resetHappyDom())

const assertMatchesAll = (html: string, res: readonly RegExp[]) => { for (const re of res) assert.match(html, re) }

test('MasterDetail renders landmarks, mobilePane state, and numeric/string masterWidth CSS variable', () => {
  const html = renderToString(e(MasterDetail, {
    className: 'chg-split-stage', masterWidth: 320, masterLabel: 'Files', detailLabel: 'Inspector',
    mobilePane: 'detail', masterClassName: 'master-extra', detailClassName: 'detail-extra',
    master: e('div', null, 'left list'), detail: e('div', null, 'right diff'),
  }))
  assertMatchesAll(html, [
    /class="helmx-master-detail chg-split-stage"/, /data-mobile-pane="detail"/, /--helmx-master-width:\s*320px/,
    /<aside class="helmx-master-detail-master master-extra" aria-label="Files"><div>left list<\/div><\/aside>/,
    /<main class="helmx-master-detail-detail detail-extra" aria-label="Inspector"><div>right diff<\/div><\/main>/,
  ])
  const strHtml = renderToString(e(MasterDetail, { masterWidth: '24rem', master: 'm', detail: 'd' }))
  assertMatchesAll(strHtml, [/data-mobile-pane="master"/, /--helmx-master-width:24rem/])
})

test('ScreenSection supports static rule/leading/count and uncontrolled/controlled collapsible', async () => {
  const staticHtml = renderToString(e(ScreenSection, {
    title: 'Nodes', leading: e('span', { className: 'dot' }), count: 4, rule: true, 'data-group-key': 'nodes',
  } as React.ComponentProps<typeof ScreenSection> & { 'data-group-key': string }, e('p', null, 'Static body')))
  assertMatchesAll(staticHtml, [
    /data-group-key="nodes"/, /class="screen-section-title"/, /class="screen-section-count tabular-nums">4</,
    /class="screen-section-rule" aria-hidden="true"/,
  ])

  await withMountedRoot(
    e(ScreenSection, { title: 'Quiet', count: 2, rule: true, collapsible: true, defaultOpen: true, headingId: 'sec-quiet' },
      e('div', { className: 'section-body' }, 'Visible body')),
    async ({ host, rerender }) => {
      const section = mustQuery<HTMLElement>(host, 'section.screen-section')
      const toggle = mustQuery<HTMLButtonElement>(host, 'button.screen-section-toggle')
      assert.equal(section.getAttribute('aria-labelledby'), 'sec-quiet')
      assert.equal(section.getAttribute('data-open'), 'true')
      assert.equal(toggle.id, 'sec-quiet')
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      assert.ok(host.querySelector('.section-body') !== null)

      await actClick(toggle)
      assert.equal(section.getAttribute('data-open'), 'false')
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      assert.ok(host.querySelector('.section-body') === null)

      const seenNext: boolean[] = []
      const controlled = (open: boolean) =>
        e(ScreenSection, { title: 'Controlled', collapsible: true, open, onOpenChange: (n) => seenNext.push(n) },
          e('div', { className: 'controlled-body' }, 'Body'))
      await rerender(controlled(false))
      const cToggle = mustQuery<HTMLButtonElement>(host, 'button.screen-section-toggle')
      assert.equal(cToggle.getAttribute('aria-expanded'), 'false')
      assert.ok(host.querySelector('.controlled-body') === null)
      await actClick(cToggle)
      assert.deepEqual(seenNext, [true])
      assert.ok(host.querySelector('.controlled-body') === null)
      await rerender(controlled(true))
      assert.ok(host.querySelector('.controlled-body') !== null)
    })
})

test('BatchBar renders count attribute, localized close label, exitDisabled, and actions/children', async () => {
  let exitCalls = 0
  await withMountedRoot(
    e(UiLocaleProvider, { locale: 'zh-CN' }, e(BatchBar, {
      selectedCount: 3, selectedLabel: '已选 3 项', exitDisabled: true, onExit: () => (exitCalls += 1),
      actions: e('button', { type: 'button', className: 'bulk-delete' }, '删除'),
    })),
    async ({ host, rerender }) => {
      assert.equal(host.querySelector('.batch-bar')?.getAttribute('data-selected-count'), '3')
      assert.equal(host.querySelector('.batch-bar-count')?.textContent, '已选 3 项')
      const exitBtn = mustQuery<HTMLButtonElement>(host, '.batch-bar-header button')
      assert.equal(exitBtn.textContent, '关闭')
      assert.equal(exitBtn.disabled, true)
      await actClick(exitBtn)
      assert.equal(exitCalls, 0)

      await rerender(e(BatchBar, { selectedCount: 2, selectedLabel: '2 selected', exitLabel: 'Done', onExit: () => (exitCalls += 1) },
        e('span', { className: 'fallback-action' }, 'Archive')))
      const enabledExit = mustQuery<HTMLButtonElement>(host, '.batch-bar-header button')
      assert.equal(enabledExit.textContent, 'Done')
      await actClick(enabledExit)
      assert.equal(exitCalls, 1)
      assert.equal(host.querySelector('.batch-bar-actions .fallback-action')?.textContent, 'Archive')
    })
})

test('PopoverHeader and PopoverItem render structured slots, badge, divider, and Popover namespace', () => {
  assert.ok(Popover.Header === PopoverHeader && Popover.Item === PopoverItem)
  const html = renderToString(e('div', null,
    e(PopoverHeader, { title: 'Switch profile', subtitle: 'Choose default agent', trailing: e('span', { className: 'hint' }, 'Esc'), divider: true }),
    e(PopoverItem, { active: true, selected: true, danger: true, icon: 'bot', badge: e('span', { className: 'tag' }, 'plugin'), meta: 'claude-sonnet-4', trailing: e('span', { className: 'check' }, 'OK') }, 'Architect'),
  ))
  assertMatchesAll(html, [
    /class="popover-header popover-header-divider"/, /class="popover-header-main"/, /class="popover-header-title">Switch profile</,
    /class="popover-header-subtitle">Choose default agent</, /class="popover-header-trailing"><span class="hint">Esc</,
    /class="popover-item popover-item-active popover-item-danger"/, /data-active="true"/, /data-selected="true"/,
    /class="popover-item-icon"/, /class="popover-item-body"><span class="popover-item-leading">Architect<span class="popover-item-badge"><span class="tag">plugin<\/span><\/span><\/span><span class="popover-item-meta">claude-sonnet-4</,
    /class="popover-item-trailing"><span class="check">OK</,
  ])
})

test('CompletionPopoverShell interactive search mode handles subtle SearchBox, desktop/touch focus, two-stage Esc, and trigger toggle', async () => {
  let restoreViewport = mockViewport({ coarse: false })

  function SearchableHarness() {
    const anchorRef = React.useRef<HTMLDivElement | null>(null)
    const triggerRef = React.useRef<HTMLButtonElement | null>(null)
    const [open, setOpen] = React.useState(false)
    const [query, setQuery] = React.useState('')
    return e('div', { ref: anchorRef, className: 'anchor-box' },
      e('button', {
        ref: triggerRef,
        type: 'button',
        className: 'shell-trigger',
        'data-state': open ? 'open' : 'closed',
        onClick: () => setOpen((prev) => !prev),
      }, 'History'),
      e(CompletionPopoverShell, {
        open,
        anchor: anchorRef.current,
        triggerRef,
        side: 'top',
        align: 'start',
        preserveFocus: false,
        ariaLabel: 'History',
        header: e(PopoverHeader, null, 'History'),
        search: { value: query, onChange: setQuery, placeholder: 'Filter...' },
        onClose: () => { setQuery(''); setOpen(false) },
        children: e('div', { className: 'helmx-completion-list', role: 'listbox' },
          e(PopoverItem, { role: 'option', active: true }, 'Entry A')),
      }),
    )
  }

  try {
    await withMountedRoot(e(SearchableHarness), async ({ host }) => {
      const trigger = mustQuery<HTMLButtonElement>(host, '.shell-trigger')
      await actClick(trigger)
      const popover = mustQuery<HTMLElement>(document.body, '.helmx-completion-popover')
      const searchWrap = mustQuery<HTMLElement>(popover, '.helmx-completion-search .search-box')
      const searchInput = mustQuery<HTMLInputElement>(searchWrap, 'input')
      assert.ok(searchWrap.classList.contains('search-box-subtle') && searchWrap.classList.contains('search-box-sm'))
      assert.ok(document.activeElement === searchInput)

      // First Esc clears non-empty query without closing; second Esc closes and restores focus to trigger
      await actType(searchInput, 'abc')
      assert.equal(String(searchInput.value), 'abc')
      await actKey(searchInput, 'Escape')
      assert.ok(document.body.querySelector('.helmx-completion-popover') !== null)
      assert.equal(String(searchInput.value), '')
      await actKey(searchInput, 'Escape')
      await waitForCondition(() => document.body.querySelector('.helmx-completion-popover') === null && document.activeElement === trigger)

      // Clicking trigger while open cleanly toggles closed (triggerRef excluded from onInteractOutside)
      await actClick(trigger)
      assert.ok(document.body.querySelector('.helmx-completion-popover') !== null)
      await actClick(trigger)
      await waitForCondition(() => document.body.querySelector('.helmx-completion-popover') === null)

      // Coarse touch focuses popover shell instead of search input
      restoreViewport()
      restoreViewport = mockViewport({ coarse: true })
      await actClick(trigger)
      const touchPopover = mustQuery<HTMLElement>(document.body, '.helmx-completion-popover')
      const touchInput = mustQuery<HTMLInputElement>(touchPopover, 'input')
      assert.ok(document.activeElement === touchPopover && document.activeElement !== touchInput)
    })
  } finally {
    restoreViewport()
  }
})

test('useListKeyboardNav: wrapping, clamping, Home/End, Enter, IME, shrinking, disabled, scroll', async () => {
  const scrollCalls: Array<ScrollIntoViewOptions | boolean | undefined> = []
  const origScroll = window.HTMLElement.prototype.scrollIntoView
  window.HTMLElement.prototype.scrollIntoView = function (arg?: ScrollIntoViewOptions | boolean) { scrollCalls.push(arg) }
  try {
    const selected: number[] = []
    let latestNav!: ReturnType<typeof useListKeyboardNav>
    function Harness({ count, loop = true, enabled = true, initialIndex = -1 }: { count: number; loop?: boolean; enabled?: boolean; initialIndex?: number }) {
      const nav = useListKeyboardNav({ count, loop, enabled, initialIndex, onSelect: (i) => selected.push(i) })
      latestNav = nav
      return e('div', { 'data-active-index': String(nav.activeIndex) },
        e('input', { className: 'nav-input', onKeyDown: (ev: React.KeyboardEvent<HTMLInputElement>) => nav.onKeyDown(ev) }),
        Array.from({ length: count }, (_, i) =>
          e('button', { key: i, ref: nav.getItemRef(i), type: 'button', className: `nav-item${i === nav.activeIndex ? ' is-active' : ''}` }, `Item ${i}`)))
    }
    await withMountedRoot(e(Harness, { count: 3, loop: true }), async ({ host, rerender }) => {
      const input = mustQuery<HTMLInputElement>(host, '.nav-input')
      assert.equal(latestNav.activeIndex, -1)
      await actRender(() => latestNav.onKeyDown({ key: 'ArrowDown', keyCode: 229, isComposing: true, preventDefault: () => { throw new Error('IME must not preventDefault') } }))
      assert.equal(latestNav.activeIndex, -1)

      await actKey(input, 'ArrowDown')
      assert.equal(latestNav.activeIndex, 0)
      assert.ok(scrollCalls.length >= 1)
      assert.deepEqual(scrollCalls.at(-1), { block: 'nearest' })

      for (const [k, exp] of [['End', 2], ['ArrowDown', 0], ['ArrowUp', 2], ['Home', 0]] as const) {
        await actKey(input, k)
        assert.equal(latestNav.activeIndex, exp)
      }
      await actKey(input, 'Enter')
      assert.deepEqual(selected, [0])

      await actRender(() => latestNav.setActiveIndex(2))
      assert.equal(latestNav.activeIndex, 2)
      await rerender(e(Harness, { count: 2, loop: false }))
      assert.equal(latestNav.activeIndex, 1)
      for (const [k, exp] of [['ArrowDown', 1], ['ArrowUp', 0], ['ArrowUp', 0]] as const) {
        await actKey(input, k)
        assert.equal(latestNav.activeIndex, exp)
      }
      await rerender(e(Harness, { count: 2, enabled: false, initialIndex: -1 }))
      assert.equal(latestNav.activeIndex, -1)
      await actKey(input, 'ArrowDown')
      assert.equal(latestNav.activeIndex, -1)
      await rerender(e(Harness, { count: 0, enabled: true }))
      assert.equal(latestNav.activeIndex, -1)

      const changes: number[] = []
      function Controlled({ activeIndex }: { activeIndex: number }) {
        latestNav = useListKeyboardNav({ count: 3, activeIndex, onActiveIndexChange: (n) => changes.push(n) })
        return e('div', null, String(latestNav.activeIndex))
      }
      await rerender(e(Controlled, { activeIndex: 1 }))
      await actRender(() => latestNav.onKeyDown({ key: 'ArrowDown', preventDefault: () => {} }))
      assert.deepEqual(changes, [2])
    })
  } finally { window.HTMLElement.prototype.scrollIntoView = origScroll }
})

test('useListKeyboardNav hover guard & scrollListItemIntoView: blocks scroll-synthesized hover, unlocks on real mousemove, scrolls only vertical container', async () => {
  const scrollIntoViewCalls: HTMLElement[] = []
  const origScroll = window.HTMLElement.prototype.scrollIntoView
  window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrollIntoViewCalls.push(this) }
  try {
    let latestNav!: ReturnType<typeof useListKeyboardNav>
    function HoverHarness() {
      const nav = useListKeyboardNav({ count: 4, initialIndex: 0, loop: true })
      latestNav = nav
      return e('div', null,
        e('input', { className: 'nav-input', onKeyDown: (ev: React.KeyboardEvent<HTMLInputElement>) => nav.onKeyDown(ev) }),
        e('div', { className: 'nav-list', style: { overflowY: 'auto', paddingTop: '4px', paddingBottom: '4px' } },
          Array.from({ length: 4 }, (_, i) =>
            e('button', {
              key: i, ref: nav.getItemRef(i), type: 'button', className: `nav-opt-${i}`,
              onMouseEnter: (ev: React.MouseEvent<HTMLButtonElement>) => nav.hoverIndex(i, ev),
            }, `Opt ${i}`))))
    }
    await withMountedRoot(e(HoverHarness), async ({ host }) => {
      const input = mustQuery<HTMLInputElement>(host, '.nav-input')
      const list = mustQuery<HTMLDivElement>(host, '.nav-list')
      const opts = [0, 1, 2, 3].map((i) => mustQuery<HTMLButtonElement>(host, `.nav-opt-${i}`))

      let listScrollTop = 0
      let listScrollLeft = 12
      Object.defineProperties(list, {
        clientHeight: { configurable: true, get: () => 80 },
        scrollHeight: { configurable: true, get: () => 240 },
        clientTop: { configurable: true, get: () => 0 },
        scrollTop: { configurable: true, get: () => listScrollTop, set: (v: number) => { listScrollTop = v } },
        scrollLeft: { configurable: true, get: () => listScrollLeft, set: (v: number) => { listScrollLeft = v } },
      })
      list.getBoundingClientRect = () => ({ top: 100, bottom: 180, left: 0, right: 200, width: 200, height: 80, x: 0, y: 100, toJSON: () => ({}) } as DOMRect)
      opts.forEach((el, i) => {
        el.getBoundingClientRect = () => {
          const top = 104 + i * 40 - listScrollTop
          return { top, bottom: top + 40, left: 0, right: 200, width: 200, height: 40, x: 0, y: top, toJSON: () => ({}) } as DOMRect
        }
      })

      // 1. Direct hover works before keyboard nav and does not scroll the container.
      await actRender(() => latestNav.hoverIndex(1, { clientX: 50, clientY: 130 }))
      assert.equal(latestNav.activeIndex, 1)
      assert.equal(listScrollTop, 0)

      // 2. Keyboard navigation scrolls strictly the list container's scrollTop (never scrollLeft or scrollIntoView).
      scrollIntoViewCalls.length = 0
      await actKey(input, 'ArrowDown')
      assert.equal(latestNav.activeIndex, 2)
      assert.ok(listScrollTop > 0)
      assert.equal(listScrollLeft, 12)
      assert.equal(scrollIntoViewCalls.length, 0)

      // 3. Synthetic hover at the stationary cursor is blocked while locked.
      await actRender(() => latestNav.hoverIndex(0, { clientX: 50, clientY: 130 }))
      assert.equal(latestNav.activeIndex, 2)

      // 4. Zero-displacement mousemove keeps hover locked; real pointer displacement unlocks & syncs target row without scrolling.
      const scrollBeforeMove = listScrollTop
      await actRender(() => { window.dispatchEvent(new MouseEvent('mousemove', { clientX: 50, clientY: 130, bubbles: true })) })
      await actRender(() => latestNav.hoverIndex(0, { clientX: 50, clientY: 130 }))
      assert.equal(latestNav.activeIndex, 2)

      await actRender(() => { opts[1]!.dispatchEvent(new MouseEvent('mousemove', { clientX: 52, clientY: 130, bubbles: true })) })
      assert.equal(latestNav.activeIndex, 1)
      assert.equal(listScrollTop, scrollBeforeMove)

      // 5. Sub-pixel deadband (<= 1px) does not mutate scrollTop.
      listScrollTop = 10
      opts[0]!.getBoundingClientRect = () => ({ top: 103.4, bottom: 143.4, left: 0, right: 200, width: 200, height: 40, x: 0, y: 103.4, toJSON: () => ({}) } as DOMRect)
      scrollListItemIntoView(opts[0]!, list)
      assert.equal(listScrollTop, 10)
    })
  } finally { window.HTMLElement.prototype.scrollIntoView = origScroll }
})
