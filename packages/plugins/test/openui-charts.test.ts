import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { deferred } from '@helmx/test-kit'
import type { ElementNode } from '@openuidev/lang-core'
import type { SpecRenderContext } from '../src/openui/client/primitive-context.js'
import {
  MAX_CHART_POINTS, MAX_CHART_SERIES, applyChartLimit, linearScale, niceTicks, readChartRows,
  readChartSeries, toChartNumber, valueDomain, type ChartSeries,
} from '../src/openui/client/chart-model.js'
import { formatChartValue } from '../src/openui/client/data-format.js'
import { arcPath, areaPath, chartAriaLabel, chartSummary, heatScale, linePath, monotonePath, showSliceLabel, sparklinePath, trendText } from '../src/openui/client/chart-geometry.js'

import { setupOpenUiFixtures } from './helpers/openui-fixtures.js'

const { React, ReactDOMClient, loadBundle, mount, dom } = await setupOpenUiFixtures()
const { SpecNodeList } = await loadBundle<typeof import('../src/openui/client/spec-primitives.js')>('spec-primitives.tsx')

// Drive geometry and defensive rendering directly, including invalid or oversized data.
function chartRoot(t: TestContext) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })
  function render(typeName: string, props: ElementNode['props'], locale: SpecRenderContext['locale'] = 'en') {
    const node: ElementNode = { type: 'element', typeName, props, partial: false }
    const ctx: SpecRenderContext = { scope: {}, locale, runAction: () => assert.fail('unexpected chart action'), isPending: () => false, renderChildren: () => null }
    React.act(() => { root.render(React.createElement(SpecNodeList, { nodes: [node], ctx })) })
  }
  return { container, render }
}

const SALES = [
  { month: 'Jan', revenue: 120, cost: 80, region: 'east' },
  { month: 'Feb', revenue: 0, cost: 60, region: 'east' },
  { month: 'Mar', revenue: null, cost: 70, region: 'west' },
  { month: 'Apr', revenue: 200, cost: 90, region: 'west' },
  { month: 'May', revenue: -40, cost: 55, region: 'north' },
  { month: 'May', revenue: 150, cost: 55, region: 'south' },
]

/* ------------------------------------------------------------------ pure model */

test('chart-model: 数值诚实性（零值/负值/空值）、系列解析、上限截断与格式化', () => {
  assert.equal(toChartNumber(0), 0)
  assert.equal(toChartNumber(-5), -5)
  for (const bad of [null, undefined, '12', NaN, Infinity, -Infinity, {}, []]) assert.equal(toChartNumber(bad), null)

  assert.deepEqual(readChartRows([1, 'x', null, { a: 1 }, [1]]), [{ a: 1 }])
  const series = readChartSeries([{ field: 'revenue', label: '营收' }, { field: ' cost ', tone: 'ok' }, { label: 'noField' }, 'x', { field: 'v', tone: 'bogus' }])
  assert.deepEqual(series.map((s) => [s.field, s.label, s.tone]), [['revenue', '营收', undefined], ['cost', 'cost', 'ok'], ['v', 'v', undefined]])
  assert.equal((series as ChartSeries[]).length, 3)

  const limited = applyChartLimit(Array.from({ length: 501 }, (_, i) => ({ i })), MAX_CHART_POINTS, 'rows')
  assert.equal(limited.items.length, MAX_CHART_POINTS)
  assert.deepEqual(limited.truncated, { shown: 500, total: 501, kind: 'rows' })
  assert.equal(applyChartLimit([1, 2], 12, 'series').truncated, null)
  assert.equal(MAX_CHART_SERIES, 12)

  assert.deepEqual(valueDomain([1, 2, 3], true), { min: 0, max: 3 })
  assert.deepEqual(valueDomain([-5, -1], true), { min: -5, max: 0 })
  assert.deepEqual(valueDomain([-5, -1], false), { min: -5, max: -1 })
  assert.deepEqual(valueDomain([4, 4], true), { min: 0, max: 4 }, 'includeZero keeps the baseline')
  assert.deepEqual(valueDomain([4, 4], false), { min: 2, max: 6 }, 'single distinct value gets padded so a scale never divides by zero')
  assert.deepEqual(valueDomain([0, 0], false), { min: -0.5, max: 0.5 })
  assert.equal(valueDomain([null, null], true), null)
  const scale = linearScale({ min: 0, max: 10 }, 100, 0)
  assert.equal(scale(0), 100)
  assert.equal(scale(10), 0)
  assert.equal(scale(50), 0, 'out-of-range clamps to the edge instead of exploding the viewBox')
  assert.equal(linearScale({ min: 0, max: 10 }, 100, 0, false)(50), -400)

  const ticks = niceTicks({ min: 0, max: 100 }, 4)
  assert.deepEqual(ticks, [0, 25, 50, 75, 100])
  assert.deepEqual(niceTicks({ min: -5, max: 5 }, 4), [-5, -2.5, 0, 2.5, 5])
  assert.deepEqual(niceTicks({ min: 0, max: 3 }, 4), [0, 1, 2, 3])

  // Contract highlights the charts rely on: number defaults to 2 decimals with grouping, percent input is a fraction,
  // currency follows locale, invalid/negative bytes yield the placeholder. Charts expose only the shared `format` enum.
  assert.equal(formatChartValue(1536, 'bytes'), '1.5 KiB')
  assert.equal(formatChartValue(0.42, 'percent', { locale: 'zh-CN' }), '42.0%')
  assert.equal(formatChartValue(1234.5, 'currency', { locale: 'zh-CN' }), '¥1,234.50')
  assert.equal(formatChartValue(12, 'number'), '12.00')
  assert.equal(formatChartValue(1234, 'compact'), '1.2K')
  assert.equal(formatChartValue(-2048, 'bytes'), '—')
})

test('chart-geometry: 折线断点/单调插值不越界/面积/圆弧/热力色阶/摘要与趋势文案', () => {
  const pts = [{ x: 0, y: 10 }, { x: 10, y: 5 }, { x: 20, y: 0 }]
  assert.equal(linePath(pts, new Set()), 'M0 10L10 5L20 0')
  assert.equal(linePath(pts, new Set([1])), 'M0 10 M10 5L20 0', 'a break restarts the path so empty values leave a gap instead of a line')
  const mono = monotonePath([...pts, { x: 30, y: 20 }, { x: 40, y: 2 }], new Set())
  assert.match(mono, /^M0 10C/)
  assert.equal(monotonePath(pts.slice(0, 2), new Set()), 'M0 10L10 5', 'two points cannot curve')
  const area = areaPath(linePath(pts, new Set()), 30, pts, new Set())
  assert.match(area, /^M0 10C.*L20 30L0 30Z$/, 'area top contour uses smooth monotone curve matching the line')

  const arc = arcPath(50, 50, 40, 25, 0, Math.PI)
  assert.match(arc.d, /^M50 10A40 40 0 0 1 50 90L50 75A25 25 0 0 0 50 25Z$/)
  assert.equal(arc.largeArc, false)
  const full = arcPath(50, 50, 40, 25, 0, Math.PI * 2)
  assert.equal(full.d, 'M50 10A40 40 0 1 1 50 90A40 40 0 1 1 50 10Z M50 25A25 25 0 1 0 50 75A25 25 0 1 0 50 25Z', '100% full ring draws concentric two-arc circles centered at (cx,cy) with zero seam crack')
  assert.equal(showSliceLabel(0.05), false)
  assert.equal(showSliceLabel(0.1), true)

  const seq = heatScale({ min: 0, max: 10 }, 'sequential')
  assert.match(seq.color(0), /var\(--accent\) 0%/)
  assert.match(seq.color(1), /var\(--accent\) 85%/)
  const div = heatScale({ min: -10, max: 10 }, 'diverging')
  assert.match(div.color(0), /var\(--err\) 85%/)
  assert.match(div.color(1), /var\(--accent\) 85%/)
  assert.match(div.color(0.5), /var\(--accent\) 0%/)

  assert.equal(chartAriaLabel('line', '营收', '3 items', 'en'), '营收: Line chart, 3 items')
  assert.equal(chartAriaLabel('donut', undefined, '无有效数据', 'zh-CN'), '环形图，无有效数据')
  assert.equal(chartAriaLabel('line', '营收', '3 items', 'zh-CN'), '营收：折线图，3 items')
  assert.equal(chartSummary([1, 2, null], 'number', 'en'), '3 items, max 2.00, min 1.00, 1 empty', 'shared number default = 2 decimals')
  assert.equal(chartSummary([null], 'number', 'zh-CN'), '无有效数据')
  assert.equal(sparklinePath([1, null, 3], 100, 30), 'M2 28L98 2', 'x follows the original index so gaps stay visible')
  assert.equal(sparklinePath([1, 2, 3, 4], 100, 30), 'M2 28L34 19.33L66 10.67L98 2')
  assert.equal(sparklinePath([1, 2], 100, 30, 2, 5), 'M2 28L98 21.5', 'passing compare scales the line into the same Y domain as the baseline and end dot')
  assert.equal(sparklinePath([null], 100, 30), '')

  const up = trendText(130, 100, undefined)
  assert.deepEqual([up.direction, up.text], ['up', '+30.0%'])
  const down = trendText(80, 100, 0)
  assert.deepEqual([down.direction, down.text], ['down', '-20%'])
  const fromZero = trendText(5, 0, undefined)
  assert.deepEqual([fromZero.direction, fromZero.pct, fromZero.text], ['up', null, '+5'])
  const flat = trendText(5, 5, undefined)
  assert.equal(flat.direction, 'flat')
})

/* ------------------------------------------------------------------ rendering */

test('LineChart: 零值/负值/空值真实绘制、重复 x 标签保留、SR 数据表、断线与空状态', (t) => {
  const { container, render } = chartRoot(t)
  render('LineChart', { data: SALES, x: 'month', series: [{ field: 'revenue', label: '营收' }, { field: 'cost', label: '成本' }], config: { title: 'Revenue', height: 160, showDots: true } })

  const section = container.querySelector('section.openui-chart.openui-chart--line')!
  assert.ok(section !== null)
  assert.match(section.getAttribute('aria-label') ?? '', /Revenue: Line chart/)
  assert.equal(container.querySelectorAll('svg path[stroke]:not([fill="none"])').length, 0, 'lines are stroke-only paths')
  const linePaths = [...container.querySelectorAll('svg path[fill="none"]')]
  assert.equal(linePaths.length, 2)
  assert.match(linePaths[0]!.getAttribute('d')!, /^M/, 'revenue line exists')
  assert.equal((linePaths[0]!.getAttribute('d')!.match(/[CL]/g) ?? []).length, 3, 'Jan→Feb (zero) and Apr→May→May segments are drawn; only null breaks')
  assert.equal(linePaths[0]!.getAttribute('d')!.includes('NaN'), false)
  assert.equal((linePaths[0]!.getAttribute('d')!.match(/M/g) ?? []).length, 2, 'null value (Mar) breaks the path into two segments')
  assert.equal(container.querySelectorAll('svg circle').length, 11, '5 present revenue points (incl. zero and negative) + 6 cost points drawn as dots')
  const texts = [...container.querySelectorAll('svg text')].map((n) => n.textContent ?? '')
  assert.equal(texts.filter((s) => s === 'May').length, 2, 'duplicate x labels are kept, not deduplicated')
  for (const s of texts) assert.equal(/NaN|undefined/.test(s), false)

  const table = container.querySelector('table.openui-chart-data-table')!
  assert.ok(table !== null && table.classList.contains('sr-only'))
  assert.deepEqual([...table.querySelectorAll('thead th')].map((n) => n.textContent), ['month', '营收', '成本'])
  const rows = [...table.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((n) => n.textContent))
  assert.deepEqual(rows[1], ['Feb', '0.00', '60.00'])
  assert.deepEqual(rows[2], ['Mar', '—', '70.00'])
  assert.deepEqual(rows[4], ['May', '-40.00', '55.00'])
  assert.equal(container.querySelectorAll('.openui-chart-diagnostic span').length, 1)
  assert.match(container.textContent ?? '', /1 empty value\(s\) not drawn/)

  const legendBtns = [...container.querySelectorAll('.openui-chart-legend button')]
  assert.equal(legendBtns.length, 2, 'legend buttons toggle series visibility independent of onSelect')
  assert.ok(legendBtns.every((b) => b.classList.contains('openui-chart-legend-btn') && !b.classList.contains('helmx-toggle-chip--selected')), 'legend uses quiet neutral buttons instead of blue selected filter chips')
  assert.equal(linePaths[0]!.getAttribute('stroke'), 'var(--chart-1)', 'unspecified series tone uses categorical chart palette')
  assert.equal(linePaths[1]!.getAttribute('stroke'), 'var(--chart-2)')
  assert.ok(container.querySelector('svg line.openui-chart-axis-line') !== null, 'mixed positive/negative line chart draws zero baseline')
})

test('LineChart 单点可见且点击区域不越界', async (t) => {
  const { container } = await mount(t, `root = Card([LineChart([{month:"Jan",revenue:42}], "month", [{field:"revenue",tone:"err"}], {showDots:false,onSelect:@Set($month,@Event("category"))})])
$month = ""`)
  assert.equal(container.querySelectorAll('.openui-chart svg circle').length, 1, 'single-point line always draws a dot even when showDots is false')
  assert.equal(container.querySelector('.openui-chart svg circle')!.getAttribute('fill'), 'var(--err)', 'explicit semantic tone is respected')
  const singleHit = container.querySelector('button.openui-chart-hit') as HTMLButtonElement
  assert.ok(Number.parseFloat(singleHit.style.left) + Number.parseFloat(singleHit.style.width) <= 100.01, 'hit button never overflows past 100% width')
})

test('LineChart: 图例切换显隐（至少保留一系列）、非法声明显式降级、超限截断提示', (t) => {
  const { container, render } = chartRoot(t)
  render('LineChart', { data: SALES, x: 'month', series: [{ field: 'revenue' }, { field: 'cost' }] })
  const chips = [...container.querySelectorAll('.openui-chart-legend button')] as HTMLButtonElement[]
  assert.equal(chips.length, 2)
  assert.equal(chips[0]!.getAttribute('aria-pressed'), 'true')
  React.act(() => chips[1]!.click())
  const afterHide = [...container.querySelectorAll('.openui-chart-legend button')] as HTMLButtonElement[]
  assert.equal(afterHide[1]!.getAttribute('aria-pressed'), 'false')
  assert.equal(container.querySelectorAll('svg path[fill="none"]').length, 1)
  assert.equal(afterHide[1]!.textContent, 'cost', 'the hidden series chip keeps its label')
  React.act(() => afterHide[0]!.click())
  assert.equal([...container.querySelectorAll('.openui-chart-legend button')][0]!.getAttribute('aria-pressed'), 'true', 'the last visible series cannot be hidden')
  assert.equal(container.querySelectorAll('svg path[fill="none"]').length, 1)

  render('LineChart', { data: 'not-array', x: 'a', series: [{ label: 'noField' }] })
  assert.match(container.textContent ?? '', /Chart data must be an array of objects/)
  assert.match(container.textContent ?? '', /Chart requires at least one series with a field/)
  assert.ok(container.querySelector('svg') === null)
  assert.ok(container.querySelector('[tabindex="0"]') === null, 'a chart without onSelect never enters the tab order')

  const wide = Array.from({ length: 501 }, (_, i) => ({ d: `d${i}`, v: i }))
  render('LineChart', { data: wide, x: 'd', series: [{ field: 'v' }] })
  assert.match(container.textContent ?? '', /Showing the first 500 of 501 rows \(limit 500\)/)
  assert.equal(container.querySelectorAll('.openui-chart-data-table tbody tr').length, 500)
})

test('LineChart 点击与键盘选择派发 @Event，窄屏标签抽稀', async (t) => {
  const data = Array.from({ length: 20 }, (_, i) => ({ day: `D${i + 1}`, v: i }))
  const { container, calls } = await mount(t, `root = Card([trend])
$source = "history"
trend = LineChart(${JSON.stringify(data)}, "day", [{field:"v",label:"V"}], {showDots:false,onSelect:@Call("test:charts.pick",{day:@Event("category"),value:@Event("value"),series:@Event("series"),item:@Event("item"),index:@Event("index"),source:$source})})`)

  const plot = container.querySelector('.openui-chart-plot')!
  assert.equal(plot.getAttribute('tabindex'), '0')
  assert.equal(plot.getAttribute('role'), 'group')
  const hits = [...container.querySelectorAll('button.openui-chart-hit')] as HTMLButtonElement[]
  assert.equal(hits.length, 20)
  assert.equal(hits.filter((h) => h.tabIndex === 0).length, 1, 'roving tab index: exactly one hit stop')
  for (const h of hits) {
    assert.ok(Number.parseFloat(h.style.left) >= 0 && Number.parseFloat(h.style.left) + Number.parseFloat(h.style.width) <= 100.01, 'all line hit buttons stay inside 0..100%')
  }
  const xTexts = [...container.querySelectorAll('svg text')].map((n) => n.textContent ?? '').filter((s) => s.startsWith('D'))
  assert.ok(xTexts.length <= 9, `labels thinned to <= 9 (got ${xTexts.length})`)
  assert.equal(xTexts.at(-1), 'D20', 'the last label is always kept')

  React.act(() => hits[3]!.focus())
  const focusTip = container.querySelector('.openui-chart-tip') as HTMLElement | null
  assert.ok(focusTip !== null, 'keyboard focus reveals hover tooltip')
  assert.match(focusTip!.style.left, /%/, 'tooltip left uses percentage coordinates instead of raw viewBox px')
  assert.ok(container.querySelector('svg circle.openui-chart-active-dot') !== null, 'hover/focus draws active dot even when showDots is false')
  await dom.actClick(hits[3])
  assert.deepEqual(calls, [{ pluginId: 'test:charts', actionId: 'pick', conversationId: 19,
    input: { day: 'D4', value: 3, series: 'v', item: { day: 'D4', v: 3 }, index: 3, source: 'history' } }])

  const key = (k: string) => dom.actKey(plot, k)
  const activeIndex = () => (document.activeElement as HTMLElement | null)?.dataset['openuiIndex']
  await key('ArrowRight')
  assert.equal(activeIndex(), '4')
  await key('End')
  assert.equal(activeIndex(), '19')
  await key('ArrowLeft')
  assert.equal(activeIndex(), '18')
  await key('Home')
  assert.equal(activeIndex(), '0')
  await key('ArrowDown')
  assert.equal(activeIndex(), '1')
  await key('Enter')
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1]!.input, { day: 'D2', value: 1, series: 'v', item: { day: 'D2', v: 1 }, index: 1, source: 'history' })
  await key(' ')
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2], calls[1])
})

test('BarChart 按类别命中，多系列只传完整行，单个可见系列返回字段名及实际数值', async (t) => {
  const data = [{ day: 'Mon', a: 1, b: 0 }, { day: 'Tue', a: 2, b: -5 }, { day: 'Wed', a: 3, b: null }]
  const { container, calls } = await mount(t, `root = Card([bars])
bars = BarChart(${JSON.stringify(data)}, "day", [{field:"a"},{field:"b",label:"B"}], {onSelect:@Call("test:charts.pick",{category:@Event("category"),series:@Event("series"),value:@Event("value"),item:@Event("item"),index:@Event("index")})})`)
  const hits = container.querySelectorAll('button.openui-chart-hit')
  await dom.actClick(hits[0])
  assert.deepEqual(calls[0]?.input, { category: 'Mon', series: null, value: null, item: data[0], index: 0 })
  await dom.actClick(container.querySelector('.openui-chart-legend button'))
  for (const hit of hits) await dom.actClick(hit)
  assert.deepEqual(calls.slice(1).map(call => call.input), data.map((item, index) => ({
    category: item.day, series: 'b', value: item.b, item, index,
  })))
})

test('图表按数据点独立防重，在途期间仍能选择其他数据点', async (t) => {
  const pending = deferred<void>()
  const { container, calls } = await mount(t, `root = Card([trend])
trend = LineChart([{day:"Mon",v:1},{day:"Tue",v:2}], "day", [{field:"v"}], {onSelect:@Call("test:charts.pick",{day:@Event("category")})})`, {
    invoke: () => pending.promise,
  })
  const hits = container.querySelectorAll('button.openui-chart-hit')
  await dom.actClick(hits[0])
  assert.equal(hits[0]!.getAttribute('data-pending'), 'true')
  assert.ok(!hits[1]!.hasAttribute('data-pending'))
  await dom.actClick(hits[0])
  await dom.actClick(hits[1])
  assert.deepEqual(calls.map(call => call.input), [{ day: 'Mon' }, { day: 'Tue' }])
  await dom.actRender(() => pending.resolve())
  assert.ok(container.querySelector('.openui-chart-hit[data-pending]') === null)
})

test('BarChart: 分组/堆叠/横向自动切换、负值向下、yMax 覆盖、空值提示与 SR 表', (t) => {
  const { container, render } = chartRoot(t)
  render('BarChart', { data: SALES, x: 'month', series: [{ field: 'revenue' }, { field: 'cost' }], config: { yMax: 300 } })
  const rects = [...container.querySelectorAll('svg rect')]
  assert.equal(rects.length, 11, '5 present revenue (incl. zero and negative) + 6 cost')
  const yTexts = [...container.querySelectorAll('svg text')].map((n) => n.textContent ?? '')
  assert.ok(yTexts.includes('300'), 'explicit yMax is honoured on the axis (without redundant .00 when format is omitted)')
  assert.match(container.textContent ?? '', /1 empty value\(s\)/)
  const axisLine = container.querySelector('svg line.openui-chart-axis-line')!
  const zeroY = Number(axisLine.getAttribute('y1'))
  const negative = rects.filter((r) => r.getAttribute('fill') === 'var(--chart-1)').find((r) => Number(r.getAttribute('y')) >= zeroY - 0.01 && Number(r.getAttribute('height')) > 1)
  assert.ok(negative !== undefined, 'negative bar is drawn below the zero baseline')
  assert.equal(rects.filter((r) => r.getAttribute('fill') === 'var(--chart-1)' && Number(r.getAttribute('height')) <= 1).length, 1, 'the zero value (Feb) renders as a hairline on the baseline')
  assert.equal(container.querySelectorAll('.openui-chart-data-table tbody tr').length, 6)

  render('BarChart', { data: SALES, x: 'month', series: [{ field: 'revenue' }], config: { stacked: true } })
  const stackedRects = [...container.querySelectorAll('svg rect')]
  assert.equal(stackedRects.length, 5)
  const widths = new Set(stackedRects.map((r) => r.getAttribute('width')))
  assert.equal(widths.size, 1, 'stacked bars share the full group width')

  const many = Array.from({ length: 14 }, (_, i) => ({ name: `n${i}`, v: i + 1 }))
  render('BarChart', { data: many, x: 'name', series: [{ field: 'v' }] })
  const hLine = container.querySelector('svg line.openui-chart-axis-line')!
  assert.equal(hLine.getAttribute('x1'), hLine.getAttribute('x2'), 'auto layout switches to horizontal (a vertical zero line) for > 12 rows')
  const labelsX = [...container.querySelectorAll('svg text')].map((n) => n.getAttribute('x')!).map(Number)
  assert.ok(labelsX.every((x) => x <= 116 || x === 636), `horizontal bars put labels at the left and totals at the right: ${labelsX.join(',')}`)

  render('BarChart', { data: [], x: 'month', series: [{ field: 'revenue' }] })
  assert.match(container.textContent ?? '', /No data/)
})

test('DonutChart: 占比标签仅在足够宽的扇区显示、负值/空值显式计数、单段退化、中心文本绑定与图例值', async (t) => {
  const { container, calls, render } = await mount(t, `root = Card([donut])
$total = 97
parts = [{name:"a",n:60},{name:"b",n:30},{name:"c",n:5},{name:"d",n:5},{name:"neg",n:-3},{name:"empty",n:null}]
donut = DonutChart(parts, "name", "n", {innerLabel:"总计",innerValue:$total,format:"number",onSelect:@Call("test:charts.pick",{name:@Event("category"),n:@Event("value"),series:@Event("series"),row:@Event("item")})})`)
  const donutSvg = container.querySelector('svg.openui-chart-donut-svg')!
  assert.equal(donutSvg.getAttribute('width'), '140')
  assert.equal(donutSvg.getAttribute('height'), '140')
  const paths = [...container.querySelectorAll('path.openui-chart-slice')] as SVGPathElement[]
  assert.equal(paths.length, 4)
  assert.equal(paths[0]!.getAttribute('fill'), 'var(--chart-1)', 'donut slices use categorical chart palette')
  assert.equal(paths.every((p) => !p.getAttribute('d')!.includes('NaN')), true)
  assert.equal(paths[0]!.getAttribute('role'), 'button')
  assert.equal(container.querySelectorAll('text.openui-chart-slice-label').length, 2, 'only slices >= 6% get an inline % label')
  assert.match(container.textContent ?? '', /1 negative value\(s\)/)
  assert.match(container.textContent ?? '', /1 empty value\(s\)/)
  assert.equal(container.querySelector('.openui-chart-donut-value')!.textContent, '97.00', 'innerValue is evaluated against $total')
  assert.equal(container.querySelector('.openui-chart-donut-label')!.textContent, '总计')
  const legendValues = [...container.querySelectorAll('.openui-chart-legend-value')].map((n) => n.textContent)
  assert.deepEqual(legendValues, ['60.00 (60.0%)', '30.00 (30.0%)', '5.00 (5.0%)', '5.00 (5.0%)'], 'legend chips show formatted value + share')
  const tableRows = [...container.querySelectorAll('.openui-chart-data-table tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((n) => n.textContent))
  assert.deepEqual(tableRows[0], ['a', '60.00', '60.0%'])

  await dom.actClick(paths[1])
  assert.deepEqual(calls.map(call => call.input), [{ name: 'b', n: 30, series: 'n', row: { name: 'b', n: 30 } }])

  // Hiding slices re-normalizes visible slices to a complete ring (when 1 remains, single-ring seam-free path)
  const donutLegendBtns = [...container.querySelectorAll('.openui-chart-legend button')] as HTMLButtonElement[]
  React.act(() => donutLegendBtns[1]!.click())
  React.act(() => donutLegendBtns[2]!.click())
  React.act(() => donutLegendBtns[3]!.click())
  const onlyRemaining = container.querySelector('path.openui-chart-slice')!
  assert.ok(onlyRemaining.classList.contains('openui-chart-slice--single'), 'hiding all other slices re-normalizes remaining slice to a full seam-free ring')

  await render('root = Card([DonutChart([{name:"only",n:100}], "name", "n")])')
  assert.equal(container.querySelectorAll('text.openui-chart-slice-label').length, 0, 'a dominant slice shows no inline label')
  assert.ok(container.querySelector('path.openui-chart-slice')!.classList.contains('openui-chart-slice--single'))

  await render('root = Card([DonutChart([{name:"x",n:null}], "name", "n")])')
  assert.equal(container.querySelectorAll('path.openui-chart-slice').length, 0)
  assert.ok(container.querySelector('svg.openui-chart-donut-svg circle') !== null, 'empty donut still draws a muted ring')
})

test('Sparkline: number 数组与对象数组、空值跳过、compare 基线、焦点可达与 SR 表', (t) => {
  const { container, render } = chartRoot(t)
  render('Sparkline', { data: [{ v: 1 }, { v: null }, { v: 3 }, { v: 2 }], value: 'v', config: { compare: 2, tone: 'ok', width: 120, height: 30 } })
  const svg = container.querySelector('svg.openui-chart-sparkline-svg') ?? container.querySelector('svg')!
  assert.ok(svg !== null)
  assert.equal(svg.getAttribute('tabindex'), '0', 'sparkline is focusable so the tooltip summary reaches keyboard users')
  assert.equal(svg.getAttribute('width'), '120')
  assert.equal(svg.querySelector('path')!.getAttribute('d'), 'M2 28L79.33 2L118 15')
  assert.equal(svg.querySelectorAll('line.openui-chart-baseline').length, 1, 'compare draws a dashed baseline')
  assert.equal(svg.querySelectorAll('circle').length, 1, 'the last present point is emphasised')
  assert.deepEqual([...container.querySelectorAll('.openui-chart-data-table tbody tr')].map((tr) => tr.querySelectorAll('td')[1]!.textContent), ['1.00', '—', '3.00', '2.00'])

  render('Sparkline', { data: [{ v: 5 }, { v: 7 }], value: 'v' })
  assert.equal(container.querySelector('svg path')!.getAttribute('d'), 'M2 26L98 2', 'default 100x28 sparkline, two points span the full width')

  render('Sparkline', { data: [1, 2], config: { compare: 5, width: 100, height: 30 } })
  const endCircleY = Number(container.querySelector('svg circle')!.getAttribute('cy'))
  const endPathY = Number(container.querySelector('svg path')!.getAttribute('d')!.split(' ').at(-1))
  assert.equal(endCircleY, endPathY, 'end dot stays locked onto the sparkline endpoint even when compare lies outside data range')

  render('Sparkline', { data: [{ v: null }], value: 'v' }, 'zh-CN')
  assert.ok(container.querySelector("svg") === null)
  assert.match(container.textContent ?? '', /暂无数据/)
})

test('Progress: 0..1 与 value/max 比例、多段、越界钳制与 aria-valuetext、负值诊断、striped', (t) => {
  const { container, render } = chartRoot(t)
  render('Progress', { value: 0.42, config: { label: '发布进度' } }, 'zh-CN')
  const bar = container.querySelector('[role="progressbar"]')!
  assert.equal(bar.getAttribute('aria-valuenow'), '0.42')
  assert.equal(bar.getAttribute('aria-valuemax'), '1')
  assert.match(bar.getAttribute('aria-valuetext')!, /42\.0%/)
  assert.equal(bar.querySelectorAll('.openui-chart-progress-fill').length, 1)
  assert.equal(container.querySelector('.openui-chart-progress-value')!.textContent, '42.0%')

  render('Progress', { value: 0.5, config: { showValue: false } })
  assert.ok(container.querySelector('.openui-chart-progress-meta') === null, 'omits empty progress header row when neither label nor value is shown')

  render('Progress', { value: 7, max: 4, config: { segments: [{ value: 3, tone: 'ok', label: 'done' }, { value: 4, tone: 'warn', label: 'running' }], striped: true } })
  const multi = container.querySelector('[role="progressbar"]')!
  assert.equal(multi.querySelectorAll('.openui-chart-progress-fill').length, 2)
  assert.ok(multi.querySelector('.openui-chart-progress-fill--striped') !== null)
  assert.equal(multi.getAttribute('aria-valuenow'), '4', 'overflow is clamped to max')
  assert.match(multi.getAttribute('aria-valuetext')!, /4 \/ 4.*clamped/)
  assert.deepEqual([...container.querySelectorAll('.openui-chart-legend-value')].map((n) => n.textContent), ['3', '4'])

  render('Progress', { value: 12, max: 4, config: { segments: [{ value: 9 }, { value: 3 }] } })
  assert.deepEqual([...container.querySelectorAll<HTMLElement>('.openui-chart-progress-fill')].map(node => node.style.width), ['75%', '25%'])
  assert.match(container.querySelector('.openui-chart-data-table')!.textContent!, /75.0%.*25.0%/)

  render('Progress', { value: -1 })
  assert.match(container.textContent ?? '', /1 negative value\(s\)/)
  assert.equal(container.querySelector('[role="progressbar"]')!.getAttribute('aria-valuenow'), '0')
})

test('Heatmap: 网格与色阶、重复单元合并提示、sequential 负值跳过 / diverging 合法、上限截断、键盘选择', async (t) => {
  const data = [
    { day: 'Mon', hour: '08', load: 2 }, { day: 'Mon', hour: '09', load: 4 }, { day: 'Tue', hour: '08', load: 1 },
    { day: 'Mon', hour: '08', load: 9 }, { day: 'Tue', hour: '09', load: -1 }, { day: 'Tue', hour: '10', load: null },
  ]
  const { container, calls, render } = await mount(t, `root = Card([grid])
grid = Heatmap(${JSON.stringify(data)}, "day", "hour", "load", {colorScale:"sequential",cellSize:20,onSelect:@Call("test:charts.pick",{day:@Event("category"),hour:@Event("series"),load:@Event("value"),item:@Event("item")})})`)
  const heatSvg = container.querySelector('svg.openui-chart-heatmap-svg')!
  assert.ok(heatSvg !== null)
  const heatW = Number(heatSvg.getAttribute('width'))
  const heatH = Number(heatSvg.getAttribute('height'))
  assert.ok(heatW > 0 && heatH > 0, 'heatmap svg declares explicit intrinsic width/height so cellSize is never stretched to container width')
  assert.equal(heatSvg.getAttribute('viewBox'), `0 0 ${heatW} ${heatH}`, 'heatmap width/height match viewBox 1:1')
  assert.ok(heatW < 120, `short y labels use compact dynamic yAxisW instead of hardcoded 96px (got width=${heatW})`)
  const cells = [...container.querySelectorAll('rect.openui-chart-cell')] as SVGRectElement[]
  assert.equal(cells.length, 3, 'duplicate (Mon,08) collapses to the last value, negative and empty are skipped')
  assert.match(cells[0]!.getAttribute('fill')!, /var\(--accent\)/)
  assert.equal(cells[0]!.getAttribute('aria-label'), 'Mon / 08: 9.00. Press Enter to select')
  // Focusing/hovering a cell highlights only that cell without dimming sibling cells
  React.act(() => { cells[0]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
  assert.ok(cells[0]!.classList.contains('openui-chart-cell--active'))
  assert.equal(cells[1]!.getAttribute('opacity'), null, 'hover/focus never dims sibling heatmap cells')
  assert.ok(container.querySelector('.openui-chart-tip') !== null, 'heatmap shows inline tooltip on hover/focus')
  assert.match(container.textContent ?? '', /1 duplicate cell\(s\)/)
  assert.match(container.textContent ?? '', /1 negative value\(s\)/)
  assert.match(container.textContent ?? '', /1 empty value\(s\)/)
  assert.equal(container.querySelectorAll('.openui-chart-data-table tbody tr').length, 3)
  assert.ok(container.querySelector('.openui-chart-heatmap-scroll') !== null, 'narrow screens scroll the grid horizontally')
  assert.equal(cells.filter((c) => c.tabIndex === 0).length, 3)

  assert.deepEqual(cells.map((c) => c.getAttribute('aria-label')!.split('. Press')[0]), ['Mon / 08: 9.00', 'Tue / 08: 1.00', 'Mon / 09: 4.00'], 'row-major order: y then x')
  await dom.actKey(cells[2], 'Enter')
  assert.deepEqual(calls.map(call => call.input), [{ day: 'Mon', hour: '09', load: 4, item: { x: 'Mon', y: '09', value: 4 } }])

  await render(`root = Card([Heatmap(${JSON.stringify(data)}, "day", "hour", "load", {colorScale:"diverging"})])`)
  const divCells = [...container.querySelectorAll('rect.openui-chart-cell')]
  assert.equal(divCells.length, 4, 'diverging scale keeps negative cells')
  assert.match([...divCells].find((c) => c.getAttribute('aria-label')!.startsWith('Tue / 09'))!.getAttribute('fill')!, /var\(--err\)/)
  assert.match(container.textContent ?? '', /1 duplicate cell\(s\)/)
  assert.equal(/negative/.test(container.textContent ?? ''), false)

})

test('Heatmap 网格上限截断与空数据提示', (t) => {
  const { container, render } = chartRoot(t)
  const big = Array.from({ length: 45 * 30 }, (_, i) => ({ x: `x${i % 45}`, y: `y${Math.floor(i / 45)}`, v: i }))
  render('Heatmap', { data: big, x: 'x', y: 'y', value: 'v' })
  assert.match(container.textContent ?? '', /Showing the first 40 of 45 cells \(limit 40\)/)
  assert.match(container.textContent ?? '', /Showing the first 24 of 30 cells \(limit 24\)/)
  assert.equal(container.querySelectorAll('rect.openui-chart-cell').length, 40 * 24)

  render('Heatmap', { data: [], x: 'x', y: 'y', value: 'v' })
  assert.match(container.textContent ?? '', /No data/)
})

test('Trend: 涨跌与 invert 语义、auto/显式 tone、基线为零显示绝对差、flat 显示 neutral、双语', (t) => {
  const { container, render } = chartRoot(t)
  render('Trend', { value: 130, baseline: 100, config: { label: '周营收' } })
  const badge = container.querySelector('.badge')!
  assert.ok(badge.classList.contains('badge-ok'), 'an increase is good by default')
  assert.equal(badge.textContent, '+30.0%')
  assert.equal(container.querySelector('.openui-chart-trend-value')!.textContent, '130.00')
  assert.match(container.textContent ?? '', /vs baseline 100.00/)

  render('Trend', { value: 130, baseline: 100, config: { invert: true, label: '错误率' } }, 'zh-CN')
  assert.ok(container.querySelector('.badge')!.classList.contains('badge-err'), 'invert flips good/bad')
  assert.match(container.textContent ?? '', /相对基线 100/)

  render('Trend', { value: 3, baseline: 0, config: { tone: 'warn' } })
  assert.equal(container.querySelector('.badge')!.textContent, '+3', 'zero baseline shows the absolute delta instead of a bogus percentage')
  assert.ok(container.querySelector('.badge')!.classList.contains('badge-warn'))

  render('Trend', { value: 3, baseline: 3, config: { showDelta: false } })
  assert.ok(container.querySelector('.badge') === null)
  assert.match(container.textContent ?? '', /flat/)

  render('Trend', {})
  assert.match(container.textContent ?? '', /Chart field "value" is required/)
  assert.equal(container.querySelector('.openui-chart-trend-value')!.textContent, '0.00', 'a placeholder value is still drawn so layout does not collapse, but the diagnosis makes it explicit')
  render('Trend', { value: 3 })
  assert.match(container.textContent ?? '', /Chart field "baseline" is required/)
  render('Trend', { value: 3, baseline: 2, config: { tone: 'muted' } })
  assert.match(container.textContent ?? '', /tone must be one of auto\|accent\|ok\|warn\|err/, 'CHART_TONE closed set matches spec-contract (no muted)')
  assert.ok(container.querySelector('.badge.badge-accent') !== null, 'unknown tone falls back to accent while the diagnostic names the closed set')
})

test('只读图表保留图例，禁用点击和键盘选择', async (t) => {
  const { container, calls, render } = await mount(t, `root = Card([LineChart(${JSON.stringify(SALES)}, "month", [{field:"revenue"},{field:"cost"}], {onSelect:@Call("test:charts.pick",{month:@Event("category")})})])`, { readOnlyPreview: true })
  assert.ok(container.querySelector(".openui-chart-hit[tabindex=\"0\"]") === null)
  assert.ok(container.querySelector('.openui-chart-hit') === null, 'read-only charts expose no selection buttons at all')
  const plot = container.querySelector('.openui-chart-plot')!
  assert.equal(plot.getAttribute('tabindex'), '-1')
  assert.equal(plot.getAttribute('role'), null)
  React.act(() => plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  assert.equal(calls.length, 0)
  const chips = [...container.querySelectorAll('.openui-chart-legend li')] as HTMLLIElement[]
  assert.equal(chips.length, 2, 'legend stays visible as plain list items (no buttons) in read-only')
  assert.ok(container.querySelector('.openui-chart-legend button') === null, 'no toggle buttons in read-only')
  assert.equal(container.querySelectorAll('.openui-chart svg path[fill="none"]').length, 2)

  await render('root = Card([DonutChart([{n:"a",v:1},{n:"b",v:2}], "n", "v", {onSelect:@Call("test:charts.pick",{n:@Event("category")})})])')
  assert.ok(container.querySelector("path[role=\"button\"]") === null)
  React.act(() => container.querySelector('path.openui-chart-slice')!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  assert.equal(calls.length, 0)
})

test('BarChart 与 Sparkline 共享数据，点击柱形用 @Set 更新同卡 KeyValue', async (t) => {
  const { container, calls } = await mount(t, `root = Card([bars, KeyValue([{label:"month",value:$month}]), Sparkline(sales,"revenue")])
$month = "all"
sales = [{month:"Jan",revenue:120},{month:"Feb",revenue:0},{month:"Mar",revenue:null}]
bars = BarChart(sales, "month", [{field:"revenue"}], {title:"营收",onSelect:@Set($month,@Event("category"))})`)
  const bar = container.querySelector('section.openui-chart--bar')!
  assert.ok(bar)
  assert.equal(bar.querySelectorAll('svg rect').length, 2, 'Jan 120 + Feb 0 are drawn, Mar null is skipped')
  assert.match(container.textContent, /1 empty value\(s\)/)
  assert.ok(container.querySelector('section.openui-chart--sparkline svg'))
  assert.equal(container.querySelector('.kv-grid')!.textContent, 'monthall')
  const hits = bar.querySelectorAll('button.openui-chart-hit')
  assert.equal(hits.length, 3)
  await dom.actClick(hits[0])
  assert.equal(container.querySelector('.kv-grid')!.textContent, 'monthJan')
  assert.deepEqual(calls, [])
})
