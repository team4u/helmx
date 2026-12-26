/**
 * Shared building blocks for openui chart primitives (Fast Refresh compliant: components + types only).
 * Why: seven chart kinds share one frame (title / legend / empty / truncation / a11y table / tooltip / selection dispatch)
 * so keyboard, i18n, narrow-screen and honest-empty behaviour stay identical across them.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Tooltip, resolveLocalizedText, type LocalizedText } from '@helmx/ui'
import { str, type SpecRenderContext } from './primitive-context.ts'
import { clampNumber, isChartFormat, readChartTone, type ChartFormat, type ChartLocale, type ChartRecord, type ChartTone } from './chart-model.ts'
import { formatChartValue, formatGroupedNumber } from './data-format.ts'
import { cardFormat } from './copy.ts'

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
  return cardFormat(resolveLocalizedText(CHART_COPY[key], locale), params)
}

/* ------------------------------------------------------------------ prop readers */

type ChartProps = Readonly<Record<string, unknown>>

export const propField = (props: ChartProps, key: string): string => str(props[key]).trim()
export const hasExplicitFormat = (props: ChartProps): boolean => isChartFormat(props['format'])
export const propFormat = (props: ChartProps): ChartFormat => isChartFormat(props['format']) ? props['format'] : 'number'
export const propTone = (props: ChartProps, fallback: ChartTone): ChartTone => readChartTone(props['tone'], fallback)
export const propBool = (props: ChartProps, key: string, fallback: boolean) => typeof props[key] === 'boolean' ? props[key] : fallback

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

export const readLimit = (props: ChartProps, key: string, fallback: number, max: number): number =>
  clampNumber(props[key], fallback, 1, max)

export function ChartDiagnostics({ messages }: { locale: Locale; messages: string[] }): ReactNode | null {
  if (messages.length === 0) return null
  return <div className="openui-chart-diagnostic">{messages.map((m, i) => <span key={i}>{m}</span>)}</div>
}

/* ------------------------------------------------------------------ selection dispatch */

export interface ChartSelection { category: unknown; value: number | null; series: string | null; item: ChartRecord; index: number }

export interface TipPoint { x: number; y: number; title: string; lines: Array<{ label: string; value: string; color?: string }> }

/** Category-wide hits retain explicit nulls. Each item owns its pending key. */
export function useChartSelection(action: unknown, ctx: SpecRenderContext) {
  const id = useId()
  const key = (index: number) => `${ctx.controlId ?? id}-${index}`
  const enabled = action !== undefined && !ctx.readOnly
  function onSelect({ category, value, series, item, index }: ChartSelection) {
    if (!enabled) return
    ctx.runAction(action, { ...ctx.scope, $category: category, $value: value, $series: series, $item: item, $index: index }, key(index))
  }
  function svgItem(label: string, selection: ChartSelection, hover: (i: number | null) => void) {
    const select = () => onSelect(selection)
    const enter = () => hover(selection.index)
    return {
      role: enabled ? 'button' : undefined,
      tabIndex: enabled ? 0 : undefined,
      'aria-label': enabled ? `${label}. ${chartText(ctx.locale, 'selectHint')}` : label,
      onMouseEnter: enter, onFocus: enter, onBlur: () => hover(null), onClick: select,
      onKeyDown(e: React.KeyboardEvent) {
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        e.stopPropagation()
        select()
      },
    }
  }
  return { enabled, onSelect, svgItem, isPending: (index: number) => ctx.isPending(key(index)) }
}

/* ------------------------------------------------------------------ legend */

export interface LegendItem { key: string; label: string; color: string; hidden?: boolean; value?: string }

export function ChartLegend({ items, locale, onToggle, label, vertical }: {
  items: LegendItem[]; locale: Locale; onToggle?: (key: string) => void; label?: string; vertical?: boolean
}): ReactNode | null {
  if (items.length === 0) return null
  const hiddenCount = items.filter((i) => i.hidden).length
  const listClass = ['openui-chart-legend', vertical ? 'openui-chart-legend--vertical' : ''].filter(Boolean).join(' ')
  const entries = items.map(({ key, label, value, hidden, color }) => {
    const content = <>
      <span className="openui-chart-swatch" style={{ background: color, opacity: onToggle ? (hidden ? 0.35 : 1) : undefined }} aria-hidden="true" />
      <span className="openui-chart-legend-label">{label}</span>
      {value !== undefined && <span className="openui-chart-legend-value tabular-nums">{value}</span>}
    </>
    if (!onToggle) return (
      <li key={key} className={hidden ? 'openui-chart-legend-item openui-chart-legend-item--hidden' : 'openui-chart-legend-item'} aria-hidden={hidden || undefined}>
        {content}
      </li>
    )
    return (
      <Tooltip key={key} content={hidden ? chartText(locale, 'seriesHidden', { label }) : value} disabled={!value && !hidden}>
        <button type="button" className={hidden ? 'openui-chart-legend-btn openui-chart-legend-btn--hidden' : 'openui-chart-legend-btn'}
          aria-pressed={!hidden} onClick={() => onToggle(key)}>
          {content}
        </button>
      </Tooltip>
    )
  })
  if (!onToggle) return <ul className={listClass} aria-label={label}>{entries}</ul>
  return (
    <div role="group" aria-label={label ?? chartText(locale, 'legendToggle')} className={`${listClass} openui-chart-legend--toggle`}>
      {entries}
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
  const [focused, setFocused] = useState(0)
  const active = Math.max(0, Math.min(focused, count - 1))
  const containerRef = useRef<HTMLDivElement | null>(null)
  // Keep the roving index in sync with pointer focus so arrow keys continue from the item the user clicked.
  const onFocus = (e: React.FocusEvent<HTMLDivElement>) => {
    const idx = (e.target as HTMLElement).dataset['openuiIndex']
    if (idx !== undefined && Number(idx) !== active) setFocused(Number(idx))
  }
  const focusIndex = (next: number) => {
    const clamped = Math.max(0, Math.min(count - 1, next))
    setFocused(clamped)
    const el = containerRef.current?.querySelector<HTMLElement>(`[data-openui-index="${clamped}"]`)
    el?.focus()
  }
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return
    switch (e.key) {
      case 'ArrowRight': case 'ArrowDown': e.preventDefault(); focusIndex(Math.min(count - 1, active + 1)); break
      case 'ArrowLeft': case 'ArrowUp': e.preventDefault(); focusIndex(Math.max(0, active - 1)); break
      case 'Home': e.preventDefault(); focusIndex(0); break
      case 'End': e.preventDefault(); focusIndex(count - 1); break
      case 'Enter': case ' ': if (e.target === e.currentTarget || (e.target as HTMLElement).dataset['openuiIndex'] !== undefined) { e.preventDefault(); onSelect(active) } break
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
      className={flipLeft ? 'openui-chart-tip openui-chart-tip--left' : 'openui-chart-tip openui-chart-tip--right'}
      role="status"
      style={{
        left: `calc(${leftPct.toFixed(2)}% ${flipLeft ? '-' : '+'} 10px)`,
        top: topStyle,
      }}
    >
      <span className="openui-chart-tip-title">{point.title}</span>
      {point.lines.map((l, i) => (
        <span key={i} className="openui-chart-tip-line">
          {l.color && <span className="openui-chart-swatch" style={{ background: l.color }} aria-hidden="true" />}
          <span className="openui-chart-tip-label">{l.label}</span>
          <span className="openui-chart-tip-value tabular-nums">{l.value}</span>
        </span>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ empty + frame */

export function ChartEmpty({ locale, message }: { locale: Locale; message?: string }): ReactNode {
  return <div className="openui-chart-empty">{message ?? chartText(locale, 'noData')}</div>
}

export function ChartFrame({ title, ariaLabel, children, footer, className }: {
  title?: string; ariaLabel: string; children: ReactNode; footer?: ReactNode; className?: string
}): ReactNode {
  return (
    <section className={['openui-chart', className].filter(Boolean).join(' ')} aria-label={ariaLabel}>
      {title && <div className="openui-chart-title">{title}</div>}
      {children}
      {footer}
    </section>
  )
}

/* ------------------------------------------------------------------ screen-reader data table */

export function ChartDataTable({ headers, rows, caption }: { headers: string[]; rows: string[][]; caption: string }): ReactNode {
  return (
    <table className="sr-only openui-chart-data-table">
      <caption>{caption}</caption>
      <thead><tr>{headers.map((h, i) => <th key={i} scope="col">{h}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
    </table>
  )
}
