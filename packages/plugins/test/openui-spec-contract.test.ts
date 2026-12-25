/**
 * builtin:json-render 同源 Spec 契约测试（`spec-contract.ts`，纯 TS / 服务端可 import / 零 React）。
 *
 * 覆盖：两种形态、全部组件与属性契约、动作指令（含 state/refresh/export/resultKey）、
 * 缺失/循环/类型/绑定作用域/路径诊断、Tabs 子树统一限额、表格与图表数据预算、
 * 无效局部显式降级保留有效兄弟、危险输入阻断、服务端不可引 React。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import {
  BIND_KEY_PATTERN,
  SPEC_ACTION_TYPES,
  SPEC_COMPONENT_NAMES,
  SPEC_FORMATS,
  SPEC_LIMITS,
  SPEC_SCOPE_ROOTS,
  SPEC_VALUE_FORMATS,
  isDangerousNavigationTarget,
  isFlatSpec,
  isValidBindKey,
  validateSpec,
} from '../src/json-render/spec-contract.js'
import * as dataContract from '../src/json-render/data-contract.js'

const here = dirname(fileURLToPath(import.meta.url))

const errorsOf = (spec: unknown, opts?: Parameters<typeof validateSpec>[1]) =>
  validateSpec(spec, opts).issues.filter((i) => i.severity === 'error')
const codesOf = (spec: unknown, opts?: Parameters<typeof validateSpec>[1]) =>
  errorsOf(spec, opts).map((i) => i.code)

test('契约模块为纯 TS：服务端 json-render.ts 可直接 import，仅依赖零依赖的 data-contract，且零 React / @helmx/ui', () => {
  const src = readFileSync(resolve(here, '../src/json-render/spec-contract.ts'), 'utf8')
  assert.doesNotMatch(src, /from\s+['"]react['"]/)
  assert.doesNotMatch(src, /from\s+['"]@helmx\/ui['"]/)
  assert.doesNotMatch(src, /from\s+['"]@helmx\/plugin-client['"]/)
  assert.doesNotMatch(src, /from\s+['"]\.\/client\//)
  assert.doesNotMatch(src, /\bjsx\b/)
  // 唯一允许的依赖：同目录零依赖 data-contract（@data 真源）；不得再引任何 client/ 模块或第三方包
  const imports = [...src.matchAll(/^import\s[^;]*from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
  assert.deepEqual(imports, ['./data-contract.js'])
})

test('组件注册表：29 个组件名称稳定、分类齐全、全部契约含 props 与说明', () => {
  assert.equal(SPEC_COMPONENT_NAMES.length, 29)
  for (const name of ['Stack', 'Card', 'Text', 'Badge', 'Markdown', 'MetricGrid', 'MetricCard', 'KeyValueList', 'Callout', 'Steps', 'BarList', 'Table', 'Accordion', 'Slot',
    'TextInput', 'Select', 'Switch', 'CheckboxGroup', 'SchemaForm', 'Button', 'ActionBar', 'Tabs',
    'LineChart', 'BarChart', 'DonutChart', 'Sparkline', 'Progress', 'Heatmap', 'Trend']) {
    assert.ok(SPEC_COMPONENT_NAMES.includes(name), `缺少组件 ${name}`)
  }
  assert.deepEqual([...SPEC_ACTION_TYPES].sort(), ['data:export', 'helmx:action', 'helmx:open', 'helmx:send', 'state:reset', 'state:set'])
})

test('两种形态：树状与扁平等价校验通过，根 data/state 不计入 props，扁平缺失/循环/重复引用带路径诊断', () => {
  const tree = {
    component: 'Card', title: 't', data: { a: 1 }, state: { mode: 'x' },
    children: ['plain', { component: 'Text', text: '{$data.a}' }, { component: 'TextInput', bind: 'mode', value: '{$state.mode}' }],
  }
  const treeRes = validateSpec(tree)
  assert.equal(treeRes.ok, true, JSON.stringify(treeRes.issues))
  assert.equal(treeRes.stats.nodes, 4)
  assert.equal(treeRes.stats.components.includes('Text'), true)

  const flat = { root: 'r', elements: { r: { type: 'Card', props: { title: 't' }, children: ['t1'] }, t1: { type: 'Text', props: { text: 'x' } } } }
  assert.equal(isFlatSpec(flat), true)
  assert.equal(validateSpec(flat).ok, true)

  const missing = validateSpec({ root: 'nope', elements: {} })
  assert.equal(missing.ok, false)
  assert.deepEqual(missing.issues.map((i) => [i.path, i.code]), [['/root', 'flat_missing_element']])

  const cyclic = { root: 'a', elements: { a: { type: 'Stack', children: ['b'] }, b: { type: 'Stack', children: ['a'] } } }
  const cyc = validateSpec(cyclic)
  assert.equal(cyc.ok, false)
  assert.ok(cyc.issues.some((i) => i.code === 'flat_circular_reference' && i.path === '/children/0/children/0'), JSON.stringify(cyc.issues))

  const dup = { root: 'a', elements: { a: { type: 'Stack', children: ['b', 'b'] }, b: { type: 'Text', props: { text: 'x' } } } }
  assert.ok(validateSpec(dup).issues.some((i) => i.code === 'flat_duplicate_reference' && i.path === '/children/1'))

  // 原型链 id 阻断
  for (const key of ['__proto__', 'constructor', 'toString']) {
    const res = validateSpec({ root: key, elements: { [key]: { type: 'Text', props: { text: 'x' } } } })
    assert.equal(res.ok, false, `root=${key}`)
  }
})

test('属性级诊断：类型错误、枚举非法、必填缺失、数值范围、未知属性告警，路径精确到属性', () => {
  const res = validateSpec({
    component: 'Stack',
    children: [
      { component: 'MetricGrid', cols: 'three' },
      { component: 'MetricGrid', cols: 9 },
      { component: 'Badge', tone: 'purple', text: 'x' },
      { component: 'Text' },
      { component: 'Button', label: 'go', action: { type: 'helmx:send', text: 'hi' }, color: 'red' },
      { component: 'Tabs', tabs: [{ id: 'a' }] },
    ],
  })
  const byPath = new Map(res.issues.map((i) => [i.path, i]))
  assert.equal(byPath.get('/children/0/cols')?.code, 'invalid_prop_type')
  assert.equal(byPath.get('/children/1/cols')?.code, 'invalid_prop_value')
  assert.equal(byPath.get('/children/2/tone')?.code, 'invalid_prop_value')
  assert.equal(byPath.get('/children/3/text')?.code, 'required_prop_missing')
  assert.equal(byPath.get('/children/4/color')?.severity, 'warning')
  assert.equal(byPath.get('/children/5/tabs/0/children')?.code, undefined, 'Tabs 子项缺 children 不报错（允许空标签页）')
  assert.equal(res.ok, false)
})

test('Tabs 子树统一限额：tabs[].children 计入同一 maxNodes 与 maxDepth 预算', () => {
  const wide = { component: 'Tabs', tabs: [{ id: 'a', label: 'A', children: Array.from({ length: SPEC_LIMITS.maxNodes }, (_, i) => ({ component: 'Text', text: `n${i}` })) }] }
  const res = validateSpec(wide)
  assert.ok(res.issues.some((i) => i.code === 'node_limit_exceeded'), JSON.stringify(res.issues.slice(0, 3)))
  assert.equal(res.ok, false)

  let deep: Record<string, unknown> = { component: 'Text', text: 'leaf' }
  for (let d = 0; d < SPEC_LIMITS.maxDepth + 2; d += 1) deep = { component: 'Stack', children: [deep] }
  assert.ok(validateSpec(deep).issues.some((i) => i.code === 'depth_exceeded'))

  const tabDeep = { component: 'Tabs', tabs: [{ id: 'a', label: 'A', children: [deep] }] }
  assert.ok(validateSpec(tabDeep).issues.some((i) => i.code === 'depth_exceeded'))

  // 恰好上限以内通过
  let ok: Record<string, unknown> = { component: 'Text', text: 'leaf' }
  for (let d = 0; d < SPEC_LIMITS.maxDepth - 1; d += 1) ok = { component: 'Stack', children: [ok] }
  assert.equal(validateSpec(ok).ok, true)
})

test('表格预算：行数超限告警、列数超限错误、数据缺失必填、表达式 rows 放行', () => {
  const rows = Array.from({ length: SPEC_LIMITS.maxTableRows + 1 }, (_, i) => ({ id: i, name: `r${i}` }))
  const manyRows = validateSpec({ component: 'Table', columns: [{ key: 'id' }, { key: 'name' }], rows })
  const rowIssue = manyRows.issues.find((i) => i.code === 'table_rows_exceeded')
  assert.ok(rowIssue && rowIssue.severity === 'warning' && rowIssue.path === '/rows')
  assert.equal(manyRows.ok, true, '行数超限只告警，运行时截断')

  const wideCols = Array.from({ length: SPEC_LIMITS.maxTableColumns }, (_, i) => ({ key: `c${i}` }))
  // 超列与行数 / 图表点数 / Heatmap 单元同口径：warning + 实现截断并显式提示（@table「仅显示前 32 列」）
  const tooWide = validateSpec({ component: 'Table', columns: wideCols, rows: [{}], rowActions: [{ label: 'x', action: { type: 'helmx:send', text: 'y' } }], selectable: true })
  const tooWideIssue = tooWide.issues.find((i) => i.code === 'table_columns_exceeded' && i.path === '/columns')
  assert.ok(tooWideIssue && tooWideIssue.severity === 'warning')
  assert.equal(tooWide.ok, true, '超列只告警，运行时截断')

  assert.equal(validateSpec({ component: 'Table' }).ok, false)
  assert.equal(validateSpec({ component: 'Table', rows: '{$data.rows}', columns: [{ key: 'a' }] }).ok, true)

  // #23 对齐：完整 props 零 error 零 warning；展开子树计入节点预算；批量动作上限
  const full: Record<string, unknown> = {
    component: 'Table', title: 'Nodes', rowKey: 'id', dense: true, loading: false, sortable: true, defaultSort: { key: 'load', order: 'desc' },
    searchable: true, searchKeys: ['name'], searchPlaceholder: 'Search', filters: [{ key: 'status', op: 'in', value: ['online'] }],
    filter: { field: 'status', value: '{$state.category}', allValue: 'all' }, onFilterChange: { type: 'state:set', key: 'category', value: '{$filter.column}' },
    selectable: true, selectAllLabel: 'All', selectedKeys: '{$state.selected}', onSelectionChange: { type: 'state:set', key: 'selected', value: '{$selection.keys}' },
    exportable: ['csv', 'markdown'], maxHeight: 400,
    columns: [{ key: 'name', label: 'Name', sortable: true }, { key: 'load', format: 'percent', decimals: 1, align: 'right', monospace: true }, { key: 'status', badge: true, filterable: true, tone: 'accent' }],
    rows: [{ id: 1, name: 'a', load: 0.5, status: 'online' }],
    rowActions: [{ label: 'Open', variant: 'primary', action: { type: 'helmx:open', target: 'conversation:{$row.id}' } }],
    batchActions: [{ label: 'Inspect', action: { type: 'helmx:send', text: 'look at {$selection.rows}' } }],
    pagination: { pageSize: 20, pageSizeOptions: [10, 20, 50], showTotal: true },
    summary: [{ key: 'load', agg: 'sum', label: 'Total', format: 'percent' }],
    expandable: { fields: [{ key: 'meta.region', label: 'Region' }, { key: 'id' }], children: [{ component: 'KeyValueList', items: [{ label: 'id', value: '{$row.id}' }] }] },
  }
  const fullRes = validateSpec({ ...full, state: { category: 'all', selected: [] } })
  assert.deepEqual(fullRes.issues, [], JSON.stringify(fullRes.issues))
  assert.equal(fullRes.ok, true)

  const tooManyBatch = validateSpec({ ...full, batchActions: Array.from({ length: SPEC_LIMITS.maxBatchActions + 1 }, (_, i) => ({ label: `b${i}`, action: { type: 'helmx:send', text: 'x' } })) })
  assert.ok(tooManyBatch.issues.some((i) => i.code === 'list_limit_exceeded' && i.path === '/batchActions'))

  // expandable.children 内非法节点局部报错且计入预算
  const badExpand = validateSpec({ ...full, expandable: { children: [{ component: 'Text' }] } })
  assert.ok(badExpand.issues.some((i) => i.code === 'required_prop_missing' && i.path === '/expandable/children/0/text'))
  assert.ok(badExpand.issues.every((i) => !i.path.startsWith('/columns')), '展开子树错误不影响列')
  // #229：不支持 render 别名（仅 warning，实现不消费）
  assert.ok(validateSpec({ ...full, expandable: { render: [{ component: 'Text', text: 'x' }] } }).issues.some((i) => i.code === 'unknown_prop' && i.path === '/expandable/render'), 'render 不引兼容层')
  // #229：expandable.fields 结构检查——非数组 / 缺 key / label 非字符串 / 超上限 均 error
  for (const [fields, path, code] of [
    ['not-array', '/expandable/fields', 'invalid_prop_type'],
    [[{ label: 'no key' }], '/expandable/fields/0', 'invalid_prop_type'],
    [[{ key: 'a', label: 42 }], '/expandable/fields/0/label', 'invalid_prop_type'],
    [Array.from({ length: SPEC_LIMITS.maxExpandFields + 1 }, (_, i) => ({ key: `f${i}` })), '/expandable/fields', 'list_limit_exceeded'],
  ] as const) {
    const r = validateSpec({ ...full, expandable: { fields } })
    assert.equal(r.ok, false, JSON.stringify(fields))
    assert.ok(r.issues.some((i) => i.code === code && i.path === path), `${JSON.stringify(fields)} → ${JSON.stringify(r.issues)}`)
  }
  // fields 与 children 可并存；fields 条目多余键仅 warning
  const both = validateSpec({ ...full, expandable: { fields: [{ key: 'a', label: 'A', extra: 1 }], children: [{ component: 'Text', text: 'detail' }] } })
  assert.equal(both.ok, true)
  assert.ok(both.issues.some((i) => i.code === 'unknown_prop' && i.path === '/expandable/fields/0/extra'))
  // #30/#201：展开子树纯展示——任何动作属性即 error（实现会剥离渲染禁用按钮，契约更早拒绝）
  for (const actionKey of ['action', 'onSelect', 'rowActions']) {
    const hidden: Record<string, unknown> = { component: 'Button', label: 'go' }
    if (actionKey === 'action') hidden['action'] = { type: 'helmx:send', text: 'x' }
    else if (actionKey === 'onSelect') hidden['onSelect'] = { type: 'state:set', key: 'k', value: 1 }
    else hidden['rowActions'] = [{ label: 'go', action: { type: 'helmx:send', text: 'x' } }]
    const r = validateSpec({ ...full, expandable: { children: [hidden] } })
    assert.equal(r.ok, false, actionKey)
    assert.ok(r.issues.some((i) => i.code === 'invalid_action' && i.path === `/expandable/children/0/${actionKey}` && /display-only/.test(i.message)), `${actionKey} → ${JSON.stringify(r.issues)}`)
  }
  // 纯展示节点（无动作属性）合法
  assert.equal(validateSpec({ ...full, expandable: { children: [{ component: 'Text', text: 'detail' }] } }).ok, true)
  // #30/#201：表格联动回调只接受本地 state:set / state:reset——契约 warning 引导，实现侧交互时硬拒（真实门禁）
  for (const cb of ['onFilterChange', 'onSelectionChange']) {
    const bad: Record<string, unknown> = { ...full }
    bad[cb] = { type: 'helmx:send', text: 'x' }
    const r = validateSpec(bad)
    const issue = r.issues.find((i) => i.code === 'invalid_action' && i.path === `/${cb}/type`)
    assert.ok(issue && issue.severity === 'warning' && /local state:set/.test(issue.message), `${cb} → ${JSON.stringify(r.issues)}`)
    assert.equal(r.ok, true, 'warning 不阻断（运行时拒绝才是门禁）')
    const okLocal: Record<string, unknown> = { ...full }
    okLocal[cb] = { type: 'state:reset' }
    assert.equal(validateSpec(okLocal).ok, true, `${cb} state:reset`)
  }
  // #30：无 className 扩展
  const withClass = validateSpec({ component: 'Table', rows: [], className: 'x' })
  assert.ok(withClass.issues.some((i) => i.code === 'unknown_prop' && i.path === '/className'))
})

test('图表预算：点数超限告警、系列超限错误、Heatmap 单元超限错误、必填字段缺失', () => {
  const data = Array.from({ length: SPEC_LIMITS.maxChartPoints + 1 }, (_, i) => ({ x: i, y: i }))
  const line = validateSpec({ component: 'LineChart', data, x: 'x', series: [{ field: 'y' }] })
  assert.ok(line.issues.some((i) => i.code === 'chart_points_exceeded' && i.severity === 'warning'))
  assert.equal(line.ok, true)

  const series = Array.from({ length: SPEC_LIMITS.maxChartSeries + 1 }, (_, i) => ({ field: `s${i}` }))
  const bar = validateSpec({ component: 'BarChart', data, x: 'x', series })
  assert.ok(bar.issues.some((i) => i.code === 'chart_series_exceeded' && i.path === '/series'))
  assert.equal(bar.ok, false)

  // Heatmap 单元超限与图表点数 / 表格行数同口径：warning + 实现截断并显式提示（@charts「仅显示前 N 项」），不整卡降级
  const heat = validateSpec({ component: 'Heatmap', data: Array.from({ length: SPEC_LIMITS.maxHeatmapCells + 1 }, () => ({})), x: 'x', y: 'y', value: 'v' })
  const heatIssue = heat.issues.find((i) => i.code === 'heatmap_cells_exceeded')
  assert.ok(heatIssue && heatIssue.severity === 'warning' && heatIssue.path === '/data')
  assert.equal(heat.ok, true)

  assert.ok(validateSpec({ component: 'DonutChart', data: [] }).issues.some((i) => i.code === 'required_prop_missing' && i.path === '/label'))
  assert.equal(validateSpec({ component: 'Progress', value: 1.5 }).ok, true, '越界钳制在运行时，契约不拒绝')
  assert.equal(validateSpec({ component: 'Sparkline', data: [1, 2, 3] }).ok, true)
  assert.equal(validateSpec({ component: 'Trend', value: 'abc' }).issues.some((i) => i.code === 'invalid_prop_type'), true)
})

test('动作指令契约：六种 type、必填字段、未知字段告警、whenBusy/format 枚举、危险导航与 internal 动作阻断', () => {
  const good = {
    component: 'ActionBar',
    actions: [
      { label: 'a', action: { type: 'helmx:action', pluginId: 'builtin:triggers', actionId: 'list', input: { a: 1 }, resultKey: 'jobs' } },
      { label: 'b', action: { type: 'helmx:open', target: 'screen:builtin:workflow/library', split: true } },
      { label: 'c', action: { type: 'helmx:send', target: 'conversation:3', text: 'x', whenBusy: 'steer' } },
      { label: 'd', action: { type: 'state:set', key: 'mode', value: '{$category}' } },
      { label: 'e', action: { type: 'state:reset' } },
      { label: 'f', action: { type: 'data:export', data: '{$data.rows}', format: 'csv', filename: 'rows' } },
    ],
  }
  const res = validateSpec(good)
  assert.equal(res.ok, true, JSON.stringify(res.issues))

  const bad = {
    component: 'ActionBar',
    actions: [
      { label: '1', action: { type: 'helmx:action', pluginId: 'builtin:x', actionId: 'y', extra: 1 } },
      { label: '2', action: { type: 'refresh' } },
      { label: '3', action: { type: 'helmx:open' } },
      { label: '4', action: { type: 'helmx:open', target: 'javascript:alert(1)' } },
      { label: '5', action: { type: 'helmx:send', text: 'x', whenBusy: 'later' } },
      { label: '6', action: { type: 'state:set', key: '__proto__', value: 1 } },
      { label: '7', action: { type: 'data:export', data: [], format: 'pdf' } },
      { label: '8', action: { type: 'helmx:action', actionId: 'run', resultKey: 'bad key!' } },
      { action: { type: 'helmx:send', text: 'no label' } },
    ],
  }
  const codes = new Map(validateSpec(bad).issues.map((i) => [i.path, i]))
  assert.equal(codes.get('/actions/0/action/extra')?.severity, 'warning')
  assert.equal(codes.get('/actions/1/action/type')?.code, 'invalid_action_type')
  assert.equal(codes.get('/actions/2/action/target')?.code, 'invalid_action')
  assert.equal(codes.get('/actions/3/action/target')?.code, 'dangerous_input')
  assert.equal(codes.get('/actions/4/action/whenBusy')?.code, 'invalid_action')
  assert.equal(codes.get('/actions/5/action/key')?.code, 'invalid_state_key')
  assert.equal(codes.get('/actions/6/action/format')?.code, 'invalid_action')
  assert.equal(codes.get('/actions/7/action/resultKey')?.code, 'invalid_state_key')
  assert.equal(codes.get('/actions/8/label')?.severity, 'warning')

  // 已注册动作目录：未注册仅告警；禁用动作阻断
  const probe = { component: 'Button', label: 'x', action: { type: 'helmx:action', pluginId: 'builtin:triggers', actionId: 'nope' } }
  assert.equal(validateSpec(probe, { knownActions: new Set(['builtin:triggers:list']) }).issues.some((i) => i.code === 'path_not_found'), true)
  assert.equal(validateSpec(probe, { knownActions: new Set(['builtin:triggers:nope']) }).ok, true)
  const forbidden = validateSpec(
    { component: 'Button', label: 'x', action: { type: 'helmx:action', pluginId: 'builtin:worktree', actionId: 'acquire_worktree' } },
    { forbiddenActions: new Set(['builtin:worktree:acquire_worktree']) },
  )
  assert.ok(forbidden.issues.some((i) => i.code === 'dangerous_input' && i.path === '/action/actionId'))

  assert.equal(isDangerousNavigationTarget('javascript:alert(1)'), true)
  assert.equal(isDangerousNavigationTarget('data:text/html,x'), true)
  assert.equal(isDangerousNavigationTarget('conversation:12'), false)
  assert.equal(isDangerousNavigationTarget('{$data.target}'), false, '表达式目标在运行时再校验')
})

test('bind 与作用域：bind 键规则、$state/$data 未声明告警、$result 由 resultKey 声明、未知作用域根告警', () => {
  assert.equal(isValidBindKey('mode'), true)
  assert.equal(isValidBindKey('_x-1'), true)
  assert.equal(isValidBindKey('1x'), false)
  assert.equal(isValidBindKey('__proto__'), false)
  assert.equal(isValidBindKey('a.b'), false)
  assert.equal(isValidBindKey(''), false)
  assert.equal(BIND_KEY_PATTERN.source.includes('[A-Za-z_]'), true)

  const undeclared = validateSpec({
    component: 'Stack',
    children: [
      { component: 'TextInput', bind: 'note', value: '{$state.note}' },
      { component: 'Text', text: '{$data.title}' },
      { component: 'Text', text: '{$result.jobs}' },
      { component: 'Text', text: '{$unknown.thing}' },
      { component: 'Text', text: '{$row.id}' },
      { component: 'TextInput', bind: 'bad key' },
    ],
  })
  const paths = undeclared.issues.filter((i) => i.code === 'scope_not_declared').map((i) => i.path)
  assert.deepEqual(paths, ['/children/0/value', '/children/1/text', '/children/2/text', '/children/3/text'])
  assert.ok(undeclared.issues.some((i) => i.code === 'invalid_bind_key' && i.path === '/children/5/bind'))
  assert.equal(undeclared.ok, false)

  // 声明 state/data 后不再告警；resultKey 声明 $result
  const declared = validateSpec({
    component: 'Stack', state: { note: '' }, data: { title: 't' },
    children: [
      { component: 'TextInput', bind: 'note', value: '{$state.note}' },
      { component: 'Text', text: '{$data.title}' },
      { component: 'Button', label: 'go', action: { type: 'helmx:action', pluginId: 'p', actionId: 'a', resultKey: 'jobs' } },
      { component: 'Text', text: '{$result.jobs}' },
    ],
  })
  assert.equal(declared.issues.filter((i) => i.code === 'scope_not_declared').length, 0, JSON.stringify(declared.issues))
  assert.equal(declared.ok, true)
})

test('危险输入阻断：非对象、超大、原型链 props、非法键名、Markdown 超长', () => {
  for (const bad of [null, 'text', 42, [], undefined]) {
    assert.equal(validateSpec(bad).issues[0]?.code, 'spec_not_object')
  }
  assert.equal(validateSpec({}).issues[0]?.code, 'missing_component')
  assert.equal(validateSpec({ component: 'Nope' }).issues[0]?.code, 'unknown_component')

  const huge = { component: 'Markdown', text: 'x'.repeat(SPEC_LIMITS.maxMarkdownChars + 1) }
  assert.ok(validateSpec(huge).issues.some((i) => i.code === 'string_too_long'))
  const longText = { component: 'Text', text: 'x'.repeat(SPEC_LIMITS.maxStringChars + 1) }
  assert.ok(validateSpec(longText).issues.some((i) => i.code === 'string_too_long'))

  assert.equal(validateSpec({ component: 'Text', text: 'x' }, { maxBytes: 10 }).issues[0]?.code, 'spec_too_large')
  assert.equal(validateSpec({ component: 'Text', text: 'x'.repeat(100) }, { skipLimits: true }).ok, true)

  // JSON.parse 会把 "__proto__" 作为自有键；契约层不得把它写进 normalized props，也不得污染原型。
  const protoProp = JSON.parse('{"component":"Text","text":"x","__proto__":{"polluted":1}}') as Record<string, unknown>
  const res = validateSpec(protoProp)
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined, '不得污染原型')
  assert.equal(res.ok, true)
})

test('按规范顺序报告作用域问题，稍后出现的 resultKey 声明适用于早先引用', () => {
  const text = { component: 'Text', text: '{$result.jobs}' }
  const missing = { component: 'Text', text: '{$missing.value}' }
  const action = { type: 'helmx:action', actionId: 'jobs', resultKey: 'jobs' }
  const diagnostics = (spec: unknown) => validateSpec(spec).issues.filter(({ code }) => code === 'scope_not_declared').map(({ path }) => path)
  assert.deepEqual(diagnostics({ component: 'Stack', children: [text, missing] }), ['/children/0/text', '/children/1/text'])
  assert.deepEqual(diagnostics({ component: 'Stack', children: [text, missing, { component: 'Button', label: 'Go', action }] }), ['/children/1/text'])
  assert.deepEqual(diagnostics({ root: 'r', probe: '{$result.jobs}', elements: { r: { type: 'Button', props: { label: 'Go', action } } } }), [])
})

test('根作用域与刷新契约：result 为 $result 初值（安全键）、refresh 严格单条 helmx:action+resultKey、MetricCard 字符串值合法', () => {
  // MetricCard.value 字符串 / 数字 / 布尔 / 表达式均合法（既有技能与文档示例）
  for (const value of ['通过', '142 / 142', '1', 42, true, '{$data.total}']) {
    assert.equal(validateSpec({ component: 'MetricCard', label: 'L', value }).ok, true, `value=${String(value)}`)
  }
  assert.equal(validateSpec({ component: 'MetricCard', label: 'L' }).issues.some((i) => i.code === 'required_prop_missing'), true)
  for (const f of ['number', 'integer', 'currency', 'percent', 'date', 'datetime', 'bytes', 'duration', 'compact', 'text']) {
    assert.equal(validateSpec({ component: 'MetricCard', label: 'L', value: 1, format: f }).ok, true, `format=${f}`)
  }
  assert.equal(validateSpec({ component: 'MetricCard', label: 'L', value: 1, format: 'hex' }).issues.some((i) => i.code === 'invalid_prop_value'), true)

  // 根 result → $result 初值；键必须安全；refresh 严格形态
  const good = validateSpec({
    component: 'Stack', result: { jobs: { total: 3 } },
    refresh: { type: 'helmx:action', pluginId: 'builtin:triggers', actionId: 'list', resultKey: 'jobs' },
    children: [{ component: 'Text', text: '{$result.jobs.total}' }],
  })
  assert.equal(good.ok, true, JSON.stringify(good.issues))
  assert.equal(good.issues.some((i) => i.code === 'scope_not_declared'), false)

  // JSON.parse 才能得到自有 "__proto__" 键（对象字面量会设置原型而非自有属性）
  const badKey = validateSpec(JSON.parse('{"component":"Text","text":"x","result":{"__proto__":{}}}') as unknown)
  assert.ok(badKey.issues.some((i) => i.code === 'invalid_state_key' && i.path === '/result/__proto__'))

  for (const [refresh, path] of [
    [[{ type: 'helmx:action', actionId: 'a', resultKey: 'k' }], '/refresh'],
    [{ type: 'helmx:send', text: 'x', resultKey: 'k' }, '/refresh/type'],
    [{ type: 'helmx:action', actionId: 'a' }, '/refresh/resultKey'],
    [{ type: 'helmx:action', actionId: 'a', resultKey: 'bad key' }, '/refresh/resultKey'],
    [{ type: 'helmx:action', resultKey: 'k' }, '/refresh/actionId'],
  ] as const) {
    const res = validateSpec({ component: 'Text', text: 'x', refresh })
    assert.equal(res.ok, false, JSON.stringify(refresh))
    assert.ok(res.issues.some((i) => i.path === path && i.severity === 'error'), `${JSON.stringify(refresh)} → ${path}`)
  }
  // 无 pluginId 的合法 refresh 通过（运行时点击时再按宿主目录校验）
  assert.equal(validateSpec({ component: 'Text', text: 'x', refresh: { type: 'helmx:action', actionId: 'a', resultKey: 'k' } }).ok, true)
  // refresh 引用 internal 动作同样阻断
  const forbidden = validateSpec({ component: 'Text', text: 'x', refresh: { type: 'helmx:action', pluginId: 'p', actionId: 'x', resultKey: 'k' } }, { forbiddenActions: new Set(['p:x']) })
  assert.ok(forbidden.issues.some((i) => i.code === 'dangerous_input' && i.path === '/refresh/actionId'))
})

test("['array','expr'] 等混合 kind 的字面量形状仍被校验（expr 只放行表达式字符串）；纯 ['expr'] 属性接受任意字面量", () => {
  // @contractcheck #97 回归：expr 短路不得让这些从 error 变静默通过
  for (const [spec, path] of [
    [{ component: 'Table', rows: 42, columns: [{ key: 'a' }] }, '/rows'],
    [{ component: 'Tabs', tabs: false }, '/tabs'],
    [{ component: 'LineChart', data: [{ x: 1 }], x: 'x', series: 7 }, '/series'],
    [{ component: 'BarChart', data: 42, x: 'x' }, '/data'],
    [{ component: 'Select', options: 1 }, '/options'],
    [{ component: 'KeyValueList', items: 'not-array' }, '/items'],
    [{ component: 'Stack', children: 'text' }, undefined],
  ] as const) {
    const r = validateSpec(spec)
    if (path === undefined) continue
    assert.equal(r.ok, false, JSON.stringify(spec))
    assert.ok(r.issues.some((i) => i.code === 'invalid_prop_type' && i.path === path), `${JSON.stringify(spec)} → ${JSON.stringify(r.issues)}`)
  }
  // 表达式字符串照常放行
  for (const spec of [
    { component: 'Table', rows: '{$data.rows}', columns: [{ key: 'a' }] },
    { component: 'Tabs', tabs: '{$data.tabs}' },
    { component: 'Select', options: '{$data.options}', value: '{$state.mode}' },
  ]) assert.equal(validateSpec(spec).ok, true, JSON.stringify(spec))
  // 纯 ['expr'] 属性：运行时求值结果任意类型，字面量形状不约束
  for (const spec of [
    { component: 'Select', options: [{ label: 'A', value: 'a' }], value: 42 },
    { component: 'TextInput', value: true },
    { component: 'SchemaForm', schema: { type: 'object', properties: { a: { type: 'string' } } }, initialValues: { a: 1 } },
    { component: 'Table', rows: [{ a: 1 }], selectedKeys: 3 },
  ]) assert.equal(validateSpec(spec).ok, true, JSON.stringify(spec))
})

test('枚举/作用域/状态键/导出格式单一真源：spec-contract 仅再导出 data-contract，不复制', () => {
  assert.equal(SPEC_FORMATS, SPEC_VALUE_FORMATS)
  assert.equal(SPEC_SCOPE_ROOTS, dataContract.SCOPE_ROOTS)
  assert.equal(BIND_KEY_PATTERN, dataContract.STATE_KEY_RE)
  assert.equal(isValidBindKey, dataContract.isSafeStateKey)
  for (const root of ['$data', '$state', '$result', '$row', '$value', '$form', '$category', '$series', '$item', '$filter', '$selection', '$rows']) {
    assert.ok(dataContract.isScopeRoot(root as never), `scope root ${root}`)
  }
  assert.equal(SPEC_LIMITS.maxExprDepth, dataContract.MAX_EXPR_DEPTH)
  assert.equal(SPEC_LIMITS.maxExportBytes, dataContract.MAX_EXPORT_BYTES)
  assert.equal(SPEC_LIMITS.maxAggregateRows, dataContract.MAX_AGGREGATE_ROWS)
  // data-contract 真源在插件根（服务端可 import，零依赖）；client 侧四个文件统一以 `.js` 说明符直连
  // `../data-contract.js`（src 布局由 TS 解析到 .ts，dist 预编译布局命中 tsc 产出的 .js），不得再出现垫片或 .ts 说明符。
  const rootSrc = readFileSync(resolve(here, '../src/json-render/data-contract.ts'), 'utf8')
  assert.doesNotMatch(rootSrc, /^import\s/m)
  assert.equal(existsSync(resolve(here, '../src/json-render/client/data-contract.ts')), false, 'client/ 下不得保留平行垫片入口')
  for (const f of ['evaluator.ts', 'data-format.ts', 'data-expr.ts', 'data-export.ts']) {
    const src = readFileSync(resolve(here, `../src/json-render/client/${f}`), 'utf8')
    assert.match(src, /from '\.\.\/data-contract\.js'/, `${f} must import '../data-contract.js'`)
    assert.doesNotMatch(src, /from '\.\.\/data-contract\.ts'/, `${f} must not use a .ts specifier (breaks dist precompile)`)
  }
})

test('@data 表达式形态：visible 条件对象、MetricCard 计算对象、data:export.columns 结构校验', () => {
  // visible：布尔 / $path 字符串 / {$...} / {$ref} / 比较 / and|or|not 嵌套
  for (const visible of [true, '$state.show', '{$data.flags.on}', { $ref: '$state.mode' },
    { op: 'eq', left: { $ref: '$state.mode' }, right: 'advanced' },
    { op: 'gt', left: { $ref: '$data.total' }, right: 10 },
    { and: [{ op: 'isEmpty', left: { $ref: '$state.q' } }, { not: { op: 'eq', left: 'x', right: 'y' } }] },
    { or: [{ op: 'in', left: { $ref: '$state.role' }, right: ['a', 'b'] }] },
  ]) {
    const r = validateSpec({ component: 'Text', text: 'x', visible })
    assert.equal(r.ok, true, `${JSON.stringify(visible)} → ${JSON.stringify(r.issues)}`)
  }
  // 形态错误在属性级报告（路径 /visible），运行时由 data-expr 给出更细诊断
  for (const visible of [
    { op: 'eq' },
    { op: 'nope', left: 1, right: 2 },
    { and: [] },
    { and: [true], or: [false] },
    { op: 'eq', left: 1, right: 2, extra: 1 },
    42,
    { $ref: 'state' },
    { and: [{ op: 'gt', left: 1 }] },
  ] as const) {
    const r = validateSpec({ component: 'Text', text: 'x', visible })
    assert.equal(r.ok, false, JSON.stringify(visible))
    assert.ok(r.issues.some((i) => i.code === 'invalid_prop_type' && i.path === '/visible'), `${JSON.stringify(visible)} → ${JSON.stringify(r.issues)}`)
  }

  // MetricCard.value：字面量 / 表达式 / {$ref} / {value,default} / 算术 / 聚合
  for (const value of ['通过', 42, true, '{$data.total}', { $ref: '$data.total' },
    { value: { $ref: '$data.missing' }, default: 0 },
    { op: 'sub', args: [{ $ref: '$data.budget' }, { $ref: '$data.spent' }] },
    { data: { $ref: '$data.rows' }, op: 'sum', field: 'amount', where: { op: 'eq', left: { $ref: '$row.status' }, right: 'paid' }, empty: 0 },
  ]) {
    const r = validateSpec({ component: 'MetricCard', label: 'L', value, decimals: 2, prefix: '$', suffix: ' USD' })
    assert.equal(r.ok, true, `${JSON.stringify(value)} → ${JSON.stringify(r.issues)}`)
  }
  for (const value of [{ op: 'div', args: [] }, { op: 'nope', args: [1] }, { op: 'add', args: [1], extra: 1 }, { data: [], op: 'sum', bogus: 1 }, { value: 1, other: 2 }]) {
    assert.equal(validateSpec({ component: 'MetricCard', label: 'L', value }).issues.some((i) => i.code === 'invalid_prop_type' && i.path === '/value'), true, JSON.stringify(value))
  }
  assert.equal(validateSpec({ component: 'MetricCard', label: 'L', value: 1, decimals: 9 }).issues.some((i) => i.code === 'invalid_prop_value'), true)

  // data:export.columns
  const okExport = validateSpec({ component: 'Button', label: 'x', action: { type: 'data:export', data: '{$data.rows}', format: 'csv', filename: 'r', title: 'Rows', columns: ['name', { key: 'amount', label: 'Amount', format: 'currency', decimals: 2 }] } })
  assert.equal(okExport.ok, true, JSON.stringify(okExport.issues))
  for (const [columns, path] of [
    ['name', '/action/columns'],
    [[{ label: 'no key' }], '/action/columns/0'],
    [[{ key: 'a', format: 'hex' }], '/action/columns/0/format'],
    [[{ key: 'a', decimals: 7 }], '/action/columns/0/decimals'],
  ] as const) {
    const r = validateSpec({ component: 'Button', label: 'x', action: { type: 'data:export', data: [], format: 'csv', columns } })
    assert.equal(r.ok, false, JSON.stringify(columns))
    assert.ok(r.issues.some((i) => i.path === path && i.severity === 'error'), `${JSON.stringify(columns)} → ${JSON.stringify(r.issues)}`)
  }
  assert.equal(validateSpec({ component: 'Button', label: 'x', action: { type: 'data:export', data: [], format: 'pdf' } }).issues.some((i) => i.code === 'invalid_action' && i.path === '/action/format'), true)
})

test('secret 仅允许出现在 helmx:action；其它指令带 secret:true 升 error（#106）；data:export.data 接受字面量/表达式/计算对象', () => {
  // helmx:action + secret:true 是唯一合法 secret 通道
  const okSecret = validateSpec({ component: 'TextInput', secret: true, label: 'Token', action: { type: 'helmx:action', pluginId: 'p', actionId: 'a', input: { token: '{$value}' }, secret: true } })
  assert.equal(okSecret.ok, true, JSON.stringify(okSecret.issues))
  assert.equal(okSecret.issues.some((i) => i.code === 'unknown_prop'), false, 'secret 不得再报 unknown_prop')

  for (const [type, extra] of [
    ['helmx:send', { text: 'x' }],
    ['helmx:open', { target: 'conversation:1' }],
    ['state:set', { key: 'k', value: 1 }],
    ['state:reset', {}],
    ['data:export', { data: [], format: 'csv' }],
  ] as const) {
    const r = validateSpec({ component: 'Button', label: 'x', action: { type, ...extra, secret: true } })
    assert.equal(r.ok, false, type)
    assert.ok(r.issues.some((i) => i.code === 'invalid_action' && i.path === '/action/secret' && i.message.includes('only allowed on helmx:action')), `${type} → ${JSON.stringify(r.issues)}`)
  }
  // secret: false / 缺省不影响
  assert.equal(validateSpec({ component: 'Button', label: 'x', action: { type: 'helmx:send', text: 'x', secret: false } }).ok, true)

  // data:export.data：数组/对象字面量、表达式、计算对象全部放行；非法形态 error
  for (const data of [[{ a: 1 }], { rows: [1] }, '{$data.rows}', { $ref: '$data.rows' }, { data: { $ref: '$data.rows' }, where: { op: 'eq', left: { $ref: '$row.ok' }, right: true } }, { data: { $ref: '$data.rows' }, op: 'sum', field: 'amount' }]) {
    const r = validateSpec({ component: 'Button', label: 'x', action: { type: 'data:export', data, format: 'csv' } })
    assert.equal(r.ok, true, `${JSON.stringify(data)} → ${JSON.stringify(r.issues)}`)
  }
  const bad = validateSpec({ component: 'Button', label: 'x', action: { type: 'data:export', data: { op: 'nope', args: [1] }, format: 'csv' } })
  assert.ok(bad.issues.some((i) => i.code === 'invalid_action' && i.path === '/action/data'))
})

test('数字输入用 inputType 而非 type（树简写 type 是组件名别名）；min/max/step/unit/integer 进契约', () => {
  // @controls #145：inputType:'number' + min/max/step/unit 是真实实现形态
  const ok = validateSpec({ component: 'TextInput', label: 'Budget', inputType: 'number', min: 1, max: 10, step: 1, unit: 'GB', integer: true, value: '', action: { type: 'helmx:action', pluginId: 'p', actionId: 'a', input: { gb: '{$value}' } } })
  assert.equal(ok.ok, true, JSON.stringify(ok.issues))
  assert.equal(ok.issues.some((i) => i.code === 'unknown_prop'), false)
  // #175 裁决：inputType 闭集仅 text|number；密码输入统一 secret:true（渲染为 password 样式且不进 bind/通知/结果）
  for (const inputType of ['text', 'number']) {
    assert.equal(validateSpec({ component: 'TextInput', inputType, value: '' }).ok, true, inputType)
  }
  assert.equal(validateSpec({ component: 'TextInput', secret: true, value: '', action: { type: 'helmx:action', pluginId: 'p', actionId: 'a', input: { v: '{$value}' } } }).ok, true)
  // inputType:'password' / 未知类型 → 专用 unsafe_input_type（渲染期必须局部降级，绝不回退为明文输入框，AGENTS §3）
  for (const inputType of ['password', 'color']) {
    const pw = validateSpec({ component: 'TextInput', inputType, value: '' })
    assert.equal(pw.ok, false, inputType)
    const pwIssue = pw.issues.find((i) => i.code === 'unsafe_input_type' && i.path === '/inputType')
    assert.ok(pwIssue && pwIssue.severity === 'error', `${inputType} → ${JSON.stringify(pw.issues)}`)
  }
  assert.match(validateSpec({ component: 'TextInput', inputType: 'password', value: '' }).issues[0]!.message, /secret: true/)
  // 扁平形态（#229）：组件名在 element.type，`props.type` 是误用——任何值都显式 error 并指导 inputType/secret，
  // 不迁移、不静默剥离（与树状同规则，两种形态不分叉、无兼容层）
  for (const [type, re] of [['number', /inputType": "number"/], ['password', /secret: true/], ['color', /inputType/]] as const) {
    const f = validateSpec({ root: 'r', elements: { r: { type: 'TextInput', props: { label: 'L', type, value: '' } } } })
    assert.equal(f.ok, false, `flat props.type=${type}`)
    const issue = f.issues.find((i) => i.code === 'unknown_prop' && i.path === '/props/type' && i.severity === 'error')
    assert.ok(issue && re.test(issue.message), `${type} → ${JSON.stringify(f.issues)}`)
  }
  assert.equal(validateSpec({ root: 'r', elements: { r: { type: 'TextInput', props: { label: 'L', inputType: 'number', value: '' } } } }).ok, true, '扁平正式写法 inputType 照常')
  // 其它枚举违规仍是软性 invalid_prop_value（组件默认值安全回退）
  assert.equal(validateSpec({ component: 'Badge', text: 'x', tone: 'purple' }).issues[0]!.code, 'invalid_prop_value')
  // secret 不进 bind（运行时忽略）；声明 bind + secret 仍是结构合法（运行时提示），契约不额外拒绝
  assert.equal(validateSpec({ component: 'TextInput', secret: true, bind: 'token', value: '' }).ok, true)
  // 树状 `type` 只作组件名别名（#229）：与 component 同值或单独出现才合法；任何冲突值（含 number/text）
  // 都是 error 并指导——数字/文本用 inputType，密码用 secret:true。不迁移映射、不静默文本化（#222）。
  for (const [t, re] of [['number', /inputType": "number" \| "text"/], ['text', /inputType/], ['password', /secret: true/], ['color', /inputType/]] as const) {
    const r = validateSpec({ component: 'TextInput', type: t, label: 'L', value: '' })
    assert.equal(r.ok, false, `${t} → ${JSON.stringify(r.issues)}`)
    const issue = r.issues.find((i) => i.code === 'unknown_prop' && i.path === '/type' && i.severity === 'error')
    assert.ok(issue && re.test(issue.message) && /component-name alias/.test(issue.message), `${t} → ${JSON.stringify(r.issues)}`)
  }
  // inputType 已显声明时，冲突的 type 仍是 error（不静默双写）
  assert.ok(validateSpec({ component: 'TextInput', type: 'number', inputType: 'text', value: '' }).issues.some((i) => i.path === '/type' && i.severity === 'error'))
  // 合法别名：单独出现 / 与 component 同值
  for (const spec of [{ type: 'TextInput', value: '' }, { component: 'TextInput', type: 'TextInput', value: '' }]) {
    const r = validateSpec(spec)
    assert.equal(r.ok, true, JSON.stringify(spec))
    assert.equal(r.issues.some((i) => i.path === '/type'), false)
  }
  // 非 TextInput 组件的冲突 type 同样 error（不保留任何别名写法）
  const other = validateSpec({ component: 'Badge', type: 'Text', text: 'x' })
  assert.equal(other.ok, false)
  assert.ok(other.issues.some((i) => i.path === '/type' && i.severity === 'error' && /component-name alias/.test(i.message)))
  // step 必须 > 0（inputType 非法值的断言见上方 unsafe_input_type 用例）
  assert.ok(validateSpec({ component: 'TextInput', inputType: 'number', step: 0 }).issues.some((i) => i.code === 'invalid_prop_value' && i.path === '/step'))
  // submitOn 仅属于 CheckboxGroup（TextInput 无 submitOn：Enter/按钮即提交）
  assert.ok(validateSpec({ component: 'TextInput', submitOn: 'change' }).issues.some((i) => i.code === 'unknown_prop' && i.path === '/submitOn'))
  assert.equal(validateSpec({ component: 'CheckboxGroup', options: [{ label: 'A', value: 'a' }], submitOn: 'change' }).ok, true)
  for (const step of [0, -1]) {
    assert.ok(validateSpec({ component: 'TextInput', inputType: 'number', step }).issues.some((i) => i.code === 'invalid_prop_value' && i.path === '/step'), `step=${step}`)
  }
  assert.equal(validateSpec({ component: 'TextInput', inputType: 'number', step: 0.5 }).ok, true)
  assert.ok(validateSpec({ component: 'TextInput', integer: 'yes' }).issues.some((i) => i.code === 'invalid_prop_type'))
})

test('根 refresh 的 readOnly 静态前置反馈：只读无提示、非只读 warning、未注册/缺 pluginId 如实诊断、checkActions:false 纯结构检查', () => {
  const refresh = (actionId: string, pluginId?: string) => ({ type: 'helmx:action', ...(pluginId ? { pluginId } : {}), actionId, resultKey: 'r' })
  const specWith = (refresh: unknown) => ({ component: 'Text', text: 'x', refresh })
  const catalog: ReadonlyMap<string, boolean> = new Map([['core:nodes:list', true], ['builtin:triggers:list', false]])

  // 只读动作：零提示
  const ro = validateSpec(specWith(refresh('list', 'core:nodes')), { knownActions: new Set(['core:nodes:list']), actionReadOnly: catalog })
  assert.equal(ro.ok, true)
  assert.equal(ro.issues.some((i) => i.code === 'action_not_read_only' || i.code === 'path_not_found'), false)

  // 非只读：仅 warning（ok 仍为 true，服务端运行时 403 才是权威）
  const notRo = validateSpec(specWith(refresh('list', 'builtin:triggers')), { knownActions: new Set(['builtin:triggers:list']), actionReadOnly: catalog })
  assert.equal(notRo.ok, true, '非只读只是前置提示，不是 error')
  const issue = notRo.issues.find((i) => i.code === 'action_not_read_only')
  assert.ok(issue && issue.severity === 'warning' && issue.path === '/refresh/actionId')
  assert.match(issue!.message, /intent:'query'/)
  assert.match(issue!.message, /403 action_not_read_only/)

  // 未注册：path_not_found warning，readOnly 无法核验
  const unknown = validateSpec(specWith(refresh('nope', 'core:nodes')), { knownActions: new Set(['core:nodes:list']), actionReadOnly: catalog })
  assert.ok(unknown.issues.some((i) => i.code === 'path_not_found' && i.path === '/refresh/actionId' && /readOnly cannot be verified/.test(i.message)))

  // 缺 pluginId：无法解析，如实说明
  const noPlugin = validateSpec(specWith(refresh('list')), { knownActions: new Set(), actionReadOnly: catalog })
  assert.ok(noPlugin.issues.some((i) => i.code === 'path_not_found' && i.path === '/refresh/pluginId' && /explicit pluginId:actionId/.test(i.message)))

  // 无目录（纯结构校验）：不提示，不猜
  const noCatalog = validateSpec(specWith(refresh('list', 'core:nodes')), { knownActions: new Set(['core:nodes:list']) })
  assert.equal(noCatalog.issues.some((i) => i.code === 'action_not_read_only'), false)

  // 结构错误仍为 error（与目录无关）
  const bad = validateSpec(specWith({ type: 'helmx:send', text: 'x', resultKey: 'r' }), { actionReadOnly: catalog })
  assert.equal(bad.ok, false)
})

test('Table 预算常量与 client/table-model.ts 单一真源同步（行/列/枚举筛选/分页/批量动作）', async () => {
  const model = (await import('../src/json-render/client/table-model.js')) as unknown as Record<string, number>
  assert.equal(SPEC_LIMITS.maxTableRows, model['MAX_TABLE_ROWS'])
  assert.equal(SPEC_LIMITS.maxTableColumns, model['MAX_TABLE_COLUMNS'])
  assert.equal(SPEC_LIMITS.maxFilterEnumValues, model['MAX_FILTER_ENUM_VALUES'])
  assert.equal(SPEC_LIMITS.maxPageSize, model['MAX_PAGE_SIZE'])
  assert.equal(SPEC_LIMITS.maxBatchActions, model['MAX_BATCH_ACTIONS'])
})

test('SchemaForm 契约：schema 必填且为对象，字段数受预算', () => {
  assert.equal(validateSpec({ component: 'SchemaForm', schema: 'not-object' }).issues.some((i) => i.code === 'invalid_prop_type'), true)
  const manyFields = Object.fromEntries(Array.from({ length: SPEC_LIMITS.maxSchemaFields + 1 }, (_, i) => [`f${i}`, { type: 'string' }]))
  const res = validateSpec({ component: 'SchemaForm', schema: { type: 'object', properties: manyFields } })
  assert.equal(res.issues.some((i) => i.code === 'list_limit_exceeded' && i.path === `/schema/properties/f${SPEC_LIMITS.maxSchemaFields}`), true, JSON.stringify(res.issues))
  assert.equal(validateSpec({ component: 'SchemaForm', schema: { type: 'object', properties: { a: { type: 'string' } } } }).ok, true)
})

test('computed 统一契约与数组子项全量校验（KeyValueList / BarList / Steps / Progress / 图表 / Table.rows / $ref 作用域）', () => {
  // KeyValueList 合法计算对象（sum / div / {value,default}）+ format 均通过且零 warning
  const kvOk = validateSpec({
    component: 'Card',
    title: 'KeyValueList computed value',
    data: { used: 1200, rows: [{ used: 1200 }, { used: 800 }] },
    children: [
      {
        component: 'KeyValueList',
        items: [
          { label: '档位', value: 'paid' },
          { label: '全部模型总用量', value: { data: { $ref: '$data.rows' }, op: 'sum', field: 'used' }, format: 'integer' },
          { label: 'gpt-a 占比', value: { op: 'div', args: [{ $ref: '$data.used' }, { data: { $ref: '$data.rows' }, op: 'sum', field: 'used' }] }, format: 'percent' },
          { label: '缺省回退', value: { value: { $ref: '$data.missing' }, default: 'n/a' } },
        ],
      },
    ],
  })
  assert.equal(kvOk.ok, true, JSON.stringify(kvOk.issues))
  assert.deepEqual(kvOk.issues, [])

  // items[1]（非首项！）携带非法对象或畸形计算对象时，validateSpec 必须精准报错（不再只抽检 items[0]）
  for (const badVal of [
    { foo: 'bar' },
    { op: 'div', args: [1] },
    { value: 1 },
    { data: '$data.rows', op: 'sum', field: 'used' },
    { data: { $ref: '$data.rows' }, op: 'sum' },
  ]) {
    const r = validateSpec({
      component: 'KeyValueList',
      data: { rows: [{ used: 1 }] },
      items: [{ label: 'ok', value: 'paid' }, { label: 'bad', value: badVal }],
    })
    assert.equal(r.ok, false, `bad computed value must fail: ${JSON.stringify(badVal)}`)
    assert.ok(r.issues.some((i) => i.code === 'invalid_prop_type' && i.path === '/items/1/value'), `${JSON.stringify(badVal)} -> ${JSON.stringify(r.issues)}`)
  }

  // BarList / Steps / Progress / Trend / Table.rows / BarChart.data 统一支持合法 computed 并拒绝非法对象
  const multiOk = validateSpec({
    component: 'Stack',
    data: { done: 3, total: 5, rows: [{ name: 'api', count: 10, ok: true }, { name: 'web', count: 4, ok: false }] },
    children: [
      { component: 'BarList', items: [{ label: 'api', value: { data: { $ref: '$data.rows' }, op: 'sum', field: 'count' }, max: 20 }] },
      { component: 'Steps', items: [{ title: { value: { $ref: '$data.title' }, default: 'Build' }, detail: { op: 'add', args: [1, 2] }, status: 'done' }] },
      { component: 'Progress', value: { op: 'div', args: [{ $ref: '$data.done' }, { $ref: '$data.total' }] }, segments: [{ value: { $ref: '$data.done' }, label: 'done' }] },
      { component: 'Trend', value: { $ref: '$data.done' }, baseline: { $ref: '$data.total' } },
      { component: 'Table', rows: { data: { $ref: '$data.rows' }, where: { op: 'eq', left: { $ref: '$row.ok' }, right: true } }, columns: [{ key: 'name' }] },
      { component: 'BarChart', data: { data: { $ref: '$data.rows' }, where: { op: 'gt', left: { $ref: '$row.count' }, right: 0 } }, x: 'name', series: [{ field: 'count' }] },
    ],
  })
  assert.equal(multiOk.ok, true, JSON.stringify(multiOk.issues))
  assert.deepEqual(multiOk.issues, [])

  const badBarItem = validateSpec({ component: 'BarList', items: [{ label: 'a', value: 1 }, { label: 'b', value: { nope: 1 } }] })
  assert.equal(badBarItem.ok, false)
  assert.ok(badBarItem.issues.some((i) => i.code === 'invalid_prop_type' && i.path === '/items/1/value'))

  // $ref 引用未声明根作用域时由 checkScopeReferences 告警
  const undeclaredRef = validateSpec({
    component: 'KeyValueList',
    items: [{ label: 'sum', value: { data: { $ref: '$data.rows' }, op: 'sum', field: 'used' } }],
  })
  assert.ok(undeclaredRef.issues.some((i) => i.code === 'scope_not_declared' && i.path === '/items/0/value/data/$ref'))
})
