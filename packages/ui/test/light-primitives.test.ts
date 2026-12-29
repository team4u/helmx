import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test, vi } from 'vitest'
import {
  Button, Checkbox, ConfirmDialog, ModalDialog, Dialog, DialogClose, DialogContent, DialogTitle, DockTray, DockTrayRow,
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
  EmptyState, Field, IconButton, Input, List, ListRow, LoadingState, MonoId, MultiSelect, Popover, PopoverContent,
  PopoverTrigger, Screen, ScreenHostContext, ScreenToolbar, SearchBox, SelectCard, Switch, Tabs, TabsList, TabsTrigger,
  Tooltip, TooltipContent, TooltipProvider, TooltipRoot, TooltipTrigger, UiScope, getOpenOverlayCount,
  subscribeOverlayStack, useHasOpenOverlay, useScreenSidebarHosted,
} from '../src/index.js'
import { canHoverPointer, extractKeyedTrayChildren, reconcileFrozenTrayChildren } from '../src/primitives/dock-tray-freeze.js'
import {
  actClick, actEvent, actKey, actMouse, actPointer, actRender, actType, assertExcludesAll, assertIncludesAll,
  flushMacrotask, mockMatchMedia, mountDomRoot, resetHappyDom, waitForCondition, withMountedRoot,
} from './helpers/dom-harness.js'

const e = React.createElement
const noop = () => {}
afterEach(() => resetHappyDom())

test('SearchBox SSR: default, toolbar, custom classes, clearable=false, style, and ScreenToolbar', () => {
  for (const [node, inc, exc] of [
    [e(SearchBox, { value: '', onChange: noop, placeholder: 'Search models', ariaLabel: 'Search models' }), ['class="search-box"', 'type="text"', 'placeholder="Search models"', 'aria-label="Search models"'], ['<button']],
    [e(SearchBox, { variant: 'toolbar', value: 'magpie', onChange: noop, clearLabel: 'Clear search' }), ['class="search-box search-box-toolbar"', 'class="btn btn-ghost btn-sm search-box-clear"', 'aria-label="Clear search"', 'value="magpie"'], []],
    [e(SearchBox, { variant: 'toolbar', className: 'search-box extra-filter-box', value: '', onChange: noop }), ['class="search-box search-box-toolbar extra-filter-box"'], []],
    [e(SearchBox, { value: 'magpie', onChange: noop, className: 'sidebar-search', inputClassName: 'sidebar-search-input', clearButtonClassName: 'btn btn-ghost btn-icon-xs sidebar-search-clear' }), ['class="search-box sidebar-search"', 'sidebar-search-input', 'sidebar-search-clear'], []],
    [e(SearchBox, { variant: 'toolbar', size: 'sm', value: '', onChange: noop, placeholder: 'Filter...' }), ['class="search-box search-box-toolbar search-box-sm"', 'width="13"'], []],
    [e(SearchBox, { value: 'x', onChange: noop, onCleared: noop }), ['<button'], []],
    [e(SearchBox, { value: 'hello', onChange: noop, clearOnEscape: true, className: 'search-box overview-search-box' }), ['class="search-box overview-search-box"'], []],
    [e(ScreenToolbar, { label: 'Library toolbar' }, e(SearchBox, { value: 'hello', onChange: noop })), ['screen-toolbar', 'search-box'], []],
  ] as const) {
    const html = renderToString(node)
    assertIncludesAll(html, inc)
    assertExcludesAll(html, exc)
  }
  const nonClear = renderToString(e(SearchBox, { value: 'query', onChange: noop, clearable: false, style: { flex: '1 1 0%' } }))
  assertExcludesAll(nonClear, ['<button'])
  assert.match(nonClear, /style="[^"]*flex[^"]*"/)
})

test('SearchBox DOM: typing, clear button, Escape clear-then-blur across modes, and inputRef', async () => {
  const emitted: string[] = []
  let value = 'seed'
  await withMountedRoot(e(SearchBox, { value, onChange: (n) => { emitted.push(n); value = n } }), async ({ host }) => {
    await actType(host.querySelector<HTMLInputElement>('input[type="text"]')!, 'abc')
    assert.ok(emitted.includes('abc'))
    await actClick(host.querySelector('button[aria-label]'))
    assert.equal(emitted.at(-1), '')
  })

  emitted.length = 0
  let clearedCalls = 0, windowEscapes = 0
  const forwardedRef: { current: HTMLInputElement | null } = { current: null }
  const callbackRef: { current: HTMLInputElement | null } = { current: null }
  const onWindowKeyDown = (ev: KeyboardEvent) => { if (ev.key === 'Escape') windowEscapes += 1 }
  window.addEventListener('keydown', onWindowKeyDown)

  function ControlledToolbar({ initial, blockInCaller = false }: { initial: string; blockInCaller?: boolean }) {
    const [val, setVal] = React.useState(initial)
    return e(SearchBox, {
      variant: 'toolbar', value: val, ariaLabel: 'Controlled toolbar search', inputRef: forwardedRef,
      onChange: (n) => { emitted.push(n); setVal(n) }, onCleared: () => { clearedCalls += 1 },
      ...(blockInCaller ? { onKeyDown: (ev) => { if (ev.key === 'Escape') ev.preventDefault() } } : {}),
    })
  }

  try {
    await withMountedRoot(e(ControlledToolbar, { initial: 'hello' }), async ({ host, rerender }) => {
      const input = host.querySelector<HTMLInputElement>('input[aria-label="Controlled toolbar search"]')!
      assert.ok(forwardedRef.current === input)
      await actRender(() => input.focus())
      assert.ok(document.activeElement === input)

      await actKey(input, 'Escape', { isComposing: true })
      assert.deepEqual([input.value, windowEscapes], ['hello', 1])
      windowEscapes = 0

      const esc1 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await actEvent(input, esc1)
      assert.deepEqual([esc1.defaultPrevented, input.value, clearedCalls, emitted], [true, '', 1, ['']])
      assert.ok(document.activeElement === input)

      const esc2 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await actEvent(input, esc2)
      assert.ok(esc2.defaultPrevented && document.activeElement !== input && windowEscapes === 0)

      emitted.length = 0; clearedCalls = 0
      await rerender(e(ControlledToolbar, { key: 'caller-handled', initial: 'keep', blockInCaller: true }))
      const callerInput = host.querySelector<HTMLInputElement>('input[aria-label="Controlled toolbar search"]')!
      await actRender(() => callerInput.focus())
      await actKey(callerInput, 'Escape')
      assert.deepEqual([callerInput.value, clearedCalls], ['keep', 0])

      let defaultCleared = false
      await rerender(e(SearchBox, { value: 'compact', ariaLabel: 'Compact default search', inputRef: (n) => { callbackRef.current = n }, onChange: () => { defaultCleared = true } }))
      const compactInput = host.querySelector<HTMLInputElement>('input[aria-label="Compact default search"]')!
      assert.ok(callbackRef.current === compactInput)
      await actRender(() => compactInput.focus())
      const compactEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await actEvent(compactInput, compactEsc)
      assert.ok(!defaultCleared && !compactEsc.defaultPrevented && document.activeElement === compactInput)

      let optInVal = 'alpha', screenVal = 'flow'
      await rerender(e('div', null,
        e(SearchBox, { className: 'search-box overview-search-box', value: optInVal, onChange: (n) => (optInVal = n), ariaLabel: 'Opt-in clear search', clearOnEscape: true }),
        e(ScreenToolbar, { label: 'Workflow search' }, e(SearchBox, { value: screenVal, onChange: (n) => (screenVal = n), ariaLabel: 'Screen toolbar search' }))))
      for (const label of ['Opt-in clear search', 'Screen toolbar search']) {
        const el = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
        await actRender(() => el.focus())
        await actKey(el, 'Escape')
      }
      assert.deepEqual([optInVal, screenVal], ['', ''])
    })
  } finally { window.removeEventListener('keydown', onWindowKeyDown) }
})

test('EmptyState, Tabs pills, LoadingState, and DropdownMenu SSR contracts', () => {
  for (const [node, inc, exc] of [
    [e(EmptyState, { title: 'No workflows yet', hint: 'Save one from a conversation to see it here', compact: true }, 'extra body'), ['empty-state empty-state-compact', 'empty-state-title', 'empty-state-hint', 'No workflows yet', 'extra body'], []],
    [e(EmptyState, null, 'nothing selected'), ['class="empty-state"', 'nothing selected'], ['empty-state-icon']],
    [e(EmptyState, { prominent: true, icon: 'search', iconSize: 22, title: 'No matching models', hint: 'Try adjusting your query', hintSubtle: true, action: e(Button, { size: 'sm', onClick: noop }, 'Reset filters') }), ['class="empty-state empty-state-prominent"', 'class="empty-state-icon"', '<svg', 'width="22"', 'class="empty-state-hint text-subtle"', 'class="empty-state-action"', 'Reset filters'], ['>search<']],
    [e(EmptyState, { prominent: true, icon: 'layers', title: 'No tiers' }), ['width="28"'], ['empty-state-action']],
    [e(Tabs, { value: 'enabled', variant: 'pills' }, e(TabsList, { 'aria-label': 'Filter by status' }, e(TabsTrigger, { value: 'all' }, 'All'), e(TabsTrigger, { value: 'enabled' }, 'Enabled'))), ['helmx-tabs helmx-tabs-pills', 'class="tabs-pills"', 'role="tablist"', 'aria-label="Filter by status"', 'class="tabs-pill"', 'class="tabs-pill is-active"', 'data-state="active"', 'aria-selected="true"', 'data-state="inactive"', 'aria-selected="false"'], []],
    [e(LoadingState, {}), ['class="loading-state"', 'role="status"', 'spin-slow', 'Loading'], []],
    [e(LoadingState, { label: 'Fetching quotas…', iconSize: 14, className: 'my-load' }), ['class="loading-state my-load"', 'Fetching quotas…'], []],
    [e(UiScope, { scopeId: 'builtin:menu-demo' }, e(DropdownMenu, { open: true }, e(DropdownMenuTrigger, { asChild: true }, e('button', { type: 'button' }, 'More')), e(DropdownMenuContent, { portalled: true, inline: true }, e(DropdownMenuLabel, null, 'Actions'), e(DropdownMenuItem, null, 'Inspect'), e(DropdownMenuSeparator, null), e(DropdownMenuItem, { danger: true }, 'Delete')))), ['helmx-dropdown-content', 'data-plugin-id="builtin:menu-demo"', 'helmx-dropdown-label', 'helmx-dropdown-item-danger', 'helmx-dropdown-separator'], []],
  ] as const) {
    const html = renderToString(node)
    assertIncludesAll(html, inc)
    assertExcludesAll(html, exc)
  }
})

test('DockTray SSR, DOM collapse, freeze helpers, and hover/focus order freeze and touch resize', async () => {
  const html = renderToString(e(DockTray, {
    classPrefix: 'workflow-active-tray', regionLabel: 'Active workflows', expanded: true, onToggle: noop,
    toggleLabel: 'Toggle workflows', status: 'running', statusLabel: 'Running', count: '2 running',
    barAction: e('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, 'Open'),
  }, e(DockTrayRow, {
    classPrefix: 'workflow-active-tray', status: 'running', statusLabel: 'Running', title: 'deploy', idText: '#12',
    live: e('span', { className: 'dock-tray-row-live' }, 'running tests'), elapsed: '12s', onOpen: noop, openAriaLabel: 'Open deploy',
  })))
  assertIncludesAll(html, ['dock-tray workflow-active-tray', 'dock-tray-row workflow-active-tray-row', 'deploy', '#12'])
  assert.ok(html.indexOf('running tests') < html.indexOf('12s'))
  assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u)

  let clicked = 0
  function ToggleHarness() {
    const [expanded, setExpanded] = React.useState(true)
    return e(DockTray, { regionLabel: 'Active tasks', expanded, onToggle: () => setExpanded((v) => !v), toggleLabel: 'Toggle tasks', status: 'running', statusLabel: 'Running', count: '1 active' },
      e(DockTrayRow, { status: 'waiting', statusLabel: 'Waiting', title: 'review', live: e('span', { className: 'dock-tray-row-live' }, 'checking diff'), elapsed: e('span', { className: 'dock-tray-elapsed custom-elapsed' }, '45s'), onOpen: () => { clicked += 1 }, openAriaLabel: 'Open review' }))
  }
  await withMountedRoot(e(ToggleHarness), async ({ host }) => {
    const toggleBtn = host.querySelector<HTMLButtonElement>('button.dock-tray-bar-toggle')!
    const rowBtn = host.querySelector<HTMLButtonElement>('button.dock-tray-row-main')!
    const idxOf = (el: Element, cls: string) => [...el.children].findIndex((x) => x.classList.contains(cls))
    assert.ok(toggleBtn.getAttribute('aria-expanded') === 'true' && idxOf(toggleBtn, 'dock-tray-count') >= 0 && idxOf(toggleBtn, 'helmx-status-light') > idxOf(toggleBtn, 'dock-tray-count') && idxOf(toggleBtn, 'dock-tray-chevron') > idxOf(toggleBtn, 'helmx-status-light'))
    assert.ok(idxOf(rowBtn, 'dock-tray-row-live') >= 0 && idxOf(rowBtn, 'custom-elapsed') > idxOf(rowBtn, 'dock-tray-row-live') && idxOf(rowBtn, 'dock-tray-row-status') > idxOf(rowBtn, 'custom-elapsed'))
    await actClick(rowBtn)
    assert.equal(clicked, 1)
    await actClick(toggleBtn)
    assert.ok(toggleBtn.getAttribute('aria-expanded') === 'false' && host.querySelector('.dock-tray-list') === null)
  })

  const initial = extractKeyedTrayChildren([e(DockTrayRow, { key: 'a', status: 'running', statusLabel: 'Running', title: 'alpha' }), e(DockTrayRow, { key: 'b', status: 'running', statusLabel: 'Running', title: 'beta' })])
  assert.deepEqual(initial.map((x) => x.key), ['k:a', 'k:b'])
  const reconciled = reconcileFrozenTrayChildren(initial, extractKeyedTrayChildren([e(DockTrayRow, { key: 'b', status: 'waiting', statusLabel: 'Waiting', title: 'beta' }), e(DockTrayRow, { key: 'c', status: 'running', statusLabel: 'Running', title: 'gamma' })]))
  assert.deepEqual(reconciled.map((x) => x.key), ['k:b', 'k:c'])
  assert.deepEqual([(reconciled[0]!.element.props as { status: string }).status, (reconciled[1]!.element.props as { title: string }).title], ['waiting', 'gamma'])
  assert.deepEqual([canHoverPointer('touch'), canHoverPointer('mouse')], [false, true])
  const restoreMedia = mockMatchMedia((q) => q === '(hover: none)').restore
  try { assert.equal(canHoverPointer('mouse'), false) } finally { restoreMedia() }

  const outsideBtn = document.createElement('button')
  document.body.appendChild(outsideBtn)
  type RowSpec = { key: string; title: string; status: string }
  let pushRows!: (rows: RowSpec[]) => void
  function FreezeHarness() {
    const [rows, setRows] = React.useState<RowSpec[]>([{ key: 'a', title: 'worker-a', status: 'running' }, { key: 'b', title: 'worker-b', status: 'running' }])
    pushRows = setRows
    const [expanded, setExpanded] = React.useState(true)
    return e(DockTray, { regionLabel: 'Frozen dock test', expanded, onToggle: () => setExpanded((v) => !v), toggleLabel: 'Toggle', status: 'running', statusLabel: 'Running', unfreezeDelayMs: 50 },
      rows.map((r) => e(DockTrayRow, { key: r.key, status: r.status, statusLabel: r.status, title: r.title, onOpen: noop, openAriaLabel: `Open ${r.title}` })))
  }
  try {
    await withMountedRoot(e(FreezeHarness), async ({ host }) => {
      const region = host.querySelector<HTMLElement>('.dock-tray')!
      const titles = () => [...host.querySelectorAll('.dock-tray-row-title')].map((el) => el.textContent ?? '')
      assert.deepEqual(titles(), ['worker-a', 'worker-b'])

      await actPointer(region, 'pointerover', { pointerType: 'touch' })
      assert.equal(region.getAttribute('data-frozen'), null)
      await actPointer(region, 'pointerover', { pointerType: 'mouse' })
      assert.equal(region.getAttribute('data-frozen'), 'true')

      const first = host.querySelector<HTMLButtonElement>('button.dock-tray-row-main')!
      const toggle = host.querySelector<HTMLButtonElement>('.dock-tray-bar-toggle')!
      await actRender(() => first.focus())
      await actRender(() => pushRows([{ key: 'c', title: 'worker-c', status: 'running' }, { key: 'b', title: 'worker-b (done soon)', status: 'waiting' }]))
      assert.deepEqual(titles(), ['worker-b (done soon)', 'worker-c'])
      assert.ok(document.activeElement === toggle)

      await actPointer(region, 'pointerout', { pointerType: 'mouse' })
      await flushMacrotask(70)
      assert.equal(region.getAttribute('data-frozen'), 'true')

      await actRender(() => host.querySelector<HTMLButtonElement>('button.dock-tray-row-main')!.focus())
      await flushMacrotask(70)
      assert.equal(region.getAttribute('data-frozen'), 'true')

      await actRender(() => outsideBtn.focus())
      assert.equal(region.getAttribute('data-frozen'), 'true')
      await actPointer(region, 'pointerover', { pointerType: 'mouse' })
      await flushMacrotask(70)
      assert.equal(region.getAttribute('data-frozen'), 'true')

      await actPointer(region, 'pointerout', { pointerType: 'mouse' })
      assert.equal(region.getAttribute('data-frozen'), 'true')
      await waitForCondition(() => region.getAttribute('data-frozen') === null, 2_000, 15)
      assert.deepEqual(titles(), ['worker-c', 'worker-b (done soon)'])

      await actClick(toggle)
      const rows = ['a', 'b', 'c'].map((key) => ({ key, title: `worker-${key}`, status: 'running' }))
      await actRender(() => pushRows(rows))
      await actPointer(toggle, 'pointerdown', { pointerType: 'touch' })
      await actRender(() => toggle.focus())
      await actPointer(toggle, 'pointerup', { pointerType: 'touch' })
      await actClick(toggle)
      assert.ok(document.activeElement === toggle)
      assert.deepEqual(titles(), ['worker-a', 'worker-b', 'worker-c'])
      const list = host.querySelector<HTMLDivElement>('.dock-tray-list')!
      Object.defineProperty(list, 'offsetHeight', { get: () => list.childElementCount * 32 })
      await actRender(() => pushRows([...rows].reverse()))
      assert.deepEqual(titles(), ['worker-a', 'worker-b', 'worker-c'])
      await actRender(() => pushRows(rows.slice(0, 1)))
      assert.ok(document.activeElement === toggle)
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      assert.deepEqual(titles(), ['worker-a'])
      assert.equal(list.style.minHeight, '')
    })
  } finally { outsideBtn.remove() }
})

test('ConfirmDialog SSR & DOM: alertdialog semantics, variants, and handlers', async () => {
  const danger = renderToString(e(ConfirmDialog, { open: true, inline: true, onOpenChange: noop, title: 'Delete workflow?', description: 'This removes the saved definition file.', onConfirm: noop, danger: true, confirmText: 'Delete' }))
  assertIncludesAll(danger, ['role="alertdialog"', 'helmx-modal-backdrop', 'helmx-modal-header', 'helmx-modal-footer', 'Delete workflow?', 'btn btn-danger btn-sm', '>Delete<', '>Cancel<'])
  assertExcludesAll(danger, ['btn-primary'])

  const primary = renderToString(e(ConfirmDialog, { open: true, inline: true, onOpenChange: noop, title: 'Archive profile?', onConfirm: noop }))
  assert.ok(primary.includes('btn btn-primary btn-sm') && (!primary.includes('helmx-modal-body') || primary.includes('Archive profile?')))
  assert.equal(renderToString(e(ConfirmDialog, { open: false, onOpenChange: noop, title: 'Hidden', onConfirm: noop })), '')
  assert.equal((renderToString(e(ConfirmDialog, { open: true, inline: true, pending: true, danger: true, onOpenChange: noop, title: 'Delete item?', onConfirm: noop })).match(/disabled=""/g) ?? []).length, 2)

  let open = true
  const events: string[] = []
  await withMountedRoot(
    e(ConfirmDialog, { open, onOpenChange: (n) => { events.push(`open:${n}`); open = n }, title: 'Archive?', onConfirm: () => events.push('confirm'), onCancel: () => events.push('cancel'), inline: true }),
    async ({ host }) => {
      const buttons = [...host.querySelectorAll<HTMLButtonElement>('.helmx-modal-footer button')]
      assert.equal(buttons.length, 2)
      await actClick(buttons[0])
      await actClick(buttons[1])
      assert.ok(events.includes('cancel') && events.includes('confirm') && events.includes('open:false'))
    },
  )
})

test('Tooltip SSR & DOM: UiScope, TooltipProvider skipDelay, title strip, and touch/focus guards', async () => {
  const disabled = renderToString(e(Tooltip, { content: 'Help', disabled: true }, e('button', { type: 'button' }, 'Info')))
  assert.ok(disabled.includes('Info') && !disabled.includes('helmx-tooltip-content'))
  const hostTip = renderToString(e(Tooltip, { content: 'Shortcut help', open: true, inline: true }, e('button', { type: 'button' }, 'Info')))
  assertIncludesAll(hostTip, ['helmx-tooltip-content', 'Shortcut help'])
  assertExcludesAll(hostTip, ['data-plugin-id'])
  assertIncludesAll(renderToString(e(UiScope, { scopeId: 'builtin:demo' }, e(Tooltip, { content: 'Plugin tip', open: true, inline: true }, e('button', { type: 'button' }, 'Run')))), ['data-plugin-id="builtin:demo"'])

  const scheduledDelays: number[] = []
  const origSetTimeout = window.setTimeout
  window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => { if (typeof delay === 'number') scheduledDelays.push(delay); return origSetTimeout(fn, delay, ...args) }) as typeof window.setTimeout
  try {
    await withMountedRoot(
      e(TooltipProvider, {
        delayDuration: 12_345, skipDelayDuration: 2_000,
        children: e(React.Fragment, null,
          e(Tooltip, { content: 'Probe tip', inline: true }, e('button', { type: 'button', 'data-btn': 'probe' }, 'Probe')),
          e(Tooltip, { content: 'First tip', inline: true }, e('button', { type: 'button', 'data-btn': 'first' }, 'First')),
          e(Tooltip, { content: 'Second tip', inline: true }, e('button', { type: 'button', 'data-btn': 'second' }, 'Second'))),
      }),
      async ({ host }) => {
        const [probeBtn, firstBtn, secondBtn] = ['probe', 'first', 'second'].map((k) => host.querySelector<HTMLButtonElement>(`button[data-btn="${k}"]`)!)
        await actPointer(probeBtn!, 'pointermove', { pointerType: 'mouse' })
        assert.ok(!host.textContent?.includes('Probe tip') && scheduledDelays.includes(12_345))
        await actPointer(probeBtn!, 'pointerout', { pointerType: 'mouse', relatedTarget: firstBtn! })

        await actRender(() => firstBtn!.focus())
        assert.ok(host.textContent?.includes('First tip'))
        await actRender(() => firstBtn!.blur())
        assert.ok(!host.textContent?.includes('First tip'))

        const before = scheduledDelays.length
        await actPointer(secondBtn!, 'pointermove', { pointerType: 'mouse' })
        assert.ok(host.textContent?.includes('Second tip') && scheduledDelays.slice(before).filter((d) => d === 12_345).length === 0)
        assert.equal(host.querySelector('.helmx-tooltip-content')?.getAttribute('data-state'), 'instant-open')
      },
    )
  } finally { window.setTimeout = origSetTimeout }

  await withMountedRoot(
    e(React.Fragment, null,
      e(Tooltip, { content: 'Rich tooltip', inline: true }, e('button', { type: 'button', 'data-btn': 'active', title: 'Native duplicate' }, 'Active')),
      e(Tooltip, { content: 'Rich tooltip', disabled: true, inline: true }, e('button', { type: 'button', 'data-btn': 'disabled', title: 'Native fallback' }, 'Disabled'))),
    ({ host }) => {
      assert.deepEqual([host.querySelector('button[data-btn="active"]')?.getAttribute('title'), host.querySelector('button[data-btn="disabled"]')?.getAttribute('title')], [null, 'Native fallback'])
    },
  )

  let hoverNone = false
  const restoreMedia = mockMatchMedia((q) => hoverNone && q === '(hover: none)').restore
  try {
    await withMountedRoot(e(TooltipProvider, { delayDuration: 0, children: e(Tooltip, { content: 'Guarded tooltip', inline: true }, e('button', { type: 'button', 'data-btn': 'guarded' }, 'Guarded')) }), async ({ host }) => {
      const btn = host.querySelector<HTMLButtonElement>('button[data-btn="guarded"]')!
      hoverNone = true
      await actRender(() => btn.focus())
      assert.ok(document.activeElement === btn && !host.textContent?.includes('Guarded tooltip'))
      await actRender(() => btn.blur())

      hoverNone = false
      const origMatches = btn.matches.bind(btn)
      vi.spyOn(btn, 'matches').mockImplementation((sel) => sel === ':focus-visible' ? false : origMatches(sel))
      await actRender(() => btn.focus())
      assert.ok(!host.textContent?.includes('Guarded tooltip'))
      await actRender(() => btn.blur())

      await actPointer(btn, 'pointermove', { pointerType: 'mouse' })
      await flushMacrotask(10)
      assert.ok(host.textContent?.includes('Guarded tooltip'))
    })
  } finally { restoreMedia() }
})

test('MultiSelect DOM: ARIA active descendant, disabled skip, keyboard scrollIntoView, hover no-scroll', async () => {
  const options = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta', disabled: true }, { value: 'c', label: 'Charlie' }, { value: 'd', label: 'Delta' }, { value: 'e', label: 'Echo' }]
  await withMountedRoot(e(MultiSelect, { open: true, inline: true, value: [], options, 'aria-label': 'Pick items' }), async ({ host }) => {
    const trigger = host.querySelector<HTMLButtonElement>('.helmx-select-trigger')!
    const combobox = host.querySelector<HTMLInputElement>('.helmx-select-search input[role="combobox"]')!
    const listbox = host.querySelector<HTMLElement>('[role="listbox"]')!
    const viewport = host.querySelector<HTMLElement>('.helmx-select-viewport')!
    assert.ok(listbox.id.length > 0)
    assert.deepEqual([trigger.getAttribute('aria-controls'), combobox.getAttribute('aria-controls'), listbox.getAttribute('aria-activedescendant'), combobox.getAttribute('aria-activedescendant')], [listbox.id, listbox.id, null, null])
    for (const label of ['Alpha', 'Charlie']) {
      await actKey(viewport, 'ArrowDown')
      const opt = host.querySelector<HTMLElement>('[role="option"][data-highlighted]')!
      assert.ok(opt.textContent?.includes(label) && document.getElementById(opt.id) === opt)
      assert.deepEqual([listbox.getAttribute('aria-activedescendant'), combobox.getAttribute('aria-activedescendant')], [opt.id, opt.id])
    }
  })

  const origScroll = window.HTMLElement.prototype.scrollIntoView
  const calls: Array<{ id: string; arg: unknown }> = []
  window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, arg?: unknown) { calls.push({ id: this.id, arg }) }
  try {
    await withMountedRoot(e(MultiSelect, { open: true, inline: true, value: [], options: options.slice(0, 4).map(({ value, label }) => ({ value, label })), 'aria-label': 'Pick scroll item' }), async ({ host }) => {
      const viewport = host.querySelector<HTMLElement>('.helmx-select-viewport')!
      const optEls = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
      assert.equal(calls.length, 0)
      await actKey(viewport, 'ArrowDown')
      assert.deepEqual(calls[0], { id: optEls[0]!.id, arg: { block: 'nearest' } })
      await actKey(viewport, 'End')
      assert.deepEqual(calls[1], { id: optEls[3]!.id, arg: { block: 'nearest' } })
      await actMouse(optEls[1]!, 'mouseover')
      assert.deepEqual([optEls[1]!.getAttribute('data-highlighted'), calls.length], [null, 2])
      await actRender(() => { optEls[1]!.dispatchEvent(new MouseEvent('mousemove', { clientX: 40, clientY: 80, bubbles: true })) })
      assert.deepEqual([optEls[1]!.getAttribute('data-highlighted'), calls.length], ['', 2])
    })
  } finally { window.HTMLElement.prototype.scrollIntoView = origScroll }
})

test('Button, IconButton, Field, Switch, Checkbox, SelectCard, and ListRow DOM contracts', async () => {
  let popOpen = false, dialogOpen = true, closeClicked = 0
  const tooltipBtnRef = React.createRef<HTMLButtonElement>()
  await withMountedRoot(
    e(TooltipProvider, {
      delayDuration: 0,
      children: e('div', null,
        e(Popover, { open: popOpen, onOpenChange: (n) => (popOpen = n) },
          e(PopoverTrigger, { asChild: true }, e(Button, { variant: 'secondary', size: 'sm' }, 'Open menu')),
          e(PopoverContent, { portalled: false }, e('div', { 'data-testid': 'pop-body' }, 'Menu body'))),
        e(Dialog, { open: dialogOpen, onOpenChange: (n) => (dialogOpen = n), inline: true },
          e(DialogContent, null, e(DialogTitle, null, 'Confirm'), e(DialogClose, { asChild: true }, e(IconButton, { icon: 'x', label: 'Close modal', onClick: () => (closeClicked += 1) })))),
        e(TooltipRoot, { open: true },
          e(TooltipTrigger, { asChild: true }, e(Button, { ref: tooltipBtnRef, variant: 'ghost', size: 'xs' }, 'Hint')),
          e(TooltipContent, null, 'Helpful tip'))),
    }),
    async ({ host }) => {
      assert.ok(tooltipBtnRef.current instanceof HTMLButtonElement)
      await actClick([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Open menu')))
      assert.equal(popOpen, true)
      await actClick(host.querySelector('button[aria-label="Close modal"]'))
      assert.deepEqual([closeClicked, dialogOpen], [1, false])
    },
  )

  await withMountedRoot(
    e('div', null,
      e(Button, { variant: 'inline', icon: 'chevron-down', id: 'inline-default' }, 'Expand'),
      e(Button, { variant: 'inline', icon: 'download', pending: true, id: 'inline-pending' }, 'Loading'),
      e(Button, { variant: 'inline', size: 'sm', icon: 'chevron-up', id: 'inline-sm' }, 'Collapse'),
      e(IconButton, { icon: 'list-filter', label: 'Action only', id: 'icon-plain' }),
      e(IconButton, { icon: 'list-filter', label: 'Filter off', active: false, id: 'icon-off' }),
      e(IconButton, { icon: 'list-filter', label: 'Filter on', size: 'xs', active: true, id: 'icon-on' }),
      e(IconButton, { icon: 'check-square', label: 'Mixed', active: true, 'aria-pressed': 'mixed', id: 'icon-mixed' }),
      e(IconButton, { icon: 'bell', label: 'Explicit false', active: true, 'aria-pressed': false, id: 'icon-explicit-false' }),
      e(Field, { label: 'Webhook URL', hint: 'HTTPS endpoint' }, e(Input, { placeholder: 'https://example.com/hook' }))),
    ({ host }) => {
      const byId = (id: string) => host.querySelector<HTMLButtonElement>(`#${id}`)!
      assert.deepEqual([byId('inline-default').className, byId('inline-default').querySelector('svg')?.getAttribute('width'), byId('inline-default').textContent], ['btn btn-inline', '11', 'Expand'])
      const pend = byId('inline-pending')
      assert.ok(pend.disabled && pend.getAttribute('aria-busy') === 'true' && pend.querySelector('svg')?.getAttribute('width') === '11' && pend.querySelector('svg')?.getAttribute('class')?.includes('spin-slow'))
      assert.deepEqual([byId('inline-sm').className, byId('inline-sm').querySelector('svg')?.getAttribute('width')], ['btn btn-inline btn-sm', '13'])
      for (const [id, pressed, active] of [['icon-plain', null, false], ['icon-off', 'false', false], ['icon-on', 'true', true], ['icon-mixed', 'mixed', true], ['icon-explicit-false', 'false', true]] as const) {
        assert.deepEqual([byId(id).getAttribute('aria-pressed'), byId(id).classList.contains('is-active')], [pressed, active])
      }
      assert.equal(byId('icon-on').className, 'btn btn-ghost btn-icon-xs is-active')
      assert.ok(document.getElementById(host.querySelector<HTMLLabelElement>('label.helmx-field-label')!.htmlFor) === host.querySelector('input.input'))
    },
  )

  let selects = 0, toggled = 0, checkboxToggled = 0
  await withMountedRoot(
    e('div', null,
      e('p', { className: 'outside-note' }, 'External selected note'),
      e(SelectCard, {
        title: 'Connector A', subtitle: 'Online', selected: false, onSelect: () => (selects += 1),
        actions: e(Switch, { checked: true, onChange: () => (toggled += 1), label: 'Active', 'aria-label': 'Toggle Connector A' }),
        footer: e('span', { className: 'footer-meta' }, 'Updated just now'),
      }, e('div', { className: 'body-text' }, 'Card summary'), e(Checkbox, { checked: false, onChange: () => (checkboxToggled += 1), label: 'Enable sync' }), e(MonoId, { value: 'conn_abc123' })),
      e(SelectCard, { title: 'Disabled Card', disabled: true, onSelect: () => (selects += 100) })),
    async ({ host }) => {
      const [activeCard, disabledCard] = [...host.querySelectorAll<HTMLElement>('article.helmx-select-card')]
      const bodyText = activeCard!.querySelector<HTMLElement>('.body-text')!
      await actClick(activeCard!.querySelector('button.helmx-select-card-trigger'))
      await actClick(bodyText)
      await actClick(activeCard!.querySelector('.footer-meta'))
      assert.equal(selects, 3)

      const switchBtn = activeCard!.querySelector<HTMLButtonElement>('[role="switch"]')!
      const switchLabel = activeCard!.querySelector<HTMLLabelElement>('label.helmx-switch-label')!
      assert.ok(!switchLabel.contains(switchBtn) && switchLabel.getAttribute('for') === switchBtn.id)
      await actClick(switchBtn); await actClick(switchLabel); await actClick(activeCard!.querySelector('.helmx-mono-id-copy'))
      const checkboxLabel = activeCard!.querySelector<HTMLLabelElement>('label.helmx-checkbox-label')!
      const checkboxBtn = activeCard!.querySelector<HTMLButtonElement>('[role="checkbox"]')!
      assert.ok(!checkboxLabel.contains(checkboxBtn) && checkboxLabel.getAttribute('for') === checkboxBtn.id)
      await actClick(checkboxLabel)
      assert.deepEqual([toggled, checkboxToggled, selects], [2, 1, 3])

      const sel = window.getSelection()!
      const selectNode = (node: Node) => { const r = document.createRange(); r.selectNodeContents(node); sel.removeAllRanges(); sel.addRange(r) }
      selectNode(host.querySelector('.outside-note')!.firstChild!)
      await actClick(bodyText)
      assert.equal(selects, 4)
      selectNode(bodyText.firstChild!)
      await actClick(bodyText)
      assert.equal(selects, 4)
      sel.removeAllRanges()

      const disabledTrigger = disabledCard!.querySelector<HTMLButtonElement>('button.helmx-select-card-trigger')!
      assert.equal(disabledTrigger.disabled, true)
      await actClick(disabledCard); await actClick(disabledTrigger)
      assert.equal(selects, 4)
    },
  )

  const swC: boolean[] = [], cbC: boolean[] = [], disC: boolean[] = []
  await withMountedRoot(
    e('div', null,
      e(Switch, { checked: false, onChange: (v) => swC.push(v), label: 'Active' }),
      e(Checkbox, { checked: true, onChange: (v) => cbC.push(v), 'aria-label': 'Pick' }),
      e(Switch, { checked: false, disabled: true, onChange: (v) => disC.push(v) }),
      e(Checkbox, { checked: false, disabled: true, onChange: (v) => disC.push(v) })),
    async ({ host }) => {
      const [sw, cb, disSw, disCb] = [...host.querySelectorAll<HTMLButtonElement>('[role="switch"], [role="checkbox"]')]
      assert.deepEqual([sw!.getAttribute('aria-label'), cb!.getAttribute('aria-label')], ['Active', 'Pick'])
      const press = async (el: HTMLElement, key: string) => { const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }); await actEvent(el, ev); return ev.defaultPrevented }
      assert.deepEqual([await press(sw!, ' '), await press(sw!, 'Enter'), await press(sw!, 'a'), await press(cb!, 'Enter')], [true, true, false, true])
      assert.deepEqual([swC, cbC], [[true, true], [false]])
      await actRender(() => { sw!.click(); cb!.click(); disSw!.click(); disCb!.click() })
      await press(disSw!, ' '); await press(disCb!, 'Enter')
      assert.deepEqual([swC, cbC, disC], [[true, true, true], [false, false], []])
    },
  )

  const listEvents: string[] = []
  await withMountedRoot(
    e(List, { label: 'Rules' },
      e(ListRow, {
        title: 'rule-1', description: 'Enabled rule', onSelect: () => listEvents.push('select-1'),
        trailing: e(Switch, { checked: true, onChange: () => listEvents.push('toggle'), 'aria-label': 'Toggle rule-1' }),
        actions: e(IconButton, { icon: 'trash-2', size: 'xs', label: 'Delete rule-1', onClick: () => listEvents.push('delete') }),
      }),
      e(ListRow, { title: 'rule-2', disabled: true, onSelect: () => listEvents.push('select-2') })),
    async ({ host }) => {
      const [row1, row2] = [...host.querySelectorAll<HTMLElement>('.helmx-list-row')]
      await actClick(row1!.querySelector('button.helmx-list-row-trigger'))
      await actClick(row1)
      await actRender(() => { row1!.querySelector<HTMLButtonElement>('[role="switch"]')!.click(); row1!.querySelector<HTMLButtonElement>('.helmx-list-row-actions button')!.click(); row2!.click() })
      assert.deepEqual(listEvents, ['select-1', 'select-1', 'toggle', 'delete'])
    },
  )
})

test('Screen DOM: headerActionsSlot, toolbarSlot, and sidebarSlot portals + claim lifecycle', async () => {
  const mkSlot = () => { const el = document.createElement('div'); document.body.appendChild(el); return el }
  const hosted = (value: React.ComponentProps<typeof ScreenHostContext.Provider>['value'], child: React.ReactElement) => e(ScreenHostContext.Provider, { value }, child)
  const slot = mkSlot(), toolbarSlot = mkSlot(), sidebarSlot = mkSlot()
  const clicks: string[] = [], claims: Array<{ claimed: boolean; label?: string }> = []
  const actions = e('button', { type: 'button', onClick: () => clicks.push('refresh') }, 'Refresh')
  const toolbar = e(ScreenToolbar, { label: 'Rules filter', actions: e(SearchBox, { variant: 'toolbar', size: 'sm', value: 'abc', onChange: noop, ariaLabel: 'Filter' }) }, e('span', null, 'Segments'))
  let closeCalls = 0, latestHosted: { hosted: boolean; closeMobileSidebar?: () => void } = { hosted: false }
  function Probe() { latestHosted = useScreenSidebarHosted(); return e('div', { 'data-hosted': String(latestHosted.hosted) }, 'Stage') }
  const hostedCtx = { hosted: true, sidebarSlot, sidebarPluginId: 'builtin:notes', onSidebarClaimChange: (claimed: boolean, label?: string) => claims.push({ claimed, label }), closeMobileSidebar: () => { closeCalls += 1 } }

  try {
    await withMountedRoot(hosted({ hosted: true, headerActionsSlot: slot }, e(Screen, { title: 'Board', actions }, e('div', { 'data-testid': 'body' }, 'body'))), async ({ host, rerender }) => {
      const slotted = slot.querySelector<HTMLButtonElement>('.stack-row > button')!
      assert.ok(slotted !== null && slot.querySelectorAll('button').length === 1 && host.querySelector('.screen-header') === null && host.querySelector('button') === null && host.querySelector('.screen-title') === null && host.querySelector('[data-testid="body"]')?.textContent === 'body')
      await actClick(slotted)
      assert.deepEqual(clicks, ['refresh'])
      await rerender(hosted({ hosted: true }, e(Screen, { title: 'Board', actions }, e('div', null, 'body'))))
      assert.ok(slot.querySelectorAll('button').length === 0 && host.querySelector('.screen-header > .stack-row > button') !== null)
      await rerender(hosted({ hosted: true, headerActionsSlot: slot }, e(Screen, { title: 'Board', actions }, e('div', null, 'body'))))
      assert.equal(slot.querySelectorAll('button').length, 1)
      await rerender(e(React.Fragment))
      assert.equal(slot.querySelectorAll('button').length, 0)
    })

    await withMountedRoot(hosted({ hosted: true, toolbarSlot }, e(Screen, { title: 'Rules', toolbar }, e('div', null, 'Body'))), async ({ host, rerender }) => {
      assert.ok(toolbarSlot.querySelector('.screen-toolbar-bar > .screen-toolbar') !== null && toolbarSlot.querySelector('.screen-toolbar-bar-inline') === null && host.querySelector('.screen-toolbar-bar') === null)
      await rerender(hosted({ hosted: true }, e(Screen, { title: 'Rules', toolbar }, e('div', null, 'Body'))))
      assert.ok(toolbarSlot.children.length === 0 && host.querySelector('.screen-toolbar-bar.screen-toolbar-bar-inline > .screen-toolbar') !== null)
    })

    await withMountedRoot(hosted(hostedCtx, e(Screen, { title: 'Notes', sidebarTitle: 'Notes Library', sidebar: e('nav', { 'data-tree': 'yes' }, 'Folder A') }, e(Probe))), async ({ host, rerender }) => {
      const portalWrap = sidebarSlot.querySelector<HTMLElement>('.helmx-screen-sidebar-portal')!
      assert.ok(host.querySelector('[data-tree="yes"]') === null)
      assert.deepEqual([portalWrap.getAttribute('data-plugin-id'), portalWrap.querySelector('[data-tree="yes"]')?.textContent, latestHosted.hosted], ['builtin:notes', 'Folder A', true])
      latestHosted.closeMobileSidebar?.()
      assert.deepEqual([closeCalls, claims], [1, [{ claimed: true, label: 'Notes Library' }]])

      await rerender(hosted(hostedCtx, e(Screen, { title: 'Notes', sidebar: null }, e(Probe))))
      assert.deepEqual([sidebarSlot.children.length, claims.at(-1)?.claimed], [0, false])

      await rerender(hosted({ hosted: true, sidebarSlot: null }, e(Screen, { title: 'Notes', sidebar: e('nav', { 'data-tree': 'split' }, 'Split Tree') }, e(Probe))))
      assert.ok(host.querySelector('[data-tree="split"]') === null)
      assert.deepEqual([sidebarSlot.children.length, latestHosted.hosted, latestHosted.closeMobileSidebar], [0, false, undefined])
    })
  } finally { slot.remove(); toolbarSlot.remove(); sidebarSlot.remove() }
})

test('overlay-stack: tracks Dialog, ModalDialog, and ConfirmDialog through open/close and unmount', async () => {
  assert.equal(getOpenOverlayCount(), 0)
  const notifications: number[] = []
  const unsub = subscribeOverlayStack(() => notifications.push(getOpenOverlayCount()))
  const Harness = ({ dialogOpen, drawerOpen, confirmOpen }: { dialogOpen: boolean; drawerOpen: boolean; confirmOpen: boolean }) =>
    e('div', null,
      e('span', { 'data-has-overlay': String(useHasOpenOverlay()) }),
      e(Dialog, { open: dialogOpen, onOpenChange: noop }, e(DialogContent, null, e(DialogTitle, null, 'Dialog Title'), 'Dialog body')),
      e(ModalDialog, { open: drawerOpen, onClose: noop, title: 'Drawer Title', children: 'Drawer body' }),
      e(ConfirmDialog, { open: confirmOpen, onOpenChange: noop, title: 'Confirm Title', description: 'Confirm desc', onConfirm: noop }))

  const mounted = await mountDomRoot(e(Harness, { dialogOpen: false, drawerOpen: false, confirmOpen: false }))
  try {
    assert.deepEqual([getOpenOverlayCount(), mounted.host.querySelector('span')?.getAttribute('data-has-overlay')], [0, 'false'])
    await mounted.rerender(e(Harness, { dialogOpen: true, drawerOpen: false, confirmOpen: false }))
    assert.deepEqual([getOpenOverlayCount(), mounted.host.querySelector('span')?.getAttribute('data-has-overlay')], [1, 'true'])
    await mounted.rerender(e(Harness, { dialogOpen: true, drawerOpen: true, confirmOpen: true }))
    assert.equal(getOpenOverlayCount(), 3)
    await mounted.rerender(e(Harness, { dialogOpen: false, drawerOpen: true, confirmOpen: false }))
    assert.equal(getOpenOverlayCount(), 1)
  } finally { await mounted.unmount(); unsub() }
  assert.ok(getOpenOverlayCount() === 0 && notifications.includes(1) && notifications.includes(3) && notifications.at(-1) === 0)
})
