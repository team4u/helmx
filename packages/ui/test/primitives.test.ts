/**
 * @helmx/ui layout and core primitive tests (real React SSR renderToString):
 * - Screen / ScreenSection / ScreenToolbar / DataTable / KvGrid / StatusLight /
 *   Button / Badge / Stack / Field / Input / Card / SelectCard / List / MonoId
 *   are exported from @helmx/ui and bidirectionally locked against UI_SHARED_EXPORTS;
 * - SSR safe: renderToString renders directly with zero browser side effects;
 * - UiScope stamps data-plugin-id on Screen when scoped and omits it otherwise.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Window } from 'happy-dom'
import * as React from 'react'
import { Fragment } from 'react'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import * as HelmxUi from '../src/index.js'
import { Screen, ScreenFrame, ScreenSection, ScreenToolbar, DataTable, KvGrid } from '../src/primitives.js'
import { ScreenHostContext } from '../src/screen-host.js'
import { UiScope } from '../src/UiScope.js'
import { StatusLight } from '../src/primitives/StatusLight.js'
import {
  STATUS_LIGHT_PRIORITY,
  STATUS_LIGHT_TONES,
  isKnownStatusLightStatus,
  normalizeStatusLightTone,
  statusLightDotClass,
} from '../src/primitives/status-light-model.js'
import { Button, IconButton } from '../src/primitives/Button.js'
import { Badge, MonoId } from '../src/primitives/InlineTags.js'
import { Stack } from '../src/primitives/LayoutPrimitives.js'
import { Input, Textarea } from '../src/primitives/Input.js'
import { Field, HelperText, ErrorText } from '../src/primitives/Field.js'
import { Card, SelectCard, CardGrid } from '../src/primitives/Card.js'
import { List, ListRow } from '../src/primitives/List.js'
import { Tabs, TabsList, TabsTrigger, TabCount } from '../src/primitives/Tabs.js'
import { Select, MultiSelect } from '../src/primitives/Select.js'
import { Switch, Checkbox } from '../src/primitives/ToggleControls.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).React = React

test('layout primitives are in @helmx/ui and UI_SHARED_EXPORTS, and every manifest symbol is really exported', () => {
  for (const name of ['Screen', 'ScreenSection', 'ScreenToolbar', 'DataTable', 'KvGrid', 'List', 'ListRow', 'TabCount', 'ModalDialog', 'Kbd']) {
    assert.ok(
      (UI_SHARED_EXPORTS as readonly string[]).includes(name),
      `UI_SHARED_EXPORTS must include ${name}`,
    )
    assert.ok(
      typeof HelmxUi[name as keyof typeof HelmxUi] === 'function' ||
        typeof HelmxUi[name as keyof typeof HelmxUi] === 'object',
      `@helmx/ui must really export ${name}`,
    )
  }
  const exportedNames = new Set(Object.keys(HelmxUi))
  for (const name of UI_SHARED_EXPORTS) {
    assert.ok(exportedNames.has(name), `@helmx/ui is missing manifest symbol ${name} (UI_SHARED_EXPORTS drifted from the implementation)`)
  }
})

test('Screen: header composition renders screen-container / screen-header / screen-heading(title+subtitle) / actions siblings (SSR)', () => {
  const html = renderToString(
    e(
      Screen,
      {
        title: 'Task Center',
        subtitle: '3 items',
        actions: e('button', { type: 'button' }, 'Refresh'),
      },
      e('div', { 'data-testid': 'body' }, 'Body'),
    ),
  )
  assert.match(html, /screen-container/)
  assert.match(html, /screen-header/)
  assert.match(html, /screen-heading/)
  assert.match(html, /screen-title/)
  assert.match(html, /screen-subtitle/)
  assert.match(html, /Task Center/)
  assert.match(html, /3 items/)

  const win = new Window()
  win.document.body.innerHTML = html
  const header = win.document.body.querySelector('.screen-header')
  assert.ok(header !== null, '.screen-header must be rendered')
  const children = Array.from(header.children)
  assert.equal(children.length, 2, '.screen-header contains only two direct children: .screen-heading on the left and .stack-row on the right')
  assert.equal(children[0]!.className, 'screen-heading')
  assert.equal(children[1]!.className, 'stack-row')
  assert.equal(children[0]!.querySelector('.screen-title')?.textContent, 'Task Center')
  assert.equal(children[0]!.querySelector('.screen-subtitle')?.textContent, '3 items')
  assert.ok(children[0]!.querySelector('.stack-row') === null, 'actions must not be wrapped into .screen-heading')
  assert.equal(children[1]!.querySelector('button')?.textContent, 'Refresh')

  const subOnly = renderToString(
    e(Screen, { subtitle: 'Subtitle only', actions: e('button', { type: 'button' }, 'Act') }),
  )
  win.document.body.innerHTML = subOnly
  const subHeader = win.document.body.querySelector('.screen-header')!
  assert.equal(subHeader.children[0]!.className, 'screen-heading')
  assert.ok(subHeader.children[0]!.querySelector('.screen-title') === null)
  assert.equal(subHeader.children[0]!.querySelector('.screen-subtitle')?.textContent, 'Subtitle only')
  assert.equal(subHeader.children[1]!.className, 'stack-row')

  const actionsOnly = renderToString(
    e(Screen, { actions: e('button', { type: 'button' }, 'New') }),
  )
  win.document.body.innerHTML = actionsOnly
  const actHeader = win.document.body.querySelector('.screen-header')!
  assert.equal(actHeader.children.length, 2)
  assert.equal(actHeader.children[0]!.className, 'screen-heading')
  assert.equal(actHeader.children[1]!.className, 'stack-row')
  void win.close()
})

test('Screen: a passed header replaces the default header entirely; with everything omitted no header is rendered', () => {
  const custom = renderToString(
    e(Screen, { header: e('div', { className: 'my-header' }, 'Custom') }, e('div', null, 'x')),
  )
  assert.match(custom, /my-header/)
  assert.doesNotMatch(custom, /screen-header/, 'a custom header must not double-render the default header')

  const bare = renderToString(e(Screen, null, e('div', null, 'x')))
  assert.match(bare, /screen-container/)
  assert.doesNotMatch(bare, /screen-header/, 'no header is rendered without title/subtitle/actions/header')
})

test('Screen: ScreenHostContext(hosted=true) omits duplicate title and collapses empty header structurally (SSR)', () => {
  const win = new Window()

  const titleOnly = renderToString(
    e(
      ScreenHostContext.Provider,
      { value: { hosted: true } },
      e(Screen, { title: 'Duplicate Title' }, e('div', null, 'body')),
    ),
  )
  win.document.body.innerHTML = titleOnly
  assert.ok(win.document.body.querySelector('.screen-header') === null, 'hosted title-only Screen must not render .screen-header')
  assert.ok(win.document.body.querySelector('.screen-title') === null, 'hosted title-only Screen must not render .screen-title')
  assert.equal(win.document.body.querySelector('.screen-container')?.getAttribute('data-screen-layout'), 'contained')

  const withSubAndActions = renderToString(
    e(
      ScreenHostContext.Provider,
      { value: { hosted: true } },
      e(
        Screen,
        {
          title: 'Duplicate Title',
          subtitle: '3 active rules',
          actions: e('button', { type: 'button' }, 'Reload'),
        },
        e('div', null, 'body'),
      ),
    ),
  )
  win.document.body.innerHTML = withSubAndActions
  const header = win.document.body.querySelector('.screen-header')
  assert.ok(header !== null, 'hosted Screen with subtitle/actions still renders .screen-header')
  assert.ok(header.querySelector('.screen-title') === null, 'hosted Screen omits duplicate .screen-title')
  assert.equal(header.querySelector('.screen-subtitle')?.textContent, '3 active rules')
  assert.equal(header.querySelector('.stack-row button')?.textContent, 'Reload')

  const actionsOnlyHosted = renderToString(
    e(
      ScreenHostContext.Provider,
      { value: { hosted: true } },
      e(
        Screen,
        {
          title: 'Duplicate Title',
          actions: e('button', { type: 'button' }, 'Create'),
        },
        e('div', null, 'body'),
      ),
    ),
  )
  win.document.body.innerHTML = actionsOnlyHosted
  assert.ok(win.document.body.querySelector('.screen-title') === null)
  assert.equal(win.document.body.querySelector('.screen-header .stack-row button')?.textContent, 'Create')

  const customHosted = renderToString(
    e(
      ScreenHostContext.Provider,
      { value: { hosted: true } },
      e(Screen, { header: e('div', { className: 'custom-hosted-header' }, 'Custom'), layout: 'full-bleed' }, e('div', null, 'body')),
    ),
  )
  win.document.body.innerHTML = customHosted
  assert.equal(win.document.body.querySelector('.custom-hosted-header')?.textContent, 'Custom')
  assert.equal(win.document.body.querySelector('.screen-container')?.getAttribute('data-screen-layout'), 'full-bleed')

  let ssrSidebarHosted: { hosted: boolean; closeMobileSidebar?: () => void } | undefined
  function SsrSidebarProbe(): React.ReactNode {
    ssrSidebarHosted = HelmxUi.useScreenSidebarHosted()
    return e('div', { className: 'ssr-probe' }, String(ssrSidebarHosted.hosted))
  }
  const ssrSidebar = renderToString(
    e(
      ScreenHostContext.Provider,
      { value: { hosted: true, sidebarSlot: null } },
      e(
        Screen,
        { title: 'Notes', sidebarTitle: 'Notes Tree', sidebar: e('nav', null, 'Tree') },
        e(SsrSidebarProbe),
      ),
    ),
  )
  assert.deepEqual(ssrSidebarHosted, { hosted: false })
  assert.doesNotMatch(ssrSidebar, /helmx-screen-sidebar-portal/, 'SSR without sidebarSlot never touches portal markup')
  assert.match(ssrSidebar, /ssr-probe/, 'SSR body renders normally alongside sidebar prop')

  void win.close()
})

test('ScreenSection: an optional title renders screen-section / screen-section-title', () => {
  const withTitle = renderToString(e(ScreenSection, { title: 'Cron Jobs', titleExtra: '2 items' }, e('div', null, 'x')))
  assert.match(withTitle, /screen-section(?!-)/)
  assert.match(withTitle, /screen-section-title/)
  assert.match(withTitle, /Cron Jobs/)
  const noTitle = renderToString(e(ScreenSection, null, e('div', null, 'x')))
  assert.doesNotMatch(noTitle, /screen-section-title/)
})

test('ScreenToolbar: main area and right-aligned actions cluster render on one .screen-toolbar row (SSR)', () => {
  const html = renderToString(
    e(
      ScreenToolbar,
      { label: 'Pane filters', className: 'demo-filters', actions: e(Button, null, 'Reload') },
      e('div', { className: 'search-box' }, 'search'),
    ),
  )
  assert.match(html, /screen-toolbar demo-filters/)
  assert.match(html, /screen-toolbar-actions/)
  assert.match(html, /aria-label="Pane filters"/)
  const noActions = renderToString(e(ScreenToolbar, null, e('div', { className: 'search-box' }, 'search')))
  assert.doesNotMatch(noActions, /screen-toolbar-actions/)
})

test('DataTable: the loading state renders the unified loading row (role=status) and not children', () => {
  const html = renderToString(
    e(DataTable, {
      loading: true,
      loadingLabel: 'Loading rows…',
      columns: 3,
      children: e('thead', null, e('tr', null, e('th', null, 'a'))),
    }),
  )
  assert.match(html, /helmx-table-wrap/)
  assert.match(html, /helmx-table/)
  assert.match(html, /loading-state/)
  assert.match(html, /role="status"/)
  assert.match(html, /Loading rows…/)
  assert.doesNotMatch(html, /<thead/)
})

test('DataTable: without explicit columns the colSpan is inferred from the single thead including Fragments (with cell colSpans)', () => {
  const html = renderToString(
    e(
      DataTable,
      {
        loading: true,
        children: e(
          'thead',
          null,
          e('tr', null, e('th', { colSpan: 2 }, 'Group'), e(Fragment, { key: 'status' }, e('th', null, 'Status'))),
        ),
      },
    ),
  )
  assert.match(html, /<td colSpan="3">/)
})

test('DataTable: the empty state renders the .table-empty placeholder row; the data state passes children through', () => {
  const empty = renderToString(
    e(DataTable, {
      empty: true,
      columns: 2,
      emptyLabel: 'No records',
      children: e('thead', null, 'h'),
    }),
  )
  assert.match(empty, /table-empty/)
  assert.match(empty, /empty-state empty-state-compact/)
  assert.match(empty, /empty-state-title/)
  assert.match(empty, /No records/)
  assert.doesNotMatch(empty, /<thead/)

  const data = renderToString(
    e(DataTable, {
      label: 'Tasks',
      children: [
        e('thead', { key: 'head' }, e('tr', null, e('th', null, 'ID'), e('th', null, 'Name'))),
        e('tbody', { key: 'body' }, e('tr', null, e('td', null, '1'), e('td', null, 'Task one'))),
      ],
    }),
  )
  assert.match(data, /<thead/)
  assert.match(data, /Task one/)
  assert.match(data, /aria-label="Tasks"/)
})

test('KvGrid: items render as paired kv-grid direct children by key/value', () => {
  const html = renderToString(
    e(KvGrid, {
      items: [
        { key: 'Cron jobs', value: 2 },
        { key: 'Webhook endpoints', value: 1 },
      ],
    }),
  )
  assert.match(html, /kv-grid/)
  assert.match(html, /kv-key/)
  assert.match(html, /kv-val/)
  assert.match(html, /Cron jobs/)
  assert.match(html, /Webhook endpoints/)
})

test('StatusLight: renders dot-only; the label is a screen-reader accessible name, never visible text', () => {
  const html = renderToString(e(StatusLight, { status: 'running', label: 'Running' }))
  assert.match(html, /helmx-status-light helmx-status-light-working/)
  assert.match(html, /status-dot status-dot-working/)
  assert.equal((html.match(/status-dot /g) ?? []).length, 1, 'exactly one dot')
  assert.match(html, /role="img"/)
  assert.match(html, /aria-label="Running"/)
  assert.match(html, /helmx-sr-only">Running</)
  assert.doesNotMatch(html, /helmx-status-light-label/)
})

test('StatusLight: settled and neutral tones map honestly (completed/aborted/skipped/offline/unknown)', () => {
  assert.match(renderToString(e(StatusLight, { status: 'completed' })), /helmx-status-light-done/)
  assert.match(renderToString(e(StatusLight, { status: 'error' })), /status-dot-error/)
  const aborted = renderToString(e(StatusLight, { status: 'aborted', label: 'Aborted' }))
  assert.match(aborted, /status-dot-aborted/)
  assert.doesNotMatch(aborted, /helmx-status-light-idle/)
  assert.match(renderToString(e(StatusLight, { status: 'skipped' })), /status-dot-pending/)
  assert.match(renderToString(e(StatusLight, { status: 'offline' })), /helmx-status-light-idle/)
  assert.match(renderToString(e(StatusLight, { status: 'weird-state' })), /helmx-status-light-pending/)
})

test('StatusLight: without a label the raw status word becomes the accessible-name fallback; extra className is appended; non-string labels keep the sr-only text', () => {
  const html = renderToString(e(StatusLight, { status: 'blocked', className: 'tray-status' }))
  assert.match(html, /helmx-status-light helmx-status-light-blocked tray-status/)
  assert.match(html, /status-dot status-dot-blocked/)
  assert.match(html, /aria-label="blocked"/)
  assert.doesNotMatch(html, /helmx-sr-only/)
  const richLabel = renderToString(e(StatusLight, { status: 'done', label: e('em', undefined, 'Done') }))
  assert.match(richLabel, /helmx-sr-only"><em[^>]*>Done<\/em>/)
  assert.equal(typeof normalizeStatusLightTone, 'function')
  assert.equal(statusLightDotClass('failed'), 'status-dot status-dot-error')
})

test.each([
  ['RUNNING', 'working'],
  ['background', 'background'],
  ['superseded', 'aborted'],
  ['queued', 'pending'],
  [undefined, 'pending'],
  ['', 'pending'],
  ['connected', 'done'],
  ['disconnected', 'idle'],
  ['constructor', 'pending'],
  ['toString', 'pending'],
] as const)('normalizeStatusLightTone(%s) -> %s', (raw, expected) => {
  assert.equal(normalizeStatusLightTone(raw), expected)
})

test('statusLightDotClass maps background tone honestly', () => {
  assert.equal(statusLightDotClass('background'), 'status-dot status-dot-background')
})

test('Screen: layout defaults to contained, supports full-bleed, and stamps data-plugin-id inside UiScope only', () => {
  const hostDefault = renderToString(e(Screen, { title: 'Overview' }, e('div', null, 'Body')))
  assert.match(hostDefault, /data-screen-layout="contained"/)
  assert.doesNotMatch(hostDefault, /data-plugin-id/, 'host Screen outside UiScope must omit data-plugin-id')

  const fullBleed = renderToString(e(Screen, { layout: 'full-bleed', className: 'canvas-screen' }, e('div', null, 'Canvas')))
  assert.match(fullBleed, /data-screen-layout="full-bleed"/)
  assert.match(fullBleed, /class="screen-container canvas-screen"/)

  const scopedScreen = renderToString(
    e(
      UiScope,
      { scopeId: 'builtin:herdr' },
      e(Screen, { layout: 'full-bleed' }, e('div', null, 'Grid')),
    ),
  )
  assert.match(scopedScreen, /data-screen-layout="full-bleed"/)
  assert.match(scopedScreen, /data-plugin-id="builtin:herdr"/)
})

test('StatusLight: explicit tone mode, connection aliases, pure exports, and prototype-safe predicate', () => {
  assert.deepEqual([...STATUS_LIGHT_TONES], ['working', 'background', 'blocked', 'done', 'failed', 'aborted', 'pending', 'idle'])
  assert.equal(HelmxUi.STATUS_LIGHT_TONES, STATUS_LIGHT_TONES)
  assert.equal(HelmxUi.normalizeStatusLightTone, normalizeStatusLightTone)
  assert.equal(HelmxUi.isKnownStatusLightStatus, isKnownStatusLightStatus)
  assert.equal(HelmxUi.STATUS_LIGHT_PRIORITY, STATUS_LIGHT_PRIORITY)
  // Single aggregation table: needs attention > fresh result > in flight; resting tones never compete.
  assert.deepEqual(
    [...STATUS_LIGHT_TONES].sort((a, b) => STATUS_LIGHT_PRIORITY[b]! - STATUS_LIGHT_PRIORITY[a]!),
    ['failed', 'blocked', 'done', 'working', 'background', 'aborted', 'pending', 'idle'],
  )
  assert.deepEqual(
    [...STATUS_LIGHT_TONES].filter((tone) => STATUS_LIGHT_PRIORITY[tone] === 0).sort(),
    ['aborted', 'idle', 'pending'],
  )
  for (const tone of STATUS_LIGHT_TONES) assert.equal(typeof STATUS_LIGHT_PRIORITY[tone], 'number')

  for (const [raw, known] of [
    ['connected', true],
    ['RUNNING', true],
    ['background', true],
    ['weird-state', false],
    ['constructor', false],
    ['', false],
    [undefined, false],
  ] as const) {
    assert.equal(isKnownStatusLightStatus(raw), known)
  }

  const bgStatusHtml = renderToString(
    e(StatusLight, {
      tone: 'background',
      size: 'sm',
      role: 'status',
      title: 'Idle · background task: 1 running',
      'aria-label': 'Idle · background task: 1 running',
    }),
  )
  assert.match(bgStatusHtml, /helmx-status-light helmx-status-light-sm helmx-status-light-background/)
  assert.match(bgStatusHtml, /status-dot status-dot-background/)
  assert.match(bgStatusHtml, /role="status"/)
  assert.match(bgStatusHtml, /title="Idle · background task: 1 running"/)
  assert.match(bgStatusHtml, /aria-label="Idle · background task: 1 running"/)

  const bgDecorativeHtml = renderToString(
    e(StatusLight, {
      tone: 'background',
      size: 'sm',
      decorative: true,
      title: 'Idle · background task: 1 running',
    }),
  )
  assert.match(bgDecorativeHtml, /helmx-status-light helmx-status-light-sm helmx-status-light-background/)
  assert.match(bgDecorativeHtml, /status-dot status-dot-background/)
  assert.match(bgDecorativeHtml, /aria-hidden="true"/)
  assert.match(bgDecorativeHtml, /title="Idle · background task: 1 running"/)
  assert.doesNotMatch(bgDecorativeHtml, /role=/)
  assert.doesNotMatch(bgDecorativeHtml, /helmx-sr-only/)

  const withLabel = renderToString(e(StatusLight, { tone: 'done', label: 'Connected' }))
  assert.match(withLabel, /data-tone="done"/)
  assert.match(withLabel, /aria-label="Connected"/)
  assert.match(withLabel, /helmx-sr-only">Connected<\/span>/)

  const withAriaOnly = renderToString(e(StatusLight, { tone: 'blocked', 'aria-label': 'Degraded link' }))
  assert.match(withAriaOnly, /data-tone="blocked"/)
  assert.match(withAriaOnly, /aria-label="Degraded link"/)
  assert.doesNotMatch(withAriaOnly, /helmx-sr-only/)

  const richToneHtml = renderToString(
    e(StatusLight, { tone: 'done', label: e('span', null, 'Connected') } as unknown as Parameters<typeof StatusLight>[0]),
  )
  const richDoc = new Window().document
  richDoc.body.innerHTML = richToneHtml
  const richImg = richDoc.querySelector('[role="img"]')
  const richSr = richDoc.querySelector('.helmx-sr-only')
  assert.ok(richImg !== null && richSr !== null)
  assert.ok(richSr.id.length > 0 && richImg.getAttribute('aria-labelledby') === richSr.id)
  assert.equal(richSr.textContent, 'Connected')

  const blankToneHtml = renderToString(e(StatusLight, { tone: 'failed', label: '   ' }))
  assert.match(blankToneHtml, /aria-label="failed"/)
  assert.doesNotMatch(blankToneHtml, /helmx-sr-only/)

  const emptyRichToneHtml = renderToString(
    e(StatusLight, { tone: 'done', 'aria-label': '   ', label: e('span', null) }),
  )
  assert.match(emptyRichToneHtml, /aria-label="done"/)
  assert.doesNotMatch(emptyRichToneHtml, /aria-labelledby=/)
  assert.doesNotMatch(emptyRichToneHtml, /helmx-sr-only/)
})

test('Button and IconButton: variants, sizes, pending busy state, and required accessible name (SSR)', () => {
  const defaultBtn = renderToString(e(Button, null, 'Save'))
  assert.match(defaultBtn, /<button[^>]*type="button"[^>]*class="btn btn-secondary"/)
  assert.match(defaultBtn, /<span class="btn-label">Save<\/span><\/button>/)

  const primarySm = renderToString(e(Button, { variant: 'primary', size: 'sm', pill: true, icon: 'check' }, 'Apply'))
  assert.match(primarySm, /class="btn btn-primary btn-sm btn-pill"/)
  assert.match(primarySm, /<svg/)

  const dangerSm = renderToString(e(Button, { variant: 'danger', size: 'sm' }, 'Delete'))
  assert.match(dangerSm, /class="btn btn-danger btn-sm"/)
  assert.doesNotMatch(dangerSm, /btn-danger-sm/)

  const pendingBtn = renderToString(e(Button, { variant: 'secondary', size: 'xs', icon: 'save', pending: true, 'aria-busy': false }, 'Saving'))
  assert.match(pendingBtn, /class="btn btn-secondary btn-xs"/)
  assert.match(pendingBtn, /disabled=""/)
  assert.match(pendingBtn, /aria-busy="true"/)
  assert.match(pendingBtn, /spin-slow/)

  const iconBtn = renderToString(e(IconButton, { icon: 'refresh-cw', label: 'Refresh', size: 'sm' }))
  assert.match(iconBtn, /class="btn btn-ghost btn-icon-sm"/)
  assert.match(iconBtn, /aria-label="Refresh"/)
  assert.match(iconBtn, /title="Refresh"/)

  const iconBtnPending = renderToString(e(IconButton, { icon: 'trash-2', 'aria-label': 'Remove', variant: 'danger', size: 'xs', pending: true, 'aria-busy': false }))
  assert.match(iconBtnPending, /class="btn btn-danger btn-icon-xs"/)
  assert.match(iconBtnPending, /aria-busy="true"/)
  assert.match(iconBtnPending, /spin-slow/)

  const iconBtnFallbackAria = renderToString(e(IconButton, { icon: 'x', label: '   ', 'aria-label': 'Close' }))
  assert.match(iconBtnFallbackAria, /aria-label="Close"/)
  assert.doesNotMatch(iconBtnFallbackAria, /title="/)
  assert.doesNotMatch(iconBtnFallbackAria, /aria-pressed=/)

  const inlineBtn = renderToString(e(Button, { variant: 'inline', icon: 'chevron-down' }, 'Expand'))
  assert.match(inlineBtn, /class="btn btn-inline"/)
  assert.match(inlineBtn, /width="11"/)
  assert.match(inlineBtn, /<\/svg><span class="btn-label">Expand<\/span><\/button>/)

  const arrayTextBtn = renderToString(e(Button, { icon: 'external-link' }, 'Open ', 42))
  assert.match(arrayTextBtn, /<span class="btn-label">Open [\s\S]*42<\/span><\/button>/)

  for (const emptyChild of ['', false, null, [false, '']]) {
    const iconOnlyLabel = renderToString(e(Button, { icon: 'check', 'aria-label': 'Only icon' }, emptyChild))
    assert.doesNotMatch(iconOnlyLabel, /btn-label/, 'empty/falsy children must not emit .btn-label ghost flex item')
  }

  const paneActionBtn = renderToString(
    e(Button, { icon: 'refresh-cw', size: 'sm' }, e('span', { className: 'pane-action-label' }, 'Refresh')),
  )
  assert.match(paneActionBtn, /<\/svg><span class="pane-action-label">Refresh<\/span><\/button>/)
  assert.doesNotMatch(paneActionBtn, /btn-label/)

  const activeToggle = renderToString(e(IconButton, { icon: 'list-filter', label: 'Filter', size: 'xs', active: true }))
  assert.match(activeToggle, /class="btn btn-ghost btn-icon-xs is-active"/)
  assert.match(activeToggle, /aria-pressed="true"/)

  const inactiveToggle = renderToString(e(IconButton, { icon: 'list-filter', label: 'Filter', size: 'xs', active: false }))
  assert.match(inactiveToggle, /class="btn btn-ghost btn-icon-xs"/)
  assert.match(inactiveToggle, /aria-pressed="false"/)

  assert.throws(() => renderToString(e(IconButton, { icon: 'x', label: '' })), /non-empty/)
  assert.throws(() => renderToString(e(IconButton, { icon: 'x', label: '   ' })), /non-empty/)
  assert.throws(() => renderToString(e(IconButton, { icon: 'x', 'aria-label': '   ' })), /non-empty/)
})

test('Badge and Stack: static host classes without inline style hacks (SSR)', () => {
  const badgeHtml = renderToString(e(Badge, { tone: 'ok', icon: 'check', mono: true }, 'v1.2.3'))
  assert.match(badgeHtml, /class="badge badge-ok mono"/)
  assert.match(badgeHtml, /<span>v1\.2\.3<\/span>/)

  const stackHtml = renderToString(
    e(Stack, { direction: 'horizontal', gap: 'md', align: 'center', justify: 'between', wrap: true, inline: true }, 'A', 'B'),
  )
  assert.match(
    stackHtml,
    /class="helmx-stack helmx-stack-inline helmx-stack-horizontal helmx-stack-gap-md helmx-stack-align-center helmx-stack-justify-between helmx-stack-wrap"/,
  )
  assert.doesNotMatch(stackHtml, /style=/)
})

test('Field, Input, Textarea, Select, MultiSelect, Switch, Checkbox: FieldContext wiring and non-wrapping labels (SSR)', () => {
  const inputFieldHtml = renderToString(
    e(
      Field,
      { label: 'API Key', hint: 'Stored encrypted', error: 'Key is required', required: true },
      e(Input, { size: 'sm', mono: true, 'aria-describedby': 'custom-note', value: '', readOnly: true }),
    ),
  )
  const doc = new Window().document
  doc.body.innerHTML = inputFieldHtml
  const label = doc.querySelector('label.helmx-field-label')
  const input = doc.querySelector('input.input.input-sm.mono')
  const errEl = doc.querySelector('p.helmx-error-text')
  const hintEl = doc.querySelector('p.helmx-helper-text')
  assert.ok(label !== null && input !== null && errEl !== null && hintEl !== null)
  assert.ok(!label.contains(input))
  assert.equal(label.getAttribute('for'), input.id)
  assert.equal(input.getAttribute('aria-invalid'), 'true')
  assert.equal(input.hasAttribute('required'), true)
  assert.equal(input.getAttribute('aria-describedby'), `custom-note ${errEl.id} ${hintEl.id}`)
  assert.equal(errEl.getAttribute('role'), null)

  const liveErrHtml = renderToString(e(ErrorText, { live: true }, 'Submit failed'))
  assert.match(liveErrHtml, /role="alert"/)
  const helperHtml = renderToString(e(HelperText, null, 'Optional note'))
  assert.match(helperHtml, /class="helmx-helper-text"/)

  const overrideHtml = renderToString(
    e(
      Field,
      { label: 'Notes', error: 'Too long', required: true },
      e(Textarea, { id: 'notes-custom', invalid: false, required: false, mono: true }),
    ),
  )
  const doc2 = new Window().document
  doc2.body.innerHTML = overrideHtml
  const textarea = doc2.querySelector('textarea.textarea.mono')
  assert.ok(textarea !== null)
  assert.equal(textarea.id, 'notes-custom')
  assert.equal(textarea.getAttribute('aria-invalid'), null)
  assert.equal(textarea.hasAttribute('required'), false)

  const controlsHtml = renderToString(
    e(
      Fragment,
      null,
      e(
        Field,
        { label: 'Region', error: 'Select a region', required: true },
        e(Select, { value: 'us', options: [{ value: 'us', label: 'US' }], onChange: () => {} }),
      ),
      e(
        Field,
        { label: 'Scopes', error: 'Pick at least one' },
        e(MultiSelect, {
          open: true,
          inline: true,
          value: [],
          options: [{ value: 'read', label: 'Read' }],
        }),
      ),
      e(
        Field,
        { label: 'Enable sync', hint: 'Runs hourly' },
        e(Switch, { checked: true, onChange: () => {} }),
      ),
      e(
        Field,
        { label: 'Notifications', htmlFor: false, error: 'Choose an option' },
        e(Checkbox, { checked: false, onChange: () => {}, label: 'Email alerts' }),
      ),
    ),
  )
  const doc3 = new Window().document
  doc3.body.innerHTML = controlsHtml
  const fields = [...doc3.querySelectorAll('.helmx-field')]
  assert.equal(fields.length, 4)

  const selectLabel = fields[0]!.querySelector('label.helmx-field-label')
  const selectTrigger = fields[0]!.querySelector('.helmx-select-trigger')
  assert.ok(selectLabel !== null && selectTrigger !== null)
  assert.equal(selectLabel.getAttribute('for'), selectTrigger.id)
  assert.equal(selectTrigger.getAttribute('aria-invalid'), 'true')
  assert.equal(selectTrigger.getAttribute('aria-required'), 'true')
  assert.ok((selectTrigger.getAttribute('aria-describedby') ?? '').includes('-error'))

  const multiTrigger = fields[1]!.querySelector('.helmx-select-trigger')
  const multiOption = fields[1]!.querySelector('[role="option"]')
  const multiVisualCheck = fields[1]!.querySelector('.helmx-select-multi-check')
  assert.ok(multiTrigger !== null && multiOption !== null && multiVisualCheck !== null)
  assert.equal(multiTrigger.getAttribute('aria-invalid'), 'true')
  assert.ok(fields[1]!.querySelector('[role="option"] [role="checkbox"]') === null)
  assert.equal(multiVisualCheck.getAttribute('aria-hidden'), 'true')
  assert.equal(multiVisualCheck.getAttribute('aria-invalid'), null)

  const switchLabel = fields[2]!.querySelector('label.helmx-field-label')
  const switchBtn = fields[2]!.querySelector('[role="switch"]')
  assert.ok(switchLabel !== null && switchBtn !== null)
  assert.equal(switchLabel.getAttribute('for'), switchBtn.id)
  assert.ok((switchBtn.getAttribute('aria-describedby') ?? '').includes('-hint'))

  assert.equal(fields[3]!.getAttribute('role'), 'group')
  const groupSpan = fields[3]!.querySelector('span.helmx-field-label')
  assert.ok(groupSpan !== null)
  assert.equal(fields[3]!.getAttribute('aria-labelledby'), groupSpan.id)
  const checkboxEl = fields[3]!.querySelector('[role="checkbox"]')
  assert.ok(checkboxEl !== null)
  assert.equal(checkboxEl.getAttribute('aria-invalid'), 'true')
  assert.equal(fields[3]!.querySelectorAll('label label').length, 0)
})

test('Card, SelectCard, CardGrid, and MonoId: accessible landmarks, sibling actions, and truncation (SSR)', () => {
  const cardHtml = renderToString(
    e(
      Card,
      {
        variant: 'subtle',
        tone: 'danger',
        title: 'Danger Zone',
        subtitle: 'Irreversible actions',
        actions: e(Button, { variant: 'danger', size: 'sm' }, 'Delete'),
        footer: e('span', null, 'Requires confirmation'),
      },
      e('p', null, 'Removes all stored tokens.'),
    ),
  )
  const doc = new Window().document
  doc.body.innerHTML = cardHtml
  const section = doc.querySelector('section.helmx-card.helmx-card-subtle.helmx-card-danger')
  const heading = doc.querySelector('h3.helmx-card-title')
  assert.ok(section !== null && heading !== null)
  assert.equal(section.getAttribute('aria-labelledby'), heading.id)

  const gridHtml = renderToString(
    e(
      CardGrid,
      { minWidth: 'sm', gap: 'lg' },
      e(
        SelectCard,
        {
          title: 'vmi-bot',
          subtitle: 'Sync connector',
          selected: true,
          tone: 'warn',
          actions: e(Switch, { checked: true, onChange: () => {}, 'aria-label': 'Toggle vmi-bot' }),
          footer: e(MonoId, { value: 'bot_1234567890abcdef', display: 'bot_1234...cdef' }),
          onSelect: () => {},
        },
        e('p', null, 'Body text'),
      ),
    ),
  )
  const doc2 = new Window().document
  doc2.body.innerHTML = gridHtml
  const grid = doc2.querySelector('.helmx-card-grid.helmx-card-grid-sm.helmx-card-grid-gap-lg')
  const article = doc2.querySelector('article.helmx-select-card.is-selected.helmx-select-card-warn')
  const trigger = doc2.querySelector('button.helmx-select-card-trigger')
  const switchBtn = doc2.querySelector('[role="switch"]')
  const monoCode = doc2.querySelector('code.helmx-mono-id-code')
  const copyBtn = doc2.querySelector('button.helmx-mono-id-copy')
  assert.ok(grid !== null && article !== null && trigger !== null && switchBtn !== null && monoCode !== null && copyBtn !== null)
  assert.equal(trigger.getAttribute('aria-pressed'), 'true')
  assert.ok(!trigger.contains(switchBtn))
  assert.equal(article.getAttribute('role'), null)
  assert.equal(monoCode.getAttribute('title'), 'bot_1234567890abcdef')
  assert.equal(monoCode.textContent, 'bot_1234...cdef')

  const plainMono = renderToString(e(MonoId, { value: 'id-999', copyable: false }))
  assert.match(plainMono, /helmx-mono-id-code/)
  assert.doesNotMatch(plainMono, /helmx-mono-id-copy/)
})

test('Input prefix/suffix: renders .helmx-input-wrap with FieldContext wiring, invalid/disabled states, and mono styling (SSR)', () => {
  const html = renderToString(
    e(
      Field,
      { label: 'Tier ID', hint: 'Lowercase slug', error: 'Already exists', required: true },
      e(Input, {
        size: 'sm',
        mono: true,
        prefix: 'tier/',
        suffix: 'v1',
        value: 'coder',
        readOnly: true,
        className: 'custom-wrap',
        inputClassName: 'custom-inner',
      }),
    ),
  )
  const win = new Window()
  win.document.body.innerHTML = html
  const label = win.document.querySelector('label.helmx-field-label')
  const wrap = win.document.querySelector('.helmx-input-wrap.helmx-input-wrap-sm.mono.is-invalid.custom-wrap')
  const input = win.document.querySelector('input.helmx-input-inner.mono.custom-inner')
  const prefixEl = win.document.querySelector('.helmx-input-prefix')
  const suffixEl = win.document.querySelector('.helmx-input-suffix')
  assert.ok(label !== null && wrap !== null && input !== null && prefixEl !== null && suffixEl !== null)
  assert.equal(label.getAttribute('for'), input.id)
  assert.equal(input.getAttribute('aria-invalid'), 'true')
  assert.equal(input.hasAttribute('required'), true)
  assert.ok((input.getAttribute('aria-describedby') ?? '').includes('-error'))
  assert.equal(prefixEl.textContent, 'tier/')
  assert.equal(suffixEl.textContent, 'v1')
  void win.close()
})

test('TabCount: renders lightweight inline tabular-nums count inside Tabs pills (SSR)', () => {
  assert.ok(Tabs.Count === TabCount)
  const html = renderToString(
    e(
      Tabs,
      { value: 'all', variant: 'pills', size: 'sm' },
      e(
        TabsList,
        { 'aria-label': 'Categories' },
        e(TabsTrigger, { value: 'all' }, e('span', null, 'All'), e(TabCount, null, 12)),
      ),
    ),
  )
  assert.match(html, /helmx-tabs-pills helmx-tabs-sm/)
  assert.match(html, /class="helmx-tab-count tabular-nums">12<\/span>/)
})

test('SelectCard: icon, badges, right-aligned status, and description slots promote catalog card anatomy cleanly (SSR)', () => {
  const html = renderToString(
    e(SelectCard, {
      icon: 'server',
      title: 'gpu-box',
      badges: e(Badge, { tone: 'neutral' }, 'Local'),
      status: e(StatusLight, { tone: 'done', label: 'Online' }),
      subtitle: 'node-gpu-01',
      description: 'Primary remote build node with 8 GPUs.',
      actions: e(IconButton, { icon: 'more-horizontal', label: 'Node actions', size: 'xs' }),
      footer: e(Badge, { tone: 'neutral', mono: true }, 'bash'),
      selected: false,
      onSelect: () => {},
    }),
  )
  const win = new Window()
  win.document.body.innerHTML = html
  const header = win.document.querySelector('.helmx-select-card-header')
  const trigger = win.document.querySelector('button.helmx-select-card-trigger')
  const iconBox = win.document.querySelector('.helmx-select-card-icon')
  const badges = win.document.querySelector('.helmx-select-card-badges')
  const statusSlot = win.document.querySelector('.helmx-select-card-status')
  const desc = win.document.querySelector('.helmx-select-card-desc')
  const actionBtn = win.document.querySelector('.helmx-card-actions button')
  assert.ok(header !== null && trigger !== null && iconBox !== null && badges !== null && statusSlot !== null && desc !== null && actionBtn !== null)
  assert.ok(iconBox.querySelector('svg') !== null)
  assert.ok(trigger.contains(iconBox) && trigger.contains(badges))
  assert.ok(!trigger.contains(statusSlot) && !trigger.contains(actionBtn))
  assert.deepEqual(
    [...header.children].map((el) => el.classList[0]),
    ['helmx-select-card-trigger', 'helmx-select-card-status', 'helmx-card-actions'],
  )
  assert.equal(desc.textContent, 'Primary remote build node with 8 GPUs.')
  void win.close()
})

test('List and ListRow: hairline roster list slots, right-aligned status, interactive sibling a11y, tones, and static rows (SSR)', () => {
  const html = renderToString(
    e(
      List,
      { density: 'compact', label: 'Model tiers' },
      e(ListRow, {
        title: 'tier/coder',
        meta: e('code', null, 'claude-sonnet'),
        description: 'Fast coding tier',
        trailing: e(Switch, { checked: true, onChange: () => {}, 'aria-label': 'Enable coder' }),
        status: e(StatusLight, { tone: 'done', label: 'Available' }),
        actions: e(IconButton, { icon: 'trash-2', label: 'Delete coder', size: 'xs' }),
        selected: true,
        tone: 'warn',
        onSelect: () => {},
      }),
      e(
        ListRow,
        {
          title: 'Starter template',
          meta: 'tpl-1',
          tone: 'danger',
          interactive: false,
          trailing: e(Button, { size: 'xs' }, 'Apply'),
          status: e(StatusLight, { tone: 'idle', label: 'Idle' }),
        },
        e('div', { className: 'extra-chips' }, 'tier/fast'),
      ),
    ),
  )
  const win = new Window()
  win.document.body.innerHTML = html
  const list = win.document.querySelector('[role="list"].helmx-list.helmx-list-compact')
  assert.ok(list !== null)
  assert.equal(list.getAttribute('aria-label'), 'Model tiers')

  const rows = [...list.querySelectorAll('[role="listitem"].helmx-list-row')]
  assert.equal(rows.length, 2)

  const row1 = rows[0]!
  assert.ok(row1.classList.contains('helmx-list-row-interactive'))
  assert.ok(row1.classList.contains('is-selected'))
  assert.ok(row1.classList.contains('helmx-list-row-warn'))
  const line1 = row1.querySelector('.helmx-list-row-line')!
  assert.deepEqual(
    [...line1.children].map((el) => el.classList[0]),
    ['helmx-list-row-trigger', 'helmx-list-row-trailing', 'helmx-list-row-status', 'helmx-list-row-actions'],
  )
  const trigger1 = row1.querySelector('button.helmx-list-row-trigger.helmx-list-row-cols-3')
  const switch1 = row1.querySelector('[role="switch"]')
  const status1 = row1.querySelector('.helmx-list-row-status .helmx-status-light-done')
  const delBtn1 = row1.querySelector('.helmx-list-row-actions button')
  assert.ok(trigger1 !== null && switch1 !== null && status1 !== null && delBtn1 !== null)
  assert.equal(trigger1.getAttribute('aria-pressed'), 'true')
  assert.ok(!trigger1.contains(switch1))
  assert.ok(!trigger1.contains(status1))
  assert.ok(!trigger1.contains(delBtn1))

  const row2 = rows[1]!
  assert.ok(!row2.classList.contains('helmx-list-row-interactive'))
  assert.ok(row2.classList.contains('helmx-list-row-danger'))
  assert.ok(row2.querySelector('button.helmx-list-row-trigger') === null)
  assert.ok(row2.querySelector('.helmx-list-row-static.helmx-list-row-cols-2') !== null)
  assert.ok(row2.querySelector('.helmx-list-row-status .helmx-status-light-idle') !== null)
  assert.equal(row2.querySelector('.helmx-list-row-extra .extra-chips')?.textContent, 'tier/fast')
  void win.close()
})

test('Screen: unified topbar + sticky hairline toolbar + banner + overlays shell (SSR)', () => {
  const html = renderToString(
    e(
      Screen,
      {
        topbar: true,
        dataView: 'skill-center',
        className: 'skill-center',
        icon: 'sparkles',
        title: 'Skills',
        actions: e(Button, { size: 'sm' }, 'Refresh'),
        topbarEnd: e(IconButton, { icon: 'columns', label: 'Split', size: 'sm' }),
        toolbar: e(ScreenToolbar, { label: 'Skill filters' }, e('span', null, 'Filter bar')),
        banner: e('div', { className: 'diag-banner' }, 'Offline warning'),
        overlays: e('div', { className: 'drawer-overlay' }, 'Drawer'),
        bodyId: 'skills-panel',
        bodyRole: 'tabpanel',
      },
      e('div', { className: 'stage-body' }, 'Cards'),
    ),
  )
  const win = new Window()
  win.document.body.innerHTML = html
  const pane = win.document.querySelector('.helmx-pane.screen-pane.skill-center')
  assert.ok(pane !== null)
  assert.equal(pane.getAttribute('data-view'), 'skill-center')
  assert.ok(pane.querySelector('.pane-topbar .pane-title-group svg') !== null)
  assert.equal(pane.querySelector('.pane-topbar .pane-title')?.textContent, 'Skills')
  assert.equal(pane.querySelectorAll('.pane-topbar .pane-actions button').length, 2)
  const toolbarBar = pane.querySelector(':scope > .screen-toolbar-bar[data-screen-layout="contained"]')
  assert.ok(toolbarBar !== null)
  assert.equal(toolbarBar.querySelector('.screen-toolbar')?.getAttribute('aria-label'), 'Skill filters')
  const hostBody = pane.querySelector(':scope > .screen-host-body#skills-panel[role="tabpanel"]')
  assert.ok(hostBody !== null)
  assert.equal(hostBody.querySelector('.screen-container > .screen-banner .diag-banner')?.textContent, 'Offline warning')
  assert.equal(hostBody.querySelector('.screen-container > .stage-body')?.textContent, 'Cards')
  assert.ok(pane.querySelector(':scope > .drawer-overlay') !== null)
  void win.close()
})

test('ScreenFrame: shared pane skeleton — topbar composition, optional .pane-actions, verbatim toolbar / stage / overlays, custom topbar, UiScope stamping (SSR)', () => {
  assert.equal(typeof HelmxUi.ScreenFrame, 'function', '@helmx/ui must really export ScreenFrame')
  assert.equal(
    (UI_SHARED_EXPORTS as readonly string[]).includes('ScreenFrame'),
    false,
    'ScreenFrame is a host-only shell building block (same as ScreenHostContext), never a plugin-facing manifest symbol',
  )

  // happy-dom elements are structurally consumed only (its `Element` class is not lib.dom's `Element`).
  const childClasses = (root: { readonly children: Iterable<{ className: string }> }): string[] => [...root.children].map((el) => el.className)

  // 1) Full composition: root > .pane-topbar (icon / title / subtitle / actions + topbarEnd) > toolbar > .screen-host-body > overlays
  const win = new Window()
  win.document.body.innerHTML = renderToString(
    e(
      ScreenFrame,
      {
        className: 'demo-frame',
        dataView: 'demo',
        icon: 'layers',
        title: 'Demo',
        subtitle: '3 items',
        actions: e('div', { className: 'host-actions-slot' }),
        topbarEnd: e(Button, { size: 'sm' }, 'Split'),
        toolbar: e('div', { className: 'screen-toolbar-bar', 'data-screen-layout': 'contained' }),
        bodyId: 'demo-body',
        bodyRole: 'tabpanel',
        overlays: e('div', { className: 'drawer-overlay' }, 'Drawer'),
      },
      e('div', { className: 'stage' }, 'Stage'),
    ),
  )
  const pane = win.document.querySelector('.helmx-pane.screen-pane.demo-frame')
  assert.ok(pane !== null)
  assert.equal(pane.getAttribute('data-view'), 'demo')
  assert.equal(pane.getAttribute('data-plugin-id'), null, 'outside UiScope the frame omits data-plugin-id')
  assert.deepEqual(childClasses(pane), ['pane-topbar', 'screen-toolbar-bar', 'screen-host-body', 'drawer-overlay'])
  const topbar = pane.querySelector(':scope > .pane-topbar')
  assert.ok(topbar?.querySelector('.pane-title-group svg') !== null, 'string icon resolves to HelmxIcon')
  assert.equal(topbar?.querySelector('.pane-title')?.textContent, 'Demo')
  assert.equal(topbar?.querySelector('.pane-title-group .screen-subtitle')?.textContent, '3 items')
  assert.ok(topbar?.querySelector('.pane-actions > .host-actions-slot + button') !== null, 'actions precede topbarEnd inside .pane-actions')
  assert.deepEqual(
    [...(pane.querySelector(':scope > .screen-toolbar-bar')?.children ?? [])].map((el) => el.className),
    [],
    'toolbar is laid out verbatim (no extra wrapper)',
  )
  const body = pane.querySelector(':scope > .screen-host-body#demo-body[role="tabpanel"][data-screen-host="true"]')
  assert.ok(body !== null, 'scroll stage carries the host body markers')
  assert.equal(body.firstElementChild?.className, 'stage', 'stage content is laid out verbatim (no .screen-container wrapper)')
  assert.equal(pane.querySelector(':scope > .drawer-overlay')?.textContent, 'Drawer')

  // 2) Bare frame: icon / subtitle / actions omitted → no .pane-actions row, no toolbar, no overlays; the scroll stage always exists
  win.document.body.innerHTML = renderToString(e(ScreenFrame, { title: 'Bare' }))
  const bare = win.document.querySelector('.helmx-pane.screen-pane')
  assert.ok(bare !== null)
  assert.deepEqual(childClasses(bare), ['pane-topbar', 'screen-host-body'])
  assert.ok(bare.querySelector('.pane-actions') === null, '.pane-actions is structural, never an empty placeholder')
  assert.ok(bare.querySelector('.pane-title-group svg') === null)
  assert.equal(bare.querySelector('.pane-title')?.textContent, 'Bare')
  assert.equal(bare.querySelector('.screen-host-body')?.childElementCount, 0)
  win.document.body.innerHTML = renderToString(e(ScreenFrame, { title: 'Trailing', topbarEnd: e(Button, { size: 'sm' }, 'Split') }))
  assert.ok(
    win.document.querySelector('.pane-topbar > .pane-actions > button') !== null,
    'topbarEnd alone still mounts .pane-actions',
  )

  // 3) Custom topbar node replaces the standard composition; the toolbar slot / stage / overlays skeleton is unchanged
  win.document.body.innerHTML = renderToString(
    e(
      ScreenFrame,
      { topbar: e('header', { className: 'custom-topbar' }), title: 'ignored', toolbar: e('div', { className: 'slot' }) },
      e('div', null, 'Stage'),
    ),
  )
  const custom = win.document.querySelector('.helmx-pane.screen-pane')
  assert.ok(custom !== null)
  assert.deepEqual(childClasses(custom), ['custom-topbar', 'slot', 'screen-host-body'])
  assert.ok(custom.querySelector('.pane-topbar') === null)
  assert.ok(custom.querySelector('.pane-title') === null)
  void win.close()

  // 4) Parity lock: <Screen topbar> and a bare ScreenFrame expose the identical child skeleton
  const splitButton = e(Button, { size: 'sm' }, 'Split')
  const viaScreen = renderToString(
    e(Screen, { topbar: true, title: 'Parity', topbarEnd: splitButton, toolbar: e(ScreenToolbar, { label: 'Filters' }) }, e('div', null, 'Body')),
  )
  const viaFrame = renderToString(
    e(ScreenFrame, { title: 'Parity', topbarEnd: splitButton, toolbar: e('div', { className: 'screen-toolbar-bar' }) }, e('div', { className: 'screen-container' }, 'Body')),
  )
  const probe = new Window()
  probe.document.body.innerHTML = `<div data-probe="screen">${viaScreen}</div><div data-probe="frame">${viaFrame}</div>`
  const skeletonOf = (selector: string): string[] =>
    childClasses(probe.document.querySelector(`${selector} > .helmx-pane.screen-pane`)!)
  assert.deepEqual(skeletonOf('[data-probe="screen"]'), ['pane-topbar', 'screen-toolbar-bar', 'screen-host-body'])
  assert.deepEqual(skeletonOf('[data-probe="frame"]'), ['pane-topbar', 'screen-toolbar-bar', 'screen-host-body'])
  void probe.close()

  // 5) UiScope stamping: the frame root carries data-plugin-id only inside a scope (hosted plugin CSS stays scoped)
  const scopedFrame = renderToString(
    e(UiScope, { scopeId: 'builtin:herdr' }, e(ScreenFrame, { title: 'Scoped' }, e('div', null, 'Body'))),
  )
  assert.match(scopedFrame, /<div class="helmx-pane screen-pane" data-plugin-id="builtin:herdr">/)
  const scopedTopbarScreen = renderToString(
    e(UiScope, { scopeId: 'builtin:herdr' }, e(Screen, { topbar: true, title: 'Scoped' }, e('div', null, 'Body'))),
  )
  assert.match(scopedTopbarScreen, /<div class="helmx-pane screen-pane" data-plugin-id="builtin:herdr">/)
})

test('Keyboard & ARIA standards: ScreenToolbar role=toolbar, DataTable wrap tabIndex=0/role=region, BatchBar toolbar/aria-live/Escape, SearchBox clear refocus, Switch/Checkbox forwardRef', async () => {
  const { createRoot } = await import('react-dom/client')
  const { act } = await import('react')
  const { BatchBar, SearchBox } = await import('../src/index.js')

  // SSR checks for ScreenToolbar & DataTable
  const toolbarHtml = renderToString(e(ScreenToolbar, { label: 'Filters' }, e('span', null, 'X')))
  assert.match(toolbarHtml, /role="toolbar"/)
  const tableHtml = renderToString(
    e(DataTable, {
      label: 'Metrics',
      columns: 2,
      children: e('thead', null, e('tr', null, e('th', null, 'A'), e('th', null, 'B'))),
    }),
  )
  assert.match(tableHtml, /class="helmx-table-wrap"[^>]*role="region"[^>]*tabindex="0"/)

  // DOM checks for BatchBar, SearchBox clear focus return, Switch & Checkbox forwardRef
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const switchRef = React.createRef<HTMLButtonElement>()
  const checkboxRef = React.createRef<HTMLButtonElement>()
  let exited = 0
  let query = 'hello'

  function Harness({ value }: { value: string }) {
    return e(
      'div',
      null,
      e(BatchBar, {
        selectedCount: 3,
        selectedLabel: '3 selected',
        onExit: () => {
          exited += 1
        },
        actions: e(Button, { size: 'xs' }, 'Delete'),
      }),
      e(SearchBox, {
        value,
        onChange: (next) => {
          query = next
        },
        ariaLabel: 'Filter',
      }),
      e(Switch, { ref: switchRef, checked: false, onChange: () => {}, 'aria-label': 'Sw' }),
      e(Checkbox, { ref: checkboxRef, checked: false, onChange: () => {}, 'aria-label': 'Cb' }),
    )
  }

  try {
    await act(async () => {
      root.render(e(Harness, { value: query }))
    })
    const batchBar = host.querySelector<HTMLElement>('.batch-bar')!
    const countEl = host.querySelector<HTMLElement>('.batch-bar-count')!
    assert.equal(batchBar.getAttribute('role'), 'toolbar')
    assert.equal(countEl.getAttribute('aria-live'), 'polite')
    const batchBtn = batchBar.querySelector<HTMLButtonElement>('button')!
    await act(async () => {
      batchBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(exited, 1, 'Escape inside BatchBar invokes onExit')

    // SearchBox clear button restores focus to input
    const searchInput = host.querySelector<HTMLInputElement>('.search-box input')!
    const clearBtn = host.querySelector<HTMLButtonElement>('.search-box-clear')!
    act(() => {
      clearBtn.focus()
    })
    await act(async () => {
      clearBtn.click()
    })
    assert.equal(query, '')
    assert.ok(document.activeElement === searchInput, 'clearing SearchBox refocuses the input')

    // Switch and Checkbox forwardRef attach to their underlying button elements
    assert.ok(switchRef.current !== null && switchRef.current.getAttribute('role') === 'switch')
    assert.ok(checkboxRef.current !== null && checkboxRef.current.getAttribute('role') === 'checkbox')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
})
