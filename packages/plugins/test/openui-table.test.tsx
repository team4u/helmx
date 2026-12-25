/**
 * builtin:openui Table 原语渲染行为测试（真实 esbuild 编译的原语注册表）：
 * 排序/搜索/列筛选/外部联动、跨页选择与批量动作、分页、汇总行、懒导出、行展开（fields/children/true）、
 * rowActions 的 $row 派发与危险确认、只读预览禁交互、数据集变化清理索引态、双语与窄屏 CSS。
 * DOM 值断言一律用 assert.ok，避免 util.inspect 遍历 DOM（hygiene 红线 #238）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { deferred } from '@helmx/test-kit'
import type { ElementNode } from '@openuidev/lang-core'
import type { EvalScope } from '../src/openui/client/primitive-context.js'
import { setupOpenUiClient } from './helpers/openui-client.js'

const { React, ReactDOMClient, loadBundle } = await setupOpenUiClient()
interface TableImplProps { nodes: ElementNode[]; ctx: Record<string, unknown> }
const { SpecNodeList, __helmxClientCss: css } = await loadBundle<{
  SpecNodeList: React.ComponentType<TableImplProps>; __helmxClientCss?: string
}>('spec-primitives.tsx')

interface Dispatch { raw: unknown; scope: EvalScope; key: string }
interface CtxOptions {
  locale?: 'en' | 'zh-CN'
  scope?: EvalScope
  readOnly?: boolean
  state?: Record<string, unknown>
  onDispatch?: (d: Dispatch) => void
  renderChildren?: (nodes: ElementNode[], ctx: Record<string, unknown>) => unknown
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
      const step = (raw as {steps?: {type:string;target:string}[]})?.steps?.[0]
      if (step?.type === 'set') {
        if (step.target === '$search') state['search'] = (scope['$filter'] as {search:string}).search
        if (step.target === '$selected') state['selected'] = (scope['$selection'] as {keys:string[]}).keys
      }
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

/** Each `render()` mounts a new component instance (fresh React key) so local UI state never leaks between scenarios. */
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
        const key = ++serial
        React.act(() => { root.render(React.createElement('div', { key }, React.createElement(SpecNodeList, { nodes: [{type:'element', typeName:'Table', partial:false, props:spec as Record<string,unknown>}], ctx }))) })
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
const rowCount = (c: HTMLElement) => c.querySelectorAll('tbody tr.openui-row').length
const click = (el: Element) => React.act(() => { (el as HTMLElement).click() })
const setInput = (input: HTMLInputElement, value: string) => React.act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})
const findButton = (root: HTMLElement, text: string) => [...root.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text || b.getAttribute('aria-label') === text)
const textOf = (el: Element | null) => el?.textContent ?? ''

test('基础渲染：列推断、格式化、Badge/进度条、summary 行、空表与行数上限提示', (t) => {
  const { container, root } = mount(t)
  root.render({
    rowKey: 'id', rows, columns, dense: true,
    summary: [{ key: 'cost', agg: 'sum' }, { key: 'diskGb', agg: 'count' }],
  }, makeCtx())
  const header = [...container.querySelectorAll('thead th')].map((th) => th.textContent?.trim())
  assert.deepEqual(header, ['Name', 'Status', 'Cost', 'Disk', 'Started'])
  assert.ok(rowCount(container) === 8)
  assert.match(bodyText(container), /\$1,200\.00/, '货币符号随 en locale')
  assert.match(bodyText(container), /\$300\.50/)
  assert.match(bodyText(container), /12\.5%/, 'progress 列按 value/max 渲染比例（128/1024）')
  assert.match(bodyText(container), /50%/, '512/1024 → 50%（整比例不补零）')
  assert.doesNotMatch(bodyText(container), /NaN|Invalid Date/, '绝不输出 NaN')
  assert.ok(container.querySelector('tbody .badge.badge-ok') !== null, 'online → ok badge')
  assert.ok(container.querySelector('tbody .badge.badge-err') !== null, 'offline → err badge')
  assert.ok(container.querySelector('tbody .badge.badge-warn') !== null, 'degraded → warn badge')
  assert.ok(container.querySelector('.openui-progress-fill') !== null, 'progress 条')
  assert.match(textOf(container.querySelector('tfoot')), /Summary/)
  assert.match(textOf(container.querySelector('tfoot')), /\$2,867\.50/, 'cost 求和')
  assert.match(textOf(container.querySelector('tfoot')), /7/, 'diskGb 非空计数')
  assert.ok(container.querySelector('.openui-table-wrap.openui-table-dense') !== null)

  root.render({ rows: [], columns }, makeCtx())
  assert.match(bodyText(container), /No data/)
  root.render({ rows: [], columns, empty: 'Nothing here' }, makeCtx({ locale: 'zh-CN' }))
  assert.match(bodyText(container), /Nothing here/)

  const tooMany = Array.from({ length: 501 }, (_, i) => ({ i }))
  root.render({ rows: tooMany }, makeCtx())
  assert.ok(rowCount(container) === 500)
  assert.match(textOf(container.querySelector('.callout')), /exceed the limit of 500/)
  root.render({ rows: tooMany }, makeCtx({ locale: 'zh-CN' }))
  assert.match(textOf(container.querySelector('.callout')), /超过上限/)

  root.render({ rows: [{ a: 1, b: 2, c: 'x' }] }, makeCtx())
  assert.ok(container.querySelectorAll('thead th').length === 3, '无 columns 时按首行键推断')
})

test('排序：表头点击切换 asc/desc/none，数值与日期按类型比较，aria-sort 同步', (t) => {
  const { container, root } = mount(t)
  root.render({ rowKey: 'id', rows, columns }, makeCtx())
  const sortBtn = (label: string) => [...container.querySelectorAll('.openui-th-btn')].find((b) => (b.textContent ?? '').includes(label))!
  const firstCell = () => container.querySelector('tbody tr.openui-row td:nth-child(3)')?.textContent ?? ''
  assert.ok(firstCell() === '$1,200.00')
  click(sortBtn('Cost'))
  assert.ok(container.querySelector('th[aria-sort]')?.getAttribute('aria-sort') === 'ascending')
  assert.ok(firstCell() === '$3.00', '数值升序（不是字符串比较）')
  click(sortBtn('Cost'))
  assert.ok(container.querySelector('th[aria-sort]')?.getAttribute('aria-sort') === 'descending')
  assert.ok(firstCell() === '$1,200.00')
  click(sortBtn('Cost'))
  assert.ok(container.querySelector('th[aria-sort]') === null, '第三次点击清除排序')
  click(sortBtn('Started'))
  assert.ok(container.querySelector('tbody tr.openui-row td:nth-child(1)')?.textContent === 'node-h', '日期升序（diskGb 列因 progress 不参与）')
  root.render({ rowKey: 'id', rows, columns: [{ key: 'name', label: 'Name' }], defaultSort: { key: 'name', order: 'desc' }, sortable: true }, makeCtx())
  assert.ok(container.querySelector('th[aria-sort]')?.getAttribute('aria-sort') === 'descending')
  assert.ok(container.querySelector('tbody tr.openui-row td:nth-child(1)')?.textContent === '节点-c', 'en collation 下 CJK 排在 latin 之后，desc 在前')
})

test('即时搜索与列筛选：搜索即筛、枚举多选、数值范围、日期范围，筛选行只在点击后出现', (t) => {
  const { container, root } = mount(t)
  root.render({ rowKey: 'id', rows, columns, searchable: true }, makeCtx())
  const search = container.querySelector('.search-box input') as HTMLInputElement
  setInput(search, 'NODE-A')
  assert.ok(rowCount(container) === 1)
  setInput(search, '1,200')
  assert.ok(rowCount(container) === 2, '按格式化文本搜索')
  setInput(search, '$300')
  assert.ok(rowCount(container) === 1, '货币符号也可搜索')
  setInput(search, '2026-12-01')
  assert.ok(rowCount(container) === 1, '原始 ISO 日期可搜索')
  setInput(search, 'zzz')
  assert.ok(rowCount(container) === 0)
  assert.match(bodyText(container), /No rows match the current filters/)
  setInput(search, '')
  assert.ok(rowCount(container) === 8)
  assert.ok(container.querySelector('.openui-filter-row') === null, '筛选面板默认不渲染')

  const filterBtns = [...container.querySelectorAll('.openui-th-filter')] as HTMLButtonElement[]
  assert.ok(filterBtns.length === 3, 'status/cost/startedAt 可筛选')
  click(filterBtns[0]!)
  assert.ok(container.querySelector('.openui-filter-panel') !== null)
  const boxes = [...container.querySelectorAll('.openui-filter-options [role="checkbox"]')] as HTMLButtonElement[]
  assert.ok(boxes.length === 3)
  click(boxes[0]!)
  const apply = findButton(container, 'Apply')!
  assert.ok(apply.disabled === false)
  click(apply)
  assert.ok(rowCount(container) === 4, 'online 4 行')
  assert.ok(container.querySelector('.openui-filter-panel') === null, '应用后面板收起')
  assert.ok(filterBtns[0]!.getAttribute('aria-pressed') === 'true')

  click(filterBtns[1]!)
  const [min, max] = [...container.querySelectorAll('.openui-filter-range input')] as HTMLInputElement[]
  setInput(min!, '50')
  setInput(max!, '1300')
  click(findButton(container, 'Apply')!)
  assert.ok(rowCount(container) === 3, 'online 且 50..1300 → a(1200)/d(99)/e(50)')
  click(filterBtns[1]!)
  const [min2, max2] = [...container.querySelectorAll('.openui-filter-range input')] as HTMLInputElement[]
  assert.ok(min2!.value === '50', '重新打开时回显生效中的范围')
  assert.ok(max2!.value === '1300')
  setInput(min2!, '500')
  setInput(max2!, '100')
  click(findButton(container, 'Apply')!)
  assert.ok(rowCount(container) === 0, 'min > max 得到空结果（诚实为空，不静默交换）')
  assert.match(bodyText(container), /No rows match the current filters/)
  click(filterBtns[1]!)
  click(findButton(container, 'Clear filter')!)
  assert.ok(rowCount(container) === 4, '清除 cost 筛选后仍保留 status 筛选')

  click(filterBtns[2]!)
  const [from] = [...container.querySelectorAll('.openui-filter-range input')] as HTMLInputElement[]
  setInput(from!, '2026-09-01')
  click(findButton(container, 'Apply')!)
  assert.ok(rowCount(container) === 3, 'online 且 9 月之后：a(12-01)、d(10-01)、e(09-01)')
  assert.match(textOf(container.querySelector('.openui-toolbar-meta')), /2/, '活动筛选计数')
})

test('外部联动 filter 与 onFilterChange：state:set 本地写回，非本地指令被拒并提示，挂载不派发', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatch[] = []
  const ctx = makeCtx({ state: { category: 'online' }, onDispatch: (d) => dispatched.push(d) })
  root.render({
    rowKey: 'id', rows, columns, searchable: true,
    filter: { field: 'status', value: 'online', allValue: 'all' },
    onFilterChange: { steps:[{type:'set',target:'$search'}] },
  }, ctx)
  assert.equal(dispatched.length, 0, '挂载不派发')
  assert.ok(rowCount(container) === 4, '按 $state.category 过滤')
  const search = container.querySelector('.search-box input') as HTMLInputElement
  setInput(search, 'a')
  assert.equal(dispatched.length, 1, '用户输入搜索才派发')
  assert.ok((dispatched[0]!.scope['$filter'] as { search: string }).search === 'a')
  assert.ok((ctx.state as Record<string, unknown>)['search'] === 'a', 'state:set 写回 $state.search')

  root.render({ rows, filter: { field: 'status', value: 'all', allValue: 'all' } }, ctx)
  assert.ok(rowCount(container) === 8, 'all 值不过滤')
  root.render({ rows, filter: { field: 'status', value: '*', allValue: 'all' } }, ctx)
  assert.ok(rowCount(container) === 8, '通配符不过滤')
})

test('只读/非本地联动指令：拒绝并提示，不写状态', (t) => {
  const { container, root } = mount(t)
  const ctx = makeCtx()
  root.render({ rowKey: 'id', rows, columns, searchable: true, onFilterChange: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} }, ctx)
  setInput(container.querySelector('.search-box input') as HTMLInputElement, 'q')
  assert.ok((ctx.dispatches as Dispatch[]).length === 0, '非本地指令不进 runAction')
  assert.ok((ctx.notices as Array<{ tone: string }>).some((n) => n.tone === 'warning'))
})

test('多选/批量：全选半选反选、跨页保留、危险批量经 ConfirmDialog、受控回显不派发', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatch[] = []
  const ctx = makeCtx({ onDispatch: (d) => dispatched.push(d) })
  root.render({
    rowKey: 'id', rows, columns,
    selectable: true, pagination: { pageSize: 3 },
    onSelectionChange: { steps:[{type:'set',target:'$selected'}] },
    batchActions: [
      { label: 'Ask AI', icon: 'sparkles', variant: 'primary', action: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} },
      { label: 'Archive', variant: 'danger', action: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} },
    ],
  }, ctx)
  assert.equal(dispatched.length, 0)
  assert.ok(rowCount(container) === 3)
  const headBox = container.querySelector('thead [role="checkbox"]') as HTMLButtonElement
  assert.ok(headBox.getAttribute('aria-checked') === 'false')
  const rowBoxes = () => [...container.querySelectorAll('tbody [role="checkbox"]')] as HTMLButtonElement[]
  click(rowBoxes()[0]!)
  assert.ok(headBox.getAttribute('aria-checked') === 'mixed', '半选')
  assert.ok(((ctx.state as Record<string, unknown>)['selected'] as string[]).join(',') === 'a')
  click(headBox)
  assert.ok(headBox.getAttribute('aria-checked') === 'true')
  assert.ok(((ctx.state as Record<string, unknown>)['selected'] as string[]).join(',') === 'a,b,c')
  assert.ok(textOf(container.querySelector('.batch-bar')).includes('3 selected'))
  click(findButton(container, 'Ask AI')!)
  const sent = dispatched.at(-1)!
  assert.ok(Array.isArray((sent.scope['$selection'] as {rows:unknown[]}).rows))
  assert.match(JSON.stringify(sent.scope['$selection']), /node-a/)
  // 危险批量动作（variant: danger）经共享 ConfirmDialog 门控：确认前零派发，确认后才发
  const beforeArchive = dispatched.length
  click(findButton(container, 'Archive')!)
  assert.equal(dispatched.length, beforeArchive, '确认前不派发')
  const confirmBtn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Confirm')!
  assert.ok(confirmBtn !== undefined)
  click(confirmBtn)
  assert.deepEqual((dispatched.at(-1)!.scope['$selection'] as {keys:unknown[]}).keys, ['a','b','c'])

  // 翻页：跨页保留
  click(container.querySelector('button[aria-label="Next page"]')!)
  assert.ok(textOf(container.querySelector('.openui-table-pagination')).includes('4–6 of 8'))
  click(rowBoxes()[0]!)
  assert.ok(textOf(container.querySelector('.batch-bar')).includes('4 selected'), '跨页保留 a/b/c + d')
  click(findButton(container, 'Invert selection')!)
  assert.ok(textOf(container.querySelector('.batch-bar')).includes('5 selected'))
  click(findButton(container, 'Clear selection')!)
  assert.ok(container.querySelector('.batch-bar') === null)
  assert.ok(((ctx.state as Record<string, unknown>)['selected'] as string[]).length === 0)

  // 受控回显：外部 $state.selected 变化 → 选中同步，但不派发
  const controlled = makeCtx({ state: { selected: ['a', 'c'] } })
  root.render({ rowKey: 'id', rows, columns, selectable: true, selectedKeys: ['a','c'], onSelectionChange: { steps:[{type:'set',target:'$selected'}] } }, controlled)
  assert.ok((controlled.dispatches as Dispatch[]).length === 0)
  assert.ok([...container.querySelectorAll('tbody [role="checkbox"]')].filter((b) => b.getAttribute('aria-checked') === 'true').length === 2)
})

test('rowActions：$row 作用域派发、危险动作经 ConfirmDialog、只读预览禁用、共享 InlineActionError 重试', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatch[] = []
  const ctx = makeCtx({ onDispatch: (d) => dispatched.push(d) })
  root.render({
    rowKey: 'id', rows,
    rowActions: [
      { label: 'Inspect', variant: 'primary', action: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} },
      { label: 'Purge', variant: 'danger', action: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} },
    ],
  }, ctx)
  const inspect = findButton(container.querySelector<HTMLElement>('tr[data-row-key="b"]')!, 'Inspect')!
  assert.ok(inspect !== undefined, 'row action is reachable')
  click(inspect)
  assert.deepEqual(dispatched[0]!.scope['$row'],rows[1])
  assert.ok(dispatched[0]!.key.endsWith('-row-b-0'), 'pendingKey 按行键稳定')

  click(findButton(container, 'Purge')!)
  assert.equal(dispatched.length, 1, '确认前不派发')
  assert.ok(document.body.querySelector('[role="alertdialog"]') !== null, 'ConfirmDialog 已打开')
  const cancelBtn = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Cancel')!
  assert.ok(cancelBtn !== undefined)
  click(cancelBtn)
  assert.equal(dispatched.length, 1, '取消不派发')
  click(findButton(container, 'Purge')!)
  click([...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Confirm')!)
  assert.deepEqual(dispatched[1]!.scope['$row'], rows[0])
  assert.ok(dispatched[1]!.key.endsWith('-row-a-1'))

  const retried: Dispatch[] = []
  const errCtx = { ...makeCtx({ onDispatch: d => retried.push(d) }), actionError: (key: string) => key.endsWith('-row-a-0') ? 'boom' : undefined }
  root.render({ rowKey: 'id', rows, rowActions: [{ label: 'Go', action: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} }] }, errCtx)
  const inline = container.querySelector('.openui-row-action .openui-inline-error')
  assert.ok(inline !== null, '使用共享 InlineActionError')
  assert.match(textOf(inline), /boom/)
  click([...inline!.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Retry'))!)
  assert.equal(retried.length, 1)
  assert.deepEqual(retried[0]!.scope['$row'], rows[0])

  const ro = makeCtx({ readOnly: true, onDispatch: (d) => dispatched.push(d) })
  root.render({ rowKey: 'id', rows, columns, rowActions: [{ label: 'X', variant: 'danger', action: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} }], sortable: true, selectable: true, expandable: true, searchable: true, exportable: true }, ro)
  assert.ok(findButton(container, 'X')!.disabled === true)
  assert.ok(container.querySelector('.openui-th-btn') === null, '只读时表头不可排序')
  assert.ok((container.querySelector('tbody [role="checkbox"]') as HTMLButtonElement).disabled === true)
  assert.ok(container.querySelector('tbody button[aria-expanded]')!.hasAttribute('disabled') === true)
  assert.ok((container.querySelector('.search-box input') as HTMLInputElement).disabled === true, '只读时搜索框禁用')
  assert.ok(container.querySelector('.openui-toolbar-actions') === null, '只读时导出入口隐藏')
  click(findButton(container, 'X')!)
  assert.ok(document.body.querySelector('[role="alertdialog"]') === null, '只读时不弹确认框也不派发')

  const roErr: Record<string, unknown> = { ...makeCtx({ readOnly: true }), actionError: () => 'boom' }
  root.render({ rowKey: 'id', rows, rowActions: [{ label: 'Go', action: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} }] }, roErr)
  assert.ok(container.querySelector('.openui-inline-error button') === null, '只读时不渲染重试按钮')
})

test('描述符层 confirm（rowActions[].confirm / batchActions[].confirm）：无 danger 变体也必须弹确认，确认后作用域不变', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatch[] = []
  const ctx = makeCtx({ onDispatch: (d) => dispatched.push(d) })
  root.render({
    rowKey: 'id', rows, columns,
    // 既无 variant 也无 tone:danger —— 只靠描述符层 confirm（spec-contract.ts 登记位置）
    rowActions: [{ label: 'Export row', confirm: 'Export this row?', action: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} }],
    batchActions: [{ label: 'Purge', confirm: 'Purge selected rows?', action: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} }],
    selectable: true,
  }, ctx)
  // 行级：描述符 confirm 文案出现在对话框，确认前零派发
  click(findButton(container.querySelector<HTMLElement>('tr[data-row-key="b"]')!, 'Export row')!)
  const dialog = document.body.querySelector('[role="alertdialog"]')
  assert.ok(dialog !== null, '无 danger 变体也弹 ConfirmDialog（此前直接派发）')
  assert.ok(textOf(dialog).includes('Export this row?'), '描述符层 confirm 作为 description')
  assert.equal(dispatched.length, 0, '确认前零派发')
  click([...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Cancel')!)
  assert.equal(dispatched.length, 0, '取消不派发')
  click(findButton(container.querySelector<HTMLElement>('tr[data-row-key="b"]')!, 'Export row')!)
  click([...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Confirm')!)
  assert.equal(dispatched.length, 1)
  assert.deepEqual(dispatched[0]!.scope['$row'],rows[1])
  assert.ok(dispatched[0]!.key.endsWith('-row-b-0'), 'pendingKey 不变')

  // 批量级：描述符 confirm + $selection 作用域
  const rowBoxes = [...container.querySelectorAll('tbody [role="checkbox"]')] as HTMLButtonElement[]
  click(rowBoxes[0]!)
  click(findButton(container, 'Purge')!)
  assert.ok(textOf(document.body.querySelector('[role="alertdialog"]')).includes('Purge selected rows?'))
  assert.equal(dispatched.length, 1, '批量确认前零派发')
  click([...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Confirm')!)
  assert.deepEqual((dispatched[1]!.scope['$selection'] as {keys:unknown[]}).keys, ['a'])

  // 普通操作无需确认
  root.render({ rowKey: 'id', rows, columns, rowActions: [{ label: 'Silent', action: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} }] }, makeCtx())
  click(findButton(container, 'Silent')!)
  assert.ok(document.body.querySelector('[role="alertdialog"]') === null, '普通操作不弹确认')
})

test('行展开：expandable.fields 与 expandable.children 两形态各自生效、$row 求值、纯展示、只读禁点', (t) => {
  const { container, root } = mount(t)
  const rendered: ElementNode[] = []
  let gesture: Record<string,unknown> | undefined
  const ctx = makeCtx({ renderChildren: (nodes, scope) => { rendered.push(...nodes); gesture = scope; return null } })

  // fields 形态：嵌套 key label
  root.render({ rowKey: 'id', rows, columns, expandable: { fields: [{ key: 'meta.region', label: 'Region' }, { key: 'id' }] } }, ctx)
  assert.ok(container.querySelector('tbody tr.openui-row-details') === null)
  click(container.querySelector('tbody button[aria-expanded]')!)
  const details = container.querySelector('tbody tr.openui-row-details')
  assert.ok(details !== null)
  const kvText = textOf(details.querySelector('.kv-grid'))
  assert.ok(kvText.includes('Region'), 'fields[].label 作为键名')
  assert.ok(kvText.includes('cn'), '嵌套路径 meta.region 求值')
  assert.ok(kvText.includes('ida'), '第二个字段 id=a')

  root.render({ rowKey: 'id', rows, columns, expandable: { children: [{ type:'element',typeName:'Text',partial:false,props:{text:'detail'} }] } }, ctx)
  click(container.querySelector('tbody button[aria-expanded]')!)
  assert.equal(rendered[0]?.typeName,'Text')
  assert.deepEqual(gesture?.['$row'], rows[0])

  // 裸 true：未列出列推断为剩余字段
  root.render({ rowKey: 'id', rows, columns: [{ key: 'name' }], expandable: true }, ctx)
  click(container.querySelector('tbody button[aria-expanded]')!)
  assert.ok(textOf(container.querySelector('.kv-grid')).includes('status'), '未列出字段推断为剩余列')
})

function mountUpdatingTable(t: TestContext) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })
  const ctx = makeCtx()
  const update = (spec: Record<string, unknown>) => {
    React.act(() => { root.render(React.createElement(SpecNodeList, { nodes: [{type:'element', typeName:'Table', partial:false, props:spec as Record<string,unknown>}], ctx })) })
  }
  return { container, update, dispatches: ctx.dispatches as Dispatch[] }
}

test('行操作键跟随原始行身份，重复引用、替换同位置的行与重算相同行互不混淆', (t) => {
  const { container, update, dispatches } = mountUpdatingTable(t)
  const render = (items: unknown[]) => update({
    rows: items, columns: [{ key: 'name' }],
    rowActions: [{ label: 'Open', action: { steps: [{ type: 'custom_action', name: 'Send', params: { text: 'x' } }] } }],
  })
  const invoke = (index: number) => {
    click(container.querySelectorAll('.openui-row-action button')[index]!)
    return dispatches.at(-1)!.key
  }
  const row = { name: 'a', meta: { region: 'east', tier: 1 } }
  render([row, row])
  const first = invoke(0)
  assert.notEqual(invoke(1), first)
  render([{ name: 'b' }, { meta: { tier: 1, region: 'east' }, name: 'a' }])
  assert.notEqual(invoke(0), first)
  assert.equal(invoke(1), first)
  render([{ id: '42', name: 'a' }])
  const keyed = invoke(0)
  render([{ id: '43', name: 'b' }, { id: '42', name: 'renamed' }])
  assert.equal(invoke(1), keyed)
})

test('selectedKeys 初始和外部回显都只保留全表有效键，翻页与批量派发不带失效键', (t) => {
  const { container, update, dispatches } = mountUpdatingTable(t)
  const spec = {
    rows, columns, selectable: true, pagination: { pageSize: 2 },
    onSelectionChange: { steps: [{ type: 'set', target: '$selected' }] },
    batchActions: [{ label: 'Collect', action: { steps: [{ type: 'custom_action', name: 'Send', params: { text: 'x' } }] } }],
  }
  update({ ...spec, selectedKeys: ['absent'] })
  assert.ok(!container.querySelector('.batch-bar'))
  click(findButton(container, 'Select row a')!)
  update({ ...spec, selectedKeys: ['other-absent'] })
  assert.ok(!container.querySelector('.batch-bar'))
  update({ ...spec, selectedKeys: ['d', 'missing', 'a', 'd'] })
  assert.match(textOf(container.querySelector('.batch-bar')), /2 selected/)
  assert.equal(dispatches.length, 1, '只有主动勾选才派发')
  click(findButton(container, 'Next page')!)
  click(findButton(container, 'Collect')!)
  assert.deepEqual(dispatches.at(-1)?.scope.$selection, { keys: ['d', 'a'], rows: [rows[3], rows[0]] })
  click(findButton(container, 'Select row d')!)
  assert.deepEqual(dispatches.at(-1)?.scope.$selection, { keys: ['a'], rows: [rows[0]] })
  update({ ...spec, rows: rows.slice(1), selectedKeys: ['a', 'd', 'removed'] })
  click(findButton(container, 'Collect')!)
  assert.deepEqual(dispatches.at(-1)?.scope.$selection, { keys: ['d'], rows: [rows[3]] })
})

test('批量确认期间目标消失，不能再提交旧选中键', (t) => {
  const { container, update, dispatches } = mountUpdatingTable(t)
  const spec = {
    rows, columns, selectable: true, selectedKeys: ['a', 'b'],
    batchActions: [{ label: 'Delete', variant: 'danger', action: { steps: [{ type: 'custom_action', name: 'Send', params: { text: 'x' } }] } }],
  }
  update(spec)
  click(findButton(container, 'Delete')!)
  assert.ok(document.querySelector('[role="alertdialog"]'))
  update({ ...spec, rows: rows.slice(1) })
  assert.ok(!document.querySelector('[role="alertdialog"]'))
  assert.equal(dispatches.length, 0)
  click(findButton(container, 'Delete')!)
  click(findButton(document.body, 'Confirm')!)
  assert.deepEqual(dispatches.at(-1)?.scope.$selection, { keys: ['b'], rows: [rows[1]] })
})

test('稳定行键：同一实例刷新保留仍存在的选中/展开并剔除消失行；无稳定键数据集变化必须清理', (t) => {
  // 同一挂载实例上更新 props，模拟刷新；验证状态按 rowKey 对齐而不是按索引。
  const { container, update } = mountUpdatingTable(t)
  const checkedKeys = () => [...container.querySelectorAll('tbody tr.openui-row')].filter((tr) => tr.querySelector('[role="checkbox"]')?.getAttribute('aria-checked') === 'true').map((tr) => tr.getAttribute('data-row-key'))
  update({ rowKey: 'id', rows, columns, selectable: true, expandable: true })
  const rowBoxes = () => [...container.querySelectorAll('tbody [role="checkbox"]')] as HTMLButtonElement[]
  click(rowBoxes()[0]!) // a
  click(rowBoxes()[2]!) // c
  click(container.querySelector('tbody tr.openui-row[data-row-key="a"] button[aria-expanded]')!)
  assert.deepEqual(checkedKeys(), ['a', 'c'])
  assert.ok(container.querySelectorAll('tr.openui-row-details').length === 1)
  // 刷新：c 消失、其余顺序不变 → a 保留、c 剔除、展开保留
  update({ rowKey: 'id', rows: rows.filter((r) => r.id !== 'c'), columns, selectable: true, expandable: true })
  assert.deepEqual(checkedKeys(), ['a'], 'a 仍选中、c 被剔除')
  assert.ok(container.querySelectorAll('tr.openui-row-details').length === 1, 'a 展开保留')
  // 刷新：顺序打乱 → 选中仍跟随 rowKey 而非索引
  update({ rowKey: 'id', rows: [...rows].reverse().filter((r) => r.id !== 'c'), columns, selectable: true, expandable: true })
  assert.deepEqual(checkedKeys(), ['a'], '顺序变化后选中仍绑定 a')
  assert.ok(container.querySelector('tr.openui-row-expanded')?.getAttribute('data-row-key') === 'a', '展开仍绑定 a')

  // 无稳定键（索引键）：数据变化时必须清理，避免旧索引命中新行
  update({ rows: [{ name: 'a' }, { name: 'b' }], selectable: true, expandable: true })
  assert.match(textOf(container.querySelector('.openui-table-hint')), /no stable rowKey/)
  click(rowBoxes()[0]!)
  click(container.querySelector('tbody button[aria-expanded]')!)
  update({ rows: [{ name: 'a' }, { name: 'b' }], selectable: true, expandable: true })
  assert.ok(rowBoxes()[0]!.getAttribute('aria-checked') === 'true', '等值重算保留索引选择')
  assert.ok(container.querySelectorAll('tr.openui-row-details').length === 1)
  update({ rows: [{ name: 'c' }, { name: 'd' }], selectable: true, expandable: true })
  assert.ok(checkedKeys().length === 0, '无稳定键时选中不保留（索引 0 不再指向新行）')
  assert.ok(container.querySelectorAll('tr.openui-row-details').length === 0, '无稳定键时展开清理')
  // 重复键：同样不稳定
  update({ rows: [{ id: 1 }, { id: 1 }], expandable: true })
  assert.match(textOf(container.querySelector('.openui-table-hint')), /not unique/)
  click(container.querySelector('tbody button[aria-expanded]')!)
  assert.ok(container.querySelectorAll('tr.openui-row-details').length === 1)
  update({ rows: [{ id: 1 }, { id: 2 }], expandable: true })
  assert.ok(container.querySelectorAll('tr.openui-row-details').length === 0, '数据变化后展开态清理')
})

test('分页：范围文案、页码夹取、每页条数切换、双语', (t) => {
  const { container, root } = mount(t)
  root.render({ rowKey: 'id', rows, pagination: true }, makeCtx())
  assert.ok(rowCount(container) === 8, '8 行一页放下')
  assert.ok(textOf(container.querySelector('.openui-table-pagination')).includes('1–8 of 8'))
  root.render({ rowKey: 'id', rows, pagination: { pageSize: 2 } }, makeCtx())
  assert.ok(textOf(container.querySelector('.openui-table-pagination')).includes('Page 1 of 4'))
  click(container.querySelector('button[aria-label="Next page"]')!)
  click(container.querySelector('button[aria-label="Next page"]')!)
  assert.ok(textOf(container.querySelector('.openui-table-pagination')).includes('5–6 of 8'))
  root.render({ rowKey: 'id', rows, pagination: { pageSize: 2 } }, makeCtx({ locale: 'zh-CN' }))
  assert.ok(textOf(container.querySelector('.openui-table-pagination')).includes('第 1–2 / 共 8 条'))
  assert.ok(findButton(container, '下一页') !== undefined)
})

test('导出：点击时才序列化（渲染不预造），单格式直接复制，多格式菜单；exportable:false 隐藏', async (t) => {
  const { container, root } = mount(t)
  const copied: string[] = []
  const write = deferred<void>()
  const origClipboard = (globalThis.navigator as { clipboard?: unknown } | undefined)?.clipboard
  Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); if (copied.length === 2) await write.promise } } })
  t.onTestFinished(() => { if (origClipboard === undefined) delete (globalThis.navigator as { clipboard?: unknown }).clipboard; else Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: origClipboard }) })
  const ctx = makeCtx()
  root.render({ rowKey: 'id', rows, columns, exportable: true, filter: { field: 'status', value: 'online', allValue: 'all' } }, ctx)
  assert.ok(container.querySelector('.openui-toolbar-actions button') !== null)
  const menuTrigger = container.querySelector('.openui-toolbar-actions button')!
  React.act(() => { menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  assert.equal(copied.length, 0, '打开菜单不复制')
  const menuItems = [...document.querySelectorAll('[role="menuitem"]')]
  assert.ok(menuItems.length === 3)
  await React.act(async () => { (menuItems[0] as HTMLElement).click() })
  assert.equal(copied.length, 1, '点击菜单项才序列化复制')
  assert.ok(copied[0]!.split('\r\n').length === 5, 'online 4 行 + 表头')
  assert.deepEqual(ctx.notices, [{ message: 'Table data copied', tone: 'success' }])

  root.render({ rowKey: 'id', rows, columns, exportable: false }, makeCtx())
  assert.ok(container.querySelector('.openui-toolbar-actions') === null)
  root.render({ rowKey: 'id', rows, columns, exportable: ['json'] }, makeCtx())
  assert.ok(container.querySelector('.openui-toolbar-actions button') !== null, '单选项渲染直接按钮')
  const exportButton = container.querySelector<HTMLButtonElement>('.openui-toolbar-actions button')!
  await React.act(async () => { exportButton.click(); exportButton.click() })
  assert.equal(copied.length, 2)
  assert.ok(exportButton.disabled)
  assert.ok(copied[1]!.startsWith('['))
  await React.act(async () => write.resolve())
  assert.ok(!exportButton.disabled)
})

test('只读：搜索/过滤/选择/展开/导出全部禁用或隐藏，但内容可浏览', (t) => {
  const { container, root } = mount(t)
  root.render({ rowKey: 'id', rows, columns, searchable: true, selectable: true, exportable: true, pagination: { pageSize: 2 }, expandable: { children: [{ component: 'Text', text: 'x' }] } }, makeCtx({ readOnly: true }))
  assert.ok(rowCount(container) === 2, '内容仍可浏览')
  assert.ok((container.querySelector('.search-box input') as HTMLInputElement).disabled === true)
  assert.ok(container.querySelector('.openui-toolbar-actions') === null)
  assert.ok(container.querySelector('thead [role="checkbox"]')?.hasAttribute('disabled') === true)
  assert.ok(container.querySelector('tbody button[aria-expanded]')?.hasAttribute('disabled') === true)
  assert.ok(container.querySelector('.batch-bar') === null)
})

test('窄容器：表头控件和筛选面板在堆叠布局仍可见，切换宽度保留草稿与选择', (t) => {
  const { container, root } = mount(t)
  container.dataset.pluginId = 'builtin:openui'
  root.render({
    rows, columns, selectable: true, pagination: { pageSize: 2 },
    expandable: true, exportable: ['csv'], summary: [{ key: 'cost', agg: 'sum' }],
  }, makeCtx())
  // happy-dom 不计算容器尺寸或级联层。直接应用编译产物中命中的规则，保留选择器和优先级。
  assert.ok(css)
  const style = document.createElement('style')
  document.head.appendChild(style)
  t.onTestFinished(() => style.remove())
  const wide = css.replace('@layer plugin-ui', '@media all')
  style.textContent = wide.replaceAll('@container (max-width: 680px)', '@media all')
  const button = (name: string) => {
    const el = findButton(container, name)
    assert.ok(el && el.checkVisibility(), name)
    return el
  }
  const selectAll = button('Select all rows on this page')
  const label = container.querySelector('thead label')!
  assert.ok(label.checkVisibility() && label.getAttribute('for') === selectAll.id)
  assert.ok(container.querySelectorAll('thead button').length === 8)
  for (const column of columns) {
    if (column.sortable) button(`Sort by ${column.label}`)
    if (column.filterable) button(`Filter ${column.label}`)
  }
  assert.ok(container.querySelector('tfoot [data-label="Cost"]')?.checkVisibility())
  assert.ok(button('Export').getAttribute('aria-label') === 'Export')
  click(button('Next page'))
  click(button('Sort by Cost'))
  click(selectAll)
  assert.ok(container.querySelector('tbody tr')?.getAttribute('data-row-key') === 'h')
  const filter = button('Filter Cost')
  click(filter)
  const panel = container.querySelector('.openui-filter-panel')!
  assert.ok(panel.checkVisibility() && document.activeElement === panel)
  assert.ok(filter.getAttribute('aria-expanded') === 'true')
  const input = panel.querySelector('input')!
  setInput(input, '100')
  style.textContent = wide
  assert.ok(!label.checkVisibility() && button('Filter Cost') === filter)
  assert.ok(input.isConnected && input.value === '100' && selectAll.getAttribute('aria-checked') === 'true')
  click(button('Apply'))
  assert.ok(document.activeElement === filter && filter.getAttribute('aria-expanded') === 'false')
  assert.ok(filter.getAttribute('aria-pressed') === 'true' && selectAll.getAttribute('aria-checked') === 'false')
  assert.ok(container.querySelector('tbody tr')?.getAttribute('data-row-key') === 'b')
  click(filter)
  React.act(() => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  assert.ok(document.activeElement === filter && filter.getAttribute('aria-pressed') === 'true')
})

test('zh-CN：工具栏、筛选、批量、空态文案切换', (t) => {
  const { container, root } = mount(t)
  root.render({ rowKey: 'id', rows, columns, searchable: true, selectable: true, exportable: true, batchActions: [{ label: '批量', action: {steps:[{type:'custom_action',name:'Send',params:{text:'x'}}]} }] }, makeCtx({ locale: 'zh-CN' }))
  assert.ok((container.querySelector('.search-box input') as HTMLInputElement).placeholder === '搜索…')
  assert.ok(textOf(container.querySelector('.openui-table-toolbar')).includes('导出'))
  const boxes = [...container.querySelectorAll('tbody [role="checkbox"]')] as HTMLButtonElement[]
  click(boxes[0]!)
  assert.ok(textOf(container.querySelector('.batch-bar')).includes('已选 1 项'))
  assert.ok(textOf(container.querySelector('.batch-bar')).includes('反选本页'))
})
