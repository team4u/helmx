/**
 * @json-render 格式化与导出测试（data-format / data-export）：数值/金额/百分比/日期/字节/耗时、
 * CSV 公式防护、Markdown/JSON 序列化、安全文件名与资源上限。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  formatChartValue, formatGroupedNumber, formatSignedDelta, formatSpecValue, formatSpecValueBy, isSpecValueFormat, toEpochMs, toFiniteNumber,
} from '../src/json-render/client/data-format.js'
import {
  CSV_BOM, ExportError, MAX_EXPORT_BYTES, MAX_EXPORT_CELL_LENGTH, copyExportText, csvQuote, escapeCsvFormula, extensionFor,
  flattenExportData, isExportFormat, mimeTypeFor, parseCsv, rawNumericCell, safeExportFilename, serializeExport, toCsv, toJson, toMarkdown,
} from '../src/json-render/client/data-export.js'
import type { ExportColumn } from '../src/json-render/client/data-export.js'

test('data-format: 数值/整数/紧凑/千分位与缺省占位', () => {
  assert.equal(isSpecValueFormat('currency'), true)
  assert.equal(isSpecValueFormat('javascript'), false)
  assert.equal(toFiniteNumber('12.5'), 12.5)
  assert.equal(toFiniteNumber('—'), null)
  assert.equal(toFiniteNumber(null), null)
  assert.equal(toFiniteNumber('abc'), null)
  // number：按 locale 千分位分组，小数位固定（与表格列同一规则）
  assert.equal(formatSpecValue(1234.567, { format: 'number', decimals: 1 }), '1,234.6')
  assert.equal(formatSpecValue(1234.567, { format: 'number' }), '1,234.57')
  assert.equal(formatSpecValue(10, { format: 'number' }), '10.00')
  assert.equal(formatSpecValue(1234567.5, { format: 'number', locale: 'zh-CN' }), '1,234,567.50')
  assert.equal(formatSpecValue(1234.567, { format: 'integer' }), '1,235')
  assert.equal(formatSpecValue(-0.5, { format: 'integer' }), '0')
  assert.equal(formatSpecValue(-0.6, { format: 'integer' }), '-1')
  assert.equal(formatSpecValue(1234.567891, { format: 'number', decimals: 99 }), '1,234.567891')
  assert.equal(formatSpecValue(1234.567, { format: 'number', decimals: -3 }), '1,235')
  assert.equal(formatSpecValue('1234.5', { format: 'number', decimals: 0 }), '1,235')
  // text：字符串原样、对象 JSON、缺省空串（导出友好），位置形式 formatSpecValueBy 供表格/图表直接复用
  assert.equal(formatSpecValue('plain', { format: 'text' }), 'plain')
  assert.equal(formatSpecValue({ a: 1 }, { format: 'text' }), '{"a":1}')
  assert.equal(formatSpecValue(undefined, { format: 'text' }), '')
  assert.equal(formatSpecValue(null, { format: 'text' }), '')
  assert.equal(formatSpecValueBy(0.42, 'percent'), '42.0%')
  assert.equal(formatSpecValueBy(1234.5, 'currency', { unit: 'EUR', decimals: 0 }), 'EUR 1,235')
  assert.equal(formatSpecValueBy(5, 'integer', { prefix: '≈', suffix: ' 个' }), '≈5 个')
  // 千分位
  assert.equal(formatGroupedNumber(1234567.891), '1,234,567.89')
  assert.equal(formatGroupedNumber(1234567, 'zh-CN'), '1,234,567')
  assert.equal(formatGroupedNumber(12), '12')
  assert.equal(formatGroupedNumber('x'), '—')
  // 紧凑
  assert.equal(formatSpecValue(12_345, { format: 'compact' }), '12.3K')
  assert.equal(formatSpecValue(-2_500_000, { format: 'compact', decimals: 0 }), '-3M')
  assert.equal(formatSpecValue(999, { format: 'compact' }), '999.0')
  assert.equal(formatSpecValue(1e12, { format: 'compact' }), '1.0T')
  // 无 format：类型保真
  assert.equal(formatSpecValue('text'), 'text')
  assert.equal(formatSpecValue(true), 'true')
  assert.equal(formatSpecValue(null), 'null')
  assert.equal(formatSpecValue(undefined), '—')
  assert.equal(formatSpecValue({ a: 1 }), '{"a":1}')
  assert.equal(formatSpecValue([1, 2]), '[1,2]')
  // 有 format 时缺省占位可定制，且绝不出 NaN
  assert.equal(formatSpecValue('abc', { format: 'number' }), '—')
  assert.equal(formatSpecValue('abc', { format: 'number' }, '--'), '--')
  assert.equal(formatSpecValue(undefined, { format: 'date' }), '—')
  assert.equal(formatSpecValue(null, { format: 'bytes' }), '—')
})

test('data-format: 金额（符号/ISO 代码/千分位/负数）、百分比（分数契约）', () => {
  assert.equal(formatSpecValue(1234.5, { format: 'currency', locale: 'en' }), '$1,234.50')
  assert.equal(formatSpecValue(1234.5, { format: 'currency', locale: 'zh-CN' }), '¥1,234.50')
  assert.equal(formatSpecValue(-1234.5, { format: 'currency', locale: 'en' }), '-$1,234.50')
  assert.equal(formatSpecValue(0, { format: 'currency', decimals: 0 }), '$0')
  assert.equal(formatSpecValue(1234.5, { format: 'currency', unit: '€', locale: 'en' }), '€1,234.50')
  assert.equal(formatSpecValue(1234567.891, { format: 'currency', locale: 'zh-CN' }), '¥1,234,567.89')
  assert.equal(formatSpecValue(99, { format: 'currency', currency: 'USD' }), 'USD 99.00')
  assert.equal(formatSpecValue(99, { format: 'currency', currency: 'EUR', decimals: 0 }), 'EUR 99')
  assert.equal(formatSpecValue(99, { format: 'currency', currency: '€' }), '€99.00')
  assert.equal(formatSpecValue(99, { format: 'currency', currency: '  ' }), '$99.00')
  // 百分比输入是分数：0.42 -> 42.0%
  assert.equal(formatSpecValue(0.42, { format: 'percent' }), '42.0%')
  assert.equal(formatSpecValue(0.42345, { format: 'percent', decimals: 2 }), '42.35%')
  assert.equal(formatSpecValue(1, { format: 'percent', decimals: 0 }), '100%')
  assert.equal(formatSpecValue(-0.1, { format: 'percent', decimals: 0 }), '-10%')
  assert.equal(formatSpecValue('0.5', { format: 'percent' }), '50.0%')
  // 已带 % 的字符串不再乘 100
  assert.equal(formatSpecValue('42%', { format: 'percent' }), '42.0%')
  assert.equal(formatSpecValue('42.5 %', { format: 'percent', decimals: 0 }), '43%')
  assert.equal(formatSpecValue('4a%', { format: 'percent' }), '—')
})

test('data-format: 日期/日期时间（数字、ISO、YYYY-MM-DD、本地化）、字节与耗时', () => {
  // 日期串按本地午夜解析，避免 datetime 因时区偏移跳日
  assert.equal(toEpochMs('2024-05-01'), new Date(2024, 4, 1).getTime())
  assert.equal(toEpochMs('2024-05-01T10:00:00Z'), Date.parse('2024-05-01T10:00:00Z'))
  assert.equal(toEpochMs('not-a-date'), null)
  assert.equal(toEpochMs(undefined), null)
  const ms = new Date(2024, 4, 6, 9, 7).getTime()
  assert.equal(formatSpecValue(ms, { format: 'date', locale: 'en' }), '05/06/2024')
  assert.equal(formatSpecValue(ms, { format: 'date', locale: 'zh-CN' }), '2024-05-06')
  assert.equal(formatSpecValue(ms, { format: 'datetime', locale: 'en' }), '05/06/2024 09:07')
  assert.equal(formatSpecValue('2024-05-01', { format: 'date', locale: 'zh-CN' }), '2024-05-01')
  assert.equal(formatSpecValue('2024-05-01', { format: 'datetime', locale: 'zh-CN' }), '2024-05-01 00:00')
  assert.equal(formatSpecValue('bogus', { format: 'date' }), '—')
  // 字节：复用 @helmx/ui 的 1024 进制与舍入规则
  assert.equal(formatSpecValue(512, { format: 'bytes' }), '512 B')
  assert.equal(formatSpecValue(1536, { format: 'bytes' }), '1.5 KiB')
  assert.equal(formatSpecValue(5 * 1024 * 1024, { format: 'bytes' }), '5.0 MiB')
  assert.equal(formatSpecValue(-1, { format: 'bytes' }), '—')
  assert.equal(formatSpecValue('2048', { format: 'bytes' }), '2.0 KiB')
  // 耗时：输入毫秒，复用宿主分档规则
  assert.equal(formatSpecValue(850, { format: 'duration' }), '850ms')
  assert.equal(formatSpecValue(1500, { format: 'duration' }), '1.5s')
  assert.equal(formatSpecValue(125_000, { format: 'duration' }), '2m5s')
  assert.equal(formatSpecValue(3_725_000, { format: 'duration' }), '1h2m')
  assert.equal(formatSpecValue(-5, { format: 'duration' }), '—')
})

test('data-format: 图表数值与有符号差值', () => {
  assert.equal(formatChartValue(0.42, 'percent'), '42.0%')
  assert.equal(formatChartValue(12_345, 'compact', { decimals: 0 }), '12K')
  assert.equal(formatChartValue(null, 'number'), '—')
  assert.equal(formatSignedDelta(12.5), '+12.5')
  assert.equal(formatSignedDelta(-3), '-3')
  assert.equal(formatSignedDelta(0), '0')
  assert.equal(formatSignedDelta(0.04, 2), '+0.04')
  assert.equal(formatSignedDelta(Number.NaN), '—')
})

test('data-export: 数据扁平化（数组/对象/列声明/标量）与单元格编码', () => {
  const rows = [{ id: 1, name: 'a', nested: { x: 1 } }, { id: 2, extra: true }]
  const inferred = flattenExportData(rows)
  assert.deepEqual(inferred.columns.map((c) => c.key), ['id', 'name', 'nested', 'extra'])
  assert.equal(inferred.rows.length, 2)
  // 单对象：浅层嵌套对象展开为点路径，数组/深层对象 JSON 编码保持矩形
  const single = flattenExportData({ budget: 100, owner: { name: 'Ada' }, tags: ['a'], deep: { a: { b: 1 } } })
  assert.deepEqual(single.columns.map((c) => c.key), ['budget', 'owner.name', 'tags', 'deep'])
  assert.deepEqual(single.rows[0]!['tags'], ['a'])
  assert.deepEqual(single.rows[0]!['deep'], { a: { b: 1 } })
  // 列声明优先且保留顺序；只有无 key / 非对象的列被忽略
  const declared = flattenExportData(rows, [{ key: 'name', label: '名称' }, 'id', { key: 'extra', format: 'integer', decimals: 0 }])
  assert.deepEqual(declared.columns, [
    { key: 'name', label: '名称' }, { key: 'id', label: 'id' }, { key: 'extra', label: 'extra', format: 'integer', decimals: 0 },
  ])
  // { columns, rows } 形态直通
  const shaped = flattenExportData({ columns: [{ key: 'a', label: 'A' }], rows: [{ a: 1 }] })
  assert.deepEqual(shaped.columns.map((c) => c.key), ['a'])
  // 标量与空数据
  assert.deepEqual(flattenExportData([1, 2]).rows, [{ value: 1 }, { value: 2 }])
  assert.deepEqual(flattenExportData(null).rows, [])
  assert.deepEqual(flattenExportData(undefined).columns, [])
  // 非法列（无 key / 非对象）被忽略；全非法则回退推断
  assert.deepEqual(flattenExportData(rows, [42, { label: 'x' }] as unknown as Array<string | ExportColumn>).columns.map((c) => c.key), ['id', 'name', 'nested', 'extra'])
})

test('data-export: CSV 公式注入防护、引号转义、CRLF 与格式化列', () => {
  // 以 = + - @ 或 TAB/CR 开头的单元格前置单引号，其余原样
  assert.equal(escapeCsvFormula('=SUM(A1:A2)'), "'=SUM(A1:A2)")
  assert.equal(escapeCsvFormula('+cmd'), "'+cmd")
  assert.equal(escapeCsvFormula('-1'), "'-1")
  assert.equal(escapeCsvFormula('@risk'), "'@risk")
  assert.equal(escapeCsvFormula('  =x'), "'  =x")
  assert.equal(escapeCsvFormula('\tfoo'), "'\tfoo")
  assert.equal(escapeCsvFormula('\rfoo'), "'\rfoo")
  assert.equal(escapeCsvFormula('safe text'), 'safe text')
  assert.equal(escapeCsvFormula('a=b'), 'a=b')
  assert.equal(csvQuote('a,b'), '"a,b"')
  assert.equal(csvQuote('say "hi"'), '"say ""hi"""')
  assert.equal(csvQuote('line\nbreak'), '"line\nbreak"')
  assert.equal(csvQuote('plain'), 'plain')

  const table = flattenExportData(
    [{ name: '=HYPERLINK("http://evil")', amount: 1234.5, when: '2024-05-01' }, { name: 'ok', amount: -2, when: null }],
    [{ key: 'name', label: '名称' }, { key: 'amount', label: '金额', format: 'currency' }, { key: 'when', label: '日期', format: 'date' }],
  )
  // 带 UTF-8 BOM 便于 Excel 识别中文；可用 bom:false 关闭
  const csv = toCsv(table, { locale: 'zh-CN' })
  assert.ok(csv.startsWith(CSV_BOM))
  assert.equal(toCsv(table, { bom: false }).startsWith('\uFEFF'), false)
  const lines = csv.slice(1).split('\r\n')
  assert.equal(lines[0], '名称,金额,日期')
  // 数值列缺省导出原始有限数（可计算）：金额 1234.5 与负数 -2 都不加引号、不做公式防护；公式字符串仍被防护
  assert.equal(lines[1], `"'=HYPERLINK(""http://evil"")",1234.5,2024-05-01`)
  assert.equal(lines[2], 'ok,-2,')
  // numericCells:'formatted' 导出显示串，已知数值来源的负数金额同样不防护
  assert.equal(toCsv(table, { locale: 'zh-CN', numericCells: 'formatted' }).slice(1).split('\r\n')[2], 'ok,-¥2.00,')
  // 无 format 列：真实 number（含负数/0）原样可计算，数字串视为不可信文本仍防护，布尔原样
  const mixed = flattenExportData([
    { n: -2, z: 0, s: '-2+cmd', b: true, p: 3.5 },
    { n: 1234.5, z: -0.25, s: '=SUM(A1)', b: false, p: '4.5' },
  ])
  const mixedLines = toCsv(mixed).slice(1).split('\r\n')
  assert.equal(mixedLines[1], '-2,0,\'-2+cmd,true,3.5')
  assert.equal(mixedLines[2], '1234.5,-0.25,\'=SUM(A1),false,4.5')
  // percent/date 列：raw 模式导出分数与 ISO 原文，便于下游计算
  const typed = flattenExportData([{ ratio: 0.42, day: '2024-05-01' }], [{ key: 'ratio', format: 'percent' }, { key: 'day', format: 'date' }])
  assert.equal(toCsv(typed).slice(1).split('\r\n')[1], '0.42,2024-05-01')
  // 数值格式列里的非数值脏数据退回文本路径并照常防护
  const dirty = flattenExportData([{ v: '-1+1' }], [{ key: 'v', format: 'number' }])
  assert.equal(toCsv(dirty).slice(1).split('\r\n')[1], '\'-1+1')
  assert.deepEqual([rawNumericCell(-2, {}), rawNumericCell('x', { format: 'number' }), rawNumericCell('-2', { format: 'text' }), rawNumericCell('5', { format: 'integer' })], [-2, null, null, 5])
  assert.equal(toCsv(table, { formulaGuard: false }).slice(1).split('\r\n')[1]!.startsWith('"=HYPERLINK'), true)
  // parseCsv 往返一致
  const parsed = parseCsv(csv)
  assert.equal(parsed[0]!.length, 3)
  assert.equal(parsed[1]![0], "'=HYPERLINK(\"http://evil\")")
  assert.equal(parsed[1]![1], '1234.5')
  assert.equal(parsed[2]![1], '-2')
  // 超长单元格截断并追加省略号（不触发引号包裹）
  const long = flattenExportData([{ v: 'x'.repeat(MAX_EXPORT_CELL_LENGTH + 50) }])
  assert.equal(toCsv(long).split('\r\n')[1]!.length, MAX_EXPORT_CELL_LENGTH + 1)
  assert.ok(toCsv(long).split('\r\n')[1]!.endsWith('…'))
})

test('data-export: Markdown 表格（标题/转义/空数据）与 JSON（标题元数据/紧凑）', () => {
  const table = flattenExportData([{ name: 'a|b', note: 'line1\nline2', n: 1.5 }], [{ key: 'name', label: 'Name' }, { key: 'note', label: 'Note' }, { key: 'n', label: 'N', format: 'number', decimals: 1 }])
  const md = toMarkdown(table, { title: 'Report #1' })
  assert.equal(md.split('\n')[0], '# Report #1')
  assert.equal(md.split('\n')[1], '')
  assert.equal(md.split('\n')[2], '| Name | Note | N |')
  assert.equal(md.split('\n')[3], '| --- | --- | --- |')
  assert.equal(md.split('\n')[4], '| a\\|b | line1<br>line2 | 1.5 |')
  assert.equal(toMarkdown(flattenExportData([]), { locale: 'zh-CN' }), '（无数据）')
  assert.equal(toMarkdown(flattenExportData([])), '(no data)')
  const json = toJson(table, { title: 'T' })
  assert.deepEqual(Object.keys(JSON.parse(json)), ['title', 'columns', 'rows'])
  assert.equal(toJson(flattenExportData([])), '[]')
  assert.equal(toJson(flattenExportData([{ a: 1 }]), { pretty: false }), '[{"a":1}]')
})

test('data-export: serializeExport 统一入口、安全文件名、MIME/扩展名与上限', () => {
  assert.equal(isExportFormat('csv'), true)
  assert.equal(isExportFormat('xlsx'), false)
  assert.equal(extensionFor('markdown'), '.md')
  assert.equal(mimeTypeFor('csv'), 'text/csv;charset=utf-8')
  // 文件名：仅 ASCII 字母数字 - _，去首尾点/横线，保留设备名，空值回退
  assert.equal(safeExportFilename('季度 报表: Q2/2024!'), 'Q2-2024')
  assert.equal(safeExportFilename('...report...'), 'report')
  assert.equal(safeExportFilename('con'), '_con')
  assert.equal(safeExportFilename('LPT1'), '_LPT1')
  assert.equal(safeExportFilename(''), 'export')
  assert.equal(safeExportFilename(undefined, 'fallback'), 'fallback')
  assert.equal(safeExportFilename('   '), 'export')
  assert.equal(safeExportFilename('x'.repeat(100)).length, 64)
  assert.equal(safeExportFilename('__proto__'), '__proto__')
  const result = serializeExport([{ a: 1 }, { a: 2 }], { format: 'json', filename: 'my data', title: 'T' })
  assert.equal(result.filename, 'my-data.json')
  assert.equal(result.mimeType, 'application/json;charset=utf-8')
  assert.equal(result.rowCount, 2)
  assert.equal(serializeExport({ a: 1 }, { format: 'csv', filename: undefined, title: 'Report' }).filename, 'Report.csv')
  assert.equal(serializeExport([1], { format: 'markdown' }).filename, 'export.md')
  // 上限
  const wide = Array.from({ length: 1000 }, () => Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`c${i}`, 1])))
  assert.throws(() => serializeExport(wide, { format: 'csv' }), ExportError)
  const huge = [{ v: 'x'.repeat(MAX_EXPORT_BYTES + 10) }]
  assert.throws(() => serializeExport(huge, { format: 'json' }), ExportError)
  // 复制：注入写入器与失败路径
})

test('data-export: 复制序列化（注入写入器、剪贴板缺失返回 false）', async () => {
  const result = serializeExport([{ a: 1 }], { format: 'csv' })
  let captured = ''
  assert.equal(await copyExportText(result, async (text) => { captured = text }), true)
  assert.equal(captured, '\uFEFFa\r\n1')
  assert.equal(await copyExportText(result, async () => { throw new Error('denied') }), false)
  assert.equal(await copyExportText(result), false)
})
