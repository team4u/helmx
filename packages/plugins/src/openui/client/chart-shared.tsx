/**
 * Shared building blocks for openui chart primitives (Fast Refresh compliant: components + types only).
 * Why: seven chart kinds share one frame (title / legend / empty / truncation / a11y table / tooltip / selection dispatch)
 * so keyboard, i18n, narrow-screen and honest-empty behaviour stay identical across them.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Tooltip } from '@helmx/ui'
import type { SpecRenderContext } from './primitive-context.ts'
import type { ChartLocale as Locale, ChartRecord } from './chart-model.ts'
import { cardCopy } from './copy.ts'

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

export function ChartDiagnostics({ messages }: { messages: string[] }): ReactNode | null {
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
      'aria-label': enabled ? `${label}. ${cardCopy('selectHint', ctx.locale)}` : label,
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
      <Tooltip key={key} content={hidden ? cardCopy('seriesHidden', locale, { label }) : value} disabled={!value && !hidden}>
        <button type="button" className={hidden ? 'openui-chart-legend-btn openui-chart-legend-btn--hidden' : 'openui-chart-legend-btn'}
          aria-pressed={!hidden} onClick={() => onToggle(key)}>
          {content}
        </button>
      </Tooltip>
    )
  })
  if (!onToggle) return <ul className={listClass} aria-label={label}>{entries}</ul>
  return (
    <div role="group" aria-label={label ?? cardCopy('legendToggle', locale)} className={`${listClass} openui-chart-legend--toggle`}>
      {entries}
      {hiddenCount > 0 && <span className="sr-only">{cardCopy('emptyValues', locale, { count: hiddenCount })}</span>}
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
  return <div className="openui-chart-empty">{message ?? cardCopy('tableEmpty', locale)}</div>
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
