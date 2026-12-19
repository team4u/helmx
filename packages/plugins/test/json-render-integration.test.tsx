/**
 * JSON Render 跨原语集成验收（真实编译的 `index.tsx` + 真实注册表，零 mock 原语）。
 *
 * 锁定聊天卡片里几种原语组合时的真实行为：Select / 图表经 `$state` 联动表格筛选、行操作与批量动作以真实
 * `$row` / `$selection` 作用域派发、只读预览禁掉表格与表单的全部交互入口、危险动作先经 ConfirmDialog。
 */
import assert from 'node:assert/strict'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { afterAll, test } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import './helpers/register-happy-dom.js'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'

ensureHappyDom()

const { CLIENT_SHARED_GLOBALS, compilePluginClientModule } = await import('@helmx/plugin-build')
const HelmxUi = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')
const req = createRequire(new URL('../../plugin-client/package.json', import.meta.url))
const React = req('react') as typeof import('react')
const ReactDOMClient = req('react-dom/client') as { createRoot: (c: Element) => { render(n: import('react').ReactNode): void; unmount(): void } }

const g = globalThis as Record<string, unknown>
g[CLIENT_SHARED_GLOBALS['react']!] = React
g[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = req('react/jsx-runtime')
g[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = HelmxUi
g[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = HelmxPluginClient
g[CLIENT_SHARED_GLOBALS['lucide-react']!] = req('lucide-react')
g['IS_REACT_ACT_ENVIRONMENT'] = true

const clientRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../src/json-render/client')
const cacheDir = await makeTempDir('helmx-jr-integration-')
afterAll(() => cleanupDir(cacheDir))
const compiled = await compilePluginClientModule('builtin:json-render', clientRoot, 'index.tsx', cacheDir)
const modPath = join(cacheDir, 'index.mjs')
writeFileSync(modPath, compiled.code, 'utf8')
const { JsonRenderCodeBlock } = (await import(pathToFileURL(modPath).href)) as {
  JsonRenderCodeBlock: React.ComponentType<{ language: string; code: string; conversationId?: number; readOnlyPreview?: boolean }>
}

interface Dispatch { actionId: string; input: unknown; conversationId?: number; text?: string }

function mount(t: { onTestFinished: (fn: () => void | Promise<void>) => void }, readOnlyPreview = false) {
  const dispatched: Dispatch[] = []
  const notices: string[] = []
  const port = {
    getAuthenticated: () => true, subscribeAuthenticated: () => () => {},
    getTheme: () => 'light' as const, getLocale: () => 'en' as const, subscribePrefs: () => () => {},
    invokePluginAction: async (pluginId: string, actionId: string, input: unknown, conversationId?: number) => {
      dispatched.push({ actionId: `${pluginId}:${actionId}`, input, conversationId })
      return { ok: true }
    },
    submitConversationInput: async (conversationId: number, input: { text: string }) => { dispatched.push({ actionId: 'helmx:send', input: undefined, conversationId, text: input.text }) },
    notify: (message: string) => { notices.push(message) },
  } as unknown as Parameters<typeof HelmxPluginClient.createPluginClientContext>[0]
  const pluginCtx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 19)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })
  const render = (code: string) => React.act(async () => {
    root.render(React.createElement(
      HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
      React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: pluginCtx },
        React.createElement(JsonRenderCodeBlock, { language: 'ui', code, conversationId: 19, readOnlyPreview }),
      ),
    ))
  })
  return { container, dispatched, notices, render }
}

const settle = async () => { await React.act(async () => { await new Promise((r) => setTimeout(r, 20)) }) }
const buttonByText = (container: HTMLElement, text: string): HTMLButtonElement[] =>
  [...container.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === text) as HTMLButtonElement[]
const tableOf = (container: HTMLElement): HTMLElement => {
  const el = container.querySelector('.jr-table') as HTMLElement | null
  assert.ok(el !== null, 'the real Table renders')
  return el
}

const REGIONS = [
  { id: 'w1', region: 'west', amount: 10 },
  { id: 'e1', region: 'east', amount: 20 },
  { id: 'e2', region: 'east', amount: 30 },
]

test('Select → Table：选择写入 $state 后表格按 filter 即时筛选， KV 同步显示', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack', state: { region: 'all' }, children: [
      { component: 'Select', label: 'Region', bind: 'region', options: [{ label: 'All', value: 'all' }, { label: 'West', value: 'west' }, { label: 'East', value: 'east' }] },
      { component: 'Text', text: 'region={$state.region}' },
      { component: 'Table', rowKey: 'id', columns: [{ key: 'id', label: 'ID' }, { key: 'amount', label: 'Amount', format: 'number' }], rows: REGIONS,
        filter: { field: 'region', value: '{$state.region}', allValue: 'all' } },
    ],
  }))
  assert.ok(tableOf(h.container).textContent?.includes('w1') && tableOf(h.container).textContent?.includes('e2'), 'allValue shows every row')
  assert.match(h.container.textContent ?? '', /region=all/)

  // Drive the Select the way a user does: Radix trigger → option. The bound value goes through the runtime's setState.
  const trigger = h.container.querySelector('button.helmx-select-trigger') as HTMLButtonElement | null
  assert.ok(trigger !== null, 'Select renders the Radix trigger')
  // Radix Select opens on pointerdown (mouse) and Enter/ArrowDown (keyboard); happy-dom needs the keyboard
  // path for the listbox to mount (same driver the controls suite uses).
  React.act(() => trigger!.focus())
  React.act(() => trigger!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'mouse' })))
  React.act(() => trigger!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  React.act(() => trigger!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })))
  await settle()
  const option = [...document.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes('East')) as HTMLElement | undefined
  assert.ok(option !== undefined, 'the East option is listed')
  React.act(() => option!.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'mouse' })))
  React.act(() => option!.click())
  await settle()

  assert.match(h.container.textContent ?? '', /region=east/, 'bind wrote $state.region')
  const tableText = tableOf(h.container).textContent ?? ''
  assert.ok(tableText.includes('e1') && tableText.includes('e2'), 'matching rows remain')
  assert.equal(tableText.includes('w1'), false, 'the non-matching row is filtered out in place')
  assert.equal(h.dispatched.length, 0, 'a bound Select only writes local $state; it never dispatches a host action')
})

test('rowActions 与 batchActions 以真实 $row / $selection 作用域派发；onSelectionChange 只走本地 state:set', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack', state: { picked: [] }, children: [
      { component: 'Table', rowKey: 'id', selectable: true, columns: [{ key: 'id', label: 'ID' }, { key: 'amount', label: 'Amount' }], rows: REGIONS,
        onSelectionChange: { type: 'state:set', key: 'picked', value: '{$selection.keys}' },
        rowActions: [{ label: 'Open', action: { type: 'helmx:action', actionId: 'rows.open', input: { id: '{$row.id}', amount: '{$row.amount}' } } }],
        batchActions: [{ label: 'Export', action: { type: 'helmx:action', actionId: 'rows.export', input: { ids: '{$selection.keys}', rows: '{$selection.rows}' } } }] },
      { component: 'Text', text: 'picked={$state.picked}' },
    ],
  }))
  assert.equal(h.dispatched.length, 0, 'mounting never dispatches')

  // Row action on the second row: `$row` is that row only.
  const openButtons = buttonByText(h.container, 'Open')
  assert.equal(openButtons.length, REGIONS.length, 'one row action per row')
  await React.act(async () => { openButtons[1]!.click() })
  await settle()
  assert.deepEqual(h.dispatched, [{ actionId: 'builtin:json-render:rows.open', input: { id: 'e1', amount: 20 }, conversationId: 19 }], 'rowAction resolves $row against the clicked row')

  // Select two rows (checkbox + header "select all" are the only entry points) and run the batch action.
  const boxes = [...h.container.querySelectorAll('tbody [role="checkbox"]')] as HTMLElement[]
  assert.equal(boxes.length, REGIONS.length)
  for (const idx of [0, 2]) await React.act(async () => { boxes[idx]!.click() })
  await settle()
  assert.match(h.container.textContent ?? '', /picked=\["w1","e2"\]/, 'onSelectionChange wrote the selected keys through the local state:set')
  const exportBtn = buttonByText(h.container, 'Export')[0]
  assert.ok(exportBtn !== undefined, 'the batch bar appears once rows are selected')
  await React.act(async () => { exportBtn.click() })
  await settle()
  assert.deepEqual(h.dispatched[1], { actionId: 'builtin:json-render:rows.export', input: { ids: ['w1', 'e2'], rows: [REGIONS[0], REGIONS[2]] }, conversationId: 19 }, 'batchActions receive the real $selection')
  assert.equal(h.dispatched.filter((d) => d.actionId === 'helmx:send').length, 0, 'selection callbacks never send to the conversation')
})

test('只读预览：表格的排序/选择/筛选/行操作/批量与表单输入全部不可交互且零派发', async (t) => {
  const h = mount(t, true)
  await h.render(JSON.stringify({
    component: 'Stack', children: [
      { component: 'TextInput', label: 'Name', bind: 'name' },
      { component: 'Select', label: 'Region', bind: 'region', options: [{ label: 'West', value: 'west' }] },
      { component: 'Table', rowKey: 'id', selectable: true, searchable: true, sortable: true, exportable: true,
        columns: [{ key: 'id', label: 'ID' }, { key: 'amount', label: 'Amount' }], rows: REGIONS,
        rowActions: [{ label: 'Open', action: { type: 'helmx:action', actionId: 'rows.open', input: { id: '{$row.id}' } } }],
        batchActions: [{ label: 'Export', action: { type: 'helmx:action', actionId: 'rows.export', input: { ids: '{$selection.keys}' } } }] },
    ],
  }))
  const table = tableOf(h.container)
  const interactive = [...table.querySelectorAll('button, input, [role="combobox"]')] as Array<HTMLElement & { disabled?: boolean }>
  assert.ok(interactive.length > 0, 'the table renders controls')
  assert.ok(interactive.every((el) => el.disabled === true || el.getAttribute('aria-disabled') === 'true' || el.getAttribute('tabindex') === '-1'),
    `every table control is disabled under readOnly: ${interactive.map((el) => `${el.tagName}.${el.className}`).join(' | ')}`)
  const formControls = [...h.container.querySelectorAll('.jr-shell-body input:not([placeholder="Search…"]), button.helmx-select-trigger')] as Array<HTMLElement & { disabled?: boolean }>
  assert.ok(formControls.length >= 2, 'the form controls render')
  assert.ok(formControls.every((el) => el.disabled === true), 'TextInput input and Select trigger are disabled under readOnlyPreview')

  // Known gap owned by @table (#210 item 2): the table's instant-search box is still enabled under readOnly.
  // Pinned separately below so this suite stays honest about what the real entry currently guarantees.

  // Clicking everything that is still a button must reach neither the host nor the conversation.
  for (const b of h.container.querySelectorAll('button')) await React.act(async () => { (b as HTMLButtonElement).click() })
  await settle()
  assert.equal(h.dispatched.length, 0, 'read-only preview dispatches nothing')
})

test('只读预览：表格即时搜索框也应禁用（@table #210 在途）', async (t) => {
  const h = mount(t, true)
  await h.render(JSON.stringify({ component: 'Table', rowKey: 'id', searchable: true, columns: [{ key: 'id', label: 'ID' }], rows: REGIONS }))
  const search = h.container.querySelector('input[placeholder="Search…"]') as HTMLInputElement | null
  assert.ok(search !== null && search.disabled === true, 'the instant-search input is disabled under readOnlyPreview')
})

test('危险动作：rowActions 与批量带 confirm 时先弹 ConfirmDialog，取消不派发、确认后以同一作用域派发', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack', children: [
      { component: 'Table', rowKey: 'id', selectable: true, columns: [{ key: 'id', label: 'ID' }], rows: REGIONS,
        rowActions: [{ label: 'Delete', tone: 'danger', confirm: 'Delete this row?', action: { type: 'helmx:action', actionId: 'rows.delete', input: { id: '{$row.id}' } } }],
        batchActions: [{ label: 'Purge', variant: 'danger', confirm: 'Purge the selected rows?', action: { type: 'helmx:action', actionId: 'rows.purge', input: { ids: '{$selection.keys}' } } }] },
    ],
  }))
  const del = buttonByText(h.container, 'Delete')[0]
  assert.ok(del !== undefined, 'the row action renders')
  await React.act(async () => { del!.click() })
  await settle()
  assert.equal(h.dispatched.length, 0, 'confirm gates the dispatch')
  const dialog = document.querySelector('[role="alertdialog"], [role="dialog"]') as HTMLElement | null
  assert.ok(dialog !== null && /Delete this row\?/.test(dialog.textContent ?? ''), 'ConfirmDialog shows the declared copy')
  const cancel = [...dialog!.querySelectorAll('button')].find((b) => /^(Cancel|取消)$/.test((b.textContent ?? '').trim())) as HTMLButtonElement | undefined
  assert.ok(cancel !== undefined, 'the dialog offers Cancel')
  await React.act(async () => { cancel!.click() })
  await settle()
  assert.equal(h.dispatched.length, 0, 'cancel dispatches nothing')

  await React.act(async () => { del!.click() })
  await settle()
  const confirm = [...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find((b) => !/^(Cancel|取消)$/.test((b.textContent ?? '').trim())) as HTMLButtonElement | undefined
  assert.ok(confirm !== undefined, 'the dialog offers the confirming action')
  await React.act(async () => { confirm!.click() })
  await settle()
  assert.deepEqual(h.dispatched, [{ actionId: 'builtin:json-render:rows.delete', input: { id: 'w1' }, conversationId: 19 }], 'confirming dispatches with the same $row scope')
})

test('Button / ActionBar 条目级 confirm（契约拼写）同样弹 ConfirmDialog；confirm:false 显式关闭', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack', children: [
      { component: 'Button', label: 'Publish', confirm: 'Publish to production?', action: { type: 'helmx:action', actionId: 'publish', input: {} } },
      { component: 'ActionBar', actions: [
        { label: 'Archive', confirm: 'Archive the record?', action: { type: 'helmx:action', actionId: 'archive', input: {} } },
        { label: 'Skip Gate', confirm: false, variant: 'danger', action: { type: 'helmx:action', actionId: 'skip', input: {} } },
      ] },
    ],
  }))
  assert.equal(h.dispatched.length, 0, 'mounting dispatches nothing')

  const publish = buttonByText(h.container, 'Publish')[0]!
  await React.act(async () => { publish.click() })
  await settle()
  assert.equal(h.dispatched.length, 0, 'entry-level confirm gates the dispatch')
  const dialog = () => document.querySelector('[role="alertdialog"], [role="dialog"]') as HTMLElement | null
  assert.ok(dialog() !== null && /Publish to production\?/.test(dialog()!.textContent ?? ''), 'the declared copy is shown')
  const confirmIn = (d: HTMLElement) => [...d.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Confirm') as HTMLButtonElement | undefined
  assert.ok(confirmIn(dialog()!) !== undefined, 'the dialog offers Confirm')
  await React.act(async () => { confirmIn(dialog()!)!.click() })
  await settle()
  assert.equal(h.dispatched[0]?.actionId, 'builtin:json-render:publish', 'confirming dispatches once')

  const archive = buttonByText(h.container, 'Archive')[0]!
  await React.act(async () => { archive.click() })
  await settle()
  assert.ok(dialog() !== null && /Archive the record\?/.test(dialog()!.textContent ?? ''), 'ActionBar items honour their entry-level confirm')
  await React.act(async () => { confirmIn(dialog()!)!.click() })
  await settle()
  assert.equal(h.dispatched[1]?.actionId, 'builtin:json-render:archive')

  // `confirm: false` on a danger variant is an explicit opt-out: dispatches immediately, no dialog.
  const skip = buttonByText(h.container, 'Skip Gate')[0]!
  await React.act(async () => { skip.click() })
  await settle()
  assert.equal(h.dispatched[2]?.actionId, 'builtin:json-render:skip', 'confirm:false turns the gate off')
  assert.equal(dialog(), null, 'no dialog for the explicit opt-out')
})

test('computed 表达式全展示原语平权渲染：KeyValueList（sum/div/format/插值）、BarList（无 NaN）、Steps、Table.rows FilterExpr', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Card',
    title: { value: { $ref: '$data.title' }, default: 'Usage Summary' },
    data: {
      used: 1200,
      rows: [
        { model: 'gpt-a', used: 1200, active: true },
        { model: 'gpt-b', used: 800, active: false },
      ],
    },
    children: [
      {
        component: 'KeyValueList',
        items: [
          { label: '档位', value: 'paid' },
          { label: '全部模型总用量', value: { data: { $ref: '$data.rows' }, op: 'sum', field: 'used' } },
          { label: 'gpt-a 占比', value: { op: 'div', args: [{ $ref: '$data.used' }, { data: { $ref: '$data.rows' }, op: 'sum', field: 'used' }] }, format: 'percent' },
          { label: '说明', value: '主模型用量 {$data.used}' },
          { key: 'Plain key' },
          { key: '/$data/rows/length', label: 'Pointer row count' },
          { key: '{$data.rows.length}', label: 'Brace row count' },
          { key: '/$data/missing/path', label: 'Missing path' },
          { key: '/$data/used', label: 'Pointer value' },
          { key: 3, label: 'Pre-evaluated key' },
        ],
      },
      {
        component: 'BarList',
        items: [
          { label: 'gpt-a', value: { $ref: '$data.used' }, max: { data: { $ref: '$data.rows' }, op: 'sum', field: 'used' } },
          { label: 'missing', value: { $ref: '$data.nonexistent' } },
        ],
      },
      {
        component: 'Steps',
        items: [
          { title: { value: { $ref: '$data.stepName' }, default: 'Aggregate' }, detail: { op: 'add', args: [1, 1] }, status: 'done' },
        ],
      },
      {
        component: 'Table',
        rows: { data: { $ref: '$data.rows' }, where: { op: 'eq', left: { $ref: '$row.active' }, right: true } },
        columns: [{ key: 'model', label: 'Model' }, { key: 'used', label: 'Used' }],
      },
    ],
  }))
  const text = h.container.textContent ?? ''
  assert.match(text, /Usage Summary/)
  assert.match(text, /2000/)
  assert.match(text, /60\.0%/)
  assert.match(text, /主模型用量 1200/)
  for (const [label, value] of [['档位', 'paid'], ['Plain key', 'Plain key'], ['Pointer row count', '2'],
    ['Brace row count', '2'], ['Missing path', '—'], ['Pointer value', '1200'], ['Pre-evaluated key', '3']]) {
    const entry = [...h.container.querySelectorAll('.kv-key')].find((node) => node.textContent === label)
    assert.equal(entry?.nextElementSibling?.textContent, value, label)
  }
  assert.equal(text.includes('"op":"sum"') || text.includes('"op":"div"'), false, 'KeyValueList must never dump raw computed JSON')
  assert.equal(text.includes('NaN'), false, 'BarList must never render NaN for missing computed values')
  assert.match(text, /Aggregate/)
  assert.equal(h.container.querySelectorAll('table.jr-table tbody tr').length, 1, 'Table.rows evaluates FilterExpr')
})

test('tearDown: happy-dom reset', () => { resetHappyDom() })
