/**
 * Shared building blocks for json-render chart primitives (Fast Refresh compliant: components + types only).
 * Why: seven chart kinds share one frame (title / legend / empty / truncation / a11y table / tooltip / selection dispatch)
 * so keyboard, i18n, narrow-screen and honest-empty behaviour stay identical across them.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Tooltip, resolveLocalizedText, type LocalizedText } from '@helmx/ui'
import type { EvalScope } from './evaluator.ts'
import type { NormalizedSpecNode } from './spec-normalize.ts'
import { evalPropByContract } from './prop-resolver.ts'
import { str, type SpecRenderContext } from './primitive-context.ts'
import { clampNumber, isChartFormat, readChartTone, type ChartFormat, type ChartLocale, type ChartRecord, type ChartSeries, type ChartTone } from './chart-model.ts'
import { formatChartValue, formatGroupedNumber } from './data-format.ts'
import { seriesColorVariable } from './chart-geometry.ts'

export interface PrimitiveProps { node: NormalizedSpecNode; ctx: SpecRenderContext }

export const CHART_COPY = {
  noData: { en: 'No data', 'zh-CN': '暂无数据' },
  truncatedRows: { en: 'Showing the first {shown} of {total} rows (limit {max})', 'zh-CN': '仅显示前 {shown} 行，共 {total} 行（上限 {max}）' },
  truncatedSeries: { en: 'Showing the first {shown} of {total} series (limit {max})', 'zh-CN': '仅显示前 {shown} 个系列，共 {total} 个（上限 {max}）' },
  truncatedCells: { en: 'Showing the first {shown} of {total} cells (limit {max})', 'zh-CN': '仅显示前 {shown} 个单元，共 {total} 个（上限 {max}）' },
  emptyValues: { en: '{count} empty value(s) not drawn', 'zh-CN': '{count} 个空值未绘制' },
  duplicateCells: { en: '{count} duplicate cell(s) collapsed to the last value', 'zh-CN': '{count} 个重复单元已按最后一个值合并' },
  invalidData: { en: 'Chart data must be an array of objects', 'zh-CN': '图表 data 必须是对象数组' },
  invalidField: { en: 'Chart field "{field}" is required', 'zh-CN': '图表字段 "{field}" 必填' },
  invalidSeries: { en: 'Chart requires at least one series with a field', 'zh-CN': '图表至少需要一个带 field 的系列' },
  invalidTone: { en: 'tone must be one of auto|accent|ok|warn|err (got "{tone}")', 'zh-CN': 'tone 必须是 auto|accent|ok|warn|err 之一（当前为 "{tone}"）' },
  negativeIgnored: { en: '{count} negative value(s) are not representable in this chart and were skipped', 'zh-CN': '{count} 个负值无法在此图表中表达，已跳过' },
  clamped: { en: 'Value clamped to the 0..{max} range', 'zh-CN': '数值已钳制到 0..{max} 范围' },
  legendToggle: { en: 'Toggle series visibility', 'zh-CN': '切换系列显隐' },
  seriesHidden: { en: '{label} hidden', 'zh-CN': '{label} 已隐藏' },
  selectHint: { en: 'Press Enter to select', 'zh-CN': '按 Enter 选择' },
  selected: { en: 'Selected', 'zh-CN': '已选择' },
  dataTable: { en: 'Chart data table', 'zh-CN': '图表数据表' },
  compareLine: { en: 'Baseline', 'zh-CN': '基线' },
  baselineLabel: { en: 'baseline {value}', 'zh-CN': '基线 {value}' },
  trendUp: { en: 'up', 'zh-CN': '上升' },
  trendDown: { en: 'down', 'zh-CN': '下降' },
  trendFlat: { en: 'flat', 'zh-CN': '持平' },
  vsBaseline: { en: 'vs baseline {value}', 'zh-CN': '相对基线 {value}' },
} as const satisfies Record<string, LocalizedText>

export type ChartCopyKey = keyof typeof CHART_COPY
export type Locale = ChartLocale

export const chartLocale = (locale: string): Locale => (locale === 'zh-CN' ? 'zh-CN' : 'en')

export function chartText(locale: Locale, key: ChartCopyKey, params: Record<string, string | number> = {}): string {
  let text = resolveLocalizedText(CHART_COPY[key], locale)
  for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
  return text
}

/** Palette slot for a series (CSS variable + index; explicit semantic tone wins, otherwise categorical --chart-1..8). */
export interface PaletteEntry { tone?: ChartTone; variable: string; index: number }

export const seriesPalette = (series: ReadonlyArray<ChartSeries>): PaletteEntry[] =>
  series.map((s, i) => ({ ...(s.tone !== undefined ? { tone: s.tone } : {}), variable: seriesColorVariable(s.tone, i), index: i }))

/** Legend chips toggle visibility only when the card is interactive (read-only / streaming previews keep them inert). */
export const legendToggleEnabled = (ctx: SpecRenderContext): boolean => ctx.readOnly !== true

/* ------------------------------------------------------------------ prop readers */

export const evalChartProp = (node: NormalizedSpecNode, ctx: SpecRenderContext, key: string): unknown =>
  evalPropByContract(node.component, key, node.props[key], ctx.scope)

export const propField = (node: NormalizedSpecNode, ctx: SpecRenderContext, key: string): string =>
  str(evalChartProp(node, ctx, key)).trim()

export const hasExplicitFormat = (node: NormalizedSpecNode, ctx: SpecRenderContext): boolean =>
  isChartFormat(evalChartProp(node, ctx, 'format'))

export const propFormat = (node: NormalizedSpecNode, ctx: SpecRenderContext): ChartFormat => {
  const f = evalChartProp(node, ctx, 'format')
  return isChartFormat(f) ? f : 'number'
}

export const propTone = (node: NormalizedSpecNode, ctx: SpecRenderContext, fallback: ChartTone = 'accent'): ChartTone =>
  readChartTone(evalChartProp(node, ctx, 'tone'), fallback)

export const propTitle = (node: NormalizedSpecNode, ctx: SpecRenderContext): string | undefined => {
  const t = str(evalChartProp(node, ctx, 'title')).trim()
  return t || undefined
}

export const propBool = (node: NormalizedSpecNode, ctx: SpecRenderContext, key: string, fallback: boolean): boolean => {
  const v = evalChartProp(node, ctx, key)
  return typeof v === 'boolean' ? v : fallback
}

export interface Formatter { (value: number): string }

/** Charts expose the shared format enum without decimals/unit knobs; number rendering follows data-format defaults. */
export const makeFormatter = (format: ChartFormat, locale: Locale): Formatter => (value: number) => formatChartValue(value, format, { locale })

/** Axis tick formatter: honours explicit `format`, drops redundant `.00` clutter when no `format` was declared. */
export const makeAxisFormatter = (format: ChartFormat, locale: Locale, explicitFormat: boolean): Formatter =>
  explicitFormat ? makeFormatter(format, locale) : (value: number) => formatGroupedNumber(value, locale)

/* ------------------------------------------------------------------ responsive width */

/**
 * Progressively measures the rendered plot container width so 1 SVG user unit === 1 CSS px (crisp 10px axis text at
 * any viewport width without stretching). Falls back deterministically to `fallback` (640) in happy-dom / SSR where
 * layout width is 0.
 */
export function usePlotWidth(ref: React.RefObject<HTMLDivElement | null>, fallback = 640): number {
  const [width, setWidth] = useState<number>(fallback)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = (next: number): void => {
      if (!Number.isFinite(next) || next <= 0) return
      const rounded = Math.max(200, Math.round(next))
      setWidth((prev) => (Math.abs(prev - rounded) >= 2 ? rounded : prev))
    }
    update(el.getBoundingClientRect().width)
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) update(entry.contentRect.width)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return width
}

/* ------------------------------------------------------------------ truncation + diagnostics */

export const readLimit = (node: NormalizedSpecNode, ctx: SpecRenderContext, key: string, fallback: number, max: number): number =>
  clampNumber(evalChartProp(node, ctx, key), fallback, 1, max)

export function ChartDiagnostics({ messages }: { locale: Locale; messages: string[] }): ReactNode | null {
  if (messages.length === 0) return null
  return <div className="jr-chart-diagnostic">{messages.map((m, i) => <span key={i}>{m}</span>)}</div>
}

/* ------------------------------------------------------------------ selection dispatch */

export interface ChartSelection { category: unknown; value: number | null; series?: string; item?: ChartRecord; index: number }

/**
 * Selection scope for `onSelect`: `$category` / `$value` / `$series` / `$item` / `$index` are added to the card scope so
 * `state:set` can write `{$category}` and a linked table can read it through `$state.<key>`.
 */
export const selectionScope = (scope: EvalScope, sel: ChartSelection): EvalScope => ({
  ...scope,
  $category: sel.category,
  $value: sel.value,
  ...(sel.series !== undefined ? { $series: sel.series } : {}),
  ...(sel.item !== undefined ? { $item: sel.item } : {}),
  $index: sel.index,
})

export interface TipPoint { x: number; y: number; title: string; lines: Array<{ label: string; value: string; color?: string }> }

export interface SelectDispatcher {
  enabled: boolean
  onSelect(sel: ChartSelection): void
  isPending(index: number): boolean
}

/** `onSelect` prop presence turns the chart into an interactive control; each data item gets its own pending key. */
export function useChartSelection(node: NormalizedSpecNode, ctx: SpecRenderContext): SelectDispatcher {
  const action = node.props['onSelect']
  const baseKey = useId()
  const readOnly = ctx.readOnly === true
  const onSelect = useCallback((sel: ChartSelection) => {
    if (action === undefined || readOnly) return
    ctx.runAction(action, selectionScope(ctx.scope, sel), `${baseKey}-${sel.index}`)
  }, [action, baseKey, ctx, readOnly])
  return {
    enabled: action !== undefined && !readOnly,
    onSelect,
    isPending: (index: number) => ctx.isPending(`${baseKey}-${index}`),
  }
}

/* ------------------------------------------------------------------ legend */

export interface LegendItem { key: string; label: string; color: string; hidden?: boolean; value?: string }

export function ChartLegend({ items, locale, onToggle, label, vertical }: {
  items: LegendItem[]; locale: Locale; onToggle?: (key: string) => void; label?: string; vertical?: boolean
}): ReactNode | null {
  if (items.length === 0) return null
  const hiddenCount = items.filter((i) => i.hidden).length
  const listClass = ['jr-chart-legend', vertical ? 'jr-chart-legend--vertical' : ''].filter(Boolean).join(' ')
  if (onToggle === undefined) {
    return (
      <ul className={listClass} aria-label={label}>
        {items.map((item) => (
          <li key={item.key} className={item.hidden ? 'jr-chart-legend-item jr-chart-legend-item--hidden' : 'jr-chart-legend-item'} aria-hidden={item.hidden || undefined}>
            <span className="jr-chart-swatch" style={{ background: item.color }} aria-hidden="true" />
            <span className="jr-chart-legend-label">{item.label}</span>
            {item.value !== undefined && <span className="jr-chart-legend-value tabular-nums">{item.value}</span>}
          </li>
        ))}
      </ul>
    )
  }
  return (
    <div role="group" aria-label={label ?? chartText(locale, 'legendToggle')} className={`${listClass} jr-chart-legend--toggle`}>
      {items.map((item) => (
        <Tooltip key={item.key} content={item.hidden ? chartText(locale, 'seriesHidden', { label: item.label }) : item.value} disabled={!item.value && !item.hidden}>
          <button
            type="button"
            className={item.hidden ? 'jr-chart-legend-btn jr-chart-legend-btn--hidden' : 'jr-chart-legend-btn'}
            aria-pressed={!item.hidden}
            onClick={() => onToggle(item.key)}
          >
            <span className="jr-chart-swatch" style={{ background: item.color, opacity: item.hidden ? 0.35 : 1 }} aria-hidden="true" />
            <span className="jr-chart-legend-label">{item.label}</span>
            {item.value !== undefined && <span className="jr-chart-legend-value tabular-nums">{item.value}</span>}
          </button>
        </Tooltip>
      ))}
      {hiddenCount > 0 && <span className="sr-only">{chartText(locale, 'emptyValues', { count: hiddenCount })}</span>}
    </div>
  )
}

/** Roving keyboard controller for focusable chart data items (Arrow / Home / End / Enter). */
export function useChartItemKeys(count: number, onSelect: (index: number) => void): {
  containerRef: React.RefObject<HTMLDivElement | null>
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void
  onFocus: (e: React.FocusEvent<HTMLDivElement>) => void
  active: number
} {
  const [active, setActive] = useState(0)
  const containerRef = useRef<HTMLDivElement | null>(null)
  // Keep the roving index in sync with pointer focus so arrow keys continue from the item the user clicked.
  const onFocus = (e: React.FocusEvent<HTMLDivElement>) => {
    const idx = (e.target as HTMLElement).dataset['jrIndex']
    if (idx !== undefined && Number(idx) !== active) setActive(Number(idx))
  }
  const focusIndex = (next: number) => {
    const clamped = Math.max(0, Math.min(count - 1, next))
    setActive(clamped)
    const el = containerRef.current?.querySelector<HTMLElement>(`[data-jr-index="${clamped}"]`)
    el?.focus()
  }
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return
    switch (e.key) {
      case 'ArrowRight': case 'ArrowDown': e.preventDefault(); focusIndex(Math.min(count - 1, active + 1)); break
      case 'ArrowLeft': case 'ArrowUp': e.preventDefault(); focusIndex(Math.max(0, active - 1)); break
      case 'Home': e.preventDefault(); focusIndex(0); break
      case 'End': e.preventDefault(); focusIndex(count - 1); break
      case 'Enter': case ' ': if (e.target === e.currentTarget || (e.target as HTMLElement).dataset['jrIndex'] !== undefined) { e.preventDefault(); onSelect(active) } break
      default: break
    }
  }
  return { containerRef, onKeyDown, onFocus, active }
}

/* ------------------------------------------------------------------ tooltip */

/**
 * Inline tooltip pinned to a hovered/focused data item using percentage coordinates so it tracks the cursor accurately
 * at any container width, flips left/right near edges, and stays inside the plot without obscuring the chart title.
 */
export function ChartHoverTip({ point, width, height, followY = false }: {
  point: TipPoint | null; width: number; height?: number; followY?: boolean
}): ReactNode | null {
  if (point === null || !point.title) return null
  const leftPct = Math.min(100, Math.max(0, (point.x / Math.max(1, width)) * 100))
  const flipLeft = leftPct > 55
  const topStyle = followY && height !== undefined && height > 0
    ? `${Math.min(82, Math.max(4, (point.y / height) * 100)).toFixed(2)}%`
    : '6px'
  return (
    <div
      className={flipLeft ? 'jr-chart-tip jr-chart-tip--left' : 'jr-chart-tip jr-chart-tip--right'}
      role="status"
      style={{
        left: `calc(${leftPct.toFixed(2)}% ${flipLeft ? '-' : '+'} 10px)`,
        top: topStyle,
      }}
    >
      <span className="jr-chart-tip-title">{point.title}</span>
      {point.lines.map((l, i) => (
        <span key={i} className="jr-chart-tip-line">
          {l.color && <span className="jr-chart-swatch" style={{ background: l.color }} aria-hidden="true" />}
          <span className="jr-chart-tip-label">{l.label}</span>
          <span className="jr-chart-tip-value tabular-nums">{l.value}</span>
        </span>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ empty + frame */

export function ChartEmpty({ locale, message }: { locale: Locale; message?: string }): ReactNode {
  return <div className="jr-chart-empty">{message ?? chartText(locale, 'noData')}</div>
}

export function ChartFrame({ title, ariaLabel, children, footer, className }: {
  title?: string; ariaLabel: string; children: ReactNode; footer?: ReactNode; className?: string
}): ReactNode {
  return (
    <section className={['jr-chart', className].filter(Boolean).join(' ')} aria-label={ariaLabel}>
      {title && <div className="jr-chart-title">{title}</div>}
      {children}
      {footer}
    </section>
  )
}

/* ------------------------------------------------------------------ screen-reader data table */

export function ChartDataTable({ headers, rows, caption }: { headers: string[]; rows: string[][]; caption: string }): ReactNode {
  return (
    <table className="sr-only jr-chart-data-table">
      <caption>{caption}</caption>
      <thead><tr>{headers.map((h, i) => <th key={i} scope="col">{h}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
    </table>
  )
}
