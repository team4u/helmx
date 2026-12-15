/**
 * builtin:json-render 同源 Spec 契约测试（`spec-contract.ts`，纯 TS / 服务端可 import / 零 React）。
 *
 * 覆盖：两种形态、全部组件与属性契约、动作指令（含 state/refresh/export/resultKey）、
 * 缺失/循环/类型/绑定作用域/路径诊断、Tabs 子树统一限额、表格与图表数据预算、
 * 无效局部显式降级保留有效兄弟、危险输入阻断、服务端不可引 React。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import {
  BIND_KEY_PATTERN,
  SPEC_ACTION_TYPES,
  SPEC_COMPONENT_NAMES,
  SPEC_LIMITS,
  collectResultKeys,
  isDangerousNavigationTarget,
  isFlatSpec,
  isValidBindKey,
  validateSpec,
} from '../src/json-render/spec-contract.js'

const errorsOf = (spec: unknown, opts?: Parameters<typeof validateSpec>[1]) =>
  validateSpec(spec, opts).issues.filter((i) => i.severity === 'error')
const codesOf = (spec: unknown, opts?: Parameters<typeof validateSpec>[1]) =>
  errorsOf(spec, opts).map((i) => i.code)

test('契约模块为纯 TS：服务端 json-render.ts 可直接 import，且源码零 React / @helmx/ui 依赖', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(resolve(here, '../src/json-render/spec-contract.ts'), 'utf8')
  assert.doesNotMatch(src, /from\s+['"]react['"]/)
  assert.doesNotMatch(src, /from\s+['"]@helmx\/ui['"]/)
  assert.doesNotMatch(src, /from\s+['"]@helmx\/plugin-client['"]/)
  assert.doesNotMatch(src, /\bjsx\b/)
  // 唯一允许的依赖是标准库（无）
  const imports = [...src.matchAll(/^import\s.*$/gm)].map((m) => m[0])
  assert.deepEqual(imports, [])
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
  assert.deepEqual(treeRes.normalized?.children[0], { component: 'Text', props: { variant: 'body', text: 'plain' }, children: [] })
  assert.equal('data' in treeRes.normalized!.props, false)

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
  // 局部降级：有错子树不进 normalized，但 Stack 自身与合法兄弟保留语义（normalized 为 null 因子级 error，由客户端降级渲染）
  assert.equal(res.normalized, undefined)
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
  const tooWide = validateSpec({ component: 'Table', columns: wideCols, rows: [{}], rowActions: [{ label: 'x', action: { type: 'helmx:send', text: 'y' } }], selectable: true })
  assert.ok(tooWide.issues.some((i) => i.code === 'table_columns_exceeded' && i.path === '/columns'))
  assert.equal(tooWide.ok, false)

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
    expandable: { render: [{ component: 'KeyValueList', items: [{ label: 'id', value: '{$row.id}' }] }] },
  }
  const fullRes = validateSpec({ ...full, state: { category: 'all', selected: [] } })
  assert.deepEqual(fullRes.issues, [], JSON.stringify(fullRes.issues))
  assert.equal(fullRes.ok, true)

  const tooManyBatch = validateSpec({ ...full, batchActions: Array.from({ length: SPEC_LIMITS.maxBatchActions + 1 }, (_, i) => ({ label: `b${i}`, action: { type: 'helmx:send', text: 'x' } })) })
  assert.ok(tooManyBatch.issues.some((i) => i.code === 'list_limit_exceeded' && i.path === '/batchActions'))

  // expandable.render 内非法节点局部报错且计入预算
  const badExpand = validateSpec({ ...full, expandable: { render: [{ component: 'Text' }] } })
  assert.ok(badExpand.issues.some((i) => i.code === 'required_prop_missing' && i.path === '/expandable/render/0/text'))
  assert.ok(badExpand.issues.every((i) => !i.path.startsWith('/columns')), '展开子树错误不影响列')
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

  const heat = validateSpec({ component: 'Heatmap', data: Array.from({ length: SPEC_LIMITS.maxHeatmapCells + 1 }, () => ({})), x: 'x', y: 'y', value: 'v' })
  assert.ok(heat.issues.some((i) => i.code === 'heatmap_cells_exceeded'))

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
  assert.deepEqual(collectResultKeys(good), ['jobs'])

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
  assert.equal(Object.hasOwn(res.normalized!.props, '__proto__'), false)
  assert.deepEqual(Object.keys(res.normalized!.props), ['text'])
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
  assert.equal('result' in (good.normalized!.props), false)
  assert.equal('refresh' in (good.normalized!.props), false)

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
  assert.equal(res.issues.some((i) => i.code === 'list_limit_exceeded' && i.path === '/schema/properties'), true, JSON.stringify(res.issues))
  assert.equal(validateSpec({ component: 'SchemaForm', schema: { type: 'object', properties: { a: { type: 'string' } } } }).ok, true)
})
