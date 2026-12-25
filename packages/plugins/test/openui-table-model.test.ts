/**
 * builtin:json-render Table 纯模型测试（table-model.ts）：
 * 列/行归一化与上限显式提示、稳定 rowKey、排序（数值/日期/文本）、搜索与列筛选、外部联动 filter、
 * 分页、汇总行、CSV/JSON/Markdown 导出（公式注入防护）、格式化与 Badge 语义、选择集增删与刷新清理。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  DEFAULT_PAGE_SIZE,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  compareCellValues,
  computeSummary,
  enumValues,
  formatCellForSearch,
  inferBadgeTone,
  matchesColumnFilter,
  matchesExternalFilter,
  matchesSearch,
  pageSlice,
  parseColumns,
  parseFilters,
  parsePagination,
  parseRows,
  pruneSelection,
  readRowPath,
  resolveRowKeys,
  serializeTableRows,
  toggleSelection,
  toDateMs,
  toNumber,
  type ColumnSpec,
} from '../src/json-render/client/table-model.js'

const rows = [
  { id: 'a', name: 'node-a', status: 'online', cost: 1200, diskGb: 128, startedAt: '2026-12-01T08:00:00Z', pct: 0.42, ms: 1530 },
  { id: 'b', name: 'node-b', status: 'offline', cost: 300.5, diskGb: null, startedAt: '2026-12-03', pct: '87%', ms: 72_000 },
  { id: 'c', name: '节点-c', status: 'degraded', cost: '1,200', diskGb: 512, startedAt: '2026-11-28T23:59:59Z', pct: 0.07, ms: 3_600_000 },
]
const colSpecs = [
  { key: 'name', label: 'Name' },
  { key: 'status', label: 'Status' },
  { key: 'cost', label: 'Cost', format: 'currency' },
  { key: 'diskGb', label: 'Disk', format: 'number' },
  { key: 'startedAt', label: 'Started', format: 'date' },
  { key: 'pct', label: 'Ratio', format: 'percent' },
  { key: 'ms', label: 'Elapsed', format: 'duration' },
]
const columns: ColumnSpec[] = parseColumns(colSpecs, undefined, 'en').columns

test('parseColumns/parseRows: 列与行归一化、上限截断必须带显式提示、非法 format 回落 text', () => {
  assert.deepEqual(columns.map((c) => c.key), ['name', 'status', 'cost', 'diskGb', 'startedAt', 'pct', 'ms'])
  assert.equal(columns[0]!.format, 'text')
  assert.equal(columns[2]!.format, 'currency')
  assert.equal(columns[2]!.align, 'right', '数值列缺省右对齐')
  assert.equal(columns[0]!.align, 'left')
  assert.equal(columns[4]!.format, 'date')
  const bad = parseColumns([{ key: 'x', format: 'nope' }, { key: 'y', label: 'Y', width: '80px' }, { key: 'z', width: 9999 }], undefined, 'en')
  assert.equal(bad.columns[0]!.format, 'text')
  assert.equal(bad.columns[0]!.label, 'x', 'label 缺省用 key')
  assert.equal(bad.columns[1]!.width, '80px')
  assert.equal(bad.columns[2]!.width, '600px', '数值宽度封顶')

  const inferred = parseColumns(undefined, { a: 1, b: 'x' }, 'en')
  assert.deepEqual(inferred.columns.map((c) => c.key), ['a', 'b'], '无 columns 时按首行键推断')

  const wide = parseColumns(Array.from({ length: MAX_TABLE_COLUMNS + 3 }, (_, i) => ({ key: `c${i}` })), undefined, 'zh-CN')
  assert.equal(wide.columns.length, MAX_TABLE_COLUMNS)
  assert.equal(wide.notices.length, 1)
  assert.ok(wide.notices[0]!.message.includes('32'))
  const wideEn = parseColumns(Array.from({ length: MAX_TABLE_COLUMNS + 1 }, (_, i) => ({ key: `c${i}` })), undefined, 'en')
  assert.match(wideEn.notices[0]!.message, /first 32/)

  const parsed = parseRows([...rows, null, 'junk', [1]], 'en')
  assert.equal(parsed.rows.length, 3, '非对象行被剔除')
  assert.equal(parsed.notices.length, 0)
  const tooMany = parseRows(Array.from({ length: MAX_TABLE_ROWS + 2 }, (_, i) => ({ i })), 'en')
  assert.equal(tooMany.rows.length, MAX_TABLE_ROWS)
  assert.equal(tooMany.total, MAX_TABLE_ROWS + 2)
  assert.match(tooMany.notices[0]!.message, /exceed the limit of 500/)
  const tooManyZh = parseRows(Array.from({ length: MAX_TABLE_ROWS + 1 }, (_, i) => ({ i })), 'zh-CN')
  assert.match(tooManyZh.notices[0]!.message, /超过上限/)
})

test('resolveRowKeys/readRowPath: rowKey 优先、无稳定键回退索引并标记 stable=false、嵌套路径与原型链拦截', () => {
  assert.deepEqual(resolveRowKeys(rows, 'id'), { keys: ['a', 'b', 'c'], stable: true, duplicate: false })
  assert.deepEqual(resolveRowKeys(rows, undefined), { keys: ['a', 'b', 'c'], stable: true, duplicate: false }, '缺省 id')
  assert.deepEqual(resolveRowKeys([{ name: 'x' }], undefined), { keys: ['0'], stable: false, duplicate: false }, '无 id/key：索引键不稳定')
  assert.deepEqual(resolveRowKeys([{ id: 1 }, { id: 1 }, { id: 2 }], 'id'), { keys: ['0', '1', '2'], stable: false, duplicate: true }, '重复键回退索引并标记')
  assert.deepEqual(resolveRowKeys([{ name: 'x' }], 'code'), { keys: ['0'], stable: false, duplicate: true }, '显式 rowKey 缺失视为 duplicate')
  assert.deepEqual(resolveRowKeys([{ id: 1 }, { name: 'no-id' }], undefined), { keys: ['0', '1'], stable: false, duplicate: false }, '部分行缺 id → 不稳定')
  assert.deepEqual(resolveRowKeys([], 'id'), { keys: [], stable: true, duplicate: false })
  const nested = { a: { b: [{ c: 7 }] } }
  assert.equal(readRowPath(nested, 'a.b.0.c'), 7)
  assert.equal(readRowPath(nested, 'a.x'), undefined)
  assert.equal(readRowPath({}, '__proto__.polluted'), undefined, '只读自身属性')
  assert.equal(readRowPath({ constructor: 'own' }, 'constructor'), 'own')
})

test('排序：数值按数值、日期按时间、文本按 locale 排序，缺失值恒排末尾', () => {
  assert.ok(compareCellValues(300.5, 1200, 'number', 'en') < 0)
  assert.ok(compareCellValues('1,200', '300.5', 'number', 'en') > 0, '千分位字符串按数值比较')
  assert.ok(compareCellValues(null, -1, 'number', 'en') > 0, 'null 排末尾')
  assert.ok(compareCellValues(undefined, null, 'number', 'en') === 0)
  assert.ok(compareCellValues('2026-12-01', '2026-12-03T10:00:00Z', 'date', 'en') < 0)
  assert.ok(compareCellValues(1_799_000_000_000, '2026-11-01', 'date', 'en') > 0, 'epoch ms 与 ISO 可混比')
  assert.ok(compareCellValues(1_700_000_000, '2026-11-01', 'date', 'en') < 0, 'epoch 秒自动升为毫秒')
  assert.ok(compareCellValues('node-2', 'node-10', 'text', 'en') < 0, 'numeric collation')
  assert.ok(compareCellValues('a', 'B', 'text', 'en') < 0, '大小写不敏感')
  assert.ok(compareCellValues('2', '10', 'text', 'en') < 0, '纯数字文本仍按数值')
  assert.equal(toDateMs('not-a-date'), Number.NaN)
  assert.equal(toNumber('abc'), Number.NaN)
  assert.equal(toNumber('87%'), 87)
})

test('搜索与列筛选：即时搜索命中格式化文本、数值范围、日期范围、枚举集合、in 列表', () => {
  const keys = columns.map((c) => ({ key: c.key, format: c.format }))
  assert.equal(matchesSearch(rows[0]!, 'NODE-A', keys), true)
  assert.equal(matchesSearch(rows[1]!, 'node-a', keys), false)
  assert.equal(matchesSearch(rows[0]!, '1,200', keys), true, '按格式化文本命中')
  assert.equal(matchesSearch(rows[0]!, '2026-12-01', keys), true)
  assert.equal(matchesSearch(rows[0]!, '', keys), true)

  assert.equal(matchesColumnFilter(rows[0]!, 'cost', 'currency', { op: 'gte', value: 1000 }), true)
  assert.equal(matchesColumnFilter(rows[1]!, 'cost', 'currency', { op: 'gte', value: 1000 }), false)
  assert.equal(matchesColumnFilter(rows[1]!, 'status', 'text', { op: 'eq', value: new Set(['offline', 'degraded']) }), true)
  assert.equal(matchesColumnFilter(rows[0]!, 'status', 'text', { op: 'ne', value: 'online' }), false)
  assert.equal(matchesColumnFilter(rows[2]!, 'cost', 'currency', { op: 'gt', value: 1000 }), true, '字符串数值按数值比较')
  assert.equal(matchesColumnFilter(rows[0]!, 'startedAt', 'date', { op: 'lt', value: '2026-12-02' }), true)
  assert.equal(matchesColumnFilter({ d: '2026-11-29T10:00:00Z' }, 'd', 'date', { op: 'lte', value: '2026-11-29' }), false, '日末之后的时刻不算在当天内')
  assert.equal(matchesColumnFilter({ d: '2026-11-28T10:00:00Z' }, 'd', 'date', { op: 'lte', value: '2026-11-29' }), true)
  assert.equal(matchesColumnFilter(rows[1]!, 'diskGb', 'number', { op: 'gt', value: 1 }), false, 'null 不满足范围')
  assert.equal(matchesColumnFilter(rows[0]!, 'status', 'text', { op: 'in', value: ['online', 'x'] }), true)
  assert.equal(matchesColumnFilter(rows[0]!, 'status', 'text', { op: 'in', value: [] }), false)

  const en = enumValues(rows, 'status', 'text')
  assert.deepEqual(en, { values: ['online', 'offline', 'degraded'], truncated: false })
  const many = Array.from({ length: 60 }, (_, i) => ({ s: `v${i}` }))
  assert.equal(enumValues(many, 's', 'text').truncated, true)
  assert.equal(enumValues(many, 's', 'text').values.length, 50)
  assert.equal(enumValues(rows, 'diskGb', 'number').values.includes('128'), true)
})

test('外部联动 filter：value 等于 allValue 或通配符时不过滤，否则严格按字段等值', () => {
  const all = { field: 'status', value: 'all', allValue: 'all' }
  assert.equal(rows.filter((r) => matchesExternalFilter(r, all)).length, 3)
  assert.equal(rows.filter((r) => matchesExternalFilter(r, { field: 'status', value: '*', allValue: '*' })).length, 3)
  assert.equal(rows.filter((r) => matchesExternalFilter(r, { field: 'status', value: null, allValue: 'all' })).length, 3, 'null 视为不过滤')
  assert.equal(rows.filter((r) => matchesExternalFilter(r, { field: 'status', value: 'online', allValue: 'all' })).length, 1)
  assert.equal(rows.filter((r) => matchesExternalFilter(r, null)).length, 3)
  assert.equal(matchesExternalFilter({ id: 7 }, { field: 'id', value: '7', allValue: 'all' }), true, '数值/字符串等值宽松比较')
})

test('分页与汇总：pageSlice 夹取页码、汇总 sum/avg/count/min/max 忽略非数值并保持列格式', () => {
  const items = Array.from({ length: 25 }, (_, i) => i)
  const p = pageSlice(items, 2, 10)
  assert.deepEqual(p.slice, [10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(p.pageCount, 3)
  assert.equal(p.start, 10)
  assert.equal(p.end, 20)
  assert.equal(pageSlice(items, 99, 10).page, 3, '越界页码夹取到末页')
  assert.equal(pageSlice([], 1, 10).start, 0)
  assert.equal(pageSlice([], 1, 10).pageCount, 1)

  assert.deepEqual(parsePagination(true), { pageSize: 10, pageSizeOptions: [10, 20, 50, 100], showTotal: true })
  assert.equal(parsePagination(undefined), null)
  assert.deepEqual(parsePagination({ pageSize: 5000, pageSizeOptions: [0, 20, 20, 9999] }), { pageSize: 200, pageSizeOptions: [20, 200], showTotal: true })
  const withSeven = parsePagination({ pageSize: 7 })
  assert.ok(withSeven !== null)
  assert.equal(withSeven.pageSizeOptions[0], 7, 'pageSize 不在选项中时补入')
  assert.equal(DEFAULT_PAGE_SIZE, 10)

  const summary = computeSummary(rows, columns, [
    { key: 'cost', agg: 'sum' },
    { key: 'cost', agg: 'avg' },
    { key: 'diskGb', agg: 'count' },
    { key: 'diskGb', agg: 'max' },
    { key: 'cost', agg: 'min' },
    { key: 'name', agg: 'sum' },
    { key: 'nope', agg: 'sum' },
    { key: 'cost', agg: 'bogus' },
  ])
  assert.deepEqual(summary.cells.map((c) => [c.key, c.kind, c.value]), [
    ['cost', 'sum', 2700.5], ['cost', 'avg', 900.1666666666666], ['diskGb', 'count', 2], ['diskGb', 'max', 512], ['cost', 'min', 300.5], ['name', 'sum', undefined],
    ['nope', 'sum', undefined],
  ], '汇总字段不要求是可见列；非数值/缺列汇总为 undefined')
  assert.equal(computeSummary(rows, columns, 'nope').cells.length, 0)
})

test('导出：CSV 带公式注入防护与 BOM、JSON 保留原始类型、Markdown 转义竖线；列按定义投影', () => {
  const dangerous = [{ name: '=HYPERLINK("x")', cost: -5, note: 'a,b"c', link: '+SUM(1)' }]
  const cols = parseColumns([{ key: 'name' }, { key: 'cost', format: 'currency' }, { key: 'note' }, { key: 'link' }], undefined, 'en').columns
  const csv = serializeTableRows(dangerous, cols, 'csv', 'en')
  assert.ok(csv.startsWith('\uFEFF'))
  assert.equal(csv.includes('\r\n'), true)
  assert.equal(csv.includes(`'=HYPERLINK(""x"")`), true, '公式前缀加单引号防护')
  assert.equal(csv.includes(`'+SUM(1)`), true)
  assert.equal(csv.includes(`"a,b""c"`), true, '逗号与引号正确转义')
  assert.equal(csv.includes(',-5,'), true, '真实负数不加引号不防护，保持可计算（#64）')
  const json = serializeTableRows(dangerous, cols, 'json', 'en')
  const parsed = JSON.parse(json) as Array<Record<string, unknown>>
  assert.equal(parsed[0]!['cost'], -5, 'JSON 保留原始数值')
  assert.equal(parsed[0]!['name'], '=HYPERLINK("x")', 'JSON 不做 CSV 防护改写')
  const md = serializeTableRows([{ name: 'a|b', cost: 1, note: 'n', link: 'l\nx' }], cols, 'markdown', 'en')
  assert.equal(md.split('\n')[0], '| name | cost | note | link |', '无 label 时表头用 key')
  assert.equal(md.split('\n')[1], '| --- | --- | --- | --- |', '对齐由共享 toMarkdown 统一')
  assert.equal(md.split('\n')[2], '| a\\|b | $1.00 | n | l<br>x |', 'Markdown 走共享 toMarkdown（货币随 locale，换行转 <br>）')
  const full = serializeTableRows(rows, columns, 'csv', 'en')
  assert.equal(full.split('\r\n').length, 4, '表头 + 3 行')
  const fullZh = serializeTableRows(rows, columns, 'markdown', 'zh-CN')
  assert.equal(fullZh.includes('¥1,200.00'), true, '导出与屏显同一真源（zh-CN 货币符号）')
})

test('格式化：金额/百分比/日期/字节/耗时/compact 随 locale 且非法值回落占位（真源 data-format.ts）', () => {
  const cell = (v: unknown, f: ColumnSpec['format'], decimals?: number, locale: 'en' | 'zh-CN' = 'en') =>
    formatCellForSearch(v, f, locale, parseColumns([{ key: 'v', format: f, decimals }], undefined, locale).columns[0]!.decimals)
  const exportCell = (v: unknown, f: ColumnSpec['format']) =>
    serializeTableRows([{ v }], parseColumns([{ key: 'v', format: f }], undefined, 'en').columns, 'csv', 'en').split('\r\n')[1]
  assert.equal(cell(1234.5, 'number'), '1,234.50')
  assert.equal(cell(1234.5, 'number', 0), '1,235')
  assert.equal(cell(1234, 'integer'), '1,234', 'integer 千分位无小数')
  assert.equal(cell(1234.567, 'currency'), '$1,234.57', '货币符号随 locale（en 为 $）')
  assert.equal(cell(1234.567, 'currency', undefined, 'zh-CN'), '¥1,234.57')
  assert.equal(cell(2_500_000, 'currency'), '$2,500,000.00', '金额不压缩（与 @data 真源一致，避免误导决策）')
  assert.equal(cell(0.42, 'percent'), '42.0%')
  assert.equal(cell('87%', 'percent'), '87.0%', '带 % 字符串不再乘 100')
  assert.equal(cell(null, 'percent'), '—')
  assert.equal(exportCell(null, 'percent'), '', '导出时空值为空单元格')
  assert.equal(exportCell(1234.5, 'number'), '1234.5', 'CSV 数值列写原始有限数，不加引号保持可计算（#64）')
  assert.equal(cell('abc', 'number'), '—', '非数值显示占位，绝不输出 NaN')
  assert.equal(cell('abc', 'text'), 'abc', 'text 列非数值原样显示')
  assert.equal(cell(undefined, 'text'), '—')
  assert.equal(cell(null, 'text'), 'null')
  const isoMs = Date.UTC(2025, 11, 1, 8, 0)
  assert.equal(cell(isoMs, 'datetime').length > 10, true, 'datetime 含时间')
  assert.match(cell(isoMs, 'date'), /2025/, 'date 为本地短日期')
  assert.equal(cell('2026-12-03', 'date'), cell(new Date(2026, 11, 3).getTime(), 'date'), 'YYYY-MM-DD 按本地午夜不跳日')
  assert.equal(cell(1536, 'bytes'), '1.5 KiB')
  assert.equal(cell(2 * 1024 ** 3, 'bytes'), '2.0 GiB')
  assert.equal(cell(500, 'bytes'), '500 B')
  assert.equal(cell(1530, 'duration'), '1.5s')
  assert.equal(cell(72_000, 'duration'), '1m12s')
  assert.equal(cell(3_600_000, 'duration'), '1h0m')
  assert.equal(cell(1_234_567, 'compact'), '1.2M')
  assert.equal(cell({ a: 1 }, 'text'), '{"a":1}')
})

test('Badge 语义与选择集：状态推断、单键切换、刷新后清理陈旧键', () => {
  assert.equal(inferBadgeTone('online'), 'ok')
  assert.equal(inferBadgeTone('running'), 'accent')
  assert.equal(inferBadgeTone('failed'), 'err')
  assert.equal(inferBadgeTone('Pending'), 'warn')
  assert.equal(inferBadgeTone('whatever'), 'neutral')
  assert.equal(inferBadgeTone(null), 'neutral')

  let selected: ReadonlySet<string> = new Set(['a'])
  selected = toggleSelection(selected, 'b')
  assert.deepEqual([...selected], ['a', 'b'])
  selected = toggleSelection(selected, 'a')
  assert.deepEqual([...selected], ['b'])
  assert.deepEqual([...pruneSelection(new Set(['a', 'b', 'zzz']), new Set(['a', 'b', 'c']))], ['a', 'b'])
})

test('parseFilters：表级初值按列归一，非法列/操作忽略', () => {
  const filters = parseFilters([{ key: 'cost', op: 'gte', value: 1000 }, { key: 'unknown', op: 'eq', value: 1 }, { key: 'name', value: 'node-a' }], columns)
  assert.deepEqual(filters.get('cost'), { op: 'gte', value: 1000 })
  assert.equal(filters.has('unknown'), false)
  assert.deepEqual(filters.get('name'), { op: 'eq', value: 'node-a' })
})
