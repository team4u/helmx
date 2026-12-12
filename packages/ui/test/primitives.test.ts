import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { Fragment } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import * as HelmxUi from '../src/index.js'
import { BatchBar, SearchBox } from '../src/index.js'
import { UiScope } from '../src/UiScope.js'
import { Button, IconButton } from '../src/primitives/Button.js'
import { Card, CardGrid, SelectCard } from '../src/primitives/Card.js'
import { ErrorText, Field, HelperText } from '../src/primitives/Field.js'
import { Badge, MonoId } from '../src/primitives/InlineTags.js'
import { Input, Textarea } from '../src/primitives/Input.js'
import { Stack } from '../src/primitives/LayoutPrimitives.js'
import { List, ListRow } from '../src/primitives/List.js'
import { MultiSelect, Select } from '../src/primitives/Select.js'
import { StatusLight } from '../src/primitives/StatusLight.js'
import {
  STATUS_LIGHT_PRIORITY,
  STATUS_LIGHT_TONES,
  isKnownStatusLightStatus,
  normalizeStatusLightTone,
  statusLightDotClass,
} from '../src/primitives/status-light-model.js'
import { TabCount, Tabs, TabsList, TabsTrigger } from '../src/primitives/Tabs.js'
import { Checkbox, Switch } from '../src/primitives/ToggleControls.js'
import { DataTable, KvGrid, Screen, ScreenFrame, ScreenSection, ScreenToolbar } from '../src/primitives.js'
import { ScreenHostContext } from '../src/screen-host.js'
import { actClick, actKey, actRender, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

function parseHtml(html: string): HTMLDivElement {
  const div = document.createElement('div')
  div.innerHTML = html
  return div
}

function assertMatchesAll(html: string, patterns: readonly RegExp[]): void {
  for (const pat of patterns) assert.match(html, pat)
}

test('layout primitives are in @helmx/ui and UI_SHARED_EXPORTS, and every manifest symbol is exported', () => {
  const layoutNames = [
    'Screen',
    'ScreenSection',
    'ScreenToolbar',
    'DataTable',
    'KvGrid',
    'List',
    'ListRow',
    'TabCount',
    'ModalDialog',
    'Kbd',
  ]
  for (const name of layoutNames) {
    assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes(name))
    const val = HelmxUi[name as keyof typeof HelmxUi]
    assert.ok(typeof val === 'function' || typeof val === 'object')
  }
  const exportedNames = new Set(Object.keys(HelmxUi))
  for (const name of UI_SHARED_EXPORTS) assert.ok(exportedNames.has(name), `missing ${name}`)
})

test('Screen: header composition, custom/bare header, hosted title collapse, layout & UiScope (SSR)', () => {
  const fullHtml = renderToString(
    e(
      Screen,
      { title: 'Task Center', subtitle: '3 items', actions: e('button', { type: 'button' }, 'Refresh') },
      e('div', { 'data-testid': 'body' }, 'Body'),
    ),
  )
  assertMatchesAll(fullHtml, [
    /screen-container/,
    /screen-header/,
    /screen-heading/,
    /screen-title/,
    /screen-subtitle/,
    /Task Center/,
    /3 items/,
  ])
  const header = parseHtml(fullHtml).querySelector('.screen-header')!
  assert.deepEqual([...header.children].map((c) => c.className), ['screen-heading', 'stack-row'])
  assert.equal(header.children[0]!.querySelector('.screen-title')?.textContent, 'Task Center')
  assert.equal(header.children[0]!.querySelector('.screen-subtitle')?.textContent, '3 items')
  assert.ok(header.children[0]!.querySelector('.stack-row') === null)
  assert.equal(header.children[1]!.querySelector('button')?.textContent, 'Refresh')

  const subHeader = parseHtml(
    renderToString(e(Screen, { subtitle: 'Subtitle only', actions: e('button', { type: 'button' }, 'Act') })),
  ).querySelector('.screen-header')!
  assert.equal(subHeader.children[0]!.className, 'screen-heading')
  assert.ok(subHeader.children[0]!.querySelector('.screen-title') === null)
  assert.equal(subHeader.children[0]!.querySelector('.screen-subtitle')?.textContent, 'Subtitle only')
  assert.equal(subHeader.children[1]!.className, 'stack-row')

  const actHeader = parseHtml(
    renderToString(e(Screen, { actions: e('button', { type: 'button' }, 'New') })),
  ).querySelector('.screen-header')!
  assert.deepEqual([...actHeader.children].map((c) => c.className), ['screen-heading', 'stack-row'])

  const custom = renderToString(
    e(Screen, { header: e('div', { className: 'my-header' }, 'Custom') }, e('div', null, 'x')),
  )
  assert.match(custom, /my-header/)
  assert.doesNotMatch(custom, /screen-header/)
  const bare = renderToString(e(Screen, null, e('div', null, 'x')))
  assert.match(bare, /screen-container/)
  assert.doesNotMatch(bare, /screen-header/)

  const renderHosted = (screenEl: React.ReactElement, value: { hosted: boolean } = { hosted: true }) =>
    parseHtml(renderToString(e(ScreenHostContext.Provider, { value }, screenEl)))

  const hostedTitleOnly = renderHosted(e(Screen, { title: 'Duplicate Title' }, e('div', null, 'body')))
  assert.ok(hostedTitleOnly.querySelector('.screen-header') === null)
  assert.ok(hostedTitleOnly.querySelector('.screen-title') === null)
  assert.equal(hostedTitleOnly.querySelector('.screen-container')?.getAttribute('data-screen-layout'), 'contained')

  const hostedSub = renderHosted(
    e(
      Screen,
      { title: 'Dup', subtitle: '3 active rules', actions: e('button', { type: 'button' }, 'Reload') },
      e('div', null, 'body'),
    ),
  )
  const hHeader = hostedSub.querySelector('.screen-header')!
  assert.ok(hHeader.querySelector('.screen-title') === null)
  assert.equal(hHeader.querySelector('.screen-subtitle')?.textContent, '3 active rules')
  assert.equal(hHeader.querySelector('.stack-row button')?.textContent, 'Reload')

  const hostedAct = renderHosted(
    e(Screen, { title: 'Dup', actions: e('button', { type: 'button' }, 'Create') }, e('div', null, 'body')),
  )
  assert.ok(hostedAct.querySelector('.screen-title') === null)
  assert.equal(hostedAct.querySelector('.screen-header .stack-row button')?.textContent, 'Create')

  const hostedCustom = renderHosted(
    e(
      Screen,
      { header: e('div', { className: 'custom-hosted-header' }, 'Custom'), layout: 'full-bleed' },
      e('div', null, 'body'),
    ),
  )
  assert.equal(hostedCustom.querySelector('.custom-hosted-header')?.textContent, 'Custom')
  assert.equal(hostedCustom.querySelector('.screen-container')?.getAttribute('data-screen-layout'), 'full-bleed')

  let ssrSidebarHosted: { hosted: boolean; closeMobileSidebar?: () => void } | undefined
  function SsrSidebarProbe() {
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
  assert.doesNotMatch(ssrSidebar, /helmx-screen-sidebar-portal/)
  assert.match(ssrSidebar, /ssr-probe/)

  const hostDefault = renderToString(e(Screen, { title: 'Overview' }, e('div', null, 'Body')))
  assert.match(hostDefault, /data-screen-layout="contained"/)
  assert.doesNotMatch(hostDefault, /data-plugin-id/)

  const fullBleed = renderToString(
    e(Screen, { layout: 'full-bleed', className: 'canvas-screen' }, e('div', null, 'Canvas')),
  )
  assertMatchesAll(fullBleed, [/data-screen-layout="full-bleed"/, /class="screen-container canvas-screen"/])

  const scoped = renderToString(
    e(UiScope, { scopeId: 'builtin:herdr' }, e(Screen, { layout: 'full-bleed' }, e('div', null, 'Grid'))),
  )
  assertMatchesAll(scoped, [/data-screen-layout="full-bleed"/, /data-plugin-id="builtin:herdr"/])
})

test('ScreenSection, ScreenToolbar, DataTable, and KvGrid SSR contracts', () => {
  const withTitle = renderToString(
    e(ScreenSection, { title: 'Cron Jobs', titleExtra: '2 items' }, e('div', null, 'x')),
  )
  assertMatchesAll(withTitle, [/screen-section(?!-)/, /screen-section-title/, /Cron Jobs/])
  assert.doesNotMatch(renderToString(e(ScreenSection, null, e('div', null, 'x'))), /screen-section-title/)

  const tb = renderToString(
    e(
      ScreenToolbar,
      { label: 'Pane filters', className: 'demo-filters', actions: e(Button, null, 'Reload') },
      e('div', { className: 'search-box' }, 'search'),
    ),
  )
  assertMatchesAll(tb, [/screen-toolbar demo-filters/, /screen-toolbar-actions/, /aria-label="Pane filters"/])
  assert.doesNotMatch(
    renderToString(e(ScreenToolbar, null, e('div', { className: 'search-box' }, 'search'))),
    /screen-toolbar-actions/,
  )

  const loadingTable = renderToString(
    e(DataTable, {
      loading: true,
      loadingLabel: 'Loading rows…',
      columns: 3,
      children: e('thead', null, e('tr', null, e('th', null, 'a'))),
    }),
  )
  assertMatchesAll(loadingTable, [/helmx-table-wrap/, /helmx-table/, /loading-state/, /role="status"/, /Loading rows…/])
  assert.doesNotMatch(loadingTable, /<thead/)

  const inferred = renderToString(
    e(DataTable, {
      loading: true,
      children: e(
        'thead',
        null,
        e('tr', null, e('th', { colSpan: 2 }, 'Group'), e(Fragment, { key: 'status' }, e('th', null, 'Status'))),
      ),
    }),
  )
  assert.match(inferred, /<td colSpan="3">/)

  const empty = renderToString(
    e(DataTable, { empty: true, columns: 2, emptyLabel: 'No records', children: e('thead', null, 'h') }),
  )
  assertMatchesAll(empty, [/table-empty/, /empty-state empty-state-compact/, /empty-state-title/, /No records/])
  assert.doesNotMatch(empty, /<thead/)

  const data = renderToString(
    e(DataTable, {
      label: 'Tasks',
      children: [
        e('thead', { key: 'h' }, e('tr', null, e('th', null, 'ID'), e('th', null, 'Name'))),
        e('tbody', { key: 'b' }, e('tr', null, e('td', null, '1'), e('td', null, 'Task one'))),
      ],
    }),
  )
  assertMatchesAll(data, [/<thead/, /Task one/, /aria-label="Tasks"/])

  const kv = renderToString(
    e(KvGrid, {
      items: [
        { key: 'Cron jobs', value: 2 },
        { key: 'Webhook endpoints', value: 1 },
      ],
    }),
  )
  assertMatchesAll(kv, [/kv-grid/, /kv-key/, /kv-val/, /Cron jobs/, /Webhook endpoints/])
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

test('StatusLight: dot-only a11y, tones, priority, known predicate, decorative, and rich labels', () => {
  const html = renderToString(e(StatusLight, { status: 'running', label: 'Running' }))
  assertMatchesAll(html, [
    /helmx-status-light helmx-status-light-working/,
    /status-dot status-dot-working/,
    /role="img"/,
    /aria-label="Running"/,
    /helmx-sr-only">Running</,
  ])
  assert.equal((html.match(/status-dot /g) ?? []).length, 1)
  assert.doesNotMatch(html, /helmx-status-light-label/)

  for (const [status, pat] of [
    ['completed', /helmx-status-light-done/],
    ['error', /status-dot-error/],
    ['aborted', /status-dot-aborted/],
    ['skipped', /status-dot-pending/],
    ['offline', /helmx-status-light-idle/],
    ['weird-state', /helmx-status-light-pending/],
  ] as const) {
    assert.match(renderToString(e(StatusLight, { status })), pat)
  }
  assert.doesNotMatch(
    renderToString(e(StatusLight, { status: 'aborted', label: 'Aborted' })),
    /helmx-status-light-idle/,
  )

  const noLabel = renderToString(e(StatusLight, { status: 'blocked', className: 'tray-status' }))
  assertMatchesAll(noLabel, [
    /helmx-status-light helmx-status-light-blocked tray-status/,
    /status-dot status-dot-blocked/,
    /aria-label="blocked"/,
  ])
  assert.doesNotMatch(noLabel, /helmx-sr-only/)
  assert.match(
    renderToString(e(StatusLight, { status: 'done', label: e('em', undefined, 'Done') })),
    /helmx-sr-only"><em[^>]*>Done<\/em>/,
  )
  assert.equal(statusLightDotClass('failed'), 'status-dot status-dot-error')
  assert.equal(statusLightDotClass('background'), 'status-dot status-dot-background')

  assert.deepEqual([...STATUS_LIGHT_TONES], [
    'working',
    'background',
    'blocked',
    'done',
    'failed',
    'aborted',
    'pending',
    'idle',
  ])
  assert.ok(HelmxUi.STATUS_LIGHT_TONES === STATUS_LIGHT_TONES)
  assert.ok(HelmxUi.normalizeStatusLightTone === normalizeStatusLightTone)
  assert.ok(HelmxUi.isKnownStatusLightStatus === isKnownStatusLightStatus)
  assert.ok(HelmxUi.STATUS_LIGHT_PRIORITY === STATUS_LIGHT_PRIORITY)
  assert.deepEqual(
    [...STATUS_LIGHT_TONES].sort((a, b) => STATUS_LIGHT_PRIORITY[b]! - STATUS_LIGHT_PRIORITY[a]!),
    ['failed', 'blocked', 'done', 'working', 'background', 'aborted', 'pending', 'idle'],
  )
  assert.deepEqual(
    [...STATUS_LIGHT_TONES].filter((t) => STATUS_LIGHT_PRIORITY[t] === 0).sort(),
    ['aborted', 'idle', 'pending'],
  )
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

  const bgStatus = renderToString(
    e(StatusLight, {
      tone: 'background',
      size: 'sm',
      role: 'status',
      title: 'Idle · background task: 1 running',
      'aria-label': 'Idle · background task: 1 running',
    }),
  )
  assertMatchesAll(bgStatus, [
    /helmx-status-light helmx-status-light-sm helmx-status-light-background/,
    /status-dot status-dot-background/,
    /role="status"/,
    /title="Idle · background task: 1 running"/,
    /aria-label="Idle · background task: 1 running"/,
  ])

  const bgDec = renderToString(
    e(StatusLight, { tone: 'background', size: 'sm', decorative: true, title: 'Idle · background task: 1 running' }),
  )
  assert.match(bgDec, /aria-hidden="true"/)
  assert.doesNotMatch(bgDec, /role=/)
  assert.doesNotMatch(bgDec, /helmx-sr-only/)

  const withLabel = renderToString(e(StatusLight, { tone: 'done', label: 'Connected' }))
  assertMatchesAll(withLabel, [/data-tone="done"/, /aria-label="Connected"/, /helmx-sr-only">Connected<\/span>/])

  const withAria = renderToString(e(StatusLight, { tone: 'blocked', 'aria-label': 'Degraded link' }))
  assertMatchesAll(withAria, [/data-tone="blocked"/, /aria-label="Degraded link"/])
  assert.doesNotMatch(withAria, /helmx-sr-only/)

  const richDiv = parseHtml(
    renderToString(
      e(StatusLight, { tone: 'done', label: e('span', null, 'Connected') } as unknown as Parameters<
        typeof StatusLight
      >[0]),
    ),
  )
  const richImg = richDiv.querySelector('[role="img"]')!
  const richSr = richDiv.querySelector('.helmx-sr-only')!
  assert.ok(richSr.id.length > 0)
  assert.equal(richImg.getAttribute('aria-labelledby'), richSr.id)
  assert.equal(richSr.textContent, 'Connected')

  const blankTone = renderToString(e(StatusLight, { tone: 'failed', label: '   ' }))
  assert.match(blankTone, /aria-label="failed"/)
  assert.doesNotMatch(blankTone, /helmx-sr-only/)

  const emptyRich = renderToString(e(StatusLight, { tone: 'done', 'aria-label': '   ', label: e('span', null) }))
  assert.match(emptyRich, /aria-label="done"/)
  assert.doesNotMatch(emptyRich, /aria-labelledby=/)
  assert.doesNotMatch(emptyRich, /helmx-sr-only/)
})

test('Button, IconButton, Badge, Stack, and TabCount SSR contracts', () => {
  const defBtn = renderToString(e(Button, null, 'Save'))
  assertMatchesAll(defBtn, [
    /<button[^>]*type="button"[^>]*class="btn btn-secondary"/,
    /<span class="btn-label">Save<\/span><\/button>/,
  ])
  assert.match(
    renderToString(e(Button, { variant: 'primary', size: 'sm', pill: true, icon: 'check' }, 'Apply')),
    /class="btn btn-primary btn-sm btn-pill"[\s\S]*<svg/,
  )
  const dangerSm = renderToString(e(Button, { variant: 'danger', size: 'sm' }, 'Delete'))
  assert.match(dangerSm, /class="btn btn-danger btn-sm"/)
  assert.doesNotMatch(dangerSm, /btn-danger-sm/)

  const pendBtn = renderToString(
    e(Button, { variant: 'secondary', size: 'xs', icon: 'save', pending: true, 'aria-busy': false }, 'Saving'),
  )
  assertMatchesAll(pendBtn, [/class="btn btn-secondary btn-xs"/, /disabled=""/, /aria-busy="true"/, /spin-slow/])

  const iconBtn = renderToString(e(IconButton, { icon: 'refresh-cw', label: 'Refresh', size: 'sm' }))
  assertMatchesAll(iconBtn, [/class="btn btn-ghost btn-icon-sm"/, /aria-label="Refresh"/, /title="Refresh"/])

  const iconPend = renderToString(
    e(IconButton, {
      icon: 'trash-2',
      'aria-label': 'Remove',
      variant: 'danger',
      size: 'xs',
      pending: true,
      'aria-busy': false,
    }),
  )
  assertMatchesAll(iconPend, [/class="btn btn-danger btn-icon-xs"/, /aria-busy="true"/, /spin-slow/])

  const iconFallback = renderToString(e(IconButton, { icon: 'x', label: '   ', 'aria-label': 'Close' }))
  assert.match(iconFallback, /aria-label="Close"/)
  assert.doesNotMatch(iconFallback, /title="/)
  assert.doesNotMatch(iconFallback, /aria-pressed=/)

  const inlineBtn = renderToString(e(Button, { variant: 'inline', icon: 'chevron-down' }, 'Expand'))
  assertMatchesAll(inlineBtn, [
    /class="btn btn-inline"/,
    /width="11"/,
    /<\/svg><span class="btn-label">Expand<\/span><\/button>/,
  ])
  assert.match(
    renderToString(e(Button, { icon: 'external-link' }, 'Open ', 42)),
    /<span class="btn-label">Open [\s\S]*42<\/span><\/button>/,
  )
  for (const emptyChild of ['', false, null, [false, '']]) {
    assert.doesNotMatch(
      renderToString(e(Button, { icon: 'check', 'aria-label': 'Only icon' }, emptyChild)),
      /btn-label/,
    )
  }
  const paneAct = renderToString(
    e(Button, { icon: 'refresh-cw', size: 'sm' }, e('span', { className: 'pane-action-label' }, 'Refresh')),
  )
  assert.match(paneAct, /<\/svg><span class="pane-action-label">Refresh<\/span><\/button>/)
  assert.doesNotMatch(paneAct, /btn-label/)

  const actToggle = renderToString(e(IconButton, { icon: 'list-filter', label: 'Filter', size: 'xs', active: true }))
  assertMatchesAll(actToggle, [/class="btn btn-ghost btn-icon-xs is-active"/, /aria-pressed="true"/])

  const inactToggle = renderToString(
    e(IconButton, { icon: 'list-filter', label: 'Filter', size: 'xs', active: false }),
  )
  assertMatchesAll(inactToggle, [/class="btn btn-ghost btn-icon-xs"/, /aria-pressed="false"/])

  for (const props of [
    { icon: 'x' as const, label: '' },
    { icon: 'x' as const, label: '   ' },
    { icon: 'x' as const, 'aria-label': '   ' },
  ]) {
    assert.throws(() => renderToString(e(IconButton, props)), /non-empty/)
  }

  const badgeHtml = renderToString(e(Badge, { tone: 'ok', icon: 'check', mono: true }, 'v1.2.3'))
  assertMatchesAll(badgeHtml, [/class="badge badge-ok mono"/, /<span>v1\.2\.3<\/span>/])

  const stackHtml = renderToString(
    e(
      Stack,
      { direction: 'horizontal', gap: 'md', align: 'center', justify: 'between', wrap: true, inline: true },
      'A',
      'B',
    ),
  )
  assert.match(
    stackHtml,
    new RegExp(
      'class="helmx-stack helmx-stack-inline helmx-stack-horizontal ' +
        'helmx-stack-gap-md helmx-stack-align-center helmx-stack-justify-between helmx-stack-wrap"',
    ),
  )
  assert.doesNotMatch(stackHtml, /style=/)

  assert.ok(Tabs.Count === TabCount)
  const tcHtml = renderToString(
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
  assertMatchesAll(tcHtml, [/helmx-tabs-pills helmx-tabs-sm/, /class="helmx-tab-count tabular-nums">12<\/span>/])
})

test('Field, Input (prefix/suffix), Textarea, Select, MultiSelect, Switch, Checkbox FieldContext (SSR)', () => {
  const doc = parseHtml(
    renderToString(
      e(
        Field,
        { label: 'API Key', hint: 'Stored encrypted', error: 'Key is required', required: true },
        e(Input, { size: 'sm', mono: true, 'aria-describedby': 'custom-note', value: '', readOnly: true }),
      ),
    ),
  )
  const label = doc.querySelector('label.helmx-field-label')!
  const input = doc.querySelector('input.input.input-sm.mono')!
  const errEl = doc.querySelector('p.helmx-error-text')!
  const hintEl = doc.querySelector('p.helmx-helper-text')!
  assert.equal(label.contains(input), false)
  assert.equal(label.getAttribute('for'), input.id)
  assert.equal(input.getAttribute('aria-invalid'), 'true')
  assert.equal(input.hasAttribute('required'), true)
  assert.equal(input.getAttribute('aria-describedby'), `custom-note ${errEl.id} ${hintEl.id}`)
  assert.equal(errEl.getAttribute('role'), null)
  assert.match(renderToString(e(ErrorText, { live: true }, 'Submit failed')), /role="alert"/)
  assert.match(renderToString(e(HelperText, null, 'Optional note')), /class="helmx-helper-text"/)

  const ta = parseHtml(
    renderToString(
      e(
        Field,
        { label: 'Notes', error: 'Too long', required: true },
        e(Textarea, { id: 'notes-custom', invalid: false, required: false, mono: true }),
      ),
    ),
  ).querySelector('textarea.textarea.mono')!
  assert.equal(ta.id, 'notes-custom')
  assert.equal(ta.getAttribute('aria-invalid'), null)
  assert.equal(ta.hasAttribute('required'), false)

  const controls = parseHtml(
    renderToString(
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
          e(MultiSelect, { open: true, inline: true, value: [], options: [{ value: 'read', label: 'Read' }] }),
        ),
        e(Field, { label: 'Enable sync', hint: 'Runs hourly' }, e(Switch, { checked: true, onChange: () => {} })),
        e(
          Field,
          { label: 'Notifications', htmlFor: false, error: 'Choose an option' },
          e(Checkbox, { checked: false, onChange: () => {}, label: 'Email alerts' }),
        ),
      ),
    ),
  )
  const fields = [...controls.querySelectorAll('.helmx-field')]
  assert.equal(fields.length, 4)

  const sTrig = fields[0]!.querySelector('.helmx-select-trigger')!
  assert.equal(fields[0]!.querySelector('label.helmx-field-label')?.getAttribute('for'), sTrig.id)
  assert.equal(sTrig.getAttribute('aria-invalid'), 'true')
  assert.equal(sTrig.getAttribute('aria-required'), 'true')
  assert.ok((sTrig.getAttribute('aria-describedby') ?? '').includes('-error'))

  const mTrig = fields[1]!.querySelector('.helmx-select-trigger')!
  const mCheck = fields[1]!.querySelector('.helmx-select-multi-check')!
  assert.equal(mTrig.getAttribute('aria-invalid'), 'true')
  assert.ok(fields[1]!.querySelector('[role="option"] [role="checkbox"]') === null)
  assert.equal(mCheck.getAttribute('aria-hidden'), 'true')
  assert.equal(mCheck.getAttribute('aria-invalid'), null)

  const swBtn = fields[2]!.querySelector('[role="switch"]')!
  assert.equal(fields[2]!.querySelector('label.helmx-field-label')?.getAttribute('for'), swBtn.id)
  assert.ok((swBtn.getAttribute('aria-describedby') ?? '').includes('-hint'))

  const grpSpan = fields[3]!.querySelector('span.helmx-field-label')!
  assert.equal(fields[3]!.getAttribute('role'), 'group')
  assert.equal(fields[3]!.getAttribute('aria-labelledby'), grpSpan.id)
  assert.equal(fields[3]!.querySelector('[role="checkbox"]')?.getAttribute('aria-invalid'), 'true')
  assert.equal(fields[3]!.querySelectorAll('label label').length, 0)

  const psDoc = parseHtml(
    renderToString(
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
    ),
  )
  const psInput = psDoc.querySelector('input.helmx-input-inner.mono.custom-inner')!
  assert.ok(psDoc.querySelector('.helmx-input-wrap.helmx-input-wrap-sm.mono.is-invalid.custom-wrap') !== null)
  assert.equal(psDoc.querySelector('label.helmx-field-label')?.getAttribute('for'), psInput.id)
  assert.equal(psInput.getAttribute('aria-invalid'), 'true')
  assert.equal(psInput.hasAttribute('required'), true)
  assert.ok((psInput.getAttribute('aria-describedby') ?? '').includes('-error'))
  assert.equal(psDoc.querySelector('.helmx-input-prefix')?.textContent, 'tier/')
  assert.equal(psDoc.querySelector('.helmx-input-suffix')?.textContent, 'v1')
})

test('Card, SelectCard, CardGrid, MonoId, List, and ListRow SSR contracts', () => {
  const cardDoc = parseHtml(
    renderToString(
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
    ),
  )
  assert.equal(
    cardDoc.querySelector('section.helmx-card.helmx-card-subtle.helmx-card-danger')?.getAttribute('aria-labelledby'),
    cardDoc.querySelector('h3.helmx-card-title')?.id,
  )

  const gridDoc = parseHtml(
    renderToString(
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
    ),
  )
  const trigger = gridDoc.querySelector('button.helmx-select-card-trigger')!
  const sw = gridDoc.querySelector('[role="switch"]')!
  const mono = gridDoc.querySelector('code.helmx-mono-id-code')!
  assert.ok(gridDoc.querySelector('.helmx-card-grid.helmx-card-grid-sm.helmx-card-grid-gap-lg') !== null)
  assert.equal(
    gridDoc.querySelector('article.helmx-select-card.is-selected.helmx-select-card-warn')?.getAttribute('role'),
    null,
  )
  assert.equal(trigger.getAttribute('aria-pressed'), 'true')
  assert.equal(trigger.contains(sw), false)
  assert.equal(mono.getAttribute('title'), 'bot_1234567890abcdef')
  assert.equal(mono.textContent, 'bot_1234...cdef')
  assert.ok(gridDoc.querySelector('button.helmx-mono-id-copy') !== null)

  const plainMono = renderToString(e(MonoId, { value: 'id-999', copyable: false }))
  assert.match(plainMono, /helmx-mono-id-code/)
  assert.doesNotMatch(plainMono, /helmx-mono-id-copy/)

  const catDoc = parseHtml(
    renderToString(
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
    ),
  )
  const cHeader = catDoc.querySelector('.helmx-select-card-header')!
  const cTrig = catDoc.querySelector('button.helmx-select-card-trigger')!
  const cIcon = catDoc.querySelector('.helmx-select-card-icon')!
  assert.ok(cIcon.querySelector('svg') !== null)
  assert.ok(cTrig.contains(cIcon))
  assert.ok(cTrig.contains(catDoc.querySelector('.helmx-select-card-badges')))
  assert.equal(cTrig.contains(catDoc.querySelector('.helmx-select-card-status')), false)
  assert.equal(cTrig.contains(catDoc.querySelector('.helmx-card-actions button')), false)
  assert.deepEqual([...cHeader.children].map((x) => x.classList[0]), [
    'helmx-select-card-trigger',
    'helmx-select-card-status',
    'helmx-card-actions',
  ])
  assert.equal(catDoc.querySelector('.helmx-select-card-desc')?.textContent, 'Primary remote build node with 8 GPUs.')

  const listDoc = parseHtml(
    renderToString(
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
    ),
  )
  const list = listDoc.querySelector('[role="list"].helmx-list.helmx-list-compact')!
  assert.equal(list.getAttribute('aria-label'), 'Model tiers')
  const [r1, r2] = [...list.querySelectorAll('[role="listitem"].helmx-list-row')]
  assert.ok(r1!.classList.contains('helmx-list-row-interactive'))
  assert.ok(r1!.classList.contains('is-selected'))
  assert.ok(r1!.classList.contains('helmx-list-row-warn'))
  assert.deepEqual([...r1!.querySelector('.helmx-list-row-line')!.children].map((x) => x.classList[0]), [
    'helmx-list-row-trigger',
    'helmx-list-row-trailing',
    'helmx-list-row-status',
    'helmx-list-row-actions',
  ])
  const t1 = r1!.querySelector('button.helmx-list-row-trigger.helmx-list-row-cols-3')!
  assert.equal(t1.getAttribute('aria-pressed'), 'true')
  assert.equal(t1.contains(r1!.querySelector('[role="switch"]')), false)
  assert.equal(t1.contains(r1!.querySelector('.helmx-list-row-status .helmx-status-light-done')), false)
  assert.equal(t1.contains(r1!.querySelector('.helmx-list-row-actions button')), false)

  assert.equal(r2!.classList.contains('helmx-list-row-interactive'), false)
  assert.ok(r2!.classList.contains('helmx-list-row-danger'))
  assert.ok(r2!.querySelector('button.helmx-list-row-trigger') === null)
  assert.ok(r2!.querySelector('.helmx-list-row-static.helmx-list-row-cols-2') !== null)
  assert.ok(r2!.querySelector('.helmx-list-row-status .helmx-status-light-idle') !== null)
  assert.equal(r2!.querySelector('.helmx-list-row-extra .extra-chips')?.textContent, 'tier/fast')
})

test('Screen topbar + ScreenFrame shared skeleton parity & UiScope stamping (SSR)', () => {
  assert.equal(typeof HelmxUi.ScreenFrame, 'function')
  assert.equal((UI_SHARED_EXPORTS as readonly string[]).includes('ScreenFrame'), false)
  const childClasses = (root: Element) => [...root.children].map((x) => x.className)

  const pane = parseHtml(
    renderToString(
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
    ),
  ).querySelector('.helmx-pane.screen-pane.skill-center')!
  assert.equal(pane.getAttribute('data-view'), 'skill-center')
  assert.ok(pane.querySelector('.pane-topbar .pane-title-group svg') !== null)
  assert.equal(pane.querySelector('.pane-topbar .pane-title')?.textContent, 'Skills')
  assert.equal(pane.querySelectorAll('.pane-topbar .pane-actions button').length, 2)
  assert.equal(
    pane.querySelector(':scope > .screen-toolbar-bar[data-screen-layout="contained"] .screen-toolbar')?.getAttribute(
      'aria-label',
    ),
    'Skill filters',
  )
  const hostBody = pane.querySelector(':scope > .screen-host-body#skills-panel[role="tabpanel"]')!
  assert.equal(
    hostBody.querySelector('.screen-container > .screen-banner .diag-banner')?.textContent,
    'Offline warning',
  )
  assert.equal(hostBody.querySelector('.screen-container > .stage-body')?.textContent, 'Cards')
  assert.ok(pane.querySelector(':scope > .drawer-overlay') !== null)

  const framePane = parseHtml(
    renderToString(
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
    ),
  ).querySelector('.helmx-pane.screen-pane.demo-frame')!
  assert.equal(framePane.getAttribute('data-view'), 'demo')
  assert.equal(framePane.getAttribute('data-plugin-id'), null)
  assert.deepEqual(childClasses(framePane), ['pane-topbar', 'screen-toolbar-bar', 'screen-host-body', 'drawer-overlay'])
  const topbar = framePane.querySelector(':scope > .pane-topbar')!
  assert.ok(topbar.querySelector('.pane-title-group svg') !== null)
  assert.equal(topbar.querySelector('.pane-title')?.textContent, 'Demo')
  assert.equal(topbar.querySelector('.pane-title-group .screen-subtitle')?.textContent, '3 items')
  assert.ok(topbar.querySelector('.pane-actions > .host-actions-slot + button') !== null)
  assert.equal(
    framePane.querySelector(':scope > .screen-host-body#demo-body[role="tabpanel"][data-screen-host="true"]')
      ?.firstElementChild?.className,
    'stage',
  )
  assert.equal(framePane.querySelector(':scope > .drawer-overlay')?.textContent, 'Drawer')

  const bare = parseHtml(renderToString(e(ScreenFrame, { title: 'Bare' }))).querySelector('.helmx-pane.screen-pane')!
  assert.deepEqual(childClasses(bare), ['pane-topbar', 'screen-host-body'])
  assert.ok(bare.querySelector('.pane-actions') === null)
  assert.ok(bare.querySelector('.pane-title-group svg') === null)
  assert.equal(bare.querySelector('.pane-title')?.textContent, 'Bare')
  assert.equal(bare.querySelector('.screen-host-body')?.childElementCount, 0)
  assert.ok(
    parseHtml(
      renderToString(e(ScreenFrame, { title: 'Trailing', topbarEnd: e(Button, { size: 'sm' }, 'Split') })),
    ).querySelector('.pane-topbar > .pane-actions > button') !== null,
  )

  const custom = parseHtml(
    renderToString(
      e(
        ScreenFrame,
        {
          topbar: e('header', { className: 'custom-topbar' }),
          title: 'ignored',
          toolbar: e('div', { className: 'slot' }),
        },
        e('div', null, 'Stage'),
      ),
    ),
  ).querySelector('.helmx-pane.screen-pane')!
  assert.deepEqual(childClasses(custom), ['custom-topbar', 'slot', 'screen-host-body'])
  assert.ok(custom.querySelector('.pane-topbar') === null)
  assert.ok(custom.querySelector('.pane-title') === null)

  const splitBtn = e(Button, { size: 'sm' }, 'Split')
  const viaScreen = parseHtml(
    renderToString(
      e(
        Screen,
        { topbar: true, title: 'Parity', topbarEnd: splitBtn, toolbar: e(ScreenToolbar, { label: 'Filters' }) },
        e('div', null, 'Body'),
      ),
    ),
  ).querySelector('.helmx-pane.screen-pane')!
  const viaFrame = parseHtml(
    renderToString(
      e(
        ScreenFrame,
        { title: 'Parity', topbarEnd: splitBtn, toolbar: e('div', { className: 'screen-toolbar-bar' }) },
        e('div', { className: 'screen-container' }, 'Body'),
      ),
    ),
  ).querySelector('.helmx-pane.screen-pane')!
  assert.deepEqual(childClasses(viaScreen), ['pane-topbar', 'screen-toolbar-bar', 'screen-host-body'])
  assert.deepEqual(childClasses(viaFrame), ['pane-topbar', 'screen-toolbar-bar', 'screen-host-body'])

  const scopedFrame = renderToString(
    e(UiScope, { scopeId: 'builtin:herdr' }, e(ScreenFrame, { title: 'Scoped' }, e('div', null, 'Body'))),
  )
  const scopedScreen = renderToString(
    e(UiScope, { scopeId: 'builtin:herdr' }, e(Screen, { topbar: true, title: 'Scoped' }, e('div', null, 'Body'))),
  )
  assert.match(scopedFrame, /<div class="helmx-pane screen-pane" data-plugin-id="builtin:herdr">/)
  assert.match(scopedScreen, /<div class="helmx-pane screen-pane" data-plugin-id="builtin:herdr">/)
})

test('Keyboard & ARIA: ScreenToolbar, DataTable wrap, BatchBar Escape, SearchBox, forwardRef', async () => {
  assert.match(renderToString(e(ScreenToolbar, { label: 'Filters' }, e('span', null, 'X'))), /role="toolbar"/)
  const tableHtml = renderToString(
    e(DataTable, {
      label: 'Metrics',
      columns: 2,
      children: e('thead', null, e('tr', null, e('th', null, 'A'), e('th', null, 'B'))),
    }),
  )
  assert.match(tableHtml, /class="helmx-table-wrap"[^>]*role="region"[^>]*tabindex="0"/)

  const switchRef = React.createRef<HTMLButtonElement>()
  const checkboxRef = React.createRef<HTMLButtonElement>()
  let exited = 0
  let query = 'hello'

  await withMountedRoot(
    e(
      'div',
      null,
      e(BatchBar, {
        selectedCount: 3,
        selectedLabel: '3 selected',
        onExit: () => (exited += 1),
        actions: e(Button, { size: 'xs' }, 'Delete'),
      }),
      e(SearchBox, { value: query, onChange: (n) => (query = n), ariaLabel: 'Filter' }),
      e(Switch, { ref: switchRef, checked: false, onChange: () => {}, 'aria-label': 'Sw' }),
      e(Checkbox, { ref: checkboxRef, checked: false, onChange: () => {}, 'aria-label': 'Cb' }),
    ),
    async ({ host }) => {
      const batchBar = host.querySelector<HTMLElement>('.batch-bar')!
      assert.equal(batchBar.getAttribute('role'), 'toolbar')
      assert.equal(host.querySelector('.batch-bar-count')?.getAttribute('aria-live'), 'polite')
      await actKey(batchBar.querySelector('button')!, 'Escape')
      assert.equal(exited, 1)

      const searchInput = host.querySelector<HTMLInputElement>('.search-box input')!
      const clearBtn = host.querySelector<HTMLButtonElement>('.search-box-clear')!
      await actRender(() => clearBtn.focus())
      await actClick(clearBtn)
      assert.equal(query, '')
      assert.ok(document.activeElement === searchInput)
      assert.equal(switchRef.current?.getAttribute('role'), 'switch')
      assert.equal(checkboxRef.current?.getAttribute('role'), 'checkbox')
    },
  )
})
