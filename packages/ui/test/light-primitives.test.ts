import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { ConfirmDialog } from '../src/primitives/AlertDialog.js'
import { Button, IconButton } from '../src/primitives/Button.js'
import { SelectCard } from '../src/primitives/Card.js'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '../src/primitives/Dialog.js'
import { DockTray, DockTrayRow } from '../src/primitives/DockTray.js'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../src/primitives/DropdownMenu.js'
import { EmptyState, LoadingState } from '../src/primitives/FeedbackPrimitives.js'
import { Field } from '../src/primitives/Field.js'
import { MonoId } from '../src/primitives/InlineTags.js'
import { Input } from '../src/primitives/Input.js'
import { List, ListRow } from '../src/primitives/List.js'
import { Popover, PopoverContent, PopoverTrigger } from '../src/primitives/Popover.js'
import { SearchBox } from '../src/primitives/SearchBox.js'
import { MultiSelect } from '../src/primitives/Select.js'
import { Tabs, TabsList, TabsTrigger } from '../src/primitives/Tabs.js'
import { Checkbox, Switch } from '../src/primitives/ToggleControls.js'
import { Tooltip, TooltipContent, TooltipProvider, TooltipRoot, TooltipTrigger } from '../src/primitives/Tooltip.js'
import {
  canHoverPointer,
  extractKeyedTrayChildren,
  reconcileFrozenTrayChildren,
} from '../src/primitives/dock-tray-freeze.js'
import { Screen, ScreenToolbar } from '../src/primitives.js'
import { ScreenHostContext, useScreenSidebarHosted } from '../src/screen-host.js'
import { UiScope } from '../src/UiScope.js'
import { DetailDrawer, getOpenOverlayCount, subscribeOverlayStack, useHasOpenOverlay } from '../src/index.js'
import {
  actClick,
  actEvent,
  actKey,
  actRender,
  actType,
  flushMacrotask,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

function assertIncludesAll(html: string, snippets: readonly string[]): void {
  for (const s of snippets) assert.ok(html.includes(s), `missing ${s}`)
}

const stubMatchMedia = (predicate: (q: string) => boolean): (() => void) => {
  const orig = window.matchMedia
  window.matchMedia = ((q: string) => ({
    matches: predicate(q),
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
  return () => {
    window.matchMedia = orig
  }
}

test('SearchBox SSR: default, toolbar, custom classes, clearable=false, style, and ScreenToolbar', () => {
  const compact = renderToString(
    e(SearchBox, { value: '', onChange: () => {}, placeholder: 'Search models', ariaLabel: 'Search models' }),
  )
  assertIncludesAll(compact, [
    'class="search-box"',
    'type="text"',
    'placeholder="Search models"',
    'aria-label="Search models"',
  ])
  assert.ok(!compact.includes('<button'))

  const tb = renderToString(
    e(SearchBox, { variant: 'toolbar', value: 'magpie', onChange: () => {}, clearLabel: 'Clear search' }),
  )
  assertIncludesAll(tb, [
    'class="search-box search-box-toolbar"',
    'class="btn btn-ghost btn-sm search-box-clear"',
    'aria-label="Clear search"',
    'value="magpie"',
  ])

  const extra = renderToString(
    e(SearchBox, { variant: 'toolbar', className: 'search-box extra-filter-box', value: '', onChange: () => {} }),
  )
  assert.ok(extra.includes('class="search-box search-box-toolbar extra-filter-box"'))

  const custom = renderToString(
    e(SearchBox, {
      value: 'magpie',
      onChange: () => {},
      className: 'sidebar-search',
      inputClassName: 'sidebar-search-input',
      clearButtonClassName: 'btn btn-ghost btn-icon-xs sidebar-search-clear',
    }),
  )
  assertIncludesAll(custom, ['class="search-box sidebar-search"', 'sidebar-search-input', 'sidebar-search-clear'])

  const sm = renderToString(
    e(SearchBox, { variant: 'toolbar', size: 'sm', value: '', onChange: () => {}, placeholder: 'Filter...' }),
  )
  assertIncludesAll(sm, ['class="search-box search-box-toolbar search-box-sm"', 'width="13"'])

  const nonClear = renderToString(
    e(SearchBox, { value: 'query', onChange: () => {}, clearable: false, style: { flex: '1 1 0%' } }),
  )
  assert.ok(!nonClear.includes('<button'))
  assert.match(nonClear, /style="[^"]*flex[^"]*"/)

  assert.ok(renderToString(e(SearchBox, { value: 'x', onChange: () => {}, onCleared: () => {} })).includes('<button'))
  const optIn = renderToString(
    e(SearchBox, {
      value: 'hello',
      onChange: () => {},
      clearOnEscape: true,
      className: 'search-box overview-search-box',
    }),
  )
  assert.ok(optIn.includes('class="search-box overview-search-box"'))

  const st = renderToString(
    e(ScreenToolbar, { label: 'Library toolbar' }, e(SearchBox, { value: 'hello', onChange: () => {} })),
  )
  assertIncludesAll(st, ['screen-toolbar', 'search-box'])
})

test('SearchBox DOM: typing, clear button, Escape clear-then-blur across modes, and inputRef', async () => {
  const emitted: string[] = []
  let value = 'seed'
  await withMountedRoot(
    e(SearchBox, {
      value,
      onChange: (n) => {
        emitted.push(n)
        value = n
      },
    }),
    async ({ host }) => {
      const input = host.querySelector<HTMLInputElement>('input[type="text"]')!
      await actType(input, 'abc')
      assert.ok(emitted.includes('abc'))
      await actClick(host.querySelector('button[aria-label]'))
      assert.equal(emitted.at(-1), '')
    },
  )

  emitted.length = 0
  let clearedCalls = 0
  let windowEscapes = 0
  const forwardedRef: { current: HTMLInputElement | null } = { current: null }
  const callbackRef: { current: HTMLInputElement | null } = { current: null }
  const onWindowKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') windowEscapes += 1
  }
  window.addEventListener('keydown', onWindowKeyDown)

  function ControlledToolbar({ initial, blockInCaller = false }: { initial: string; blockInCaller?: boolean }) {
    const [val, setVal] = React.useState(initial)
    return e(SearchBox, {
      variant: 'toolbar',
      value: val,
      ariaLabel: 'Controlled toolbar search',
      inputRef: forwardedRef,
      onChange: (n) => {
        emitted.push(n)
        setVal(n)
      },
      onCleared: () => {
        clearedCalls += 1
      },
      ...(blockInCaller
        ? {
            onKeyDown: (ev) => {
              if (ev.key === 'Escape') ev.preventDefault()
            },
          }
        : {}),
    })
  }

  try {
    await withMountedRoot(e(ControlledToolbar, { initial: 'hello' }), async ({ host, rerender }) => {
      const input = host.querySelector<HTMLInputElement>('input[aria-label="Controlled toolbar search"]')!
      assert.ok(forwardedRef.current === input)
      await actRender(() => input.focus())
      assert.ok(document.activeElement === input)

      await actKey(input, 'Escape', { isComposing: true })
      assert.equal(input.value, 'hello')
      assert.equal(windowEscapes, 1)
      windowEscapes = 0

      const esc1 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await actEvent(input, esc1)
      assert.equal(esc1.defaultPrevented, true)
      assert.equal(input.value, '')
      assert.equal(clearedCalls, 1)
      assert.ok(document.activeElement === input)
      assert.deepEqual(emitted, [''])

      const esc2 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await actEvent(input, esc2)
      assert.equal(esc2.defaultPrevented, true)
      assert.ok(document.activeElement !== input)
      assert.equal(windowEscapes, 0)

      emitted.length = 0
      clearedCalls = 0
      await rerender(e(ControlledToolbar, { key: 'caller-handled', initial: 'keep', blockInCaller: true }))
      const callerInput = host.querySelector<HTMLInputElement>('input[aria-label="Controlled toolbar search"]')!
      await actRender(() => callerInput.focus())
      await actKey(callerInput, 'Escape')
      assert.equal(callerInput.value, 'keep')
      assert.equal(clearedCalls, 0)

      let defaultCleared = false
      await rerender(
        e(SearchBox, {
          value: 'compact',
          ariaLabel: 'Compact default search',
          inputRef: (n) => {
            callbackRef.current = n
          },
          onChange: () => {
            defaultCleared = true
          },
        }),
      )
      const compactInput = host.querySelector<HTMLInputElement>('input[aria-label="Compact default search"]')!
      assert.ok(callbackRef.current === compactInput)
      await actRender(() => compactInput.focus())
      const compactEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await actEvent(compactInput, compactEsc)
      assert.equal(defaultCleared, false)
      assert.equal(compactEsc.defaultPrevented, false)
      assert.ok(document.activeElement === compactInput)

      let optInVal = 'alpha'
      let screenVal = 'flow'
      await rerender(
        e(
          'div',
          null,
          e(SearchBox, {
            className: 'search-box overview-search-box',
            value: optInVal,
            onChange: (n) => (optInVal = n),
            ariaLabel: 'Opt-in clear search',
            clearOnEscape: true,
          }),
          e(
            ScreenToolbar,
            { label: 'Workflow search' },
            e(SearchBox, {
              value: screenVal,
              onChange: (n) => (screenVal = n),
              ariaLabel: 'Screen toolbar search',
            }),
          ),
        ),
      )
      const optInInput = host.querySelector<HTMLInputElement>('input[aria-label="Opt-in clear search"]')!
      const screenInput = host.querySelector<HTMLInputElement>('input[aria-label="Screen toolbar search"]')!
      await actRender(() => optInInput.focus())
      await actKey(optInInput, 'Escape')
      assert.equal(optInVal, '')
      await actRender(() => screenInput.focus())
      await actKey(screenInput, 'Escape')
      assert.equal(screenVal, '')
    })
  } finally {
    window.removeEventListener('keydown', onWindowKeyDown)
  }
})

test('EmptyState, Tabs pills, LoadingState, and DropdownMenu SSR contracts', () => {
  const compact = renderToString(
    e(
      EmptyState,
      { title: 'No workflows yet', hint: 'Save one from a conversation to see it here', compact: true },
      'extra body',
    ),
  )
  assertIncludesAll(compact, [
    'empty-state empty-state-compact',
    'empty-state-title',
    'empty-state-hint',
    'No workflows yet',
    'extra body',
  ])

  const plain = renderToString(e(EmptyState, null, 'nothing selected'))
  assertIncludesAll(plain, ['class="empty-state"', 'nothing selected'])
  assert.ok(!plain.includes('empty-state-icon'))

  const prom = renderToString(
    e(EmptyState, {
      prominent: true,
      icon: 'search',
      iconSize: 22,
      title: 'No matching models',
      hint: 'Try adjusting your query',
      hintSubtle: true,
      action: e(Button, { size: 'sm', onClick: () => {} }, 'Reset filters'),
    }),
  )
  assertIncludesAll(prom, [
    'class="empty-state empty-state-prominent"',
    'class="empty-state-icon"',
    '<svg',
    'width="22"',
    'class="empty-state-hint text-subtle"',
    'class="empty-state-action"',
    'Reset filters',
  ])
  assert.ok(!prom.includes('>search<'))

  const defProm = renderToString(e(EmptyState, { prominent: true, icon: 'layers', title: 'No tiers' }))
  assert.ok(defProm.includes('width="28"') && !defProm.includes('empty-state-action'))

  const tabsHtml = renderToString(
    e(
      Tabs,
      { value: 'enabled', variant: 'pills' },
      e(
        TabsList,
        { 'aria-label': 'Filter by status' },
        e(TabsTrigger, { value: 'all' }, 'All'),
        e(TabsTrigger, { value: 'enabled' }, 'Enabled'),
      ),
    ),
  )
  assertIncludesAll(tabsHtml, [
    'helmx-tabs helmx-tabs-pills',
    'class="tabs-pills"',
    'role="tablist"',
    'aria-label="Filter by status"',
    'class="tabs-pill"',
    'class="tabs-pill is-active"',
    'data-state="active"',
    'aria-selected="true"',
    'data-state="inactive"',
    'aria-selected="false"',
  ])

  const defLoad = renderToString(e(LoadingState, {}))
  for (const re of [/class="loading-state"/, /role="status"/, /spin-slow/, /Loading/]) {
    assert.match(defLoad, re)
  }
  const custLoad = renderToString(e(LoadingState, { label: 'Fetching quotas…', iconSize: 14, className: 'my-load' }))
  assert.match(custLoad, /class="loading-state my-load"/)
  assert.match(custLoad, /Fetching quotas…/)

  const menuHtml = renderToString(
    e(
      UiScope,
      { scopeId: 'builtin:menu-demo' },
      e(
        DropdownMenu,
        { open: true },
        e(DropdownMenuTrigger, { asChild: true }, e('button', { type: 'button' }, 'More')),
        e(
          DropdownMenuContent,
          { portalled: true, inline: true },
          e(DropdownMenuLabel, null, 'Actions'),
          e(DropdownMenuItem, null, 'Inspect'),
          e(DropdownMenuSeparator, null),
          e(DropdownMenuItem, { danger: true }, 'Delete'),
        ),
      ),
    ),
  )
  for (const pat of [
    /helmx-dropdown-content/,
    /data-plugin-id="builtin:menu-demo"/,
    /helmx-dropdown-label/,
    /helmx-dropdown-item-danger/,
    /helmx-dropdown-separator/,
  ]) {
    assert.match(menuHtml, pat)
  }
})

test('DockTray SSR, DOM collapse, freeze helpers, and hover/focus freeze lock lifecycle', async () => {
  const html = renderToString(
    e(
      DockTray,
      {
        classPrefix: 'workflow-active-tray',
        regionLabel: 'Active workflows',
        expanded: true,
        onToggle: () => {},
        toggleLabel: 'Toggle workflows',
        status: 'running',
        statusLabel: 'Running',
        count: '2 running',
        barAction: e('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, 'Open'),
      },
      e(DockTrayRow, {
        classPrefix: 'workflow-active-tray',
        status: 'running',
        statusLabel: 'Running',
        title: 'deploy',
        idText: '#12',
        live: e('span', { className: 'dock-tray-row-live' }, 'running tests'),
        elapsed: '12s',
        onOpen: () => {},
        openAriaLabel: 'Open deploy',
      }),
    ),
  )
  assertIncludesAll(html, ['dock-tray workflow-active-tray', 'dock-tray-row workflow-active-tray-row', 'deploy', '#12'])
  assert.ok(html.indexOf('running tests') < html.indexOf('12s'))
  assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u)

  let clicked = 0
  function ToggleHarness() {
    const [expanded, setExpanded] = React.useState(true)
    return e(
      DockTray,
      {
        regionLabel: 'Active tasks',
        expanded,
        onToggle: () => setExpanded((v) => !v),
        toggleLabel: 'Toggle tasks',
        status: 'running',
        statusLabel: 'Running',
        count: '1 active',
      },
      e(DockTrayRow, {
        status: 'waiting',
        statusLabel: 'Waiting',
        title: 'review',
        live: e('span', { className: 'dock-tray-row-live' }, 'checking diff'),
        elapsed: e('span', { className: 'dock-tray-elapsed custom-elapsed' }, '45s'),
        onOpen: () => {
          clicked += 1
        },
        openAriaLabel: 'Open review',
      }),
    )
  }
  await withMountedRoot(e(ToggleHarness), async ({ host }) => {
    const toggleBtn = host.querySelector<HTMLButtonElement>('button.dock-tray-bar-toggle')!
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
    const tc = [...toggleBtn.children]
    const countIdx = tc.findIndex((x) => x.classList.contains('dock-tray-count'))
    const lightIdx = tc.findIndex((x) => x.classList.contains('helmx-status-light'))
    const chevIdx = tc.findIndex((x) => x.classList.contains('dock-tray-chevron'))
    assert.ok(countIdx >= 0 && lightIdx > countIdx && chevIdx > lightIdx)

    const rowBtn = host.querySelector<HTMLButtonElement>('button.dock-tray-row-main')!
    const rc = [...rowBtn.children]
    const liveIdx = rc.findIndex((x) => x.classList.contains('dock-tray-row-live'))
    const elapsedIdx = rc.findIndex((x) => x.classList.contains('custom-elapsed'))
    const statusIdx = rc.findIndex((x) => x.classList.contains('dock-tray-row-status'))
    assert.ok(liveIdx >= 0 && elapsedIdx > liveIdx && statusIdx > elapsedIdx)

    await actClick(rowBtn)
    assert.equal(clicked, 1)
    await actClick(toggleBtn)
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
    assert.ok(host.querySelector('.dock-tray-list') === null)
  })

  const initial = extractKeyedTrayChildren([
    e(DockTrayRow, { key: 'a', status: 'running', statusLabel: 'Running', title: 'alpha' }),
    e(DockTrayRow, { key: 'b', status: 'running', statusLabel: 'Running', title: 'beta' }),
  ])
  assert.deepEqual(initial.map((x) => x.key), ['k:a', 'k:b'])
  const reconciled = reconcileFrozenTrayChildren(
    initial,
    extractKeyedTrayChildren([
      e(DockTrayRow, { key: 'b', status: 'waiting', statusLabel: 'Waiting', title: 'beta' }),
      e(DockTrayRow, { key: 'c', status: 'running', statusLabel: 'Running', title: 'gamma' }),
    ]),
  )
  assert.deepEqual(reconciled.map((x) => x.key), ['k:a', 'k:b', 'k:c'])
  assert.equal((reconciled[0]!.element.props as { title: string }).title, 'alpha')
  assert.equal((reconciled[1]!.element.props as { status: string }).status, 'waiting')
  assert.equal((reconciled[2]!.element.props as { title: string }).title, 'gamma')
  assert.equal(canHoverPointer('touch'), false)
  assert.equal(canHoverPointer('mouse'), true)
  const restoreMedia = stubMatchMedia((q) => q === '(hover: none)')
  try {
    assert.equal(canHoverPointer('mouse'), false)
  } finally {
    restoreMedia()
  }

  const outsideBtn = document.createElement('button')
  document.body.appendChild(outsideBtn)
  type RowSpec = { key: string; title: string; status: string }
  let pushRows!: (rows: RowSpec[]) => void
  function FreezeHarness() {
    const [rows, setRows] = React.useState<RowSpec[]>([
      { key: 'a', title: 'worker-a', status: 'running' },
      { key: 'b', title: 'worker-b', status: 'running' },
    ])
    pushRows = setRows
    return e(
      DockTray,
      {
        regionLabel: 'Frozen dock test',
        expanded: true,
        onToggle: () => {},
        toggleLabel: 'Toggle',
        status: 'running',
        statusLabel: 'Running',
        unfreezeDelayMs: 50,
      },
      rows.map((r) =>
        e(DockTrayRow, {
          key: r.key,
          status: r.status,
          statusLabel: r.status,
          title: r.title,
          onOpen: () => {},
          openAriaLabel: `Open ${r.title}`,
        }),
      ),
    )
  }
  try {
    await withMountedRoot(e(FreezeHarness), async ({ host }) => {
      const region = host.querySelector<HTMLElement>('.dock-tray')!
      const listEl = host.querySelector<HTMLDivElement>('.dock-tray-list')!
      Object.defineProperty(listEl, 'offsetHeight', { configurable: true, value: 64 })
      const titles = () => [...host.querySelectorAll('.dock-tray-row-title')].map((el) => el.textContent ?? '')
      assert.deepEqual(titles(), ['worker-a', 'worker-b'])

      await actEvent(region, new window.PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' }))
      assert.equal(region.getAttribute('data-frozen'), null)

      await actEvent(region, new window.PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
      assert.equal(region.getAttribute('data-frozen'), 'true')
      assert.equal(listEl.style.minHeight, '64px')

      await actRender(() =>
        pushRows([
          { key: 'b', title: 'worker-b (done soon)', status: 'waiting' },
          { key: 'c', title: 'worker-c', status: 'running' },
        ]),
      )
      assert.deepEqual(titles(), ['worker-a', 'worker-b (done soon)', 'worker-c'])

      const rowBtns = host.querySelectorAll<HTMLButtonElement>('button.dock-tray-row-main')
      await actEvent(rowBtns[0]!, new window.FocusEvent('focusin', { bubbles: true }))
      await actEvent(region, new window.PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }))
      await flushMacrotask(70)
      assert.equal(region.getAttribute('data-frozen'), 'true')

      await actRender(() => {
        rowBtns[0]!.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true, relatedTarget: rowBtns[1]! }))
        rowBtns[1]!.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true, relatedTarget: rowBtns[0]! }))
      })
      await flushMacrotask(70)
      assert.equal(region.getAttribute('data-frozen'), 'true')

      await actEvent(rowBtns[1]!, new window.FocusEvent('focusout', { bubbles: true, relatedTarget: outsideBtn }))
      assert.equal(region.getAttribute('data-frozen'), 'true')
      await actEvent(region, new window.PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
      await flushMacrotask(70)
      assert.equal(region.getAttribute('data-frozen'), 'true')

      await actEvent(region, new window.PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }))
      assert.equal(region.getAttribute('data-frozen'), 'true')
      await waitForCondition(() => region.getAttribute('data-frozen') === null, 2_000, 15)
      assert.equal(listEl.style.minHeight, '')
      assert.deepEqual(titles(), ['worker-b (done soon)', 'worker-c'])
    })
  } finally {
    outsideBtn.remove()
  }
})

test('ConfirmDialog SSR & DOM: alertdialog semantics, variants, and handlers', async () => {
  const danger = renderToString(
    e(ConfirmDialog, {
      open: true,
      inline: true,
      onOpenChange: () => {},
      title: 'Delete workflow?',
      description: 'This removes the saved definition file.',
      onConfirm: () => {},
      danger: true,
      confirmText: 'Delete',
    }),
  )
  assertIncludesAll(danger, [
    'role="alertdialog"',
    'helmx-modal-backdrop',
    'helmx-modal-header',
    'helmx-modal-footer',
    'Delete workflow?',
    'btn btn-danger btn-sm',
    '>Delete<',
    '>Cancel<',
  ])
  assert.ok(!danger.includes('btn-primary'))

  const primary = renderToString(
    e(ConfirmDialog, {
      open: true,
      inline: true,
      onOpenChange: () => {},
      title: 'Archive profile?',
      onConfirm: () => {},
    }),
  )
  assert.ok(primary.includes('btn btn-primary btn-sm'))
  assert.ok(!primary.includes('helmx-modal-body') || primary.includes('Archive profile?'))
  assert.equal(
    renderToString(e(ConfirmDialog, { open: false, onOpenChange: () => {}, title: 'Hidden', onConfirm: () => {} })),
    '',
  )

  const pending = renderToString(
    e(ConfirmDialog, {
      open: true,
      inline: true,
      pending: true,
      danger: true,
      onOpenChange: () => {},
      title: 'Delete item?',
      onConfirm: () => {},
    }),
  )
  assert.equal((pending.match(/disabled=""/g) ?? []).length, 2)

  let open = true
  const events: string[] = []
  await withMountedRoot(
    e(ConfirmDialog, {
      open,
      onOpenChange: (n) => {
        events.push(`open:${n}`)
        open = n
      },
      title: 'Archive?',
      onConfirm: () => events.push('confirm'),
      onCancel: () => events.push('cancel'),
      inline: true,
    }),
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
  const disabled = renderToString(
    e(Tooltip, { content: 'Help', disabled: true }, e('button', { type: 'button' }, 'Info')),
  )
  assert.match(disabled, /Info/)
  assert.doesNotMatch(disabled, /helmx-tooltip-content/)

  const hostTip = renderToString(
    e(Tooltip, { content: 'Shortcut help', open: true, inline: true }, e('button', { type: 'button' }, 'Info')),
  )
  assert.match(hostTip, /helmx-tooltip-content/)
  assert.match(hostTip, /Shortcut help/)
  assert.doesNotMatch(hostTip, /data-plugin-id/)

  const scoped = renderToString(
    e(
      UiScope,
      { scopeId: 'builtin:demo' },
      e(Tooltip, { content: 'Plugin tip', open: true, inline: true }, e('button', { type: 'button' }, 'Run')),
    ),
  )
  assert.match(scoped, /data-plugin-id="builtin:demo"/)

  const scheduledDelays: number[] = []
  const origSetTimeout = window.setTimeout
  window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (typeof delay === 'number') scheduledDelays.push(delay)
    return origSetTimeout(fn, delay, ...args)
  }) as typeof window.setTimeout
  try {
    await withMountedRoot(
      e(TooltipProvider, {
        delayDuration: 12_345,
        skipDelayDuration: 2_000,
        children: e(
          React.Fragment,
          null,
          e(
            Tooltip,
            { content: 'Probe tip', inline: true },
            e('button', { type: 'button', 'data-btn': 'probe' }, 'Probe'),
          ),
          e(
            Tooltip,
            { content: 'First tip', inline: true },
            e('button', { type: 'button', 'data-btn': 'first' }, 'First'),
          ),
          e(
            Tooltip,
            { content: 'Second tip', inline: true },
            e('button', { type: 'button', 'data-btn': 'second' }, 'Second'),
          ),
        ),
      }),
      async ({ host }) => {
        const probeBtn = host.querySelector<HTMLButtonElement>('button[data-btn="probe"]')!
        const firstBtn = host.querySelector<HTMLButtonElement>('button[data-btn="first"]')!
        const secondBtn = host.querySelector<HTMLButtonElement>('button[data-btn="second"]')!

        await actEvent(probeBtn, new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
        assert.ok(!host.textContent?.includes('Probe tip') && scheduledDelays.includes(12_345))
        await actEvent(
          probeBtn,
          new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: firstBtn }),
        )

        await actRender(() => firstBtn.focus())
        assert.ok(host.textContent?.includes('First tip'))
        await actRender(() => firstBtn.blur())
        assert.ok(!host.textContent?.includes('First tip'))

        const before = scheduledDelays.length
        await actEvent(secondBtn, new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
        assert.ok(host.textContent?.includes('Second tip'))
        assert.equal(scheduledDelays.slice(before).filter((d) => d === 12_345).length, 0)
        assert.equal(host.querySelector('.helmx-tooltip-content')?.getAttribute('data-state'), 'instant-open')
      },
    )
  } finally {
    window.setTimeout = origSetTimeout
  }

  await withMountedRoot(
    e(
      React.Fragment,
      null,
      e(
        Tooltip,
        { content: 'Rich tooltip', inline: true },
        e('button', { type: 'button', 'data-btn': 'active', title: 'Native duplicate' }, 'Active'),
      ),
      e(
        Tooltip,
        { content: 'Rich tooltip', disabled: true, inline: true },
        e('button', { type: 'button', 'data-btn': 'disabled', title: 'Native fallback' }, 'Disabled'),
      ),
    ),
    ({ host }) => {
      assert.equal(host.querySelector('button[data-btn="active"]')?.getAttribute('title'), null)
      assert.equal(host.querySelector('button[data-btn="disabled"]')?.getAttribute('title'), 'Native fallback')
    },
  )

  let hoverNone = false
  const restoreMedia = stubMatchMedia((q) => hoverNone && q === '(hover: none)')
  try {
    await withMountedRoot(
      e(TooltipProvider, {
        delayDuration: 0,
        children: e(
          Tooltip,
          { content: 'Guarded tooltip', inline: true },
          e('button', { type: 'button', 'data-btn': 'guarded' }, 'Guarded'),
        ),
      }),
      async ({ host }) => {
        const btn = host.querySelector<HTMLButtonElement>('button[data-btn="guarded"]')!
        hoverNone = true
        await actRender(() => btn.focus())
        assert.ok(document.activeElement === btn && !host.textContent?.includes('Guarded tooltip'))
        await actRender(() => btn.blur())

        hoverNone = false
        const origMatches = btn.matches.bind(btn)
        btn.matches = (sel: string) => (sel === ':focus-visible' ? false : origMatches(sel))
        await actRender(() => btn.focus())
        assert.ok(!host.textContent?.includes('Guarded tooltip'))
        await actRender(() => btn.blur())

        await actEvent(btn, new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
        await flushMacrotask(10)
        assert.ok(host.textContent?.includes('Guarded tooltip'))
      },
    )
  } finally {
    restoreMedia()
  }
})

test('MultiSelect DOM: ARIA active descendant, disabled skip, keyboard scrollIntoView, hover no-scroll', async () => {
  const options = [
    { value: 'a', label: 'Alpha' },
    { value: 'b', label: 'Beta', disabled: true },
    { value: 'c', label: 'Charlie' },
    { value: 'd', label: 'Delta' },
    { value: 'e', label: 'Echo' },
  ]
  await withMountedRoot(
    e(MultiSelect, { open: true, inline: true, value: [], options, 'aria-label': 'Pick items' }),
    async ({ host }) => {
      const trigger = host.querySelector<HTMLButtonElement>('.helmx-select-trigger')!
      const combobox = host.querySelector<HTMLInputElement>('.helmx-select-search input[role="combobox"]')!
      const listbox = host.querySelector<HTMLElement>('[role="listbox"]')!
      const viewport = host.querySelector<HTMLElement>('.helmx-select-viewport')!
      assert.ok(listbox.id.length > 0)
      assert.equal(trigger.getAttribute('aria-controls'), listbox.id)
      assert.equal(combobox.getAttribute('aria-controls'), listbox.id)
      assert.equal(listbox.getAttribute('aria-activedescendant'), null)
      assert.equal(combobox.getAttribute('aria-activedescendant'), null)

      await actKey(viewport, 'ArrowDown')
      const firstOpt = host.querySelector<HTMLElement>('[role="option"][data-highlighted]')!
      assert.ok(firstOpt.textContent?.includes('Alpha'))
      assert.equal(listbox.getAttribute('aria-activedescendant'), firstOpt.id)
      assert.equal(combobox.getAttribute('aria-activedescendant'), firstOpt.id)
      assert.ok(document.getElementById(firstOpt.id) === firstOpt)

      await actKey(viewport, 'ArrowDown')
      const charlieOpt = host.querySelector<HTMLElement>('[role="option"][data-highlighted]')!
      assert.ok(charlieOpt.textContent?.includes('Charlie'))
      assert.equal(listbox.getAttribute('aria-activedescendant'), charlieOpt.id)
      assert.equal(combobox.getAttribute('aria-activedescendant'), charlieOpt.id)
    },
  )

  const origScroll = window.HTMLElement.prototype.scrollIntoView
  const calls: Array<{ id: string; arg: unknown }> = []
  window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, arg?: unknown) {
    calls.push({ id: this.id, arg })
  }
  try {
    await withMountedRoot(
      e(MultiSelect, {
        open: true,
        inline: true,
        value: [],
        options: options.slice(0, 4).map(({ value, label }) => ({ value, label })),
        'aria-label': 'Pick scroll item',
      }),
      async ({ host }) => {
        const viewport = host.querySelector<HTMLElement>('.helmx-select-viewport')!
        const optEls = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
        assert.equal(calls.length, 0)
        await actKey(viewport, 'ArrowDown')
        assert.deepEqual(calls[0], { id: optEls[0]!.id, arg: { block: 'nearest' } })
        await actKey(viewport, 'End')
        assert.deepEqual(calls[1], { id: optEls[3]!.id, arg: { block: 'nearest' } })
        await actEvent(optEls[1]!, new MouseEvent('mouseover', { bubbles: true }))
        assert.equal(optEls[1]!.getAttribute('data-highlighted'), '')
        assert.equal(calls.length, 2)
      },
    )
  } finally {
    window.HTMLElement.prototype.scrollIntoView = origScroll
  }
})

test('Button, IconButton, Field, Switch, Checkbox, SelectCard, and ListRow DOM contracts', async () => {
  let popOpen = false
  let dialogOpen = true
  let closeClicked = 0
  const tooltipBtnRef = React.createRef<HTMLButtonElement>()
  await withMountedRoot(
    e(TooltipProvider, {
      delayDuration: 0,
      children: e(
        'div',
        null,
        e(
          Popover,
          { open: popOpen, onOpenChange: (n) => (popOpen = n) },
          e(PopoverTrigger, { asChild: true }, e(Button, { variant: 'secondary', size: 'sm' }, 'Open menu')),
          e(PopoverContent, { portalled: false }, e('div', { 'data-testid': 'pop-body' }, 'Menu body')),
        ),
        e(
          Dialog,
          { open: dialogOpen, onOpenChange: (n) => (dialogOpen = n), inline: true },
          e(
            DialogContent,
            null,
            e(DialogTitle, null, 'Confirm'),
            e(
              DialogClose,
              { asChild: true },
              e(IconButton, { icon: 'x', label: 'Close modal', onClick: () => (closeClicked += 1) }),
            ),
          ),
        ),
        e(
          TooltipRoot,
          { open: true },
          e(TooltipTrigger, { asChild: true }, e(Button, { ref: tooltipBtnRef, variant: 'ghost', size: 'xs' }, 'Hint')),
          e(TooltipContent, null, 'Helpful tip'),
        ),
      ),
    }),
    async ({ host }) => {
      assert.ok(tooltipBtnRef.current instanceof HTMLButtonElement)
      await actClick([...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Open menu')))
      assert.equal(popOpen, true)
      await actClick(host.querySelector('button[aria-label="Close modal"]'))
      assert.equal(closeClicked, 1)
      assert.equal(dialogOpen, false)
    },
  )

  await withMountedRoot(
    e(
      'div',
      null,
      e(Button, { variant: 'inline', icon: 'chevron-down', id: 'inline-default' }, 'Expand'),
      e(Button, { variant: 'inline', icon: 'download', pending: true, id: 'inline-pending' }, 'Loading'),
      e(Button, { variant: 'inline', size: 'sm', icon: 'chevron-up', id: 'inline-sm' }, 'Collapse'),
      e(IconButton, { icon: 'list-filter', label: 'Action only', id: 'icon-plain' }),
      e(IconButton, { icon: 'list-filter', label: 'Filter off', active: false, id: 'icon-off' }),
      e(IconButton, { icon: 'list-filter', label: 'Filter on', size: 'xs', active: true, id: 'icon-on' }),
      e(IconButton, { icon: 'check-square', label: 'Mixed', active: true, 'aria-pressed': 'mixed', id: 'icon-mixed' }),
      e(IconButton, {
        icon: 'bell',
        label: 'Explicit false',
        active: true,
        'aria-pressed': false,
        id: 'icon-explicit-false',
      }),
      e(Field, { label: 'Webhook URL', hint: 'HTTPS endpoint' }, e(Input, { placeholder: 'https://example.com/hook' })),
    ),
    ({ host }) => {
      const byId = (id: string) => host.querySelector<HTMLButtonElement>(`#${id}`)!
      assert.equal(byId('inline-default').className, 'btn btn-inline')
      assert.equal(byId('inline-default').querySelector('svg')?.getAttribute('width'), '11')
      assert.equal(byId('inline-default').textContent, 'Expand')

      const pend = byId('inline-pending')
      assert.equal(pend.disabled, true)
      assert.equal(pend.getAttribute('aria-busy'), 'true')
      assert.equal(pend.querySelector('svg')?.getAttribute('width'), '11')
      assert.ok(pend.querySelector('svg')?.getAttribute('class')?.includes('spin-slow'))

      assert.equal(byId('inline-sm').className, 'btn btn-inline btn-sm')
      assert.equal(byId('inline-sm').querySelector('svg')?.getAttribute('width'), '13')
      assert.ok(!byId('icon-plain').hasAttribute('aria-pressed') && !byId('icon-plain').classList.contains('is-active'))
      assert.equal(byId('icon-off').getAttribute('aria-pressed'), 'false')
      assert.equal(byId('icon-off').classList.contains('is-active'), false)
      assert.equal(byId('icon-on').getAttribute('aria-pressed'), 'true')
      assert.equal(byId('icon-on').className, 'btn btn-ghost btn-icon-xs is-active')
      assert.equal(byId('icon-mixed').getAttribute('aria-pressed'), 'mixed')
      assert.ok(byId('icon-mixed').classList.contains('is-active'))
      assert.equal(byId('icon-explicit-false').getAttribute('aria-pressed'), 'false')
      assert.ok(byId('icon-explicit-false').classList.contains('is-active'))

      const label = host.querySelector<HTMLLabelElement>('label.helmx-field-label')!
      assert.ok(document.getElementById(label.htmlFor) === host.querySelector('input.input'))
    },
  )

  let selects = 0
  let toggled = 0
  let checkboxToggled = 0
  await withMountedRoot(
    e(
      'div',
      null,
      e('p', { className: 'outside-note' }, 'External selected note'),
      e(
        SelectCard,
        {
          title: 'Connector A',
          subtitle: 'Online',
          selected: false,
          onSelect: () => (selects += 1),
          actions: e(Switch, {
            checked: true,
            onChange: () => (toggled += 1),
            label: 'Active',
            'aria-label': 'Toggle Connector A',
          }),
          footer: e('span', { className: 'footer-meta' }, 'Updated just now'),
        },
        e('div', { className: 'body-text' }, 'Card summary'),
        e(Checkbox, { checked: false, onChange: () => (checkboxToggled += 1), label: 'Enable sync' }),
        e(MonoId, { value: 'conn_abc123' }),
      ),
      e(SelectCard, { title: 'Disabled Card', disabled: true, onSelect: () => (selects += 100) }),
    ),
    async ({ host }) => {
      const [activeCard, disabledCard] = [...host.querySelectorAll<HTMLElement>('article.helmx-select-card')]
      await actClick(activeCard!.querySelector('button.helmx-select-card-trigger'))
      assert.equal(selects, 1)
      const bodyText = activeCard!.querySelector<HTMLElement>('.body-text')!
      await actClick(bodyText)
      await actClick(activeCard!.querySelector('.footer-meta'))
      assert.equal(selects, 3)

      const switchBtn = activeCard!.querySelector<HTMLButtonElement>('[role="switch"]')!
      const switchLabel = activeCard!.querySelector<HTMLLabelElement>('label.helmx-switch-label')!
      assert.ok(!switchLabel.contains(switchBtn) && switchLabel.getAttribute('for') === switchBtn.id)
      await actClick(switchBtn)
      await actClick(switchLabel)
      assert.equal(toggled, 2)
      assert.equal(selects, 3)

      await actClick(activeCard!.querySelector('.helmx-mono-id-copy'))
      assert.equal(selects, 3)

      const checkboxLabel = activeCard!.querySelector<HTMLLabelElement>('label.helmx-checkbox-label')!
      const checkboxBtn = activeCard!.querySelector<HTMLButtonElement>('[role="checkbox"]')!
      assert.ok(!checkboxLabel.contains(checkboxBtn) && checkboxLabel.getAttribute('for') === checkboxBtn.id)
      await actClick(checkboxLabel)
      assert.equal(checkboxToggled, 1)
      assert.equal(selects, 3)

      const sel = window.getSelection()!
      const outRange = document.createRange()
      outRange.selectNodeContents(host.querySelector('.outside-note')!.firstChild!)
      sel.removeAllRanges()
      sel.addRange(outRange)
      await actClick(bodyText)
      assert.equal(selects, 4)

      const inRange = document.createRange()
      inRange.selectNodeContents(bodyText.firstChild!)
      sel.removeAllRanges()
      sel.addRange(inRange)
      await actClick(bodyText)
      assert.equal(selects, 4)
      sel.removeAllRanges()

      const disabledTrigger = disabledCard!.querySelector<HTMLButtonElement>('button.helmx-select-card-trigger')!
      assert.equal(disabledTrigger.disabled, true)
      await actClick(disabledCard)
      await actClick(disabledTrigger)
      assert.equal(selects, 4)
    },
  )

  const swC: boolean[] = []
  const cbC: boolean[] = []
  const disC: boolean[] = []
  await withMountedRoot(
    e(
      'div',
      null,
      e(Switch, { checked: false, onChange: (v) => swC.push(v), label: 'Active' }),
      e(Checkbox, { checked: true, onChange: (v) => cbC.push(v), 'aria-label': 'Pick' }),
      e(Switch, { checked: false, disabled: true, onChange: (v) => disC.push(v) }),
      e(Checkbox, { checked: false, disabled: true, onChange: (v) => disC.push(v) }),
    ),
    async ({ host }) => {
      const [sw, cb, disSw, disCb] = [
        ...host.querySelectorAll<HTMLButtonElement>('[role="switch"], [role="checkbox"]'),
      ]
      assert.equal(sw!.getAttribute('aria-label'), 'Active')
      assert.equal(cb!.getAttribute('aria-label'), 'Pick')
      const press = async (el: HTMLElement, key: string) => {
        const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        await actEvent(el, ev)
        return ev.defaultPrevented
      }
      assert.equal(await press(sw!, ' '), true)
      assert.equal(await press(sw!, 'Enter'), true)
      assert.equal(await press(sw!, 'a'), false)
      assert.equal(await press(cb!, 'Enter'), true)
      assert.deepEqual(swC, [true, true])
      assert.deepEqual(cbC, [false])
      await actRender(() => {
        sw!.click()
        cb!.click()
        disSw!.click()
        disCb!.click()
      })
      await press(disSw!, ' ')
      await press(disCb!, 'Enter')
      assert.deepEqual(swC, [true, true, true])
      assert.deepEqual(cbC, [false, false])
      assert.deepEqual(disC, [])
    },
  )

  const listEvents: string[] = []
  await withMountedRoot(
    e(
      List,
      { label: 'Rules' },
      e(ListRow, {
        title: 'rule-1',
        description: 'Enabled rule',
        trailing: e(Switch, {
          checked: true,
          onChange: () => listEvents.push('toggle'),
          'aria-label': 'Toggle rule-1',
        }),
        actions: e(IconButton, {
          icon: 'trash-2',
          size: 'xs',
          label: 'Delete rule-1',
          onClick: () => listEvents.push('delete'),
        }),
        onSelect: () => listEvents.push('select-1'),
      }),
      e(ListRow, { title: 'rule-2', disabled: true, onSelect: () => listEvents.push('select-2') }),
    ),
    async ({ host }) => {
      const [row1, row2] = [...host.querySelectorAll<HTMLElement>('.helmx-list-row')]
      await actClick(row1!.querySelector('button.helmx-list-row-trigger'))
      assert.deepEqual(listEvents, ['select-1'])
      await actClick(row1)
      assert.deepEqual(listEvents, ['select-1', 'select-1'])
      await actRender(() => {
        row1!.querySelector<HTMLButtonElement>('[role="switch"]')!.click()
        row1!.querySelector<HTMLButtonElement>('.helmx-list-row-actions button')!.click()
        row2!.click()
      })
      assert.deepEqual(listEvents, ['select-1', 'select-1', 'toggle', 'delete'])
    },
  )
})

test('Screen DOM: headerActionsSlot, toolbarSlot, and sidebarSlot portals + claim lifecycle', async () => {
  const slot = document.createElement('div')
  document.body.appendChild(slot)
  const clicks: string[] = []
  const actions = e('button', { type: 'button', onClick: () => clicks.push('refresh') }, 'Refresh')
  try {
    await withMountedRoot(
      e(
        ScreenHostContext.Provider,
        { value: { hosted: true, headerActionsSlot: slot } },
        e(Screen, { title: 'Board', actions }, e('div', { 'data-testid': 'body' }, 'body')),
      ),
      async ({ host, rerender }) => {
        const slotted = slot.querySelector<HTMLButtonElement>('.stack-row > button')!
        assert.ok(slotted !== null)
        assert.equal(slot.querySelectorAll('button').length, 1)
        assert.ok(host.querySelector('.screen-header') === null)
        assert.ok(host.querySelector('button') === null)
        assert.ok(host.querySelector('.screen-title') === null)
        assert.equal(host.querySelector('[data-testid="body"]')?.textContent, 'body')
        await actClick(slotted)
        assert.deepEqual(clicks, ['refresh'])

        await rerender(
          e(
            ScreenHostContext.Provider,
            { value: { hosted: true } },
            e(Screen, { title: 'Board', actions }, e('div', null, 'body')),
          ),
        )
        assert.equal(slot.querySelectorAll('button').length, 0)
        assert.ok(host.querySelector('.screen-header > .stack-row > button') !== null)

        await rerender(
          e(
            ScreenHostContext.Provider,
            { value: { hosted: true, headerActionsSlot: slot } },
            e(Screen, { title: 'Board', actions }, e('div', null, 'body')),
          ),
        )
        assert.equal(slot.querySelectorAll('button').length, 1)
        await rerender(e(React.Fragment))
        assert.equal(slot.querySelectorAll('button').length, 0)
      },
    )
  } finally {
    slot.remove()
  }

  const toolbarSlot = document.createElement('div')
  document.body.appendChild(toolbarSlot)
  const toolbar = e(
    ScreenToolbar,
    {
      label: 'Rules filter',
      actions: e(SearchBox, { variant: 'toolbar', size: 'sm', value: 'abc', onChange: () => {}, ariaLabel: 'Filter' }),
    },
    e('span', null, 'Segments'),
  )
  try {
    await withMountedRoot(
      e(
        ScreenHostContext.Provider,
        { value: { hosted: true, toolbarSlot } },
        e(Screen, { title: 'Rules', toolbar }, e('div', null, 'Body')),
      ),
      async ({ host, rerender }) => {
        assert.ok(toolbarSlot.querySelector('.screen-toolbar-bar > .screen-toolbar') !== null)
        assert.ok(toolbarSlot.querySelector('.screen-toolbar-bar-inline') === null)
        assert.ok(host.querySelector('.screen-toolbar-bar') === null)
        await rerender(
          e(
            ScreenHostContext.Provider,
            { value: { hosted: true } },
            e(Screen, { title: 'Rules', toolbar }, e('div', null, 'Body')),
          ),
        )
        assert.equal(toolbarSlot.children.length, 0)
        assert.ok(host.querySelector('.screen-toolbar-bar.screen-toolbar-bar-inline > .screen-toolbar') !== null)
      },
    )
  } finally {
    toolbarSlot.remove()
  }

  const sidebarSlot = document.createElement('div')
  document.body.appendChild(sidebarSlot)
  const claims: Array<{ claimed: boolean; label?: string }> = []
  let closeCalls = 0
  let latestHosted: { hosted: boolean; closeMobileSidebar?: () => void } = { hosted: false }
  function Probe() {
    latestHosted = useScreenSidebarHosted()
    return e('div', { 'data-hosted': String(latestHosted.hosted) }, 'Stage')
  }
  const hostedCtx = {
    hosted: true,
    sidebarSlot,
    sidebarPluginId: 'builtin:notes',
    onSidebarClaimChange: (claimed: boolean, label?: string) => claims.push({ claimed, label }),
    closeMobileSidebar: () => {
      closeCalls += 1
    },
  }
  try {
    await withMountedRoot(
      e(
        ScreenHostContext.Provider,
        { value: hostedCtx },
        e(
          Screen,
          { title: 'Notes', sidebarTitle: 'Notes Library', sidebar: e('nav', { 'data-tree': 'yes' }, 'Folder A') },
          e(Probe),
        ),
      ),
      async ({ host, rerender }) => {
        const portalWrap = sidebarSlot.querySelector<HTMLElement>('.helmx-screen-sidebar-portal')!
        assert.equal(portalWrap.getAttribute('data-plugin-id'), 'builtin:notes')
        assert.equal(portalWrap.querySelector('[data-tree="yes"]')?.textContent, 'Folder A')
        assert.ok(host.querySelector('[data-tree="yes"]') === null)
        assert.equal(latestHosted.hosted, true)
        latestHosted.closeMobileSidebar?.()
        assert.equal(closeCalls, 1)
        assert.deepEqual(claims, [{ claimed: true, label: 'Notes Library' }])

        await rerender(
          e(ScreenHostContext.Provider, { value: hostedCtx }, e(Screen, { title: 'Notes', sidebar: null }, e(Probe))),
        )
        assert.equal(sidebarSlot.children.length, 0)
        assert.equal(claims.at(-1)?.claimed, false)

        await rerender(
          e(
            ScreenHostContext.Provider,
            { value: { hosted: true, sidebarSlot: null } },
            e(Screen, { title: 'Notes', sidebar: e('nav', { 'data-tree': 'split' }, 'Split Tree') }, e(Probe)),
          ),
        )
        assert.equal(sidebarSlot.children.length, 0)
        assert.ok(host.querySelector('[data-tree="split"]') === null)
        assert.equal(latestHosted.hosted, false)
        assert.equal(latestHosted.closeMobileSidebar, undefined)
      },
    )
  } finally {
    sidebarSlot.remove()
  }
})

test('overlay-stack: tracks Dialog, DetailDrawer, and ConfirmDialog through open/close and unmount', async () => {
  assert.equal(getOpenOverlayCount(), 0)
  const notifications: number[] = []
  const unsub = subscribeOverlayStack(() => notifications.push(getOpenOverlayCount()))

  function Harness({
    dialogOpen,
    drawerOpen,
    confirmOpen,
  }: {
    dialogOpen: boolean
    drawerOpen: boolean
    confirmOpen: boolean
  }) {
    return e(
      'div',
      null,
      e('span', { 'data-has-overlay': String(useHasOpenOverlay()) }),
      e(
        Dialog,
        { open: dialogOpen, onOpenChange: () => {} },
        e(DialogContent, null, e(DialogTitle, null, 'Dialog Title'), 'Dialog body'),
      ),
      e(DetailDrawer, { open: drawerOpen, onClose: () => {}, title: 'Drawer Title', children: 'Drawer body' }),
      e(ConfirmDialog, {
        open: confirmOpen,
        onOpenChange: () => {},
        title: 'Confirm Title',
        description: 'Confirm desc',
        onConfirm: () => {},
      }),
    )
  }

  const mounted = await mountDomRoot(e(Harness, { dialogOpen: false, drawerOpen: false, confirmOpen: false }))
  try {
    assert.equal(getOpenOverlayCount(), 0)
    assert.equal(mounted.host.querySelector('span')?.getAttribute('data-has-overlay'), 'false')

    await mounted.rerender(e(Harness, { dialogOpen: true, drawerOpen: false, confirmOpen: false }))
    assert.equal(getOpenOverlayCount(), 1)
    assert.equal(mounted.host.querySelector('span')?.getAttribute('data-has-overlay'), 'true')

    await mounted.rerender(e(Harness, { dialogOpen: true, drawerOpen: true, confirmOpen: true }))
    assert.equal(getOpenOverlayCount(), 3)

    await mounted.rerender(e(Harness, { dialogOpen: false, drawerOpen: true, confirmOpen: false }))
    assert.equal(getOpenOverlayCount(), 1)
  } finally {
    await mounted.unmount()
    unsub()
  }
  assert.equal(getOpenOverlayCount(), 0)
  assert.ok(notifications.includes(1) && notifications.includes(3) && notifications.at(-1) === 0)
})
