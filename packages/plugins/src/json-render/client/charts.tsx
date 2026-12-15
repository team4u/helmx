/**
 * json-render chart primitives (LineChart / BarChart / DonutChart / Sparkline / Progress / Heatmap / Trend).
 * Why SVG instead of a chart library: the plugin client bundle is compiled per plugin and must stay small, theme-token
 * driven and happy-dom safe; each chart is a handful of paths, and accessibility (keyboard, SR data table) is first-class.
 */
import { useMemo, useState, type ReactNode } from 'react'
import { Badge, Callout, HelmxIcon, Tooltip } from '@helmx/ui'
import { str } from './primitive-context.ts'
import { evaluateComputedValue } from './data-expr.ts'
import { formatChartValue, formatGroupedNumber } from './data-format.ts'
import {
  applyChartLimit, estimateTextWidth, isChartTone, linearScale, MAX_CHART_POINTS, MAX_CHART_SERIES, MAX_HEATMAP_COLS, MAX_HEATMAP_ROWS,
  niceTicks, readChartRows, readChartSeries, thinLabelIndices, valueDomain,
  type ChartRecord, type ChartSeries, type ChartTone, type ChartTruncation, type ValueDomain,
} from './chart-model.ts'
import {
  arcPath, areaPath, chartAriaLabel, chartColorVariable, chartSummary, heatScale, linePath, monotonePath,
  seriesColorVariable, showSliceLabel, sparklinePath, toneVariable, trendText, type HeatColorScale,
} from './chart-geometry.ts'
import {
  ChartDataTable, ChartDiagnostics, ChartEmpty, ChartFrame, ChartHoverTip, ChartLegend, chartLocale, chartText,
  evalChartProp, hasExplicitFormat, legendToggleEnabled, makeAxisFormatter, makeFormatter, propBool, propField,
  propFormat, propTitle, propTone, readLimit, seriesPalette, useChartItemKeys, useChartSelection, usePlotWidth,
  type ChartSelection, type LegendItem, type Locale, type PrimitiveProps, type TipPoint,
} from './chart-shared.tsx'
import './charts.css'

const PAD_TOP = 12
const PAD_BOTTOM = 24

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const dash = (v: number | null, fmt: (n: number) => string): string => (v === null ? '—' : fmt(v))

function truncateLabel(label: unknown, max = 10): string {
  const s = label === undefined || label === null ? '' : typeof label === 'string' ? label : String(label)
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s
}

function toggleKey(prev: ReadonlySet<string>, key: string, minVisible: number, visibleCount: number): ReadonlySet<string> {
  const next = new Set(prev)
  if (next.has(key)) next.delete(key)
  else if (visibleCount > minVisible) next.add(key)
  else return prev
  return next
}

function truncationNotices(locale: Locale, ...items: Array<{ truncated: ChartTruncation | null; max?: number }>): ReactNode {
  return (
    <>
      {items.filter((i) => i.truncated !== null).map((i, idx) => (
        <Callout key={idx} tone="warn"><span>{chartText(locale, i.truncated!.kind === 'rows' ? 'truncatedRows' : i.truncated!.kind === 'series' ? 'truncatedSeries' : 'truncatedCells', { shown: i.truncated!.shown, total: i.truncated!.total, max: i.max ?? i.truncated!.shown })}</span></Callout>
      ))}
    </>
  )
}

/* ====================================================================================== LineChart */

export function LineChartImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const locale = chartLocale(ctx.locale)
  const dataRaw = evalChartProp(node, ctx, 'data')
  const rows = useMemo(() => applyChartLimit(readChartRows(dataRaw), MAX_CHART_POINTS, 'rows'), [dataRaw])
  const series = useMemo(() => applyChartSeriesLimit(readChartSeries(evalChartProp(node, ctx, 'series'))), [node, ctx])
  const xField = propField(node, ctx, 'x')
  const format = propFormat(node, ctx)
  const explicitFormat = hasExplicitFormat(node, ctx)
  const fmt = makeFormatter(format, locale)
  const axisFmt = makeAxisFormatter(format, locale, explicitFormat)
  const height = readLimit(node, ctx, 'height', 180, 320)
  const showDots = propBool(node, ctx, 'showDots', rows.items.length <= 60)
  const showArea = propBool(node, ctx, 'showArea', false)
  const title = propTitle(node, ctx)
  const yMin = num(evalChartProp(node, ctx, 'yMin'))
  const yMax = num(evalChartProp(node, ctx, 'yMax'))
  const diagnostics: string[] = []
  if (!Array.isArray(dataRaw)) diagnostics.push(chartText(locale, 'invalidData'))
  if (series.items.length === 0) diagnostics.push(chartText(locale, 'invalidSeries'))

  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set())
  const visible = series.items.filter((s) => !hidden.has(s.field))
  const palette = seriesPalette(series.items)

  const selection = useChartSelection(node, ctx)
  const selectAt = (i: number): ChartSelection => ({ category: rows.items[i]?.[xField], value: null, item: rows.items[i], index: i })
  const keys = useChartItemKeys(rows.items.length, (i) => selection.onSelect(selectAt(i)))
  const plotWidth = usePlotWidth(keys.containerRef, 640)

  const model = useMemo(() => {
    const labels = rows.items.map((r) => r[xField])
    const d = withDomain(yMin, yMax, valueDomain(visible.flatMap((s) => rows.items.map((r) => num(r[s.field]))), true))
    const ticks = niceTicks(d, 4)
    const maxTickW = Math.max(0, ...ticks.map((t) => estimateTextWidth(axisFmt(t), 10)))
    const padLeft = Math.min(92, Math.max(36, maxTickW + 10))
    const lastLabelW = labels.length > 0 ? estimateTextWidth(truncateLabel(labels.at(-1)), 10) : 0
    const padRight = Math.min(32, Math.max(14, Math.ceil(lastLabelW / 2) + 4))
    const width = plotWidth
    const innerW = Math.max(40, width - padLeft - padRight)
    const innerH = Math.max(20, height - PAD_TOP - PAD_BOTTOM)
    const x = (i: number) => padLeft + (rows.items.length <= 1 ? innerW / 2 : (i / (rows.items.length - 1)) * innerW)
    const y = linearScale(d, PAD_TOP + innerH, PAD_TOP)
    const xLabelIndices = thinLabelIndices(labels.length, Math.max(2, Math.floor(innerW / 68)))
    return { labels, d, x, y, ticks, width, padLeft, padRight, innerW, innerH, xLabelIndices }
  }, [rows.items, visible, xField, height, yMin, yMax, plotWidth, axisFmt])

  const emptyCount = series.items.reduce((acc, s) => acc + rows.items.filter((r) => num(r[s.field]) === null).length, 0)
  if (emptyCount > 0) diagnostics.push(chartText(locale, 'emptyValues', { count: emptyCount }))

  const summary = chartSummary(visible.flatMap((s) => rows.items.map((r) => num(r[s.field]))), format, locale, visible.map((s) => s.label))
  const ariaLabel = chartAriaLabel('line', title, summary, locale)
  const [hover, setHover] = useState<number | null>(null)

  const legend: LegendItem[] = series.items.map((s, i) => ({ key: s.field, label: s.label, color: palette[i]!.variable, hidden: hidden.has(s.field) }))

  if (rows.items.length === 0 || visible.length === 0) {
    return (
      <ChartFrame title={title} ariaLabel={ariaLabel} className="jr-chart--line">
        <ChartEmpty locale={locale} />
        {truncationNotices(locale, rows, series)}
        <ChartDiagnostics locale={locale} messages={diagnostics} />
      </ChartFrame>
    )
  }

  const tip: TipPoint | null = hover === null ? null : {
    x: model.x(hover), y: PAD_TOP, title: truncateLabel(model.labels[hover], 24),
    lines: visible.map((s) => ({ label: s.label, value: dash(num(rows.items[hover]?.[s.field]), fmt), color: palette[series.items.indexOf(s)]!.variable })),
  }
  const areaBaseY = model.y(Math.max(model.d.min, Math.min(model.d.max, 0)))
  const showZeroAxis = model.d.min < 0 && model.d.max > 0

  const hitBounds = (i: number): { left: number; width: number } => {
    if (rows.items.length <= 1) return { left: model.padLeft, width: model.innerW }
    const step = model.innerW / (rows.items.length - 1)
    const lo = Math.max(model.padLeft, model.x(i) - step / 2)
    const hi = Math.min(model.width - model.padRight, model.x(i) + step / 2)
    return { left: lo, width: Math.max(1, hi - lo) }
  }

  return (
    <ChartFrame title={title} ariaLabel={ariaLabel} className="jr-chart--line" footer={
      <>
        <ChartLegend items={legend} locale={locale} onToggle={legendToggleEnabled(ctx) ? (key) => setHidden((prev) => toggleKey(prev, key, 1, visible.length)) : undefined} />
        {truncationNotices(locale, rows, series)}
        <ChartDiagnostics locale={locale} messages={diagnostics} />
      </>
    }>
      <div
        className="jr-chart-plot" ref={keys.containerRef} onKeyDown={selection.enabled ? keys.onKeyDown : undefined}
        onFocus={selection.enabled ? keys.onFocus : undefined}
        tabIndex={selection.enabled ? 0 : -1} role={selection.enabled ? 'group' : undefined}
        aria-label={selection.enabled ? `${ariaLabel}. ${chartText(locale, 'selectHint')}` : undefined}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          const sx = model.width / Math.max(1, rect.width)
          const px = (e.clientX - rect.left) * sx
          const i = rows.items.length <= 1 ? 0 : Math.round(((px - model.padLeft) / model.innerW) * (rows.items.length - 1))
          setHover(Math.max(0, Math.min(rows.items.length - 1, i)))
        }}
      >
        <svg viewBox={`0 0 ${model.width} ${height}`} height={height} className="jr-chart-svg" role="img" aria-hidden="true">
          {model.ticks.map((t, i) => (
            <g key={i}>
              <line x1={model.padLeft} x2={model.width - model.padRight} y1={model.y(t)} y2={model.y(t)} className="jr-chart-grid" />
              <text x={model.padLeft - 6} y={model.y(t) + 3} className="jr-chart-axis" textAnchor="end">{axisFmt(t)}</text>
            </g>
          ))}
          {showZeroAxis && <line x1={model.padLeft} x2={model.width - model.padRight} y1={model.y(0)} y2={model.y(0)} className="jr-chart-axis-line" />}
          {model.labels.map((label, i) => model.xLabelIndices.has(i) && (
            <text key={`x${i}`} x={model.x(i)} y={height - 6} className="jr-chart-axis" textAnchor="middle">{truncateLabel(label)}</text>
          ))}
          {hover !== null && <line x1={model.x(hover)} x2={model.x(hover)} y1={PAD_TOP} y2={PAD_TOP + model.innerH} className="jr-chart-cursor" />}
          {visible.map((s) => {
            const idx = series.items.indexOf(s)
            const color = palette[idx]!.variable
            const { points, breaks } = pointsFor(rows.items, s.field, model.x, model.y, rows.items.length - 1)
            const line = linePath(points, breaks)
            const hoveredVal = hover !== null ? num(rows.items[hover]?.[s.field]) : null
            return (
              <g key={s.field}>
                {showArea && <path d={areaPath(line, areaBaseY, points, breaks)} fill={color} opacity={0.12} stroke="none" />}
                <path d={monotonePath(points, breaks)} fill="none" stroke={color} strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />
                {(showDots || points.length === 1) && points.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={2.4} fill={color} />)}
                {hover !== null && hoveredVal !== null && (
                  <circle cx={model.x(hover)} cy={model.y(hoveredVal)} r={3.6} fill={color} className="jr-chart-active-dot" />
                )}
              </g>
            )
          })}
        </svg>
        {selection.enabled && rows.items.map((r, i) => {
          const b = hitBounds(i)
          return (
            <button
              key={i} type="button" className="jr-chart-hit" data-jr-index={i} tabIndex={keys.active === i ? 0 : -1}
              data-pending={selection.isPending(i) ? 'true' : undefined}
              style={{ left: `${(b.left / model.width) * 100}%`, top: 0, width: `${(b.width / model.width) * 100}%`, height: '100%' }}
              aria-label={`${truncateLabel(model.labels[i], 24)}: ${visible.map((s) => `${s.label} ${dash(num(r[s.field]), fmt)}`).join(', ')}`}
              onMouseEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              onBlur={() => setHover(null)}
              onClick={() => selection.onSelect(selectAt(i))}
            />
          )
        })}
        <ChartHoverTip point={tip} width={model.width} />
      </div>
      <ChartDataTable caption={chartText(locale, 'dataTable')} headers={[xField || 'x', ...visible.map((s) => s.label)]}
        rows={rows.items.map((r) => [String(r[xField] ?? ''), ...visible.map((s) => dash(num(r[s.field]), fmt))])} />
    </ChartFrame>
  )
}

function pointsFor(items: ChartRecord[], field: string, x: (i: number) => number, y: (v: number) => number, lastIndex: number) {
  const points: Array<{ x: number; y: number }> = []
  const breaks = new Set<number>()
  let prevNull = true
  items.forEach((r, i) => {
    const v = num(r[field])
    if (v === null) { prevNull = true; return }
    if (prevNull && points.length > 0) breaks.add(points.length)
    points.push({ x: x(i), y: y(v) })
    prevNull = false
  })
  return { points, breaks, lastIndex }
}

function withDomain(yMin: number | null, yMax: number | null, domain: ValueDomain | null): ValueDomain {
  const d: ValueDomain = domain ? { min: domain.min, max: domain.max } : { min: 0, max: 1 }
  if (yMin !== null) d.min = yMin
  if (yMax !== null) d.max = yMax
  if (d.max <= d.min) d.max = d.min + 1
  return d
}

const applyChartSeriesLimit = (series: ChartSeries[]) => applyChartLimit(series, MAX_CHART_SERIES, 'series')

/* ====================================================================================== BarChart */

export function BarChartImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const locale = chartLocale(ctx.locale)
  const dataRaw = evalChartProp(node, ctx, 'data')
  const rows = useMemo(() => applyChartLimit(readChartRows(dataRaw), MAX_CHART_POINTS, 'rows'), [dataRaw])
  const series = useMemo(() => applyChartSeriesLimit(readChartSeries(evalChartProp(node, ctx, 'series'))), [node, ctx])
  const xField = propField(node, ctx, 'x')
  const format = propFormat(node, ctx)
  const explicitFormat = hasExplicitFormat(node, ctx)
  const fmt = makeFormatter(format, locale)
  const axisFmt = makeAxisFormatter(format, locale, explicitFormat)
  const layoutRaw = str(evalChartProp(node, ctx, 'layout')).trim()
  const stacked = propBool(node, ctx, 'stacked', false)
  const height = readLimit(node, ctx, 'height', 200, 320)
  const title = propTitle(node, ctx)
  const yMax = num(evalChartProp(node, ctx, 'yMax'))
  const diagnostics: string[] = []
  if (!Array.isArray(dataRaw)) diagnostics.push(chartText(locale, 'invalidData'))
  if (series.items.length === 0) diagnostics.push(chartText(locale, 'invalidSeries'))

  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set())
  const visible = series.items.filter((s) => !hidden.has(s.field))
  const palette = seriesPalette(series.items)

  const selection = useChartSelection(node, ctx)
  const keys = useChartItemKeys(rows.items.length, (i) => selection.onSelect({ category: rows.items[i]?.[xField], value: null, item: rows.items[i], index: i }))
  const plotWidth = usePlotWidth(keys.containerRef, 640)
  const horizontal = layoutRaw === 'horizontal' || (layoutRaw !== 'vertical' && rows.items.length > 12)

  const model = useMemo(() => {
    const labels = rows.items.map((r) => r[xField])
    const posTotals = stacked ? rows.items.map((r) => visible.reduce((acc, s) => { const v = num(r[s.field]); return v !== null && v > 0 ? acc + v : acc }, 0)) : []
    const negTotals = stacked ? rows.items.map((r) => visible.reduce((acc, s) => { const v = num(r[s.field]); return v !== null && v < 0 ? acc + v : acc }, 0)) : []
    const present = stacked ? [...posTotals, ...negTotals] : visible.flatMap((s) => rows.items.map((r) => num(r[s.field])))
    const d = withDomain(null, yMax, valueDomain(present, true))
    const ticks = niceTicks(d, 4)
    const maxTickW = Math.max(0, ...ticks.map((t) => estimateTextWidth(axisFmt(t), 10)))
    const padLeft = Math.min(92, Math.max(36, maxTickW + 10))
    const padRight = 14
    const width = plotWidth
    const innerW = Math.max(40, width - padLeft - padRight)
    const innerH = Math.max(20, height - PAD_TOP - PAD_BOTTOM)
    const y = linearScale(d, PAD_TOP + innerH, PAD_TOP)
    const band = innerW / Math.max(1, rows.items.length)
    const groupW = Math.min(48, band * 0.72)
    const xLabelIndices = thinLabelIndices(labels.length, Math.max(2, Math.floor(innerW / 68)))
    // Horizontal bar layout geometry (shared between render and hover tooltip).
    const maxLabelW = Math.max(0, ...labels.map((l) => estimateTextWidth(truncateLabel(l, 16), 10)))
    const hLabelW = Math.min(116, Math.max(44, maxLabelW + 10))
    const rowTotals = rows.items.map((r) => visible.reduce((acc, s) => acc + (num(r[s.field]) ?? 0), 0))
    const maxValW = Math.max(0, ...rowTotals.map((t) => estimateTextWidth(t === 0 ? '' : axisFmt(t), 10)))
    const hValueW = Math.min(68, Math.max(36, maxValW + 10))
    const hTrackX = hLabelW
    const hTrackW = Math.max(40, width - hTrackX - hValueW - 8)
    const hScaleX = linearScale(d, hTrackX, hTrackX + hTrackW)
    return {
      labels, d, y, ticks, width, padLeft, padRight, innerW, innerH, band, groupW,
      barW: stacked ? groupW : groupW / Math.max(1, visible.length),
      xLabelIndices, hLabelW, hValueW, hTrackX, hTrackW, hScaleX, rowTotals,
    }
  }, [rows.items, visible, xField, height, yMax, stacked, plotWidth, axisFmt])

  const emptyCount = series.items.reduce((acc, s) => acc + rows.items.filter((r) => num(r[s.field]) === null).length, 0)
  if (emptyCount > 0) diagnostics.push(chartText(locale, 'emptyValues', { count: emptyCount }))
  const summary = chartSummary(visible.flatMap((s) => rows.items.map((r) => num(r[s.field]))), format, locale, visible.map((s) => s.label))
  const ariaLabel = chartAriaLabel('bar', title, summary, locale)
  const [hover, setHover] = useState<number | null>(null)

  if (rows.items.length === 0 || visible.length === 0) {
    return (
      <ChartFrame title={title} ariaLabel={ariaLabel} className="jr-chart--bar">
        <ChartEmpty locale={locale} />
        {truncationNotices(locale, rows, series)}
        <ChartDiagnostics locale={locale} messages={diagnostics} />
      </ChartFrame>
    )
  }

  const legend: LegendItem[] = series.items.map((s, i) => ({ key: s.field, label: s.label, color: palette[i]!.variable, hidden: hidden.has(s.field) }))
  const rowText = (i: number) => `${truncateLabel(model.labels[i], 24)}: ${visible.map((s) => `${s.label} ${dash(num(rows.items[i]?.[s.field]), fmt)}`).join(', ')}`

  const bars: ReactNode = horizontal ? (
    <HorizontalBars model={model} rows={rows.items} visible={visible} palette={palette} seriesItems={series.items} height={height} hover={hover} stacked={stacked} axisFmt={axisFmt} />
  ) : (
    <svg viewBox={`0 0 ${model.width} ${height}`} height={height} className="jr-chart-svg" role="img" aria-hidden="true">
      {model.ticks.map((t, i) => (
        <g key={i}>
          <line x1={model.padLeft} x2={model.width - model.padRight} y1={model.y(t)} y2={model.y(t)} className="jr-chart-grid" />
          <text x={model.padLeft - 6} y={model.y(t) + 3} className="jr-chart-axis" textAnchor="end">{axisFmt(t)}</text>
        </g>
      ))}
      <line x1={model.padLeft} x2={model.width - model.padRight} y1={model.y(0)} y2={model.y(0)} className="jr-chart-axis-line" />
      {model.labels.map((label, i) => model.xLabelIndices.has(i) && (
        <text key={`x${i}`} x={model.padLeft + i * model.band + model.band / 2} y={height - 6} className="jr-chart-axis" textAnchor="middle">{truncateLabel(label)}</text>
      ))}
      {rows.items.map((r, i) => {
        const cx = model.padLeft + i * model.band + model.band / 2
        let posBase = 0
        let negBase = 0
        const dim = hover !== null && hover !== i
        return (
          <g key={i} opacity={dim ? 0.45 : 1}>
            {visible.map((s, j) => {
              const v = num(r[s.field])
              if (v === null) return null
              const color = palette[series.items.indexOf(s)]!.variable
              let lo: number
              let hi: number
              if (stacked) {
                if (v >= 0) { lo = posBase; hi = posBase + v; posBase = hi } else { hi = negBase; lo = negBase + v; negBase = lo }
              } else { lo = Math.min(0, v); hi = Math.max(0, v) }
              const top = model.y(hi)
              const bottom = model.y(lo)
              const bx = stacked ? cx - model.groupW / 2 : cx - model.groupW / 2 + j * model.barW
              return <rect key={s.field} x={bx} y={top} width={Math.max(1, model.barW - (stacked ? 0 : 1))} height={Math.max(1, bottom - top)} fill={color} rx={2} />
            })}
          </g>
        )
      })}
    </svg>
  )

  const hitStyle = (i: number): React.CSSProperties => horizontal
    ? { top: `${((PAD_TOP + (i * model.innerH) / rows.items.length) / height) * 100}%`, left: 0, width: '100%', height: `${(model.innerH / rows.items.length / height) * 100}%` }
    : { left: `${((model.padLeft + i * model.band) / model.width) * 100}%`, top: 0, width: `${(model.band / model.width) * 100}%`, height: '100%' }

  const hoverTip: TipPoint | null = hover === null ? null : {
    x: horizontal
      ? model.hScaleX(model.rowTotals[hover] ?? 0)
      : model.padLeft + hover * model.band + model.band / 2,
    y: horizontal
      ? PAD_TOP + ((hover + 0.5) * model.innerH) / rows.items.length
      : PAD_TOP,
    title: truncateLabel(model.labels[hover], 24),
    lines: visible.map((s) => ({ label: s.label, value: dash(num(rows.items[hover]?.[s.field]), fmt), color: palette[series.items.indexOf(s)]!.variable })),
  }

  return (
    <ChartFrame title={title} ariaLabel={ariaLabel} className="jr-chart--bar" footer={
      <>
        <ChartLegend items={legend} locale={locale} onToggle={legendToggleEnabled(ctx) ? (key) => setHidden((prev) => toggleKey(prev, key, 1, visible.length)) : undefined} />
        {truncationNotices(locale, rows, series)}
        <ChartDiagnostics locale={locale} messages={diagnostics} />
      </>
    }>
      <div
        className="jr-chart-plot" ref={keys.containerRef}
        onKeyDown={selection.enabled ? keys.onKeyDown : undefined}
        onFocus={selection.enabled ? keys.onFocus : undefined}
        tabIndex={selection.enabled ? 0 : -1}
        role={selection.enabled ? 'group' : undefined}
        aria-label={selection.enabled ? `${ariaLabel}. ${chartText(locale, 'selectHint')}` : undefined}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          if (horizontal) {
            const sy = height / Math.max(1, rect.height)
            const py = (e.clientY - rect.top) * sy
            const idx = Math.floor(((py - PAD_TOP) / model.innerH) * rows.items.length)
            setHover(Math.max(0, Math.min(rows.items.length - 1, idx)))
          } else {
            const sx = model.width / Math.max(1, rect.width)
            const px = (e.clientX - rect.left) * sx
            const idx = Math.floor((px - model.padLeft) / model.band)
            setHover(Math.max(0, Math.min(rows.items.length - 1, idx)))
          }
        }}
      >
        {bars}
        {selection.enabled && rows.items.map((_, i) => (
          <button
            key={i} type="button" className="jr-chart-hit" data-jr-index={i} tabIndex={keys.active === i ? 0 : -1} style={hitStyle(i)}
            aria-label={`${rowText(i)}. ${chartText(locale, 'selectHint')}`}
            data-pending={selection.isPending(i) ? 'true' : undefined}
            onMouseEnter={() => setHover(i)}
            onFocus={() => setHover(i)}
            onBlur={() => setHover(null)}
            onClick={() => selection.onSelect({ category: rows.items[i]?.[xField], value: null, item: rows.items[i], index: i })}
          />
        ))}
        <ChartHoverTip point={hoverTip} width={model.width} height={height} followY={horizontal} />
      </div>
      <ChartDataTable caption={chartText(locale, 'dataTable')} headers={[xField || 'x', ...visible.map((s) => s.label)]} rows={rows.items.map((r) => [String(r[xField] ?? ''), ...visible.map((s) => dash(num(r[s.field]), fmt))])} />
    </ChartFrame>
  )
}

function HorizontalBars({ model, rows, visible, palette, seriesItems, height, hover, stacked, axisFmt }: {
  model: { width: number; innerH: number; d: ValueDomain; labels: unknown[]; hTrackX: number; hTrackW: number; hScaleX: (v: number) => number; rowTotals: number[] }
  rows: ChartRecord[]; visible: ChartSeries[]; palette: ReturnType<typeof seriesPalette>; seriesItems: ChartSeries[]
  height: number; hover: number | null; stacked: boolean; axisFmt: (n: number) => string
}): ReactNode {
  const zeroX = model.hScaleX(0)
  const rowH = model.innerH / Math.max(1, rows.length)
  const barH = Math.max(3, Math.min(16, rowH * 0.62))
  const segH = stacked ? barH : barH / Math.max(1, visible.length)
  return (
    <svg viewBox={`0 0 ${model.width} ${height}`} height={height} className="jr-chart-svg" role="img" aria-hidden="true">
      {rows.map((r, i) => {
        const cy = PAD_TOP + i * rowH + rowH / 2
        const total = model.rowTotals[i] ?? 0
        let posBase = 0
        let negBase = 0
        return (
          <g key={i} opacity={hover !== null && hover !== i ? 0.45 : 1}>
            <text x={model.hTrackX - 6} y={cy + 3} className="jr-chart-axis" textAnchor="end">{truncateLabel(model.labels[i], 16)}</text>
            {visible.map((s, j) => {
              const v = num(r[s.field])
              if (v === null) return null
              let lo: number
              let hi: number
              if (stacked) {
                if (v >= 0) { lo = posBase; hi = posBase + v; posBase = hi } else { hi = negBase; lo = negBase + v; negBase = lo }
              } else { lo = Math.min(0, v); hi = Math.max(0, v) }
              const x0 = model.hScaleX(lo)
              const x1 = model.hScaleX(hi)
              const bw = Math.max(1, Math.abs(x1 - x0))
              const by = stacked ? cy - barH / 2 : cy - barH / 2 + j * segH
              return <rect key={s.field} x={Math.min(x0, x1)} y={by} width={bw} height={Math.max(1, segH - (stacked ? 0 : 1))} fill={palette[seriesItems.indexOf(s)]!.variable} rx={1.5} />
            })}
            <text x={model.width - 4} y={cy + 3} className="jr-chart-axis" textAnchor="end">{total === 0 ? '' : axisFmt(total)}</text>
          </g>
        )
      })}
      <line x1={zeroX} x2={zeroX} y1={PAD_TOP} y2={PAD_TOP + model.innerH} className="jr-chart-axis-line" />
    </svg>
  )
}

/* ====================================================================================== DonutChart */

export function DonutChartImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const locale = chartLocale(ctx.locale)
  const dataRaw = evalChartProp(node, ctx, 'data')
  const rows = useMemo(() => applyChartLimit(readChartRows(dataRaw), 200, 'rows'), [dataRaw])
  const labelField = propField(node, ctx, 'label')
  const valueField = propField(node, ctx, 'value')
  const format = propFormat(node, ctx)
  const fmt = makeFormatter(format, locale)
  const size = readLimit(node, ctx, 'size', 140, 200)
  const innerLabel = str(evalChartProp(node, ctx, 'innerLabel')).trim()
  const innerValueRaw = evalChartProp(node, ctx, 'innerValue')
  const innerValue = innerValueRaw === undefined ? undefined : num(innerValueRaw) !== null ? fmt(num(innerValueRaw)!) : str(innerValueRaw)
  const title = propTitle(node, ctx)
  const diagnostics: string[] = []
  if (!Array.isArray(dataRaw)) diagnostics.push(chartText(locale, 'invalidData'))

  const slices = useMemo(() => {
    const out: Array<{ label: string; value: number; row: ChartRecord; index: number }> = []
    let skippedNeg = 0
    let empty = 0
    rows.items.forEach((r, i) => {
      const v = num(r[valueField])
      if (v === null) { empty++; return }
      if (v < 0) { skippedNeg++; return }
      out.push({ label: str(r[labelField], `#${i + 1}`), value: v, row: r, index: i })
    })
    return { items: out, skippedNeg, empty }
  }, [rows.items, labelField, valueField])

  const total = slices.items.reduce((a, s) => a + s.value, 0)
  const withShare = slices.items.map((s) => ({ ...s, share: total > 0 ? s.value / total : 0 }))
  const colors = slices.items.map((_, i) => chartColorVariable(i))
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set())
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const visibleSlices = slices.items.filter((s) => !hidden.has(String(s.index)))
  const visibleTotal = visibleSlices.reduce((a, s) => a + s.value, 0)
  const dominant = visibleSlices.length <= 1 || visibleSlices.some((s) => s.value / (visibleTotal || 1) >= 0.995)
  const summary = chartSummary(slices.items.map((s) => s.value), format, locale, slices.items.map((s) => s.label))
  const ariaLabel = chartAriaLabel('donut', title, summary, locale)
  const selection = useChartSelection(node, ctx)

  const cx = size / 2
  const cy = size / 2
  const r = size / 2 - 2
  const innerR = r * 0.62
  let angle = 0
  const arcs = visibleSlices.map((s) => {
    const drawShare = visibleTotal > 0 ? s.value / visibleTotal : 0
    const datasetShare = total > 0 ? s.value / total : 0
    const start = angle
    angle += drawShare * Math.PI * 2
    return { ...s, share: datasetShare, drawShare, arc: arcPath(cx, cy, r, innerR, start, angle), color: colors[slices.items.indexOf(s)]! }
  })
  const tip = (s: { label: string; value: number; share: number }): string => `${s.label}: ${fmt(s.value)} (${(s.share * 100).toFixed(1)}%)`
  const hoveredArc = hoverIndex === null ? null : arcs.find((a) => a.index === hoverIndex) ?? null
  const donutTip: TipPoint | null = hoveredArc === null ? null : {
    x: hoveredArc.arc.mid.x,
    y: hoveredArc.arc.mid.y,
    title: hoveredArc.label,
    lines: [{ label: `${(hoveredArc.share * 100).toFixed(1)}%`, value: fmt(hoveredArc.value), color: hoveredArc.color }],
  }

  return (
    <ChartFrame title={title} ariaLabel={ariaLabel} className="jr-chart--donut" footer={
      <>
        {truncationNotices(locale, { truncated: rows.truncated, max: 200 })}
        {slices.skippedNeg > 0 && <ChartDiagnostics locale={locale} messages={[chartText(locale, 'negativeIgnored', { count: slices.skippedNeg })]} />}
        {slices.empty > 0 && <ChartDiagnostics locale={locale} messages={[chartText(locale, 'emptyValues', { count: slices.empty })]} />}
        <ChartDiagnostics locale={locale} messages={diagnostics} />
      </>
    }>
      <div className="jr-chart-donut-body">
        <div className="jr-chart-donut" onMouseLeave={() => setHoverIndex(null)}>
          <svg viewBox={`0 0 ${size} ${size}`} className="jr-chart-svg jr-chart-donut-svg" width={size} height={size} role={selection.enabled ? 'group' : 'img'} aria-label={selection.enabled ? undefined : ariaLabel}>
            {arcs.length === 0 && <circle cx={cx} cy={cy} r={(r + innerR) / 2} fill="none" stroke="var(--bg-muted)" strokeWidth={r - innerR} />}
            {arcs.map((s) => {
              const single = arcs.length === 1
              const dim = hoverIndex !== null && hoverIndex !== s.index && !single
              const cls = [
                'jr-chart-slice',
                single ? 'jr-chart-slice--single' : '',
                selection.enabled ? 'jr-chart-slice--selectable' : '',
                dim ? 'jr-chart-slice--dim' : '',
              ].filter(Boolean).join(' ')
              return (
                <path
                  key={s.index} d={s.arc.d} fill={s.color} className={cls}
                  tabIndex={selection.enabled ? 0 : undefined} role={selection.enabled ? 'button' : undefined}
                  aria-label={selection.enabled ? `${tip(s)}. ${chartText(locale, 'selectHint')}` : tip(s)}
                  onMouseEnter={() => setHoverIndex(s.index)}
                  onFocus={() => setHoverIndex(s.index)}
                  onBlur={() => setHoverIndex(null)}
                  onClick={() => selection.onSelect({ category: s.label, value: s.value, series: valueField, item: s.row, index: s.index })}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); selection.onSelect({ category: s.label, value: s.value, series: valueField, item: s.row, index: s.index }) } }}
                >
                  <title>{tip(s)}</title>
                </path>
              )
            })}
            {arcs.map((s) => !dominant && showSliceLabel(s.drawShare) && (
              <text key={`l${s.index}`} x={s.arc.mid.x} y={s.arc.mid.y} className="jr-chart-slice-label" textAnchor="middle" dominantBaseline="middle">{(s.share * 100).toFixed(0)}%</text>
            ))}
          </svg>
          {(innerLabel || innerValue !== undefined) && (
            <div className="jr-chart-donut-center" aria-hidden="true">
              {innerValue !== undefined && <div className="jr-chart-donut-value tabular-nums">{innerValue}</div>}
              {innerLabel && <div className="jr-chart-donut-label">{innerLabel}</div>}
            </div>
          )}
          <ChartHoverTip point={donutTip} width={size} />
        </div>
        {withShare.length > 0 && (
          <div className="jr-chart-donut-legend">
            <ChartLegend
              vertical
              items={withShare.map((s, i) => ({ key: String(s.index), label: s.label, color: colors[i]!, hidden: hidden.has(String(s.index)), value: `${fmt(s.value)} (${(s.share * 100).toFixed(1)}%)` }))}
              locale={locale}
              onToggle={legendToggleEnabled(ctx) ? (key) => setHidden((prev) => toggleKey(prev, key, 1, visibleSlices.length)) : undefined}
            />
          </div>
        )}
      </div>
      <ChartDataTable caption={chartText(locale, 'dataTable')} headers={[labelField || 'label', valueField || 'value', '%']} rows={withShare.map((s) => [s.label, fmt(s.value), `${(s.share * 100).toFixed(1)}%`])} />
    </ChartFrame>
  )
}

/* ====================================================================================== Sparkline */

export function SparklineImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const locale = chartLocale(ctx.locale)
  const raw = evalChartProp(node, ctx, 'data')
  const valueField = propField(node, ctx, 'value')
  const format = 'number' as const
  const fmt = makeFormatter(format, locale)
  const tone = propTone(node, ctx, 'accent')
  const width = readLimit(node, ctx, 'width', 100, 200)
  const height = readLimit(node, ctx, 'height', 28, 60)
  const compare = num(evalChartProp(node, ctx, 'compare'))
  const values = useMemo<Array<number | null>>(() => {
    if (!Array.isArray(raw)) return []
    // A number[] (with possible nulls) is a plain series; anything containing objects is read through `value`.
    const hasRecord = raw.some((r) => r !== null && typeof r === 'object')
    return hasRecord ? raw.map((r) => (r !== null && typeof r === 'object' ? num((r as ChartRecord)[valueField]) : null)) : raw.map(num)
  }, [raw, valueField])
  const present = values.filter((v): v is number => v !== null)
  const min = Math.min(...present, compare ?? Infinity)
  const max = Math.max(...present, compare ?? -Infinity)
  const span = max - min || 1
  const y = (v: number) => 2 + (height - 4) - ((v - min) / span) * (height - 4)
  const x = (i: number) => 2 + (values.length <= 1 ? (width - 4) / 2 : (i / (values.length - 1)) * (width - 4))
  const summary = chartSummary(values, format, locale)
  const ariaLabel = chartAriaLabel('sparkline', undefined, summary, locale)
  const last = present.at(-1)
  const lastIndex = last === undefined ? -1 : values.length - 1 - [...values].reverse().indexOf(last)
  const color = toneVariable(tone)

  return (
    <ChartFrame ariaLabel={ariaLabel} className="jr-chart--sparkline">
      {present.length === 0 ? <ChartEmpty locale={locale} /> : (
        <Tooltip content={`${summary}${compare !== null ? `. ${chartText(locale, 'baselineLabel', { value: fmt(compare) })}` : ''}`}>
          <svg viewBox={`0 0 ${width} ${height}`} className="jr-chart-svg jr-chart-sparkline-svg" width={width} height={height} role="img" aria-label={ariaLabel} tabIndex={0}>
            {compare !== null && <line x1={0} x2={width} y1={y(compare)} y2={y(compare)} className="jr-chart-baseline" strokeDasharray="3 3"><title>{chartText(locale, 'baselineLabel', { value: fmt(compare) })}</title></line>}
            <path d={sparklinePath(values, width, height, 2, compare)} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
            {last !== undefined && <circle cx={x(lastIndex)} cy={y(last)} r={2.2} fill={color} />}
          </svg>
        </Tooltip>
      )}
      <ChartDataTable caption={chartText(locale, 'dataTable')} headers={['#', valueField || 'value']} rows={values.map((v, i) => [String(i + 1), dash(v, fmt)])} />
    </ChartFrame>
  )
}

/* ====================================================================================== Progress */

export function ProgressImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const locale = chartLocale(ctx.locale)
  const value = num(evalChartProp(node, ctx, 'value')) ?? 0
  const maxRaw = num(evalChartProp(node, ctx, 'max'))
  const hasExplicitMax = maxRaw !== null && maxRaw > 0
  const safeMax = hasExplicitMax ? maxRaw : 1
  const tone = propTone(node, ctx, 'accent')
  const label = str(evalChartProp(node, ctx, 'label')).trim()
  const showValue = propBool(node, ctx, 'showValue', true)
  const striped = propBool(node, ctx, 'striped', false)
  const fmtNum = (n: number): string => formatGroupedNumber(n, locale)
  const segmentsRaw = evalChartProp(node, ctx, 'segments')
  const segments = Array.isArray(segmentsRaw) && segmentsRaw.length > 0
    ? segmentsRaw.map((s, i) => {
        const rec = s !== null && typeof s === 'object' ? (s as ChartRecord) : {}
        const segVal = num(evaluateComputedValue(rec['value'], ctx.scope)) ?? 0
        const segToneRaw = evaluateComputedValue(rec['tone'], ctx.scope)
        const segTone = isChartTone(segToneRaw) ? segToneRaw : undefined
        const segLabel = str(evaluateComputedValue(rec['label'], ctx.scope), `#${i + 1}`)
        return { value: segVal, color: seriesColorVariable(segTone, i), label: segLabel }
      })
    : [{ value, color: toneVariable(tone), label }]
  const sum = segments.reduce((a, s) => a + s.value, 0)
  const ratio = sum / safeMax
  const clamped = ratio > 1 || ratio < 0
  const ratioClamped = Math.min(1, Math.max(0, ratio))
  const clampedSum = Math.min(safeMax, Math.max(0, sum))
  const valueText = hasExplicitMax
    ? `${fmtNum(clampedSum)} / ${fmtNum(safeMax)}${clamped ? ` (${chartText(locale, 'clamped', { max: fmtNum(safeMax) })})` : ''}`
    : `${formatChartValue(ratioClamped, 'percent', { locale })}${clamped ? ` (${chartText(locale, 'clamped', { max: '100%' })})` : ''}`
  const ariaLabel = `${label || chartAriaLabel('progress', undefined, `${(ratioClamped * 100).toFixed(1)}%`, locale)}: ${valueText}`
  const diagnostics = ratio < 0 ? [chartText(locale, 'negativeIgnored', { count: segments.filter((s) => s.value < 0).length })] : []

  return (
    <ChartFrame ariaLabel={ariaLabel} className="jr-chart--progress">
      {(label || showValue) && (
        <div className="jr-chart-progress-meta">
          {label && <span className="jr-chart-progress-label">{label}</span>}
          {showValue && <span className="jr-chart-progress-value tabular-nums">{valueText}</span>}
        </div>
      )}
      <div className="jr-chart-progress" role="progressbar" aria-valuemin={0} aria-valuemax={safeMax} aria-valuenow={clampedSum} aria-valuetext={valueText} aria-label={label}>
        {segments.map((s, i) => (
          <div key={i} className={striped ? 'jr-chart-progress-fill jr-chart-progress-fill--striped' : 'jr-chart-progress-fill'}
            style={{ width: `${Math.min(1, Math.max(0, s.value / safeMax)) * 100}%`, background: s.color }} title={s.label || undefined} />
        ))}
      </div>
      {segments.length > 1 && <ChartLegend items={segments.map((s, i) => ({ key: String(i), label: s.label, color: s.color, value: fmtNum(s.value) }))} locale={locale} />}
      <ChartDiagnostics locale={locale} messages={diagnostics} />
      <ChartDataTable caption={chartText(locale, 'dataTable')} headers={['segment', 'value', '%']} rows={segments.map((s) => [s.label, fmtNum(s.value), `${(Math.min(1, Math.max(0, s.value / safeMax)) * 100).toFixed(1)}%`])} />
    </ChartFrame>
  )
}

/* ====================================================================================== Heatmap */

export function HeatmapImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const locale = chartLocale(ctx.locale)
  const dataRaw = evalChartProp(node, ctx, 'data')
  const rows = useMemo(() => readChartRows(dataRaw), [dataRaw])
  const xField = propField(node, ctx, 'x')
  const yField = propField(node, ctx, 'y')
  const valueField = propField(node, ctx, 'value')
  const scaleKind: HeatColorScale = str(evalChartProp(node, ctx, 'colorScale')).trim() === 'diverging' ? 'diverging' : 'sequential'
  const cellSize = readLimit(node, ctx, 'cellSize', 18, 32)
  const fmt = makeFormatter(propFormat(node, ctx), locale)
  const axisFmt = makeAxisFormatter(propFormat(node, ctx), locale, hasExplicitFormat(node, ctx))
  const title = propTitle(node, ctx)
  const diagnostics: string[] = []
  if (!Array.isArray(dataRaw)) diagnostics.push(chartText(locale, 'invalidData'))

  const grid = useMemo(() => {
    const cellMap = new Map<string, { x: string; y: string; value: number }>()
    let duplicates = 0
    let skippedNeg = 0
    let empty = 0
    const xLabels: string[] = []
    const yLabels: string[] = []
    for (const r of rows) {
      const x = String(r[xField] ?? '')
      const y = String(r[yField] ?? '')
      const v = num(r[valueField])
      if (v === null) { empty++; continue }
      if (scaleKind === 'sequential' && v < 0) { skippedNeg++; continue }
      const key = `${x}\u0000${y}`
      if (cellMap.has(key)) duplicates++
      else { if (!xLabels.includes(x)) xLabels.push(x); if (!yLabels.includes(y)) yLabels.push(y) }
      cellMap.set(key, { x, y, value: v })
    }
    const xs = xLabels.slice(0, MAX_HEATMAP_COLS)
    const ys = yLabels.slice(0, MAX_HEATMAP_ROWS)
    const cells = [...cellMap.values()].filter((c) => xs.includes(c.x) && ys.includes(c.y)).sort((a, b) => ys.indexOf(a.y) - ys.indexOf(b.y) || xs.indexOf(a.x) - xs.indexOf(b.x))
    const values = cells.map((c) => c.value)
    const domain = valueDomain(values, false) ?? { min: 0, max: 1 }
    const heat = heatScale(domain, scaleKind, propTone(node, ctx, 'accent'))
    const maxYW = Math.max(0, ...ys.map((y) => estimateTextWidth(truncateLabel(y, 12), 10)))
    const yAxisW = Math.min(96, Math.max(32, maxYW + 10))
    return { xs, ys, cells, domain, heat, yAxisW, duplicates, skippedNeg, empty, truncated: { x: xLabels.length, y: yLabels.length } }
  }, [rows, xField, yField, valueField, scaleKind, node, ctx])

  const summary = chartSummary(grid.cells.map((c) => c.value), propFormat(node, ctx), locale, grid.xs.slice(0, 3))
  const ariaLabel = chartAriaLabel('heatmap', title, summary, locale)
  const selection = useChartSelection(node, ctx)
  const [hover, setHover] = useState<number | null>(null)
  const topAxisH = 22
  const width = grid.xs.length * cellSize + grid.yAxisW + 4
  const height = grid.ys.length * cellSize + topAxisH + 2
  const gap = 1
  const truncation: Array<{ truncated: ChartTruncation | null; max?: number }> = [
    grid.truncated.x > MAX_HEATMAP_COLS ? { truncated: { kind: 'cells', shown: MAX_HEATMAP_COLS, total: grid.truncated.x }, max: MAX_HEATMAP_COLS } : { truncated: null, max: MAX_HEATMAP_COLS },
    grid.truncated.y > MAX_HEATMAP_ROWS ? { truncated: { kind: 'cells', shown: MAX_HEATMAP_ROWS, total: grid.truncated.y }, max: MAX_HEATMAP_ROWS } : { truncated: null, max: MAX_HEATMAP_ROWS },
  ]

  const cellText = (c: { x: string; y: string; value: number }): string => `${c.x} / ${c.y}: ${fmt(c.value)}`
  const midStop = scaleKind === 'diverging' && grid.domain.min < 0 && grid.domain.max > 0
    ? Math.round((-grid.domain.min / (grid.domain.max - grid.domain.min)) * 100)
    : 50
  const rampGradient = scaleKind === 'diverging'
    ? `linear-gradient(to right, ${grid.heat.color(0)} 0%, var(--bg-muted) ${midStop}%, ${grid.heat.color(1)} 100%)`
    : `linear-gradient(to right, ${grid.heat.color(0)}, ${grid.heat.color(0.5)}, ${grid.heat.color(1)})`

  const hoveredCell = hover !== null ? grid.cells[hover] ?? null : null
  const heatTip: TipPoint | null = hoveredCell === null ? null : (() => {
    const i = grid.xs.indexOf(hoveredCell.x)
    const j = grid.ys.indexOf(hoveredCell.y)
    const t = grid.domain.max === grid.domain.min ? 1 : (hoveredCell.value - grid.domain.min) / (grid.domain.max - grid.domain.min)
    return {
      x: grid.yAxisW + i * cellSize + cellSize / 2,
      y: topAxisH + j * cellSize + cellSize / 2,
      title: `${hoveredCell.x} / ${hoveredCell.y}`,
      lines: [{ label: valueField || 'value', value: fmt(hoveredCell.value), color: grid.heat.color(t) }],
    }
  })()

  return (
    <ChartFrame title={title} ariaLabel={ariaLabel} className="jr-chart--heatmap" footer={
      <>
        {truncation.map((t, i) => t.truncated && <Callout key={i} tone="warn"><span>{chartText(locale, 'truncatedCells', { shown: t.truncated.shown, total: t.truncated.total, max: t.max ?? t.truncated.shown })}</span></Callout>)}
        {grid.duplicates > 0 && <ChartDiagnostics locale={locale} messages={[chartText(locale, 'duplicateCells', { count: grid.duplicates })]} />}
        {grid.skippedNeg > 0 && <ChartDiagnostics locale={locale} messages={[chartText(locale, 'negativeIgnored', { count: grid.skippedNeg })]} />}
        {grid.empty > 0 && <ChartDiagnostics locale={locale} messages={[chartText(locale, 'emptyValues', { count: grid.empty })]} />}
        <ChartDiagnostics locale={locale} messages={diagnostics} />
        <div className="jr-chart-heat-legend" aria-hidden="true">
          <span className="jr-chart-axis">{axisFmt(grid.domain.min)}</span>
          <span className="jr-chart-heat-ramp" style={{ background: rampGradient }} />
          <span className="jr-chart-axis">{axisFmt(grid.domain.max)}</span>
        </div>
      </>
    }>
      {grid.cells.length === 0 ? <ChartEmpty locale={locale} /> : (
        <div className="jr-chart-heatmap-scroll">
          <div className="jr-chart-heatmap-stage" onMouseLeave={() => setHover(null)}>
            <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} className="jr-chart-svg jr-chart-heatmap-svg" role={selection.enabled ? 'group' : 'img'} aria-label={selection.enabled ? `${ariaLabel}. ${chartText(locale, 'selectHint')}` : ariaLabel}>
              {grid.xs.map((x, i) => (
                <text key={`x${i}`} x={grid.yAxisW + i * cellSize + cellSize / 2} y={14} className="jr-chart-axis" textAnchor="middle">{truncateLabel(x, Math.max(3, Math.floor(cellSize / 5.5)))}</text>
              ))}
              {grid.ys.map((y, j) => (
                <text key={`y${j}`} x={grid.yAxisW - 6} y={topAxisH + j * cellSize + cellSize / 2 + 3} className="jr-chart-axis" textAnchor="end">{truncateLabel(y, 12)}</text>
              ))}
              {grid.cells.map((c, k) => {
                const t = grid.domain.max === grid.domain.min ? 1 : (c.value - grid.domain.min) / (grid.domain.max - grid.domain.min)
                const i = grid.xs.indexOf(c.x)
                const j = grid.ys.indexOf(c.y)
                const active = hover === k
                const cls = [
                  'jr-chart-cell',
                  selection.enabled ? 'jr-chart-cell--selectable' : '',
                  active ? 'jr-chart-cell--active' : '',
                ].filter(Boolean).join(' ')
                return (
                  <rect key={k} x={grid.yAxisW + i * cellSize + gap} y={topAxisH + j * cellSize + gap} width={cellSize - gap * 2} height={cellSize - gap * 2} rx={2}
                    fill={grid.heat.color(t)} className={cls}
                    tabIndex={selection.enabled ? 0 : undefined} role={selection.enabled ? 'button' : undefined}
                    aria-label={selection.enabled ? `${cellText(c)}. ${chartText(locale, 'selectHint')}` : cellText(c)}
                    onMouseEnter={() => setHover(k)} onMouseLeave={() => setHover(null)}
                    onFocus={() => setHover(k)} onBlur={() => setHover(null)}
                    onClick={() => selection.onSelect({ category: c.x, value: c.value, series: c.y, item: { x: c.x, y: c.y, value: c.value }, index: k })}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); selection.onSelect({ category: c.x, value: c.value, series: c.y, item: { x: c.x, y: c.y, value: c.value }, index: k }) } }}>
                    <title>{cellText(c)}</title>
                  </rect>
                )
              })}
            </svg>
            <ChartHoverTip point={heatTip} width={width} height={height} followY />
          </div>
        </div>
      )}
      <ChartDataTable caption={chartText(locale, 'dataTable')} headers={[xField || 'x', yField || 'y', valueField || 'value']} rows={grid.cells.map((c) => [c.x, c.y, fmt(c.value)])} />
    </ChartFrame>
  )
}

/* ====================================================================================== Trend */

export function TrendImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const locale = chartLocale(ctx.locale)
  const valueRaw = evalChartProp(node, ctx, 'value')
  const baselineRaw = evalChartProp(node, ctx, 'baseline')
  // Normalize degrades missing required props before we get here; this guard only matters for direct rendering
  // (workbench / other hosts) where a silent `0.00` would be a fabricated value rather than a diagnosis.
  const missingRequired = valueRaw === undefined || baselineRaw === undefined
  const value = num(valueRaw) ?? 0
  const baseline = num(baselineRaw) ?? 0
  const invert = propBool(node, ctx, 'invert', false)
  const toneProp = str(evalChartProp(node, ctx, 'tone')).trim()
  const tone: ChartTone | 'auto' = toneProp === 'auto' || toneProp === '' ? 'auto' : isChartTone(toneProp) ? toneProp : 'accent'
  const invalidTone = toneProp !== '' && toneProp !== 'auto' && !isChartTone(toneProp)
  const label = str(evalChartProp(node, ctx, 'label')).trim()
  const showDelta = propBool(node, ctx, 'showDelta', true)
  const fmt = makeFormatter('number', locale)
  const decimals = readLimit(node, ctx, 'decimals', 1, 6)
  const t = trendText(value, baseline, decimals)
  const good = invert ? t.direction === 'down' : t.direction === 'up'
  const flat = t.direction === 'flat'
  const effectiveTone: ChartTone | null = flat ? null : tone === 'auto' ? (good ? 'ok' : 'err') : tone
  const icon = t.direction === 'up' ? 'arrow-up' : t.direction === 'down' ? 'arrow-down' : 'minus'
  const baselineText = chartText(locale, 'vsBaseline', { value: fmt(baseline) })
  const ariaLabel = `${label ? `${label} ` : ''}${fmt(value)}, ${t.text}, ${baselineText}`

  return (
    <ChartFrame ariaLabel={chartAriaLabel('trend', undefined, ariaLabel, locale)} className="jr-chart--trend">
      <div className="jr-chart-trend">
        <span className="jr-chart-trend-value tabular-nums">{fmt(value)}</span>
        {showDelta && (
          <Badge tone={effectiveTone ?? 'neutral'} icon={<HelmxIcon name={icon} size={11} />}>
            {t.text}
          </Badge>
        )}
      </div>
      <div className="jr-chart-trend-meta">
        {label && <span className="jr-chart-trend-label">{label}</span>}
        <span className="jr-chart-trend-baseline">{baselineText}</span>
      </div>
      <span className="sr-only">{chartText(locale, t.direction === 'up' ? 'trendUp' : t.direction === 'down' ? 'trendDown' : 'trendFlat')}</span>
      {(missingRequired || invalidTone) && <ChartDiagnostics locale={locale} messages={[...(missingRequired ? [chartText(locale, 'invalidField', { field: missingRequired && valueRaw === undefined ? 'value' : 'baseline' })] : []), ...(invalidTone ? [chartText(locale, 'invalidTone', { tone: toneProp })] : [])]} />}
    </ChartFrame>
  )
}
