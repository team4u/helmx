/** Pure SVG geometry helpers for json-render charts (no React, no DOM): paths, arcs, heatmap color, a11y summaries. */
import { type ChartLocale, type ChartTone, type ChartFormat } from './chart-model.ts'
import { formatChartValue, formatSignedDelta } from './data-format.ts'

export interface Point { x: number; y: number }

/** Polyline path; `gaps` are indices where a segment must break (empty values). */
export function linePath(points: ReadonlyArray<Point>, breaks: ReadonlySet<number>): string {
  let d = ''
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!
    if (i === 0 || breaks.has(i)) d += `${d ? ' ' : ''}M${round2(p.x)} ${round2(p.y)}`
    else d += `L${round2(p.x)} ${round2(p.y)}`
  }
  return d
}

/** Monotone-x cubic interpolation (Fritsch–Carlson) so lines never overshoot the data range. */
export function monotonePath(points: ReadonlyArray<Point>, breaks: ReadonlySet<number>): string {
  if (points.length < 3) return linePath(points, breaks)
  const n = points.length
  const dx: number[] = new Array(n - 1)
  const slope: number[] = new Array(n - 1)
  for (let i = 0; i < n - 1; i++) {
    dx[i] = points[i + 1]!.x - points[i]!.x
    slope[i] = (dx[i] ?? 0) === 0 ? 0 : (points[i + 1]!.y - points[i]!.y) / (dx[i] ?? 1)
  }
  const tangent: number[] = new Array(n)
  tangent[0] = slope[0]!
  tangent[n - 1] = slope[n - 2]!
  for (let i = 1; i < n - 1; i++) {
    if ((slope[i - 1] ?? 0) * (slope[i] ?? 0) <= 0) tangent[i] = 0
    else tangent[i] = (slope[i - 1]! + slope[i]!) / 2
  }
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) { tangent[i] = 0; tangent[i + 1] = 0; continue }
    const a = tangent[i]! / slope[i]!
    const b = tangent[i + 1]! / slope[i]!
    const s = a * a + b * b
    if (s > 9) {
      const tau = 3 / Math.sqrt(s)
      tangent[i] = tau * a * slope[i]!
      tangent[i + 1] = tau * b * slope[i]!
    }
  }
  let d = ''
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i]!
    const p1 = points[i + 1]!
    if (i === 0 || breaks.has(i)) d += `${d ? ' ' : ''}M${round2(p0.x)} ${round2(p0.y)}`
    if (breaks.has(i + 1)) continue
    const h = dx[i]! / 3
    d += `C${round2(p0.x + h)} ${round2(p0.y + tangent[i]! * h)} ${round2(p1.x - h)} ${round2(p1.y - tangent[i + 1]! * h)} ${round2(p1.x)} ${round2(p1.y)}`
  }
  return d
}

const round2 = (v: number): number => Math.round(v * 100) / 100

export function areaPath(line: string, baselineY: number, points: ReadonlyArray<Point>, breaks: ReadonlySet<number>): string {
  if (points.length < 2) return ''
  const segments: Point[][] = []
  let current: Point[] = []
  for (let i = 0; i < points.length; i++) {
    if (i > 0 && breaks.has(i)) { if (current.length > 1) segments.push(current); current = [] }
    current.push(points[i]!)
  }
  if (current.length > 1) segments.push(current)
  return segments.map((seg) => `${linePath(seg, new Set())}L${round2(seg[seg.length - 1]!.x)} ${baselineY}L${round2(seg[0]!.x)} ${baselineY}Z`).join(' ')
}

export interface Arc { d: string; mid: Point; largeArc: boolean }

/** Donut arc path from `start` to `end` (radians, clockwise from 12 o'clock). */
export function arcPath(cx: number, cy: number, r: number, innerR: number, start: number, end: number): Arc {
  const sweep = Math.max(0, end - start)
  const full = sweep >= Math.PI * 2 - 1e-6
  const s = full ? -Math.PI / 2 + 1e-4 : start
  const e = full ? start + Math.PI * 2 - 1e-4 : end
  const largeArc = sweep > Math.PI
  const p = (angle: number, radius: number): Point => ({ x: cx + radius * Math.cos(angle - Math.PI / 2), y: cy + radius * Math.sin(angle - Math.PI / 2) })
  const o0 = p(s, r)
  const o1 = p(e, r)
  const i0 = p(e, innerR)
  const i1 = p(s, innerR)
  const d = innerR <= 0
    ? `M${round2(cx)} ${round2(cy)}L${round2(o0.x)} ${round2(o0.y)}A${round2(r)} ${round2(r)} 0 ${largeArc ? 1 : 0} 1 ${round2(o1.x)} ${round2(o1.y)}Z`
    : `M${round2(o0.x)} ${round2(o0.y)}A${round2(r)} ${round2(r)} 0 ${largeArc ? 1 : 0} 1 ${round2(o1.x)} ${round2(o1.y)}L${round2(i0.x)} ${round2(i0.y)}A${round2(innerR)} ${round2(innerR)} 0 ${largeArc ? 1 : 0} 0 ${round2(i1.x)} ${round2(i1.y)}Z`
  const midAngle = (s + e) / 2
  const mid = p(midAngle, (r + innerR) / 2)
  return { d, mid, largeArc }
}

/** Percentage labels are only placed when the slice is wide enough to hold them (>= minShare). */
export const showSliceLabel = (share: number, minShare = 0.06): boolean => share >= minShare

export interface HeatScale { color: (t: number) => string; domain: { min: number; max: number } }

export type HeatColorScale = 'sequential' | 'diverging'

/** CSS variable based colour ramps so the heatmap follows the theme tokens (no hardcoded hex). */
export function heatScale(domain: { min: number; max: number }, kind: HeatColorScale, tone: ChartTone = 'accent'): HeatScale {
  const base = toneVariable(tone)
  const color = (t: number): string => {
    const clamped = Math.min(1, Math.max(0, t))
    if (kind === 'diverging') {
      const mid = domain.min < 0 && domain.max > 0 ? 0 : (domain.min + domain.max) / 2
      const span = mid - domain.min || 1
      const spanPos = domain.max - mid || 1
      const v = domain.min + clamped * (domain.max - domain.min)
      if (v < mid) {
        const k = Math.min(1, (mid - v) / span)
        return `color-mix(in srgb, var(--err) ${Math.round(k * 85)}%, var(--bg-muted))`
      }
      const k = Math.min(1, (v - mid) / spanPos)
      return `color-mix(in srgb, ${base} ${Math.round(k * 85)}%, var(--bg-muted))`
    }
    return `color-mix(in srgb, ${base} ${Math.round(clamped * 85)}%, var(--bg-muted))`
  }
  return { color, domain }
}

export const toneVariable = (tone: ChartTone): string => {
  switch (tone) {
    case 'ok': return 'var(--ok)'
    case 'warn': return 'var(--warn)'
    case 'err': return 'var(--err)'
    case 'muted': return 'var(--fg-muted)'
    default: return 'var(--accent)'
  }
}

export function chartAriaLabel(kind: string, title: string | undefined, summary: string, locale: ChartLocale): string {
  const zh = locale === 'zh-CN'
  const name = zh ? KIND_ZH[kind] ?? kind : KIND_EN[kind] ?? kind
  const sep = zh ? '：' : ': '
  const joiner = zh ? '，' : ', '
  return title ? `${title}${sep}${name}${joiner}${summary}` : `${name}${joiner}${summary}`
}

const KIND_EN: Readonly<Record<string, string>> = {
  line: 'Line chart', bar: 'Bar chart', donut: 'Donut chart', sparkline: 'Sparkline', progress: 'Progress', heatmap: 'Heatmap', trend: 'Trend',
}
const KIND_ZH: Readonly<Record<string, string>> = {
  line: '折线图', bar: '柱状图', donut: '环形图', sparkline: '迷你趋势线', progress: '进度条', heatmap: '热力图', trend: '趋势',
}

export function chartSummary(values: ReadonlyArray<number | null>, format: ChartFormat, locale: ChartLocale, labels?: string[]): string {
  const present = values.filter((v): v is number => v !== null)
  const count = values.length
  const empty = count - present.length
  if (present.length === 0) return locale === 'zh-CN' ? '无有效数据' : 'no valid data'
  const max = Math.max(...present)
  const min = Math.min(...present)
  const zh = locale === 'zh-CN'
  const parts = [
    zh ? `共 ${count} 项` : `${count} items`,
    `${zh ? '最大' : 'max'} ${formatChartValue(max, format, { locale })}${labels?.length ? ` (${labels.join(zh ? '、' : ', ')})` : ''}`,
    `${zh ? '最小' : 'min'} ${formatChartValue(min, format, { locale })}`,
  ]
  if (empty > 0) parts.push(zh ? `${empty} 项为空` : `${empty} empty`)
  return parts.join(zh ? '，' : ', ')
}

export function trendText(value: number, baseline: number, decimals: number | undefined, locale: ChartLocale): { delta: number; pct: number | null; text: string; direction: 'up' | 'down' | 'flat' } {
  const delta = value - baseline
  const direction: 'up' | 'down' | 'flat' = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat'
  const pct = baseline === 0 ? null : delta / Math.abs(baseline)
  const dec = decimals ?? 1
  const sign = delta > 0 ? '+' : ''
  const text = pct === null
    ? formatSignedDelta(delta, dec)
    : `${sign}${(pct * 100).toFixed(dec)}%`
  return { delta, pct, text, direction }
}

export const sparklinePath = (values: ReadonlyArray<number | null>, width: number, height: number, pad = 2): string => {
  const present = values.filter((v): v is number => v !== null)
  if (present.length === 0) return ''
  const min = Math.min(...present)
  const max = Math.max(...present)
  const span = max - min || 1
  const inner = width - pad * 2
  const h = height - pad * 2
  const pts: Point[] = []
  values.forEach((v, i) => {
    if (v === null) return
    const x = pad + (values.length === 1 ? inner / 2 : (i / (values.length - 1)) * inner)
    const y = pad + h - ((v - min) / span) * h
    pts.push({ x, y })
  })
  return linePath(pts, new Set())
}
