import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { Fragment } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import * as HelmxUi from '../src/index.js'
import {
  ActionCard, Badge, BatchBar, Button, Card, CardGrid, Checkbox, DataTable, ErrorText, Field, HelperText, IconButton, Input,
  KvGrid, List, ListRow, MonoId, MultiSelect, Screen, ScreenFrame, ScreenHostContext, ScreenSection, ScreenToolbar,
  SearchBox, Select, SelectCard, Stack, StatusLight, Switch, TabCount, Tabs, TabsList, TabsTrigger, Textarea, UiScope,
  STATUS_LIGHT_PRIORITY, STATUS_LIGHT_TONES, isKnownStatusLightStatus, normalizeStatusLightTone,
} from '../src/index.js'
import { statusLightDotClass } from '../src/primitives/status-light-model.js'
import { assertMatchesAll, actClick, actKey, actRender, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement
const noop = () => {}
afterEach(() => resetHappyDom())

const parseHtml = (html: string): HTMLDivElement => { const d = document.createElement('div'); d.innerHTML = html; return d }
const ssrDom = (node: React.ReactElement) => parseHtml(renderToString(node))

test('layout primitives are in @helmx/ui and UI_SHARED_EXPORTS, and every manifest symbol is exported', () => {
  for (const name of ['Screen', 'ScreenSection', 'ScreenToolbar', 'DataTable', 'KvGrid', 'List', 'ListRow', 'TabCount', 'ModalDialog', 'EditorActions', 'Kbd']) {
    assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes(name))
    const val = HelmxUi[name as keyof typeof HelmxUi]
    assert.ok(typeof val === 'function' || typeof val === 'object')
  }
  const exportedNames = new Set(Object.keys(HelmxUi))
  for (const name of UI_SHARED_EXPORTS) assert.ok(exportedNames.has(name), `missing ${name}`)
})

test('Screen: header composition, custom/bare header, hosted title collapse, layout & UiScope (SSR)', () => {
  const fullHtml = renderToString(e(Screen, { title: 'Task Center', subtitle: '3 items', actions: e('button', { type: 'button' }, 'Refresh') }, e('div', { 'data-testid': 'body' }, 'Body')))
  assertMatchesAll(fullHtml, [/screen-container/, /screen-header/, /screen-heading/, /screen-title/, /screen-subtitle/, /Task Center/, /3 items/])
  const header = parseHtml(fullHtml).querySelector('.screen-header')!
  assert.deepEqual([...header.children].map((c) => c.className), ['screen-heading', 'stack-row'])
  assert.deepEqual([header.children[0]!.querySelector('.screen-title')?.textContent, header.children[0]!.querySelector('.screen-subtitle')?.textContent, header.children[1]!.querySelector('button')?.textContent], ['Task Center', '3 items', 'Refresh'])
  assert.ok(header.children[0]!.querySelector('.stack-row') === null)

  const subHeader = ssrDom(e(Screen, { subtitle: 'Subtitle only', actions: e('button', { type: 'button' }, 'Act') })).querySelector('.screen-header')!
  assert.deepEqual([subHeader.children[0]!.className, subHeader.children[0]!.querySelector('.screen-subtitle')?.textContent, subHeader.children[1]!.className], ['screen-heading', 'Subtitle only', 'stack-row'])
  assert.ok(subHeader.children[0]!.querySelector('.screen-title') === null)
  assert.deepEqual([...ssrDom(e(Screen, { actions: e('button', { type: 'button' }, 'New') })).querySelector('.screen-header')!.children].map((c) => c.className), ['screen-heading', 'stack-row'])

  const custom = renderToString(e(Screen, { header: e('div', { className: 'my-header' }, 'Custom') }, e('div', null, 'x')))
  assert.match(custom, /my-header/)
  assert.doesNotMatch(custom, /screen-header/)
  const bare = renderToString(e(Screen, null, e('div', null, 'x')))
  assert.match(bare, /screen-container/)
  assert.doesNotMatch(bare, /screen-header/)

  const renderHosted = (screenEl: React.ReactElement, value: { hosted: boolean; sidebarSlot?: null } = { hosted: true }) =>
    ssrDom(e(ScreenHostContext.Provider, { value }, screenEl))

  const hostedTitleOnly = renderHosted(e(Screen, { title: 'Duplicate Title' }, e('div', null, 'body')))
  assert.ok(hostedTitleOnly.querySelector('.screen-header') === null && hostedTitleOnly.querySelector('.screen-title') === null)
  assert.equal(hostedTitleOnly.querySelector('.screen-container')?.getAttribute('data-screen-layout'), 'contained')

  const hHeader = renderHosted(e(Screen, { title: 'Dup', subtitle: '3 active rules', actions: e('button', { type: 'button' }, 'Reload') }, e('div', null, 'body'))).querySelector('.screen-header')!
  assert.ok(hHeader.querySelector('.screen-title') === null)
  assert.deepEqual([hHeader.querySelector('.screen-subtitle')?.textContent, hHeader.querySelector('.stack-row button')?.textContent], ['3 active rules', 'Reload'])

  const hostedAct = renderHosted(e(Screen, { title: 'Dup', actions: e('button', { type: 'button' }, 'Create') }, e('div', null, 'body')))
  assert.ok(hostedAct.querySelector('.screen-title') === null && hostedAct.querySelector('.screen-header .stack-row button')?.textContent === 'Create')

  const hostedCustom = renderHosted(e(Screen, { header: e('div', { className: 'custom-hosted-header' }, 'Custom'), layout: 'full-bleed' }, e('div', null, 'body')))
  assert.deepEqual([hostedCustom.querySelector('.custom-hosted-header')?.textContent, hostedCustom.querySelector('.screen-container')?.getAttribute('data-screen-layout')], ['Custom', 'full-bleed'])

  let ssrSidebarHosted: { hosted: boolean; closeMobileSidebar?: () => void } | undefined
  function SsrSidebarProbe() {
    ssrSidebarHosted = HelmxUi.useScreenSidebarHosted()
    return e('div', { className: 'ssr-probe' }, String(ssrSidebarHosted.hosted))
  }
  const ssrSidebar = renderToString(e(ScreenHostContext.Provider, { value: { hosted: true, sidebarSlot: null } }, e(Screen, { title: 'Notes', sidebarTitle: 'Notes Tree', sidebar: e('nav', null, 'Tree') }, e(SsrSidebarProbe))))
  assert.deepEqual(ssrSidebarHosted, { hosted: false })
  assert.doesNotMatch(ssrSidebar, /helmx-screen-sidebar-portal/)
  assert.match(ssrSidebar, /ssr-probe/)

  const hostDefault = renderToString(e(Screen, { title: 'Overview' }, e('div', null, 'Body')))
  assert.match(hostDefault, /data-screen-layout="contained"/)
  assert.doesNotMatch(hostDefault, /data-plugin-id/)
  assertMatchesAll(renderToString(e(Screen, { layout: 'full-bleed', className: 'canvas-screen' }, e('div', null, 'Canvas'))), [/data-screen-layout="full-bleed"/, /class="screen-container canvas-screen"/])
  assertMatchesAll(renderToString(e(UiScope, { scopeId: 'builtin:herdr' }, e(Screen, { layout: 'full-bleed' }, e('div', null, 'Grid')))), [/data-screen-layout="full-bleed"/, /data-plugin-id="builtin:herdr"/])
})

test('ScreenSection, ScreenToolbar, DataTable, and KvGrid SSR contracts', () => {
  assertMatchesAll(renderToString(e(ScreenSection, { title: 'Cron Jobs', titleExtra: '2 items' }, e('div', null, 'x'))), [/screen-section(?!-)/, /screen-section-title/, /Cron Jobs/])
  assert.doesNotMatch(renderToString(e(ScreenSection, null, e('div', null, 'x'))), /screen-section-title/)

  assertMatchesAll(renderToString(e(ScreenToolbar, { label: 'Pane filters', className: 'demo-filters', actions: e(Button, null, 'Reload') }, e('div', { className: 'search-box' }, 'search'))), [/screen-toolbar demo-filters/, /screen-toolbar-actions/, /aria-label="Pane filters"/])
  assert.doesNotMatch(renderToString(e(ScreenToolbar, null, e('div', { className: 'search-box' }, 'search'))), /screen-toolbar-actions/)

  const loadingTable = renderToString(e(DataTable, { loading: true, loadingLabel: 'Loading rows…', columns: 3, children: e('thead', null, e('tr', null, e('th', null, 'a'))) }))
  assertMatchesAll(loadingTable, [/helmx-table-wrap/, /helmx-table/, /loading-state/, /role="status"/, /Loading rows…/])
  assert.doesNotMatch(loadingTable, /<thead/)

  assert.match(renderToString(e(DataTable, { loading: true, children: e('thead', null, e('tr', null, e('th', { colSpan: 2 }, 'Group'), e(Fragment, { key: 'status' }, e('th', null, 'Status')))) })), /<td colSpan="3">/)

  const empty = renderToString(e(DataTable, { empty: true, columns: 2, emptyLabel: 'No records', children: e('thead', null, 'h') }))
  assertMatchesAll(empty, [/table-empty/, /empty-state empty-state-compact/, /empty-state-title/, /No records/])
  assert.doesNotMatch(empty, /<thead/)

  assertMatchesAll(renderToString(e(DataTable, {
    label: 'Tasks',
    children: [e('thead', { key: 'h' }, e('tr', null, e('th', null, 'ID'), e('th', null, 'Name'))), e('tbody', { key: 'b' }, e('tr', null, e('td', null, '1'), e('td', null, 'Task one')))],
  })), [/<thead/, /Task one/, /aria-label="Tasks"/])

  assertMatchesAll(renderToString(e(KvGrid, { items: [{ key: 'Cron jobs', value: 2 }, { key: 'Webhook endpoints', value: 1 }] })), [/kv-grid/, /kv-key/, /kv-val/, /Cron jobs/, /Webhook endpoints/])
})

test.each([
  ['RUNNING', 'working'], ['background', 'background'], ['superseded', 'aborted'], ['queued', 'pending'],
  [undefined, 'pending'], ['', 'pending'], ['connected', 'done'], ['disconnected', 'idle'],
  ['constructor', 'pending'], ['toString', 'pending'],
] as const)('normalizeStatusLightTone(%s) -> %s', (raw, expected) => {
  assert.equal(normalizeStatusLightTone(raw), expected)
})

test('StatusLight: dot-only a11y, tones, priority, known predicate, decorative, and rich labels', () => {
  const html = renderToString(e(StatusLight, { status: 'running', label: 'Running' }))
  assertMatchesAll(html, [/helmx-status-light helmx-status-light-working/, /status-dot status-dot-working/, /role="img"/, /aria-label="Running"/, /helmx-sr-only">Running</])
  assert.equal((html.match(/status-dot /g) ?? []).length, 1)
  assert.doesNotMatch(html, /helmx-status-light-label/)

  for (const [status, pat] of [['completed', /helmx-status-light-done/], ['error', /status-dot-error/], ['aborted', /status-dot-aborted/], ['skipped', /status-dot-pending/], ['offline', /helmx-status-light-idle/], ['weird-state', /helmx-status-light-pending/]] as const) {
    assert.match(renderToString(e(StatusLight, { status })), pat)
  }
  assert.doesNotMatch(renderToString(e(StatusLight, { status: 'aborted', label: 'Aborted' })), /helmx-status-light-idle/)

  const noLabel = renderToString(e(StatusLight, { status: 'blocked', className: 'tray-status' }))
  assertMatchesAll(noLabel, [/helmx-status-light helmx-status-light-blocked tray-status/, /status-dot status-dot-blocked/, /aria-label="blocked"/])
  assert.doesNotMatch(noLabel, /helmx-sr-only/)
  assert.match(renderToString(e(StatusLight, { status: 'done', label: e('em', undefined, 'Done') })), /helmx-sr-only"><em[^>]*>Done<\/em>/)
  assert.deepEqual([statusLightDotClass('failed'), statusLightDotClass('background')], ['status-dot status-dot-error', 'status-dot status-dot-background'])

  assert.deepEqual([...STATUS_LIGHT_TONES], ['working', 'background', 'blocked', 'done', 'failed', 'aborted', 'pending', 'idle'])
  assert.ok(HelmxUi.STATUS_LIGHT_TONES === STATUS_LIGHT_TONES && HelmxUi.normalizeStatusLightTone === normalizeStatusLightTone && HelmxUi.isKnownStatusLightStatus === isKnownStatusLightStatus && HelmxUi.STATUS_LIGHT_PRIORITY === STATUS_LIGHT_PRIORITY)
  assert.deepEqual([...STATUS_LIGHT_TONES].sort((a, b) => STATUS_LIGHT_PRIORITY[b]! - STATUS_LIGHT_PRIORITY[a]!), ['failed', 'blocked', 'done', 'working', 'background', 'aborted', 'pending', 'idle'])
  assert.deepEqual([...STATUS_LIGHT_TONES].filter((t) => STATUS_LIGHT_PRIORITY[t] === 0).sort(), ['aborted', 'idle', 'pending'])
  for (const [raw, known] of [['connected', true], ['RUNNING', true], ['background', true], ['weird-state', false], ['constructor', false], ['', false], [undefined, false]] as const) {
    assert.equal(isKnownStatusLightStatus(raw), known)
  }

  assertMatchesAll(renderToString(e(StatusLight, { tone: 'background', size: 'sm', role: 'status', title: 'Idle · background task: 1 running', 'aria-label': 'Idle · background task: 1 running' })), [/helmx-status-light helmx-status-light-sm helmx-status-light-background/, /status-dot status-dot-background/, /role="status"/, /title="Idle · background task: 1 running"/, /aria-label="Idle · background task: 1 running"/])
  const bgDec = renderToString(e(StatusLight, { tone: 'background', size: 'sm', decorative: true, title: 'Idle · background task: 1 running' }))
  assert.match(bgDec, /aria-hidden="true"/)
  assert.doesNotMatch(bgDec, /role=/)
  assert.doesNotMatch(bgDec, /helmx-sr-only/)

  assertMatchesAll(renderToString(e(StatusLight, { tone: 'done', label: 'Connected' })), [/data-tone="done"/, /aria-label="Connected"/, /helmx-sr-only">Connected<\/span>/])
  const withAria = renderToString(e(StatusLight, { tone: 'blocked', 'aria-label': 'Degraded link' }))
  assertMatchesAll(withAria, [/data-tone="blocked"/, /aria-label="Degraded link"/])
  assert.doesNotMatch(withAria, /helmx-sr-only/)

  const richDiv = ssrDom(e(StatusLight, { tone: 'done', label: e('span', null, 'Connected') } as unknown as Parameters<typeof StatusLight>[0]))
  const richSr = richDiv.querySelector('.helmx-sr-only')!
  assert.ok(richSr.id.length > 0 && richDiv.querySelector('[role="img"]')!.getAttribute('aria-labelledby') === richSr.id && richSr.textContent === 'Connected')

  const blankTone = renderToString(e(StatusLight, { tone: 'failed', label: '   ' }))
  assert.match(blankTone, /aria-label="failed"/)
  assert.doesNotMatch(blankTone, /helmx-sr-only/)

  const emptyRich = renderToString(e(StatusLight, { tone: 'done', 'aria-label': '   ', label: e('span', null) }))
  assert.match(emptyRich, /aria-label="done"/)
  assert.doesNotMatch(emptyRich, /aria-labelledby=/)
  assert.doesNotMatch(emptyRich, /helmx-sr-only/)
})

test('Button, IconButton, Badge, Stack, and TabCount SSR contracts', () => {
  assertMatchesAll(renderToString(e(Button, null, 'Save')), [/<button[^>]*type="button"[^>]*class="btn btn-secondary"/, /<span class="btn-label">Save<\/span><\/button>/])
  assert.match(renderToString(e(Button, { variant: 'primary', size: 'sm', pill: true, icon: 'check' }, 'Apply')), /class="btn btn-primary btn-sm btn-pill"[\s\S]*<svg/)
  const dangerSm = renderToString(e(Button, { variant: 'danger', size: 'sm' }, 'Delete'))
  assert.match(dangerSm, /class="btn btn-danger btn-sm"/)
  assert.doesNotMatch(dangerSm, /btn-danger-sm/)
  assertMatchesAll(renderToString(e(Button, { variant: 'secondary', size: 'xs', icon: 'save', pending: true, 'aria-busy': false }, 'Saving')), [/class="btn btn-secondary btn-xs"/, /disabled=""/, /aria-busy="true"/, /spin-slow/])

  assertMatchesAll(renderToString(e(IconButton, { icon: 'refresh-cw', label: 'Refresh', size: 'sm' })), [/class="btn btn-ghost btn-icon-sm"/, /aria-label="Refresh"/, /title="Refresh"/])
  assertMatchesAll(renderToString(e(IconButton, { icon: 'trash-2', 'aria-label': 'Remove', variant: 'danger', size: 'xs', pending: true, 'aria-busy': false })), [/class="btn btn-danger btn-icon-xs"/, /aria-busy="true"/, /spin-slow/])
  const iconFallback = renderToString(e(IconButton, { icon: 'x', label: '   ', 'aria-label': 'Close' }))
  assert.match(iconFallback, /aria-label="Close"/)
  assert.doesNotMatch(iconFallback, /title="/)
  assert.doesNotMatch(iconFallback, /aria-pressed=/)

  assertMatchesAll(renderToString(e(Button, { variant: 'inline', icon: 'chevron-down' }, 'Expand')), [/class="btn btn-inline"/, /width="11"/, /<\/svg><span class="btn-label">Expand<\/span><\/button>/])
  assert.match(renderToString(e(Button, { icon: 'external-link' }, 'Open ', 42)), /<span class="btn-label">Open [\s\S]*42<\/span><\/button>/)
  for (const emptyChild of ['', false, null, [false, '']]) {
    assert.doesNotMatch(renderToString(e(Button, { icon: 'check', 'aria-label': 'Only icon' }, emptyChild)), /btn-label/)
  }
  const paneAct = renderToString(e(Button, { icon: 'refresh-cw', size: 'sm' }, e('span', { className: 'pane-action-label' }, 'Refresh')))
  assert.match(paneAct, /<\/svg><span class="pane-action-label">Refresh<\/span><\/button>/)
  assert.doesNotMatch(paneAct, /btn-label/)

  assertMatchesAll(renderToString(e(IconButton, { icon: 'list-filter', label: 'Filter', size: 'xs', active: true })), [/class="btn btn-ghost btn-icon-xs is-active"/, /aria-pressed="true"/])
  assertMatchesAll(renderToString(e(IconButton, { icon: 'list-filter', label: 'Filter', size: 'xs', active: false })), [/class="btn btn-ghost btn-icon-xs"/, /aria-pressed="false"/])
  for (const props of [{ icon: 'x' as const, label: '' }, { icon: 'x' as const, label: '   ' }, { icon: 'x' as const, 'aria-label': '   ' }]) {
    assert.throws(() => renderToString(e(IconButton, props)), /non-empty/)
  }

  assertMatchesAll(renderToString(e(Badge, { tone: 'ok', icon: 'check', mono: true }, 'v1.2.3')), [/class="badge badge-ok mono"/, /<span>v1\.2\.3<\/span>/])
  const stackHtml = renderToString(e(Stack, { direction: 'horizontal', gap: 'md', align: 'center', justify: 'between', wrap: true, inline: true }, 'A', 'B'))
  assert.match(stackHtml, /class="helmx-stack helmx-stack-inline helmx-stack-horizontal helmx-stack-gap-md helmx-stack-align-center helmx-stack-justify-between helmx-stack-wrap"/)
  assert.doesNotMatch(stackHtml, /style=/)

  assert.ok(Tabs.Count === TabCount)
  assertMatchesAll(renderToString(e(Tabs, { value: 'all', variant: 'pills', size: 'sm' }, e(TabsList, { 'aria-label': 'Categories' }, e(TabsTrigger, { value: 'all' }, e('span', null, 'All'), e(TabCount, null, 12))))), [/helmx-tabs-pills helmx-tabs-sm/, /class="helmx-tab-count tabular-nums">12<\/span>/])
})

test('EditorActions defaults to a single localized save and locks the whole group during writes', async () => {
  const calls: string[] = []
  const onSave = () => { calls.push('save') }
  const remove = { label: '删除', onClick: () => { calls.push('delete') } }
  const full = { onCancel: () => { calls.push('cancel') }, remove }
  const render = (props: Partial<HelmxUi.EditorActionsProps> = {}) => e(HelmxUi.UiLocaleProvider, { locale: 'zh-CN' },
    e(HelmxUi.EditorActions, { onSave, ...props }))
  await withMountedRoot(render(), async ({ host, rerender }) => {
    const buttons = () => Array.from(host.querySelectorAll('button'))
    assert.deepEqual(buttons().map(b => b.textContent), ['保存'])
    await actClick(buttons()[0])
    await rerender(render({ ...full, saveDisabled: true }))
    assert.deepEqual(buttons().map(b => [b.textContent, b.disabled]), [['删除', false], ['取消', false], ['保存', true]])
    await actClick(buttons()[0])
    await actClick(buttons()[1])
    assert.deepEqual(calls, ['save', 'delete', 'cancel'])
    await rerender(render({ onSave: undefined, remove }))
    assert.deepEqual(buttons().map(b => b.textContent), ['删除'])
    for (const state of [{ saving: true }, { remove: { ...remove, pending: true } }, { busy: true }]) {
      await rerender(render({ ...full, ...state }))
      assert.ok(buttons().every(b => b.disabled))
    }
  })
})

test('Field, Input (prefix/suffix), Textarea, Select, MultiSelect, Switch, Checkbox FieldContext (SSR)', () => {
  const doc = ssrDom(e(Field, { label: 'API Key', hint: 'Stored encrypted', error: 'Key is required', required: true }, e(Input, { size: 'sm', mono: true, 'aria-describedby': 'custom-note', value: '', readOnly: true })))
  const label = doc.querySelector('label.helmx-field-label')!
  const input = doc.querySelector('input.input.input-sm.mono')!
  const errEl = doc.querySelector('.helmx-error-text')!
  const hintEl = doc.querySelector('p.helmx-helper-text')!
  assert.deepEqual([label.contains(input), label.getAttribute('for'), input.getAttribute('aria-invalid'), input.hasAttribute('required'), input.getAttribute('aria-describedby'), errEl.getAttribute('role')], [false, input.id, 'true', true, `custom-note ${errEl.id} ${hintEl.id}`, null])
  assert.match(renderToString(e(ErrorText, { live: true }, 'Submit failed')), /role="alert"/)
  assert.match(renderToString(e(HelperText, null, 'Optional note')), /class="helmx-helper-text"/)

  const ta = ssrDom(e(Field, { label: 'Notes', error: 'Too long', required: true }, e(Textarea, { id: 'notes-custom', invalid: false, required: false, mono: true }))).querySelector('textarea.textarea.mono')!
  assert.deepEqual([ta.id, ta.getAttribute('aria-invalid'), ta.hasAttribute('required')], ['notes-custom', null, false])

  const fields = [...ssrDom(e(Fragment, null,
    e(Field, { label: 'Region', error: 'Select a region', required: true }, e(Select, { value: 'us', options: [{ value: 'us', label: 'US' }], onChange: noop })),
    e(Field, { label: 'Scopes', error: 'Pick at least one' }, e(MultiSelect, { open: true, inline: true, value: [], options: [{ value: 'read', label: 'Read' }] })),
    e(Field, { label: 'Enable sync', hint: 'Runs hourly' }, e(Switch, { checked: true, onChange: noop })),
    e(Field, { label: 'Notifications', htmlFor: false, error: 'Choose an option' }, e(Checkbox, { checked: false, onChange: noop, label: 'Email alerts' })),
  )).querySelectorAll('.helmx-field')]
  assert.equal(fields.length, 4)

  const sTrig = fields[0]!.querySelector('.helmx-select-trigger')!
  assert.deepEqual([fields[0]!.querySelector('label.helmx-field-label')?.getAttribute('for'), sTrig.getAttribute('aria-invalid'), sTrig.getAttribute('aria-required'), (sTrig.getAttribute('aria-describedby') ?? '').includes('-error')], [sTrig.id, 'true', 'true', true])

  const mCheck = fields[1]!.querySelector('.helmx-select-multi-check')!
  assert.ok(fields[1]!.querySelector('[role="option"] [role="checkbox"]') === null)
  assert.deepEqual([fields[1]!.querySelector('.helmx-select-trigger')!.getAttribute('aria-invalid'), mCheck.getAttribute('aria-hidden'), mCheck.getAttribute('aria-invalid')], ['true', 'true', null])

  const swBtn = fields[2]!.querySelector('[role="switch"]')!
  assert.ok(fields[2]!.querySelector('label.helmx-field-label')?.getAttribute('for') === swBtn.id && (swBtn.getAttribute('aria-describedby') ?? '').includes('-hint'))

  const grpSpan = fields[3]!.querySelector('span.helmx-field-label')!
  assert.deepEqual([fields[3]!.getAttribute('role'), fields[3]!.getAttribute('aria-labelledby'), fields[3]!.querySelector('[role="checkbox"]')?.getAttribute('aria-invalid'), fields[3]!.querySelectorAll('label label').length], ['group', grpSpan.id, 'true', 0])

  const psDoc = ssrDom(e(Field, { label: 'Tier ID', hint: 'Lowercase slug', error: 'Already exists', required: true }, e(Input, { size: 'sm', mono: true, prefix: 'tier/', suffix: 'v1', value: 'coder', readOnly: true, className: 'custom-wrap', inputClassName: 'custom-inner' })))
  const psInput = psDoc.querySelector('input.helmx-input-inner.mono.custom-inner')!
  assert.ok(psDoc.querySelector('.helmx-input-wrap.helmx-input-wrap-sm.mono.is-invalid.custom-wrap') !== null)
  assert.deepEqual([psDoc.querySelector('label.helmx-field-label')?.getAttribute('for'), psInput.getAttribute('aria-invalid'), psInput.hasAttribute('required'), (psInput.getAttribute('aria-describedby') ?? '').includes('-error'), psDoc.querySelector('.helmx-input-prefix')?.textContent, psDoc.querySelector('.helmx-input-suffix')?.textContent], [psInput.id, 'true', true, true, 'tier/', 'v1'])
})

test('ActionCard keeps detail, inline actions and dismissal as separate controls', () => {
  const actions = e(Button, { size: 'xs', variant: 'inline' }, 'Continue')
  const compact = ssrDom(e(ActionCard, { title: 'Review changes', icon: 'message-square', actions, detail: { label: 'Inspect', onOpen: noop } }))
  const root = compact.querySelector('.helmx-action-card')!
  assert.ok(root.hasAttribute('data-compact'))
  assert.equal(root.querySelector('button[aria-haspopup="dialog"]')?.textContent, 'Review changes')
  assert.equal(root.querySelector(':scope > .helmx-action-card-actions')?.textContent, 'Continue')
  assert.ok(!root.querySelector('button button'))

  const full = ssrDom(e(ActionCard, { title: 'Check the export', description: 'Check the field names.', actions,
    trailing: e(IconButton, { icon: 'x', label: 'Dismiss' }) }))
  const notice = full.querySelector('.helmx-action-card')!
  assert.ok(!notice.hasAttribute('data-compact'))
  assert.equal(notice.querySelector('.helmx-action-card-description')?.textContent, 'Check the field names.')
  assert.equal(notice.querySelector('.helmx-action-card-content .helmx-action-card-actions')?.textContent, 'Continue')
  assert.ok(notice.querySelector(':scope > button[aria-label="Dismiss"]'))
  assert.ok(!ssrDom(e(ActionCard, { title: 'Done' })).querySelector('button, .helmx-action-card-actions'))
})

test('Card, SelectCard, CardGrid, MonoId, List, and ListRow SSR contracts', () => {
  const cardDoc = ssrDom(e(Card, { variant: 'subtle', tone: 'danger', title: 'Danger Zone', subtitle: 'Irreversible actions', actions: e(Button, { variant: 'danger', size: 'sm' }, 'Delete'), footer: e('span', null, 'Requires confirmation') }, e('p', null, 'Removes all stored tokens.')))
  assert.equal(cardDoc.querySelector('section.helmx-card.helmx-card-subtle.helmx-card-danger')?.getAttribute('aria-labelledby'), cardDoc.querySelector('h3.helmx-card-title')?.id)

  const gridDoc = ssrDom(e(CardGrid, { minWidth: 'sm', gap: 'lg' }, e(SelectCard, {
    title: 'vmi-bot', subtitle: 'Sync connector', selected: true, tone: 'warn', onSelect: noop,
    actions: e(Switch, { checked: true, onChange: noop, 'aria-label': 'Toggle vmi-bot' }),
    footer: e(MonoId, { value: 'bot_1234567890abcdef', display: 'bot_1234...cdef' }),
  }, e('p', null, 'Body text'))))
  const trigger = gridDoc.querySelector('button.helmx-select-card-trigger')!
  const mono = gridDoc.querySelector('code.helmx-mono-id-code')!
  assert.ok(gridDoc.querySelector('.helmx-card-grid.helmx-card-grid-sm.helmx-card-grid-gap-lg') !== null && gridDoc.querySelector('button.helmx-mono-id-copy') !== null)
  assert.deepEqual([gridDoc.querySelector('article.helmx-select-card.is-selected.helmx-select-card-warn')?.getAttribute('role'), trigger.getAttribute('aria-pressed'), trigger.contains(gridDoc.querySelector('[role="switch"]')), mono.getAttribute('title'), mono.textContent], [null, 'true', false, 'bot_1234567890abcdef', 'bot_1234...cdef'])

  const plainMono = renderToString(e(MonoId, { value: 'id-999', copyable: false }))
  assert.match(plainMono, /helmx-mono-id-code/)
  assert.doesNotMatch(plainMono, /helmx-mono-id-copy/)

  const catDoc = ssrDom(e(SelectCard, {
    icon: 'server', title: 'gpu-box', badges: e(Badge, { tone: 'neutral' }, 'Local'), status: e(StatusLight, { tone: 'done', label: 'Online' }),
    subtitle: 'node-gpu-01', description: 'Primary remote build node with 8 GPUs.', actions: e(IconButton, { icon: 'more-horizontal', label: 'Node actions', size: 'xs' }),
    footer: e(Badge, { tone: 'neutral', mono: true }, 'bash'), selected: false, onSelect: noop,
  }))
  const cTrig = catDoc.querySelector('button.helmx-select-card-trigger')!
  const cIcon = catDoc.querySelector('.helmx-select-card-icon')!
  assert.ok(cIcon.querySelector('svg') !== null && cTrig.contains(cIcon) && cTrig.contains(catDoc.querySelector('.helmx-select-card-badges')))
  assert.ok(!cTrig.contains(catDoc.querySelector('.helmx-select-card-status')) && !cTrig.contains(catDoc.querySelector('.helmx-card-actions button')))
  assert.deepEqual([...catDoc.querySelector('.helmx-select-card-header')!.children].map((x) => x.classList[0]), ['helmx-select-card-trigger', 'helmx-select-card-status', 'helmx-card-actions'])
  assert.equal(catDoc.querySelector('.helmx-select-card-desc')?.textContent, 'Primary remote build node with 8 GPUs.')

  const list = ssrDom(e(List, { density: 'compact', label: 'Model tiers' },
    e(ListRow, {
      title: 'tier/coder', meta: e('code', null, 'claude-sonnet'), description: 'Fast coding tier', selected: true, tone: 'warn', onSelect: noop,
      trailing: e(Switch, { checked: true, onChange: noop, 'aria-label': 'Enable coder' }),
      status: e(StatusLight, { tone: 'done', label: 'Available' }),
      actions: e(IconButton, { icon: 'trash-2', label: 'Delete coder', size: 'xs' }),
    }),
    e(ListRow, { title: 'Starter template', meta: 'tpl-1', tone: 'danger', interactive: false, trailing: e(Button, { size: 'xs' }, 'Apply'), status: e(StatusLight, { tone: 'idle', label: 'Idle' }) }, e('div', { className: 'extra-chips' }, 'tier/fast')),
  )).querySelector('[role="list"].helmx-list.helmx-list-compact')!
  assert.equal(list.getAttribute('aria-label'), 'Model tiers')
  const [r1, r2] = [...list.querySelectorAll('[role="listitem"].helmx-list-row')]
  assert.ok(r1!.classList.contains('helmx-list-row-interactive') && r1!.classList.contains('is-selected') && r1!.classList.contains('helmx-list-row-warn'))
  assert.deepEqual([...r1!.querySelector('.helmx-list-row-line')!.children].map((x) => x.classList[0]), ['helmx-list-row-trigger', 'helmx-list-row-trailing', 'helmx-list-row-status', 'helmx-list-row-actions'])
  const t1 = r1!.querySelector('button.helmx-list-row-trigger.helmx-list-row-cols-3')!
  assert.ok(t1.getAttribute('aria-pressed') === 'true' && !t1.contains(r1!.querySelector('[role="switch"]')) && !t1.contains(r1!.querySelector('.helmx-list-row-status .helmx-status-light-done')) && !t1.contains(r1!.querySelector('.helmx-list-row-actions button')))
  assert.ok(!r2!.classList.contains('helmx-list-row-interactive') && r2!.classList.contains('helmx-list-row-danger') && r2!.querySelector('button.helmx-list-row-trigger') === null && r2!.querySelector('.helmx-list-row-static.helmx-list-row-cols-2') !== null && r2!.querySelector('.helmx-list-row-status .helmx-status-light-idle') !== null && r2!.querySelector('.helmx-list-row-extra .extra-chips')?.textContent === 'tier/fast')
})

test('Screen topbar + ScreenFrame shared skeleton parity & UiScope stamping (SSR)', () => {
  assert.ok(typeof HelmxUi.ScreenFrame === 'function' && !(UI_SHARED_EXPORTS as readonly string[]).includes('ScreenFrame'))
  const childClasses = (root: Element) => [...root.children].map((x) => x.className)

  const pane = ssrDom(e(Screen, {
    topbar: true, dataView: 'skill-center', className: 'skill-center', icon: 'sparkles', title: 'Skills',
    actions: e(Button, { size: 'sm' }, 'Refresh'), topbarEnd: e(IconButton, { icon: 'columns', label: 'Split', size: 'sm' }),
    toolbar: e(ScreenToolbar, { label: 'Skill filters' }, e('span', null, 'Filter bar')),
    banner: e('div', { className: 'diag-banner' }, 'Offline warning'), overlays: e('div', { className: 'drawer-overlay' }, 'Drawer'),
    bodyId: 'skills-panel', bodyRole: 'tabpanel',
  }, e('div', { className: 'stage-body' }, 'Cards'))).querySelector('.helmx-pane.screen-pane.skill-center')!
  assert.ok(pane.getAttribute('data-view') === 'skill-center' && pane.querySelector('.pane-topbar .pane-title-group svg') !== null && pane.querySelector('.pane-topbar .pane-title')?.textContent === 'Skills' && pane.querySelectorAll('.pane-topbar .pane-actions button').length === 2 && pane.querySelector(':scope > .drawer-overlay') !== null)
  assert.equal(pane.querySelector(':scope > .screen-toolbar-bar[data-screen-layout="contained"] .screen-toolbar')?.getAttribute('aria-label'), 'Skill filters')
  const hostBody = pane.querySelector(':scope > .screen-host-body#skills-panel[role="tabpanel"]')!
  assert.deepEqual([hostBody.querySelector('.screen-container > .screen-banner .diag-banner')?.textContent, hostBody.querySelector('.screen-container > .stage-body')?.textContent], ['Offline warning', 'Cards'])

  const framePane = ssrDom(e(ScreenFrame, {
    className: 'demo-frame', dataView: 'demo', icon: 'layers', title: 'Demo', subtitle: '3 items',
    actions: e('div', { className: 'host-actions-slot' }), topbarEnd: e(Button, { size: 'sm' }, 'Split'),
    toolbar: e('div', { className: 'screen-toolbar-bar', 'data-screen-layout': 'contained' }),
    bodyId: 'demo-body', bodyRole: 'tabpanel', overlays: e('div', { className: 'drawer-overlay' }, 'Drawer'),
  }, e('div', { className: 'stage' }, 'Stage'))).querySelector('.helmx-pane.screen-pane.demo-frame')!
  assert.deepEqual([framePane.getAttribute('data-view'), framePane.getAttribute('data-plugin-id'), childClasses(framePane)], ['demo', null, ['pane-topbar', 'screen-toolbar-bar', 'screen-host-body', 'drawer-overlay']])
  const topbar = framePane.querySelector(':scope > .pane-topbar')!
  assert.ok(topbar.querySelector('.pane-title-group svg') !== null && topbar.querySelector('.pane-title')?.textContent === 'Demo' && topbar.querySelector('.pane-title-group .screen-subtitle')?.textContent === '3 items' && topbar.querySelector('.pane-actions > .host-actions-slot + button') !== null)
  assert.deepEqual([framePane.querySelector(':scope > .screen-host-body#demo-body[role="tabpanel"][data-screen-host="true"]')?.firstElementChild?.className, framePane.querySelector(':scope > .drawer-overlay')?.textContent], ['stage', 'Drawer'])

  const bare = ssrDom(e(ScreenFrame, { title: 'Bare' })).querySelector('.helmx-pane.screen-pane')!
  assert.ok(bare.querySelector('.pane-actions') === null && bare.querySelector('.pane-title-group svg') === null)
  assert.deepEqual([childClasses(bare), bare.querySelector('.pane-title')?.textContent, bare.querySelector('.screen-host-body')?.childElementCount], [['pane-topbar', 'screen-host-body'], 'Bare', 0])
  assert.ok(ssrDom(e(ScreenFrame, { title: 'Trailing', topbarEnd: e(Button, { size: 'sm' }, 'Split') })).querySelector('.pane-topbar > .pane-actions > button') !== null)

  const custom = ssrDom(e(ScreenFrame, { topbar: e('header', { className: 'custom-topbar' }), title: 'ignored', toolbar: e('div', { className: 'slot' }) }, e('div', null, 'Stage'))).querySelector('.helmx-pane.screen-pane')!
  assert.ok(custom.querySelector('.pane-topbar') === null && custom.querySelector('.pane-title') === null)
  assert.deepEqual(childClasses(custom), ['custom-topbar', 'slot', 'screen-host-body'])

  const splitBtn = e(Button, { size: 'sm' }, 'Split')
  const viaScreen = ssrDom(e(Screen, { topbar: true, title: 'Parity', topbarEnd: splitBtn, toolbar: e(ScreenToolbar, { label: 'Filters' }) }, e('div', null, 'Body'))).querySelector('.helmx-pane.screen-pane')!
  const viaFrame = ssrDom(e(ScreenFrame, { title: 'Parity', topbarEnd: splitBtn, toolbar: e('div', { className: 'screen-toolbar-bar' }) }, e('div', { className: 'screen-container' }, 'Body'))).querySelector('.helmx-pane.screen-pane')!
  assert.deepEqual(childClasses(viaScreen), ['pane-topbar', 'screen-toolbar-bar', 'screen-host-body'])
  assert.deepEqual(childClasses(viaFrame), ['pane-topbar', 'screen-toolbar-bar', 'screen-host-body'])

  assert.match(renderToString(e(UiScope, { scopeId: 'builtin:herdr' }, e(ScreenFrame, { title: 'Scoped' }, e('div', null, 'Body')))), /<div class="helmx-pane screen-pane" data-plugin-id="builtin:herdr">/)
  assert.match(renderToString(e(UiScope, { scopeId: 'builtin:herdr' }, e(Screen, { topbar: true, title: 'Scoped' }, e('div', null, 'Body')))), /<div class="helmx-pane screen-pane" data-plugin-id="builtin:herdr">/)
})

test('Keyboard & ARIA: ScreenToolbar, DataTable wrap, BatchBar Escape, SearchBox, forwardRef', async () => {
  assert.match(renderToString(e(ScreenToolbar, { label: 'Filters' }, e('span', null, 'X'))), /role="toolbar"/)
  assert.match(renderToString(e(DataTable, { label: 'Metrics', columns: 2, children: e('thead', null, e('tr', null, e('th', null, 'A'), e('th', null, 'B'))) })), /class="helmx-table-wrap"[^>]*role="region"[^>]*tabindex="0"/)

  const switchRef = React.createRef<HTMLButtonElement>()
  const checkboxRef = React.createRef<HTMLButtonElement>()
  let exited = 0, query = 'hello'
  await withMountedRoot(
    e('div', null,
      e(BatchBar, { selectedCount: 3, selectedLabel: '3 selected', onExit: () => (exited += 1), actions: e(Button, { size: 'xs' }, 'Delete') }),
      e(SearchBox, { value: query, onChange: (n) => (query = n), ariaLabel: 'Filter' }),
      e(Switch, { ref: switchRef, checked: false, onChange: noop, 'aria-label': 'Sw' }),
      e(Checkbox, { ref: checkboxRef, checked: false, onChange: noop, 'aria-label': 'Cb' })),
    async ({ host }) => {
      const batchBar = host.querySelector<HTMLElement>('.batch-bar')!
      assert.deepEqual([batchBar.getAttribute('role'), host.querySelector('.batch-bar-count')?.getAttribute('aria-live')], ['toolbar', 'polite'])
      await actKey(batchBar.querySelector('button')!, 'Escape')
      assert.equal(exited, 1)

      const searchInput = host.querySelector<HTMLInputElement>('.search-box input')!
      const clearBtn = host.querySelector<HTMLButtonElement>('.search-box-clear')!
      await actRender(() => clearBtn.focus())
      await actClick(clearBtn)
      assert.equal(query, '')
      assert.ok(document.activeElement === searchInput)
      assert.deepEqual([switchRef.current?.getAttribute('role'), checkboxRef.current?.getAttribute('role')], ['switch', 'checkbox'])
    },
  )
})
