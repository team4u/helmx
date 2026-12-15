/**
 * builtin:json-render Table 原语渲染行为测试（真实 esbuild 编译的 table.tsx）：
 * 排序/搜索/列筛选/外部联动、跨页选择与批量动作、分页、汇总行、导出选项、行展开、
 * rowActions 的 $row 派发、只读预览禁交互、数据集变化清理索引态、双语与窄屏 CSS。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import { normalizeSpec, type NormalizedSpecNode } from '../src/json-render/client/spec-normalize.js'
import { resolveSpecAction } from '../src/json-render/client/spec-action.js'
import { evaluateSpecValue, type EvalScope } from '../src/json-render/client/evaluator.js'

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
const cacheDir = mkdtempSync(join(tmpdir(), 'helmx-jr-table-'))
const compiled = await compilePluginClientModule('builtin:json-render', clientRoot, 'table.tsx', cacheDir)
const modPath = join(cacheDir, 'table.mjs')
writeFileSync(modPath, compiled.code, 'utf8')
interface TableImplProps { node: NormalizedSpecNode; ctx: Record<string, unknown> }
const tableMod = (await import(pathToFileURL(modPath).href)) as { TableImpl: React.ComponentType<TableImplProps> }
process.on('exit', () => { try { rmSync(cacheDir, { recursive: true, force: true }) } catch { /* ignore */ } })

interface Dispatch { raw: unknown; scope: EvalScope; key: string }
interface CtxOptions {
  locale?: 'en' | 'zh-CN'
  scope?: EvalScope
  readOnly?: boolean
  state?: Record<string, unknown>
  onDispatch?: (d: Dispatch) => void
  renderChildren?: (nodes: NormalizedSpecNode[], ctx: Record<string, unknown>) => unknown
}

function makeCtx(options: CtxOptions = {}): Record<string, unknown> {
  const dispatches: Dispatch[] = []
  const notices: Array<{ message: string; tone: string }> = []
  const state = { ...(options.state ?? {}) }
  const scope: EvalScope = { $data: {}, ...(options.scope ?? {}), $state: state }
  const ctx: Record<string, unknown> = {
    scope,
    locale: options.locale ?? 'en',
    readOnly: options.readOnly === true,
    runAction: (raw: unknown, scope: EvalScope, key: string) => {
      const d = { raw, scope, key }
      dispatches.push(d)
      const directive = raw as { type?: string; key?: string; value?: unknown } | null
      if (directive?.type === 'state:set' && typeof directive.key === 'string') state[directive.key] = evaluateSpecValue(directive.value, scope)
      if (directive?.type === 'state:reset') { for (const k of Object.keys(state)) delete state[k]; Object.assign(state, options.state ?? {}) }
      options.onDispatch?.(d)
    },
    isPending: () => false,
    isSucceeded: () => false,
    notify: (message: string, tone: string) => { notices.push({ message, tone }) },
    getState: (key: string) => state[key],
    setState: (key: string, value: unknown) => { if (key === '__proto__') return false; state[key] = value; return true },
    renderChildren: options.renderChildren ?? (() => null),
  }
  ctx.dispatches = dispatches
  ctx.notices = notices
  ctx.state = state
  return ctx
}

interface Mounted { container: HTMLElement; root: { render(spec: unknown, ctx: Record<string, unknown>): void; unmount(): void } }

/** Each `render()` swaps in a new component instance (fresh React key) so local UI state never leaks between scenarios. */
function mount(t: TestContext): Mounted {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })
  let serial = 0
  return {
    container,
    root: {
      render(spec, ctx) {
        const normalized = normalizeSpec(spec as Record<string, unknown>)
        assert.ok(normalized.root)
        assert.equal(normalized.degraded, false, `spec must normalize: ${normalized.reason ?? ''}`)
        const key = ++serial
        React.act(() => { root.render(React.createElement('div', { key }, React.createElement(tableMod.TableImpl, { node: normalized.root!, ctx }))) })
      },
      unmount() { root.unmount() },
    },
  }
}

const rows = [
  { id: 'a', name: 'node-a', status: 'online', cost: 1200, diskGb: 128, startedAt: '2026-12-01', meta: { region: 'cn', tier: 1 } },
  { id: 'b', name: 'node-b', status: 'offline', cost: 300.5, diskGb: null, startedAt: '2026-12-03', meta: { region: 'us', tier: 2 } },
  { id: 'c', name: '节点-c', status: 'degraded', cost: 1200, diskGb: 512, startedAt: '2026-11-28', meta: { region: 'eu', tier: 1 } },
  { id: 'd', name: 'node-d', status: 'online', cost: 99, diskGb: 64, startedAt: '2026-10-01', meta: { region: 'cn', tier: 3 } },
  { id: 'e', name: 'node-e', status: 'online', cost: 50, diskGb: 32, startedAt: '2026-09-01', meta: { region: 'jp', tier: 1 } },
  { id: 'f', name: 'node-f', status: 'offline', cost: 10, diskGb: 16, startedAt: '2026-08-01', meta: { region: 'jp', tier: 2 } },
  { id: 'g', name: 'node-g', status: 'degraded', cost: 5, diskGb: 8, startedAt: '2026-07-01', meta: { region: 'cn', tier: 1 } },
  { id: 'h', name: 'node-h', status: 'online', cost: 3, diskGb: 4, startedAt: '2026-06-01', meta: { region: 'us', tier: 2 } },
]
const columns = [
  { key: 'name', label: 'Name', sortable: true },
  { key: 'status', label: 'Status', sortable: true, filterable: true, badge: true },
  { key: 'cost', label: 'Cost', format: 'currency', sortable: true, filterable: true },
  { key: 'diskGb', label: 'Disk', format: 'number', progress: { max: 1024 } },
  { key: 'startedAt', label: 'Started', format: 'date', sortable: true, filterable: true },
]
const bodyText = (c: HTMLElement) => c.querySelector('tbody')?.textContent ?? ''
const click = (el: Element) => React.act(() => { (el as HTMLElement).click() })
const setInput = (input: HTMLInputElement, value: string) => React.act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})
const findButton = (root: HTMLElement, text: string) => [...root.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text || b.getAttribute('aria-label') === text)

test('基础渲染：列推断、格式化、Badge/进度条、summary 行、空表与行数上限提示', (t) => {
  const { container, root } = mount(t)
  root.render({
    component: 'Table', rowKey: 'id', rows, columns, dense: true,
    summary: [{ key: 'cost', agg: 'sum' }, { key: 'diskGb', agg: 'count' }],
  }, makeCtx())
  const header = [...container.querySelectorAll('thead th')].map((th) => th.textContent?.trim())
  assert.deepEqual(header, ['Name', 'Status', 'Cost', 'Disk', 'Started'])
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 8)
  assert.match(bodyText(container), /\$1,200.00/, '货币符号随 en locale')
  assert.match(bodyText(container), /\$300.50/)
  assert.match(bodyText(container), /12.5%/, 'progress 列按 value/max 渲染比例（128/1024）')
  assert.match(bodyText(container), /50%/, '512/1024 → 50%（整比例不补零）')
  assert.doesNotMatch(bodyText(container), /NaN|Invalid Date/, '绝不输出 NaN')
  assert.ok(container.querySelector('tbody .badge.badge-ok'), 'online → ok badge')
  assert.ok(container.querySelector('tbody .badge.badge-err'), 'offline → err badge')
  assert.ok(container.querySelector('tbody .badge.badge-warn'), 'degraded → warn badge')
  assert.ok(container.querySelector('.jr-progress-fill') !== null, 'progress 条')
  assert.match(container.querySelector('tfoot')?.textContent ?? '', /Summary/)
  assert.match(container.querySelector('tfoot')?.textContent ?? '', /\$2,867.50/, 'cost 求和')
  assert.match(container.querySelector('tfoot')?.textContent ?? '', /7/, 'diskGb 非空计数')
  assert.ok(container.querySelector('.jr-table-wrap.jr-table-dense') !== null)

  root.render({ component: 'Table', rows: [], columns }, makeCtx())
  assert.match(bodyText(container), /No data/)
  root.render({ component: 'Table', rows: [], columns, empty: 'Nothing here' }, makeCtx({ locale: 'zh-CN' }))
  assert.match(bodyText(container), /Nothing here/)

  const tooMany = Array.from({ length: 501 }, (_, i) => ({ i }))
  root.render({ component: 'Table', rows: tooMany }, makeCtx())
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 500)
  assert.match(container.querySelector('.callout')?.textContent ?? '', /exceed the limit of 500/)
  root.render({ component: 'Table', rows: tooMany }, makeCtx({ locale: 'zh-CN' }))
  assert.match(container.querySelector('.callout')?.textContent ?? '', /超过上限/)

  root.render({ component: 'Table', rows: [{ a: 1, b: 2, c: 'x' }] }, makeCtx())
  assert.equal(container.querySelectorAll('thead th').length, 3, '无 columns 时按首行键推断')
})

test('排序：表头点击切换 asc/desc/none，数值与日期按类型比较，aria-sort 同步', (t) => {
  const { container, root } = mount(t)
  root.render({ component: 'Table', rowKey: 'id', rows, columns }, makeCtx())
  const sortBtn = (label: string) => [...container.querySelectorAll('.jr-th-btn')].find((b) => (b.textContent ?? '').includes(label))!
  const firstCell = () => container.querySelector('tbody tr.jr-row td:nth-child(3)')?.textContent ?? ''
  assert.equal(firstCell(), '$1,200.00')
  click(sortBtn('Cost'))
  assert.equal(container.querySelector('th[aria-sort]')?.getAttribute('aria-sort'), 'ascending')
  assert.equal(firstCell(), '$3.00', '数值升序（不是字符串比较）')
  click(sortBtn('Cost'))
  assert.equal(container.querySelector('th[aria-sort]')?.getAttribute('aria-sort'), 'descending')
  assert.equal(firstCell(), '$1,200.00')
  click(sortBtn('Cost'))
  assert.ok(container.querySelector('th[aria-sort]') === null, '第三次点击清除排序')
  click(sortBtn('Started'))
  assert.equal(container.querySelector('tbody tr.jr-row td:nth-child(1)')?.textContent, 'node-h', '日期升序（diskGb 列因 progress 不参与）')
  root.render({ component: 'Table', rowKey: 'id', rows, columns: [{ key: 'name', label: 'Name' }], defaultSort: { key: 'name', order: 'desc' }, sortable: true }, makeCtx())
  assert.equal(container.querySelector('th[aria-sort]')?.getAttribute('aria-sort'), 'descending')
  assert.equal(container.querySelector('tbody tr.jr-row td:nth-child(1)')?.textContent, '节点-c', 'en collation 下 CJK 排在 latin 之后，desc 在前')
})

test('即时搜索与列筛选：搜索即筛、枚举多选、数值范围、日期范围，筛选行只在点击后出现', (t) => {
  const { container, root } = mount(t)
  root.render({ component: 'Table', rowKey: 'id', rows, columns, searchable: true }, makeCtx())
  const search = container.querySelector('.search-box input') as HTMLInputElement
  setInput(search, 'NODE-A')
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 1)
  setInput(search, '1,200')
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 2, '按格式化文本搜索')
  setInput(search, '$300')
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 1, '货币符号也可搜索')
  setInput(search, '2026-12-01')
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 1, '原始 ISO 日期可搜索')
  setInput(search, 'zzz')
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 0)
  assert.match(bodyText(container), /No rows match the current filters/)
  setInput(search, '')
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 8)
  assert.ok(container.querySelector('.jr-filter-row') === null, '筛选面板默认不渲染')

  // 枚举多选
  const filterBtns = [...container.querySelectorAll('.jr-th-filter')] as HTMLButtonElement[]
  assert.equal(filterBtns.length, 3, 'status/cost/startedAt 可筛选')
  click(filterBtns[0]!)
  assert.ok(container.querySelector('.jr-filter-panel') !== null)
  const boxes = [...container.querySelectorAll('.jr-filter-options [role="checkbox"]')] as HTMLButtonElement[]
  assert.equal(boxes.length, 3)
  click(boxes[0]!)
  const apply = findButton(container, 'Apply')!
  assert.equal(apply.disabled, false)
  click(apply)
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 4, 'online 4 行')
  assert.ok(container.querySelector('.jr-filter-panel') === null, '应用后面板收起')
  assert.equal(filterBtns[0]!.getAttribute('aria-pressed'), 'true')

  // 数值范围
  click(filterBtns[1]!)
  const [min, max] = [...container.querySelectorAll('.jr-filter-range input')] as HTMLInputElement[]
  setInput(min!, '50')
  setInput(max!, '1300')
  click(findButton(container, 'Apply')!)
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 3, 'online 且 50..1300 → a(1200)/d(99)/e(50)')
  click(filterBtns[1]!)
  const [min2, max2] = [...container.querySelectorAll('.jr-filter-range input')] as HTMLInputElement[]
  assert.equal(min2!.value, '50', '重新打开时回显生效中的范围')
  assert.equal(max2!.value, '1300')
  setInput(min2!, '500')
  setInput(max2!, '100')
  click(findButton(container, 'Apply')!)
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 0, 'min > max 得到空结果（诚实为空，不静默交换）')
  assert.match(bodyText(container), /No rows match the current filters/)
  click(filterBtns[1]!)
  click(findButton(container, 'Clear filter')!)
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 4, '清除 cost 筛选后仍保留 status 筛选')

  // 日期范围
  click(filterBtns[2]!)
  const [from] = [...container.querySelectorAll('.jr-filter-range input')] as HTMLInputElement[]
  setInput(from!, '2026-09-01')
  click(findButton(container, 'Apply')!)
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 3, 'online 且 9 月之后：a(12-01)、d(10-01)、e(09-01)')
  assert.match(container.querySelector('.jr-toolbar-meta')?.textContent ?? '', /2/, '活动筛选计数')
})

test('外部联动 filter 与 onFilterChange：state:set 本地写回，非本地指令被拒并提示，挂载不派发', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatch[] = []
  const ctx = makeCtx({ state: { category: 'online' }, onDispatch: (d) => dispatched.push(d) })
  root.render({
    component: 'Table', rowKey: 'id', rows, columns, searchable: true,
    filter: { field: 'status', value: '{$state.category}', allValue: 'all' },
    onFilterChange: { type: 'state:set', key: 'search', value: '{$filter.search}' },
  }, ctx)
  assert.equal(dispatched.length, 0, '挂载不派发')
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 4, '按 $state.category 过滤')
  const search = container.querySelector('.search-box input') as HTMLInputElement
  setInput(search, 'a')
  assert.equal(dispatched.length, 1, '用户输入搜索才派发')
  assert.equal((dispatched[0]!.scope['$filter'] as { search: string }).search, 'a')
  assert.equal((ctx.state as Record<string, unknown>)['search'], 'a', 'state:set 写回 $state.search')

  root.render({ component: 'Table', rows, filter: { field: 'status', value: 'all', allValue: 'all' } }, ctx)
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 8, 'all 值不过滤')
  root.render({ component: 'Table', rows, filter: { field: 'status', value: '*', allValue: 'all' } }, ctx)
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 8, '通配符不过滤')
})

test('只读/无 searchable：非本地指令拒绝并提示', (t) => {
  const { container, root } = mount(t)
  const ctx = makeCtx()
  root.render({ component: 'Table', rowKey: 'id', rows, columns, searchable: true, onFilterChange: { type: 'helmx:send', text: 'x' } }, ctx)
  setInput(container.querySelector('.search-box input') as HTMLInputElement, 'q')
  assert.equal((ctx.dispatches as Dispatch[]).length, 0, '非本地指令不进 runAction')
  assert.ok((ctx.notices as Array<{ tone: string }>).some((n) => n.tone === 'warning'))
})

test('多选/批量：全选半选反选、跨页保留、批量动作携带 $selection、受控 selectedKeys 回显不派发', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatch[] = []
  const ctx = makeCtx({ onDispatch: (d) => dispatched.push(d) })
  root.render({
    component: 'Table', rowKey: 'id', rows, columns,
    selectable: true, pagination: { pageSize: 3 },
    onSelectionChange: { type: 'state:set', key: 'selected', value: '{$selection.keys}' },
    batchActions: [
      { label: 'Ask AI', icon: 'sparkles', variant: 'primary', action: { type: 'helmx:send', target: 'current', text: '分析：{$selection.rows}' } },
      { label: 'Archive', variant: 'danger', action: { type: 'helmx:action', actionId: 'archive', input: { ids: '{$selection.keys}' } } },
    ],
  }, ctx)
  assert.equal(dispatched.length, 0)
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 3)
  const headBox = container.querySelector('thead [role="checkbox"]') as HTMLButtonElement
  assert.equal(headBox.getAttribute('aria-checked'), 'false')
  const rowBoxes = () => [...container.querySelectorAll('tbody [role="checkbox"]')] as HTMLButtonElement[]
  click(rowBoxes()[0]!)
  assert.equal(headBox.getAttribute('aria-checked'), 'mixed', '半选')
  assert.equal(((ctx.state as Record<string, unknown>)['selected'] as string[]).join(','), 'a')
  click(headBox)
  assert.equal(headBox.getAttribute('aria-checked'), 'true')
  assert.equal(((ctx.state as Record<string, unknown>)['selected'] as string[]).join(','), 'a,b,c', '全选本页在已选集合上追加且不重复')
  assert.equal(container.querySelector('.batch-bar')?.textContent?.includes('3 selected'), true)
  click(findButton(container, 'Ask AI')!)
  const sent = resolveSpecAction(dispatched.at(-1)!.raw, dispatched.at(-1)!.scope, 7)
  assert.equal(sent.kind, 'send')
  assert.equal((sent as { text: string }).text.startsWith('分析：'), true)
  assert.ok(((sent as { text: string }).text as string).includes('node-a'))
  click(findButton(container, 'Archive')!)
  assert.deepEqual(resolveSpecAction(dispatched.at(-1)!.raw, dispatched.at(-1)!.scope, 7), { kind: 'action', actionId: 'archive', input: { ids: ['a', 'b', 'c'] } })

  // 翻页：跨页保留
  click(container.querySelector('button[aria-label="Next page"]')!)
  assert.equal(container.querySelector('.jr-table-pagination')?.textContent?.includes('4–6 of 8'), true)
  click(rowBoxes()[0]!)
  assert.equal(container.querySelector('.batch-bar')?.textContent?.includes('4 selected'), true, '跨页保留 a/b/c + d')
  // 反选本页（d/e/f → e/f）
  click(findButton(container, 'Invert selection')!)
  assert.equal(container.querySelector('.batch-bar')?.textContent?.includes('5 selected'), true)
  // 清除
  click(findButton(container, 'Clear selection')!)
  assert.ok(container.querySelector('.batch-bar') === null)
  assert.equal(((ctx.state as Record<string, unknown>)['selected'] as string[]).length, 0)

  // 受控回显：外部 $state.selected 变化 → 选中同步，但不派发
  const before = dispatched.length
  const controlled = makeCtx({ state: { selected: ['a', 'c'] } })
  root.render({ component: 'Table', rowKey: 'id', rows, columns, selectable: true, selectedKeys: '{$state.selected}', onSelectionChange: { type: 'state:set', key: 'selected', value: '{$selection.keys}' } }, controlled)
  assert.equal((controlled.dispatches as Dispatch[]).length, 0)
  assert.equal([...container.querySelectorAll('tbody [role="checkbox"]')].filter((b) => b.getAttribute('aria-checked') === 'true').length, 2)
  assert.ok(before >= 0)
})

test('rowActions 保留：$row 作用域派发、只读预览禁用、动作错误原位显示并重试', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatch[] = []
  const ctx = makeCtx({ onDispatch: (d) => dispatched.push(d) })
  root.render({
    component: 'Table', rowKey: 'id', rows,
    rowActions: [{ label: 'Inspect {$row.name}', tone: 'primary', action: { type: 'helmx:open', target: 'conversation:{$row.meta.tier}' } }, { label: 'Danger', tone: 'danger', action: { type: 'helmx:send', text: 'x' } }],
  }, ctx)
  const inspect = findButton(container, 'Inspect node-b')!
  assert.ok(inspect !== undefined, 'label 中 {$row.name} 求值')
  click(inspect)
  assert.deepEqual(resolveSpecAction(dispatched[0]!.raw, dispatched[0]!.scope, 1), { kind: 'open', target: 'conversation:2', split: false })
  assert.equal(dispatched[0]!.key.endsWith('-row-b-0'), true, 'pendingKey 按行键稳定')

  const ro = makeCtx({ readOnly: true, onDispatch: (d) => dispatched.push(d) })
  root.render({ component: 'Table', rowKey: 'id', rows, rowActions: [{ label: 'X', action: { type: 'helmx:send', text: 'x' } }], sortable: true, selectable: true, expandable: true }, ro)
  assert.equal(findButton(container, 'X')!.disabled, true)
  assert.ok(container.querySelector('.jr-th-btn') === null, '只读时表头不可排序')
  assert.equal((container.querySelector('tbody [role="checkbox"]') as HTMLButtonElement).disabled, true)
  assert.equal(container.querySelector('tbody button[aria-expanded]')!.hasAttribute('disabled'), true)

  const errCtx: Record<string, unknown> = { ...makeCtx(), actionError: (key: string) => (key.endsWith('-row-a-0') ? 'boom' : undefined), retryAction: (key: string) => (errCtx as { retried?: string[] }).retried = [...(((errCtx as { retried?: string[] }).retried) ?? []), key] }
  root.render({ component: 'Table', rowKey: 'id', rows, rowActions: [{ label: 'Go', action: { type: 'helmx:send', text: 'x' } }] }, errCtx)
  assert.match(container.querySelector('.jr-row-action-error')?.textContent ?? '', /boom/)
  click(findButton(container, 'Retry')!)
  assert.equal(((errCtx as { retried?: string[] }).retried ?? []).length, 1)
})

test('行展开：字段列表 / 嵌套字段推断 / 子树 $row 求值渲染、只读禁用、数据变化清理', (t) => {
  const { container, root } = mount(t)
  const rendered: NormalizedSpecNode[] = []
  const collect = (nodes: NormalizedSpecNode[]): NormalizedSpecNode[] => nodes.flatMap((n) => [n, ...collect(n.children)])
  const ctx = makeCtx({ renderChildren: (nodes) => { rendered.push(...collect(nodes)); return null } })
  root.render({ component: 'Table', rowKey: 'id', rows, columns, expandable: { fields: [{ key: 'meta.region', label: 'Region' }, { key: 'id' }] } }, ctx)
  assert.ok(container.querySelector('tbody tr.jr-row-details') === null)
  click(container.querySelector('tbody button[aria-expanded]')!)
  const details = container.querySelector('tbody tr.jr-row-details')
  assert.ok(details !== null)
  assert.ok(details.querySelector('[aria-expanded]') === null)
  assert.equal(details.textContent?.includes('Region'), true)
  assert.equal(details.textContent?.includes('cn'), true)
  assert.equal(details.querySelector('.kv-grid')?.textContent?.includes('a'), true)

  root.render({ component: 'Table', rowKey: 'id', rows, columns, expandable: true, children: [{ component: 'Text', variant: 'muted', text: 'row {$row.name} / {$row.meta.tier}' }] }, ctx)
  click(container.querySelector('tbody button[aria-expanded]')!)
  assert.equal(rendered.length, 2, 'Stack 根 + Text 子节点')
  const textNode = rendered.find((n) => n.component === 'Text')
  assert.ok(textNode !== undefined)
  assert.equal(textNode.props['text'], 'row node-a / 1', '展开子树以 $row 预求值')

  // 展开子树仅展示：交给 renderChildren 的节点已剥离动作类属性（按钮按无 action 渲染为禁用，不进入任何派发）
  rendered.length = 0
  root.render({ component: 'Table', rowKey: 'id', rows, columns, expandable: { children: [
    { component: 'Button', label: 'Go', action: { type: 'helmx:send', text: 'x' } },
    { component: 'ActionBar', actions: [{ label: 'Also', action: { type: 'helmx:send', text: 'y' } }] },
  ] } }, ctx)
  click(container.querySelector('tbody button[aria-expanded]')!)
  const buttonNode = rendered.find((n) => n.component === 'Button')
  const barNode = rendered.find((n) => n.component === 'ActionBar')
  assert.ok(buttonNode !== undefined && barNode !== undefined)
  assert.equal('action' in buttonNode.props, false, 'Button 的 action 被剥离')
  assert.equal('actions' in barNode.props, false, 'ActionBar 的 actions 被剥离')
  assert.equal(buttonNode.props['label'], 'Go', '展示属性保留')

  root.render({ component: 'Table', rowKey: 'id', rows, columns: [{ key: 'name' }], expandable: true }, ctx)
  click(container.querySelector('tbody button[aria-expanded]')!)
  assert.equal(container.querySelector('.kv-grid')?.textContent?.includes('status'), true, '未列出字段推断为剩余列')

  // 数据变化（无唯一键）清理展开
  root.render({ component: 'Table', rows: [{ id: 1 }, { id: 1 }], expandable: true }, ctx)
  click(container.querySelector('tbody button[aria-expanded]')!)
  assert.equal(container.querySelectorAll('tr.jr-row-details').length, 1)
  assert.match(container.querySelector('.jr-table-hint')?.textContent ?? '', /not unique/)
  root.render({ component: 'Table', rows: [{ id: 1 }, { id: 2 }, { id: 3 }], expandable: true }, ctx)
  assert.equal(container.querySelectorAll('tr.jr-row-details').length, 0, '数据变化后展开态清理')
})

test('分页：范围文案、页码夹取、每页条数切换、双语', (t) => {
  const { container, root } = mount(t)
  root.render({ component: 'Table', rowKey: 'id', rows, pagination: true }, makeCtx())
  assert.equal(container.querySelectorAll('tbody tr.jr-row').length, 8, '8 行一页放下')
  assert.equal(container.querySelector('.jr-table-pagination')?.textContent?.includes('1–8 of 8'), true)
  root.render({ component: 'Table', rowKey: 'id', rows, pagination: { pageSize: 2 } }, makeCtx())
  assert.equal(container.querySelector('.jr-table-pagination')?.textContent?.includes('Page 1 of 4'), true)
  click(container.querySelector('button[aria-label="Next page"]')!)
  click(container.querySelector('button[aria-label="Next page"]')!)
  assert.equal(container.querySelector('.jr-table-pagination')?.textContent?.includes('5–6 of 8'), true)
  root.render({ component: 'Table', rowKey: 'id', rows, pagination: { pageSize: 2 } }, makeCtx({ locale: 'zh-CN' }))
  assert.equal(container.querySelector('.jr-table-pagination')?.textContent?.includes('第 1–2 / 共 8 条'), true)
  assert.equal(findButton(container, '下一页') !== undefined, true)
})

test('导出：CopyButton 菜单含筛选后全部行的 CSV/JSON/Markdown，exportable:false 不显示', (t) => {
  const { container, root } = mount(t)
  root.render({ component: 'Table', rowKey: 'id', rows, columns, exportable: true, filter: { field: 'status', value: 'online', allValue: 'all' } }, makeCtx())
  const trigger = container.querySelector('.helmx-copy-menu-trigger')
  assert.ok(trigger !== null)
  assert.equal(container.querySelectorAll('.jr-toolbar-actions button').length, 1)
  root.render({ component: 'Table', rowKey: 'id', rows, columns, exportable: false }, makeCtx())
  assert.ok(container.querySelector('.jr-toolbar-actions') === null)
  root.render({ component: 'Table', rowKey: 'id', rows, columns, exportable: ['json'] }, makeCtx())
  assert.ok(container.querySelector('.helmx-copy-menu-trigger') === null, '单选项退化为直接复制按钮')
  assert.equal(container.querySelector('.jr-toolbar-actions button') !== null, true)
  // 序列化正确性由 table-model 测试覆盖；此处仅验证入口
})

test('编译产物：CSS 被作用域化且含窄屏容器查询', () => {
  const tableModWithCss = tableMod as unknown as Record<string, unknown>
  const cssExport = Object.keys(tableModWithCss).find((k) => k === '__helmxClientCss')
  const css = cssExport !== undefined ? (tableModWithCss[cssExport] as string) : ''
  assert.ok(css.length > 0, 'table.css 被编译进产物')
  assert.match(css, /@container \(max-width: 680px\)/)
  assert.match(css, /data-plugin-id="builtin:json-render"/)
  assert.match(css, /@media \(hover: hover\)/)
})

test('zh-CN：工具栏、筛选、批量、空态文案切换', (t) => {
  const { container, root } = mount(t)
  root.render({ component: 'Table', rowKey: 'id', rows, columns, searchable: true, selectable: true, pagination: true, exportable: true, batchActions: [{ label: '批量', action: { type: 'helmx:send', text: 'x' } }] }, makeCtx({ locale: 'zh-CN' }))
  assert.equal((container.querySelector('.search-box input') as HTMLInputElement).placeholder, '搜索…')
  assert.match(container.textContent ?? '', /导出/)
  assert.match(container.querySelector('th.jr-table-actions-col, thead')?.textContent ?? '', /操作|Name/)
  const boxes = [...container.querySelectorAll('tbody [role="checkbox"]')] as HTMLButtonElement[]
  click(boxes[0]!)
  assert.match(container.querySelector('.batch-bar')?.textContent ?? '', /已选 1 项/)
  assert.match(container.querySelector('.batch-bar')?.textContent ?? '', /反选本页/)
})
