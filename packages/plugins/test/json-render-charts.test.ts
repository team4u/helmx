/**
 * builtin:json-render chart primitives tests (pure model/geometry + real esbuild-compiled charts.tsx bundle):
 * numeric honesty (zero / negative / empty / over-limit / duplicate labels), selection scope dispatch, keyboard, legend toggle,
 * screen-reader tables, zh-CN / en copy, narrow-screen structures, theme-token only styling.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import './helpers/register-happy-dom.js'
import type { EvalScope } from '../src/json-render/client/evaluator.js'
import { normalizeSpec, type NormalizedSpecNode } from '../src/json-render/client/spec-normalize.js'
import { buildInitialScope } from '../src/json-render/client/card-runtime.js'
import { resolveSpecAction } from '../src/json-render/client/spec-action.js'

const resolveSpecActionForTest = (raw: unknown, scope: EvalScope) => resolveSpecAction(raw, scope)
import {
  MAX_CHART_POINTS, MAX_CHART_SERIES, applyChartLimit, linearScale, niceTicks, readChartRows,
  readChartSeries, toChartNumber, valueDomain, type ChartSeries,
} from '../src/json-render/client/chart-model.js'
import { formatChartValue } from '../src/json-render/client/data-format.js'
import { arcPath, areaPath, chartAriaLabel, chartSummary, heatScale, linePath, monotonePath, showSliceLabel, sparklinePath, trendText } from '../src/json-render/client/chart-geometry.js'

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
const cacheDir = mkdtempSync(join(tmpdir(), 'helmx-jr-charts-'))
process.on('exit', () => { try { rmSync(cacheDir, { recursive: true, force: true }) } catch { /* ignore */ } })

async function loadBundle<T>(entry: string, outName: string): Promise<T> {
  const compiled = await compilePluginClientModule('builtin:json-render', clientRoot, entry, cacheDir)
  const modPath = join(cacheDir, outName)
  writeFileSync(modPath, compiled.code, 'utf8')
  return (await import(pathToFileURL(modPath).href)) as T
}
const charts = await loadBundle<Record<string, React.ComponentType<{ node: NormalizedSpecNode; ctx: Record<string, unknown> }>>>('charts.tsx', 'charts.mjs')
const { SpecNodeList } = await loadBundle<{ SpecNodeList: React.ComponentType<{ nodes: NormalizedSpecNode[]; ctx: Record<string, unknown> }> }>('spec-primitives.tsx', 'spec-primitives.mjs')
const IMPLS = ['LineChartImpl', 'BarChartImpl', 'DonutChartImpl', 'SparklineImpl', 'ProgressImpl', 'HeatmapImpl', 'TrendImpl'] as const
for (const name of IMPLS) assert.equal(typeof charts[name], 'function', `${name} must be exported from charts.tsx`)

type Dispatched = { rawAction: unknown; scope: EvalScope; pendingKey: string }
function makeCtx(options: { scope?: EvalScope; locale?: 'en' | 'zh-CN'; onAction?: (a: unknown, s: EvalScope, k: string) => void; pendingKeys?: Set<string>; readOnly?: boolean } = {}) {
  const ctx: Record<string, unknown> = {
    scope: options.scope ?? { $data: {} },
    locale: options.locale ?? 'en',
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    runAction: options.onAction ?? (() => {}),
    isPending: (key: string) => options.pendingKeys?.has(key) === true,
    isSucceeded: () => false,
    renderChildren: () => null,
  }
  return ctx
}

function mount(t: { onTestFinished: (fn: () => void | Promise<void>) => void }) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })
  return { container, root }
}

function renderChart(root: ReturnType<typeof mount>['root'], name: (typeof IMPLS)[number], spec: Record<string, unknown>, ctx: Record<string, unknown>) {
  const normalized = normalizeSpec({ component: name.replace(/Impl$/, ''), ...spec })
  assert.equal(normalized.degraded, false, `spec for ${name} must normalize`)
  const Impl = charts[name]!
  React.act(() => { root.render(React.createElement(Impl, { node: normalized.root!, ctx })) })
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

  // Formatter itself is covered by json-render-data-* tests (data-format.ts is the single source); charts only delegate.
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
  const { container, root } = mount(t)
  renderChart(root, 'LineChartImpl', { title: 'Revenue', data: SALES, x: 'month', series: [{ field: 'revenue', label: '营收' }, { field: 'cost', label: '成本' }], height: 160, showDots: true }, makeCtx())

  const section = container.querySelector('section.jr-chart.jr-chart--line')!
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

  const table = container.querySelector('table.jr-chart-data-table')!
  assert.ok(table !== null && table.classList.contains('sr-only'))
  assert.deepEqual([...table.querySelectorAll('thead th')].map((n) => n.textContent), ['month', '营收', '成本'])
  const rows = [...table.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((n) => n.textContent))
  assert.deepEqual(rows[1], ['Feb', '0.00', '60.00'])
  assert.deepEqual(rows[2], ['Mar', '—', '70.00'])
  assert.deepEqual(rows[4], ['May', '-40.00', '55.00'])
  assert.equal(container.querySelectorAll('.jr-chart-diagnostic span').length, 1)
  assert.match(container.textContent ?? '', /1 empty value\(s\) not drawn/)

  const legendBtns = [...container.querySelectorAll('.jr-chart-legend button')]
  assert.equal(legendBtns.length, 2, 'legend buttons toggle series visibility independent of onSelect')
  assert.ok(legendBtns.every((b) => b.classList.contains('jr-chart-legend-btn') && !b.classList.contains('helmx-toggle-chip--selected')), 'legend uses quiet neutral buttons instead of blue selected filter chips')
  assert.equal(linePaths[0]!.getAttribute('stroke'), 'var(--chart-1)', 'unspecified series tone uses categorical chart palette')
  assert.equal(linePaths[1]!.getAttribute('stroke'), 'var(--chart-2)')
  assert.ok(container.querySelector('svg line.jr-chart-axis-line') !== null, 'mixed positive/negative line chart draws zero baseline')

  // Single-point line chart still renders a visible dot and keeps hit target inside 0..100%
  renderChart(root, 'LineChartImpl', { data: [{ month: 'Jan', revenue: 42 }], x: 'month', series: [{ field: 'revenue', tone: 'err' }], showDots: false, onSelect: { type: 'state:set', key: 'm', value: '{$category}' } }, makeCtx())
  assert.equal(container.querySelectorAll('svg circle').length, 1, 'single-point line always draws a dot even when showDots is false')
  assert.equal(container.querySelector('svg circle')!.getAttribute('fill'), 'var(--err)', 'explicit semantic tone is respected')
  const singleHit = container.querySelector('button.jr-chart-hit') as HTMLButtonElement
  assert.ok(Number.parseFloat(singleHit.style.left) + Number.parseFloat(singleHit.style.width) <= 100.01, 'hit button never overflows past 100% width')
})

test('LineChart: 图例切换显隐（至少保留一系列）、非法声明显式降级、超限截断提示', (t) => {
  const { container, root } = mount(t)
  renderChart(root, 'LineChartImpl', { data: SALES, x: 'month', series: [{ field: 'revenue' }, { field: 'cost' }] }, makeCtx())
  const chips = [...container.querySelectorAll('.jr-chart-legend button')] as HTMLButtonElement[]
  assert.equal(chips.length, 2)
  assert.equal(chips[0]!.getAttribute('aria-pressed'), 'true')
  React.act(() => chips[1]!.click())
  const afterHide = [...container.querySelectorAll('.jr-chart-legend button')] as HTMLButtonElement[]
  assert.equal(afterHide[1]!.getAttribute('aria-pressed'), 'false')
  assert.equal(container.querySelectorAll('svg path[fill="none"]').length, 1)
  assert.equal(afterHide[1]!.textContent, 'cost', 'the hidden series chip keeps its label')
  React.act(() => afterHide[0]!.click())
  assert.equal([...container.querySelectorAll('.jr-chart-legend button')][0]!.getAttribute('aria-pressed'), 'true', 'the last visible series cannot be hidden')
  assert.equal(container.querySelectorAll('svg path[fill="none"]').length, 1)

  // 类型不符/形状非法（非缺必填）仍交组件原位诊断（@schema #281 口径）。
  renderChart(root, 'LineChartImpl', { data: 'not-array', x: 'a', series: [{ label: 'noField' }] }, makeCtx())
  assert.match(container.textContent ?? '', /Chart data must be an array of objects/)
  assert.match(container.textContent ?? '', /Chart requires at least one series with a field/)
  assert.ok(container.querySelector('svg') === null)
  assert.ok(container.querySelector('[tabindex="0"]') === null, 'a chart without onSelect never enters the tab order')

  const wide = Array.from({ length: 501 }, (_, i) => ({ d: `d${i}`, v: i }))
  renderChart(root, 'LineChartImpl', { data: wide, x: 'd', series: [{ field: 'v' }] }, makeCtx())
  assert.match(container.textContent ?? '', /Showing the first 500 of 501 rows \(limit 500\)/)
  assert.equal(container.querySelectorAll('.jr-chart-data-table tbody tr').length, 500)
})

test('LineChart: onSelect 以 $category/$item/$index 派发，键盘左右/Home/End/Enter 可操作，窄屏标签抽稀', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatched[] = []
  const onAction = (rawAction: unknown, scope: EvalScope, pendingKey: string) => dispatched.push({ rawAction, scope, pendingKey })
  const data = Array.from({ length: 20 }, (_, i) => ({ day: `D${i + 1}`, v: i }))
  renderChart(root, 'LineChartImpl', {
    data, x: 'day', series: [{ field: 'v', label: 'V' }], showDots: false,
    onSelect: { type: 'state:set', key: 'day', value: '{$category}' },
  }, makeCtx({ scope: { $data: { k: 1 } }, onAction }))

  const plot = container.querySelector('.jr-chart-plot')!
  assert.equal(plot.getAttribute('tabindex'), '0')
  assert.equal(plot.getAttribute('role'), 'group')
  const hits = [...container.querySelectorAll('button.jr-chart-hit')] as HTMLButtonElement[]
  assert.equal(hits.length, 20)
  assert.equal(hits.filter((h) => h.tabIndex === 0).length, 1, 'roving tab index: exactly one hit stop')
  for (const h of hits) {
    assert.ok(Number.parseFloat(h.style.left) >= 0 && Number.parseFloat(h.style.left) + Number.parseFloat(h.style.width) <= 100.01, 'all line hit buttons stay inside 0..100%')
  }
  const xTexts = [...container.querySelectorAll('svg text')].map((n) => n.textContent ?? '').filter((s) => s.startsWith('D'))
  assert.ok(xTexts.length <= 9, `labels thinned to <= 9 (got ${xTexts.length})`)
  assert.equal(xTexts.at(-1), 'D20', 'the last label is always kept')

  React.act(() => hits[3]!.focus())
  const focusTip = container.querySelector('.jr-chart-tip') as HTMLElement | null
  assert.ok(focusTip !== null, 'keyboard focus reveals hover tooltip')
  assert.match(focusTip!.style.left, /%/, 'tooltip left uses percentage coordinates instead of raw viewBox px')
  assert.ok(container.querySelector('svg circle.jr-chart-active-dot') !== null, 'hover/focus draws active dot even when showDots is false')
  React.act(() => hits[3]!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0]!.scope['$category'], 'D4')
  assert.equal(dispatched[0]!.scope['$value'], null)
  assert.deepEqual(dispatched[0]!.scope['$item'], { day: 'D4', v: 3 })
  assert.equal(dispatched[0]!.scope['$index'], 3)
  assert.deepEqual(dispatched[0]!.scope['$data'], { k: 1 }, 'the card scope is preserved so actions can read $data/$state')

  const key = (k: string) => React.act(() => { plot.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })) })
  const activeIndex = () => (document.activeElement as HTMLElement | null)?.dataset['jrIndex']
  key('ArrowRight')
  assert.equal(activeIndex(), '4')
  key('End')
  assert.equal(activeIndex(), '19')
  key('ArrowLeft')
  assert.equal(activeIndex(), '18')
  key('Home')
  assert.equal(activeIndex(), '0')
  key('ArrowDown')
  assert.equal(activeIndex(), '1')
  key('Enter')
  assert.equal(dispatched.length, 2)
  assert.equal(dispatched[1]!.scope['$category'], 'D2')
  assert.equal(dispatched[1]!.pendingKey, `${dispatched[1]!.pendingKey.split('-').slice(0, -1).join('-')}-1`, 'pending key is per data item')
  key(' ')
  assert.equal(dispatched.length, 3)
  assert.equal(dispatched[2]!.scope['$category'], 'D2')
})

test('BarChart: 分组/堆叠/横向自动切换、负值向下、yMax 覆盖、空值提示与 SR 表', (t) => {
  const { container, root } = mount(t)
  renderChart(root, 'BarChartImpl', { data: SALES, x: 'month', series: [{ field: 'revenue' }, { field: 'cost' }], yMax: 300 }, makeCtx())
  const rects = [...container.querySelectorAll('svg rect')]
  assert.equal(rects.length, 11, '5 present revenue (incl. zero and negative) + 6 cost')
  const yTexts = [...container.querySelectorAll('svg text')].map((n) => n.textContent ?? '')
  assert.ok(yTexts.includes('300'), 'explicit yMax is honoured on the axis (without redundant .00 when format is omitted)')
  assert.match(container.textContent ?? '', /1 empty value\(s\)/)
  const axisLine = container.querySelector('svg line.jr-chart-axis-line')!
  const zeroY = Number(axisLine.getAttribute('y1'))
  const negative = rects.filter((r) => r.getAttribute('fill') === 'var(--chart-1)').find((r) => Number(r.getAttribute('y')) >= zeroY - 0.01 && Number(r.getAttribute('height')) > 1)
  assert.ok(negative !== undefined, 'negative bar is drawn below the zero baseline')
  assert.equal(rects.filter((r) => r.getAttribute('fill') === 'var(--chart-1)' && Number(r.getAttribute('height')) <= 1).length, 1, 'the zero value (Feb) renders as a hairline on the baseline')
  assert.equal(container.querySelectorAll('.jr-chart-data-table tbody tr').length, 6)

  renderChart(root, 'BarChartImpl', { data: SALES, x: 'month', series: [{ field: 'revenue' }], stacked: true }, makeCtx())
  const stackedRects = [...container.querySelectorAll('svg rect')]
  assert.equal(stackedRects.length, 5)
  const widths = new Set(stackedRects.map((r) => r.getAttribute('width')))
  assert.equal(widths.size, 1, 'stacked bars share the full group width')

  const many = Array.from({ length: 14 }, (_, i) => ({ name: `n${i}`, v: i + 1 }))
  renderChart(root, 'BarChartImpl', { data: many, x: 'name', series: [{ field: 'v' }] }, makeCtx())
  const hLine = container.querySelector('svg line.jr-chart-axis-line')!
  assert.equal(hLine.getAttribute('x1'), hLine.getAttribute('x2'), 'auto layout switches to horizontal (a vertical zero line) for > 12 rows')
  const labelsX = [...container.querySelectorAll('svg text')].map((n) => n.getAttribute('x')!).map(Number)
  assert.ok(labelsX.every((x) => x <= 116 || x === 636), `horizontal bars put labels at the left and totals at the right: ${labelsX.join(',')}`)

  renderChart(root, 'BarChartImpl', { data: [], x: 'month', series: [{ field: 'revenue' }] }, makeCtx())
  assert.match(container.textContent ?? '', /No data/)
})

test('DonutChart: 占比标签仅在足够宽的扇区显示、负值/空值显式计数、单段退化、中心文本绑定与图例值', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatched[] = []
  renderChart(root, 'DonutChartImpl', {
    data: [{ name: 'a', n: 60 }, { name: 'b', n: 30 }, { name: 'c', n: 5 }, { name: 'd', n: 5 }, { name: 'neg', n: -3 }, { name: 'empty', n: null }],
    label: 'name', value: 'n', innerLabel: '总计', innerValue: '{$state.total}', format: 'number',
    onSelect: { type: 'helmx:action', actionId: 'pick', input: { name: '{$category}', n: '{$value}', row: '{$item}' } },
  }, makeCtx({ scope: { $state: { total: 97 } }, onAction: (a, s, k) => dispatched.push({ rawAction: a, scope: s, pendingKey: k }) }))

  const donutSvg = container.querySelector('svg.jr-chart-donut-svg')!
  assert.equal(donutSvg.getAttribute('width'), '140')
  assert.equal(donutSvg.getAttribute('height'), '140')
  const paths = [...container.querySelectorAll('path.jr-chart-slice')] as SVGPathElement[]
  assert.equal(paths.length, 4)
  assert.equal(paths[0]!.getAttribute('fill'), 'var(--chart-1)', 'donut slices use categorical chart palette')
  assert.equal(paths.every((p) => !p.getAttribute('d')!.includes('NaN')), true)
  assert.equal(paths[0]!.getAttribute('role'), 'button')
  assert.equal(container.querySelectorAll('text.jr-chart-slice-label').length, 2, 'only slices >= 6% get an inline % label')
  assert.match(container.textContent ?? '', /1 negative value\(s\)/)
  assert.match(container.textContent ?? '', /1 empty value\(s\)/)
  assert.equal(container.querySelector('.jr-chart-donut-value')!.textContent, '97.00', 'innerValue is evaluated against $state')
  assert.equal(container.querySelector('.jr-chart-donut-label')!.textContent, '总计')
  const legendValues = [...container.querySelectorAll('.jr-chart-legend-value')].map((n) => n.textContent)
  assert.deepEqual(legendValues, ['60.00 (60.0%)', '30.00 (30.0%)', '5.00 (5.0%)', '5.00 (5.0%)'], 'legend chips show formatted value + share')
  const tableRows = [...container.querySelectorAll('.jr-chart-data-table tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((n) => n.textContent))
  assert.deepEqual(tableRows[0], ['a', '60.00', '60.0%'])

  React.act(() => paths[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0]!.scope['$category'], 'b')
  assert.equal(dispatched[0]!.scope['$value'], 30)
  assert.equal(dispatched[0]!.scope['$series'], 'n')
  assert.deepEqual(dispatched[0]!.scope['$item'], { name: 'b', n: 30 })

  // Hiding slices re-normalizes visible slices to a complete ring (when 1 remains, single-ring seam-free path)
  const donutLegendBtns = [...container.querySelectorAll('.jr-chart-legend button')] as HTMLButtonElement[]
  React.act(() => donutLegendBtns[1]!.click())
  React.act(() => donutLegendBtns[2]!.click())
  React.act(() => donutLegendBtns[3]!.click())
  const onlyRemaining = container.querySelector('path.jr-chart-slice')!
  assert.ok(onlyRemaining.classList.contains('jr-chart-slice--single'), 'hiding all other slices re-normalizes remaining slice to a full seam-free ring')

  renderChart(root, 'DonutChartImpl', { data: [{ name: 'only', n: 100 }], label: 'name', value: 'n' }, makeCtx())
  assert.equal(container.querySelectorAll('text.jr-chart-slice-label').length, 0, 'a dominant slice shows no inline label')
  assert.ok(container.querySelector('path.jr-chart-slice')!.classList.contains('jr-chart-slice--single'))

  renderChart(root, 'DonutChartImpl', { data: [{ name: 'x', n: null }], label: 'name', value: 'n' }, makeCtx())
  assert.equal(container.querySelectorAll('path.jr-chart-slice').length, 0)
  assert.ok(container.querySelector('circle') !== null, 'empty donut still draws a muted ring')
})

test('Sparkline: number 数组与对象数组、空值跳过、compare 基线、焦点可达与 SR 表', (t) => {
  const { container, root } = mount(t)
  renderChart(root, 'SparklineImpl', { data: [1, null, 3, 2], compare: 2, tone: 'ok', width: 120, height: 30 }, makeCtx())
  const svg = container.querySelector('svg.jr-chart-sparkline-svg') ?? container.querySelector('svg')!
  assert.ok(svg !== null)
  assert.equal(svg.getAttribute('tabindex'), '0', 'sparkline is focusable so the tooltip summary reaches keyboard users')
  assert.equal(svg.getAttribute('width'), '120')
  assert.equal(svg.querySelector('path')!.getAttribute('d'), 'M2 28L79.33 2L118 15')
  assert.equal(svg.querySelectorAll('line.jr-chart-baseline').length, 1, 'compare draws a dashed baseline')
  assert.equal(svg.querySelectorAll('circle').length, 1, 'the last present point is emphasised')
  assert.deepEqual([...container.querySelectorAll('.jr-chart-data-table tbody tr')].map((tr) => tr.querySelectorAll('td')[1]!.textContent), ['1.00', '—', '3.00', '2.00'])

  renderChart(root, 'SparklineImpl', { data: [{ v: 5 }, { v: 7 }], value: 'v' }, makeCtx())
  assert.equal(container.querySelector('svg path')!.getAttribute('d'), 'M2 26L98 2', 'default 100x28 sparkline, two points span the full width')

  renderChart(root, 'SparklineImpl', { data: [1, 2], compare: 5, width: 100, height: 30 }, makeCtx())
  const endCircleY = Number(container.querySelector('svg circle')!.getAttribute('cy'))
  const endPathY = Number(container.querySelector('svg path')!.getAttribute('d')!.split(' ').at(-1))
  assert.equal(endCircleY, endPathY, 'end dot stays locked onto the sparkline endpoint even when compare lies outside data range')

  renderChart(root, 'SparklineImpl', { data: [{ v: null }], value: 'v' }, makeCtx({ locale: 'zh-CN' }))
  assert.ok(container.querySelector("svg") === null)
  assert.match(container.textContent ?? '', /暂无数据/)
})

test('Progress: 0..1 与 value/max 比例、多段、越界钳制与 aria-valuetext、负值诊断、striped', (t) => {
  const { container, root } = mount(t)
  renderChart(root, 'ProgressImpl', { value: 0.42, label: '发布进度' }, makeCtx({ locale: 'zh-CN' }))
  const bar = container.querySelector('[role="progressbar"]')!
  assert.equal(bar.getAttribute('aria-valuenow'), '0.42')
  assert.equal(bar.getAttribute('aria-valuemax'), '1')
  assert.match(bar.getAttribute('aria-valuetext')!, /42\.0%/)
  assert.equal(bar.querySelectorAll('.jr-chart-progress-fill').length, 1)
  assert.equal(container.querySelector('.jr-chart-progress-value')!.textContent, '42.0%')

  renderChart(root, 'ProgressImpl', { value: 0.5, showValue: false }, makeCtx())
  assert.ok(container.querySelector('.jr-chart-progress-meta') === null, 'omits empty progress header row when neither label nor value is shown')

  renderChart(root, 'ProgressImpl', { value: 7, max: 4, segments: [{ value: 3, tone: 'ok', label: 'done' }, { value: 4, tone: 'warn', label: 'running' }], striped: true }, makeCtx())
  const multi = container.querySelector('[role="progressbar"]')!
  assert.equal(multi.querySelectorAll('.jr-chart-progress-fill').length, 2)
  assert.ok(multi.querySelector('.jr-chart-progress-fill--striped') !== null)
  assert.equal(multi.getAttribute('aria-valuenow'), '4', 'overflow is clamped to max')
  assert.match(multi.getAttribute('aria-valuetext')!, /4 \/ 4.*clamped/)
  assert.deepEqual([...container.querySelectorAll('.jr-chart-legend-value')].map((n) => n.textContent), ['3', '4'])

  renderChart(root, 'ProgressImpl', { value: -1 }, makeCtx())
  assert.match(container.textContent ?? '', /1 negative value\(s\)/)
  assert.equal(container.querySelector('[role="progressbar"]')!.getAttribute('aria-valuenow'), '0')
})

test('Heatmap: 网格与色阶、重复单元合并提示、sequential 负值跳过 / diverging 合法、上限截断、键盘选择', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatched[] = []
  const data = [
    { day: 'Mon', hour: '08', load: 2 }, { day: 'Mon', hour: '09', load: 4 }, { day: 'Tue', hour: '08', load: 1 },
    { day: 'Mon', hour: '08', load: 9 }, { day: 'Tue', hour: '09', load: -1 }, { day: 'Tue', hour: '10', load: null },
  ]
  renderChart(root, 'HeatmapImpl', {
    data, x: 'day', y: 'hour', value: 'load', colorScale: 'sequential', cellSize: 20,
    onSelect: { type: 'state:set', key: 'cell', value: '{$category}' },
  }, makeCtx({ onAction: (a, s, k) => dispatched.push({ rawAction: a, scope: s, pendingKey: k }) }))
  const heatSvg = container.querySelector('svg.jr-chart-heatmap-svg')!
  assert.ok(heatSvg !== null)
  const heatW = Number(heatSvg.getAttribute('width'))
  const heatH = Number(heatSvg.getAttribute('height'))
  assert.ok(heatW > 0 && heatH > 0, 'heatmap svg declares explicit intrinsic width/height so cellSize is never stretched to container width')
  assert.equal(heatSvg.getAttribute('viewBox'), `0 0 ${heatW} ${heatH}`, 'heatmap width/height match viewBox 1:1')
  assert.ok(heatW < 120, `short y labels use compact dynamic yAxisW instead of hardcoded 96px (got width=${heatW})`)
  const cells = [...container.querySelectorAll('rect.jr-chart-cell')] as SVGRectElement[]
  assert.equal(cells.length, 3, 'duplicate (Mon,08) collapses to the last value, negative and empty are skipped')
  assert.match(cells[0]!.getAttribute('fill')!, /var\(--accent\)/)
  assert.equal(cells[0]!.getAttribute('aria-label'), 'Mon / 08: 9.00. Press Enter to select')
  // Focusing/hovering a cell highlights only that cell without dimming sibling cells
  React.act(() => { cells[0]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
  assert.ok(cells[0]!.classList.contains('jr-chart-cell--active'))
  assert.equal(cells[1]!.getAttribute('opacity'), null, 'hover/focus never dims sibling heatmap cells')
  assert.ok(container.querySelector('.jr-chart-tip') !== null, 'heatmap shows inline tooltip on hover/focus')
  assert.match(container.textContent ?? '', /1 duplicate cell\(s\)/)
  assert.match(container.textContent ?? '', /1 negative value\(s\)/)
  assert.match(container.textContent ?? '', /1 empty value\(s\)/)
  assert.equal(container.querySelectorAll('.jr-chart-data-table tbody tr').length, 3)
  assert.ok(container.querySelector('.jr-chart-heatmap-scroll') !== null, 'narrow screens scroll the grid horizontally')
  assert.equal(cells.filter((c) => c.tabIndex === 0).length, 3)

  assert.deepEqual(cells.map((c) => c.getAttribute('aria-label')!.split('. Press')[0]), ['Mon / 08: 9.00', 'Tue / 08: 1.00', 'Mon / 09: 4.00'], 'row-major order: y then x')
  React.act(() => cells[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0]!.scope['$category'], 'Mon')
  assert.equal(dispatched[0]!.scope['$series'], '09')
  assert.equal(dispatched[0]!.scope['$value'], 4)
  assert.deepEqual(dispatched[0]!.scope['$item'], { x: 'Mon', y: '09', value: 4 })

  renderChart(root, 'HeatmapImpl', { data, x: 'day', y: 'hour', value: 'load', colorScale: 'diverging' }, makeCtx())
  const divCells = [...container.querySelectorAll('rect.jr-chart-cell')]
  assert.equal(divCells.length, 4, 'diverging scale keeps negative cells')
  assert.match([...divCells].find((c) => c.getAttribute('aria-label')!.startsWith('Tue / 09'))!.getAttribute('fill')!, /var\(--err\)/)
  assert.match(container.textContent ?? '', /1 duplicate cell\(s\)/)
  assert.equal(/negative/.test(container.textContent ?? ''), false)

  const big = Array.from({ length: 45 * 30 }, (_, i) => ({ x: `x${i % 45}`, y: `y${Math.floor(i / 45)}`, v: i }))
  renderChart(root, 'HeatmapImpl', { data: big, x: 'x', y: 'y', value: 'v' }, makeCtx())
  assert.match(container.textContent ?? '', /Showing the first 40 of 45 cells \(limit 40\)/)
  assert.match(container.textContent ?? '', /Showing the first 24 of 30 cells \(limit 24\)/)
  assert.equal(container.querySelectorAll('rect.jr-chart-cell').length, 40 * 24)

  renderChart(root, 'HeatmapImpl', { data: [], x: 'x', y: 'y', value: 'v' }, makeCtx())
  assert.match(container.textContent ?? '', /No data/)
})

test('Trend: 涨跌与 invert 语义、auto/显式 tone、基线为零显示绝对差、flat 显示 neutral、双语', (t) => {
  const { container, root } = mount(t)
  renderChart(root, 'TrendImpl', { value: 130, baseline: 100, label: '周营收' }, makeCtx())
  const badge = container.querySelector('.badge')!
  assert.ok(badge.classList.contains('badge-ok'), 'an increase is good by default')
  assert.equal(badge.textContent, '+30.0%')
  assert.equal(container.querySelector('.jr-chart-trend-value')!.textContent, '130.00')
  assert.match(container.textContent ?? '', /vs baseline 100.00/)

  renderChart(root, 'TrendImpl', { value: 130, baseline: 100, invert: true, label: '错误率' }, makeCtx({ locale: 'zh-CN' }))
  assert.ok(container.querySelector('.badge')!.classList.contains('badge-err'), 'invert flips good/bad')
  assert.match(container.textContent ?? '', /相对基线 100/)

  renderChart(root, 'TrendImpl', { value: 3, baseline: 0, tone: 'warn' }, makeCtx())
  assert.equal(container.querySelector('.badge')!.textContent, '+3', 'zero baseline shows the absolute delta instead of a bogus percentage')
  assert.ok(container.querySelector('.badge')!.classList.contains('badge-warn'))

  renderChart(root, 'TrendImpl', { value: 3, baseline: 3, showDelta: false }, makeCtx())
  assert.ok(container.querySelector('.badge') === null)
  assert.match(container.textContent ?? '', /flat/)

  // 缺必填由契约层整卡/局部降级（@schema 94abd82e3），组件不再重复诊断；这里锁定契约口径而非组件兜底。
  const missingRequired = normalizeSpec({ component: 'Trend' })
  assert.equal(missingRequired.degraded, true)
  assert.match(String(missingRequired.root!.props['reason']), /Component Trend requires "value"/)
  const missingRequiredChild = normalizeSpec({ component: 'Stack', children: [{ component: 'LineChart', data: [{ a: 1 }], series: [{ field: 'a' }] }] })
  assert.equal(missingRequiredChild.root!.children[0]!.component, '__degraded__', 'a child missing a required prop degrades locally, siblings untouched')
  assert.match(String(missingRequiredChild.root!.children[0]!.props['reason']), /Component LineChart requires "x"/)
  // 组件被直接渲染（工作台/其它宿主绕过 normalize）时缺 value 不得伪造 0.00，必须显式诊断（#286 裁决）。
  React.act(() => { root.render(React.createElement(charts.TrendImpl!, { node: { component: 'Trend', props: {}, children: [] }, ctx: makeCtx() })) })
  assert.match(container.textContent ?? '', /Chart field "value" is required/)
  assert.equal(container.querySelector('.jr-chart-trend-value')!.textContent, '0.00', 'a placeholder value is still drawn so layout does not collapse, but the diagnosis makes it explicit')
  React.act(() => { root.render(React.createElement(charts.TrendImpl!, { node: { component: 'Trend', props: { value: 3 }, children: [] }, ctx: makeCtx() })) })
  assert.match(container.textContent ?? '', /Chart field "baseline" is required/)
  renderChart(root, 'TrendImpl', { value: 3, baseline: 2, tone: 'muted' }, makeCtx())
  assert.match(container.textContent ?? '', /tone must be one of auto\|accent\|ok\|warn\|err/, 'CHART_TONE closed set matches spec-contract (no muted)')
  assert.ok(container.querySelector('.badge.badge-accent') !== null, 'unknown tone falls back to accent while the diagnostic names the closed set')
})

test('readOnly: ctx.readOnly 时 onSelect/键盘/图例切换全部禁用（选项可见不可操作），不进入 Tab 序', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatched[] = []
  const onAction = (a: unknown, s: EvalScope, k: string) => dispatched.push({ rawAction: a, scope: s, pendingKey: k })
  renderChart(root, 'LineChartImpl', { data: SALES, x: 'month', series: [{ field: 'revenue' }, { field: 'cost' }], onSelect: { type: 'state:set', key: 'm', value: '{$category}' } }, makeCtx({ onAction, readOnly: true }))
  assert.ok(container.querySelector(".jr-chart-hit[tabindex=\"0\"]") === null)
  assert.ok(container.querySelector('.jr-chart-hit') === null, 'read-only charts expose no selection buttons at all')
  const plot = container.querySelector('.jr-chart-plot')!
  assert.equal(plot.getAttribute('tabindex'), '-1')
  assert.equal(plot.getAttribute('role'), null)
  React.act(() => plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  assert.equal(dispatched.length, 0)
  const chips = [...container.querySelectorAll('.jr-chart-legend li')] as HTMLLIElement[]
  assert.equal(chips.length, 2, 'legend stays visible as plain list items (no buttons) in read-only')
  assert.ok(container.querySelector('.jr-chart-legend button') === null, 'no toggle buttons in read-only')
  assert.equal(container.querySelectorAll('svg path[fill="none"]').length, 2)

  renderChart(root, 'DonutChartImpl', { data: [{ n: 'a', v: 1 }, { n: 'b', v: 2 }], label: 'n', value: 'v', onSelect: { type: 'state:set', key: 'n', value: '{$category}' } }, makeCtx({ onAction, readOnly: true }))
  assert.ok(container.querySelector("path[role=\"button\"]") === null)
  React.act(() => container.querySelector('path.jr-chart-slice')!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  assert.equal(dispatched.length, 0)
})


test('集成：根 data 经 $data 绑定进图表，onSelect state:set 写回 $state 供同卡组件读取（真实注册表 + 运行时作用域）', (t) => {
  const { container, root } = mount(t)
  const dispatched: Dispatched[] = []
  const spec = normalizeSpec({
    component: 'Stack',
    state: { region: 'all' },
    data: { sales: [{ month: 'Jan', revenue: 120 }, { month: 'Feb', revenue: 0 }, { month: 'Mar', revenue: null }] },
    children: [
      { component: 'BarChart', title: '营收', data: '{$data.sales}', x: 'month', series: [{ field: 'revenue' }], onSelect: { type: 'state:set', key: 'region', value: '{$category}' } },
      { component: 'KeyValueList', items: [{ key: '/$state/region', label: 'region' }] },
      { component: 'Sparkline', data: '{$data.sales}', value: 'revenue' },
    ],
  })
  assert.equal(spec.degraded, false)
  assert.equal(spec.root!.component, 'Stack')
  assert.equal('data' in spec.root!.props, false, 'root data is a $data source, not a prop')
  assert.deepEqual(spec.root!.children[0]!.props['data'], '{$data.sales}', 'child binding expression is preserved verbatim for runtime evaluation')

  const scope = buildInitialScope({ state: { region: 'all' }, data: { sales: [{ month: 'Jan', revenue: 120 }, { month: 'Feb', revenue: 0 }, { month: 'Mar', revenue: null }] } })
  assert.deepEqual((scope['$data'] as Record<string, unknown>)['sales'], [{ month: 'Jan', revenue: 120 }, { month: 'Feb', revenue: 0 }, { month: 'Mar', revenue: null }])
  const base = makeCtx({ scope, onAction: (a, s, k) => dispatched.push({ rawAction: a, scope: s, pendingKey: k }) })
  const ctx: Record<string, unknown> = { ...base, renderChildren: (children: NormalizedSpecNode[]) => React.createElement(SpecNodeList, { nodes: children, ctx }) }
  React.act(() => { root.render(React.createElement(SpecNodeList, { nodes: [spec.root!], ctx })) })

  const bar = container.querySelector('section.jr-chart--bar')!
  assert.ok(bar !== null, 'BarChart resolves data through the $data binding')
  assert.equal(bar.querySelectorAll('svg rect').length, 2, 'Jan 120 + Feb 0 (zero is real) drawn; Mar null skipped')
  assert.match(container.textContent ?? '', /1 empty value\(s\)/)
  assert.ok(container.querySelector('section.jr-chart--sparkline svg') !== null, 'Sparkline also reads the array via $data binding')
  assert.equal(container.querySelector('.kv-grid')!.textContent, 'regionall')

  const hits = [...container.querySelectorAll('button.jr-chart-hit')] as HTMLButtonElement[]
  assert.equal(hits.length, 3)
  React.act(() => hits[0]!.click())
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0]!.scope['$category'], 'Jan')
  assert.deepEqual(resolveSpecActionForTest(dispatched[0]!.rawAction, dispatched[0]!.scope), { kind: 'state:set', key: 'region', value: 'Jan' })
})

test('charts.css: 仅使用主题令牌、:hover 位于 hover 媒体查询内、无正 tabIndex 硬编码、Donut/Heatmap 尺寸受控', async () => {
  const { readFileSync } = await import('node:fs')
  const css = readFileSync(resolve(clientRoot, 'charts.css'), 'utf8')
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'no hardcoded hex colours')
  assert.equal(/rgba?\(\s*\d/.test(css), false, 'no hardcoded rgb()/rgba() colours')
  assert.match(css, /\.jr-chart-donut-svg\s*\{[^}]*width:\s*auto/, 'donut svg overrides .jr-chart-svg width:100% so it stays at size px')
  assert.match(css, /\.jr-chart-heatmap-svg\s*\{[^}]*max-width:\s*none/, 'heatmap svg lets scroll container handle overflow')
  assert.match(css, /@container\s*\(max-width:\s*480px\)/, 'narrow rules use @container so sidebars/workbenches adapt too')
  const hoverRules = css.split('\n').filter((l) => l.includes(':hover'))
  assert.ok(hoverRules.length > 0)
  for (const rule of hoverRules) {
    const idx = css.indexOf(rule)
    const before = css.slice(0, idx)
    const lastMedia = before.lastIndexOf('@media')
    assert.ok(lastMedia > -1 && lastMedia > before.lastIndexOf('\n}\n'), `":hover" must be gated by @media (hover: hover): ${rule.trim()}`)
  }
  const chartsTsx = readFileSync(resolve(clientRoot, 'charts.tsx'), 'utf8')
  assert.equal(/tabIndex=\{[1-9]/.test(chartsTsx), false, 'no positive tabIndex')
  assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(chartsTsx), false, 'zero emoji in chart UI')
})
