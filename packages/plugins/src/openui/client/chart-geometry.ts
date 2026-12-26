/** Pure SVG geometry helpers for openui charts (no React, no DOM): paths, arcs, heatmap color, a11y summaries. */
import { readChartTone, type ChartLocale, type ChartTone, type ChartFormat } from './chart-model.ts'
import { formatChartValue, formatSignedDelta } from './data-format.ts'

export interface Point { x: number; y: number }

const palette = [
  'var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)',
  'var(--chart-5)', 'var(--chart-6)', 'var(--chart-7)', 'var(--chart-8)',
] as const
export const CHART_PALETTE_SIZE = palette.length
const semanticColors: Record<ChartTone, string> = {
  accent: 'var(--accent)', ok: 'var(--ok)', warn: 'var(--warn)', err: 'var(--err)',
}

/** Polyline path; `breaks` are indices where a segment must break (empty values). */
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
export function curvePaths(points: readonly Point[], breaks: ReadonlySet<number>, baseline?: number) {
  const lines: string[] = []
  const areas: string[] = []
  let start = 0
  for (let end = 1; end <= points.length; end++) {
    if (end !== points.length && !breaks.has(end)) continue
    const segment = points.slice(start, end)
    const line = monotoneSegment(segment)
    lines.push(line)
    // Closing each run separately keeps gaps empty and the top contour identical.
    if (baseline !== undefined && segment.length > 1) {
      const y = round2(baseline)
      areas.push(`${line}L${round2(points[end - 1]!.x)} ${y}L${round2(points[start]!.x)} ${y}Z`)
    }
    start = end
  }
  return { line: lines.join(' '), area: areas.join(' ') }
}

function monotoneSegment(points: ReadonlyArray<Point>): string {
  if (points.length === 0) return ''
  if (points.length < 3) return linePath(points, new Set())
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
  let d = `M${round2(points[0]!.x)} ${round2(points[0]!.y)}`
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i]!
    const p1 = points[i + 1]!
    const h = dx[i]! / 3
    d += `C${round2(p0.x + h)} ${round2(p0.y + tangent[i]! * h)} ${round2(p1.x - h)} ${round2(p1.y - tangent[i + 1]! * h)} ${round2(p1.x)} ${round2(p1.y)}`
  }
  return d
}

const round2 = (v: number): number => Math.round(v * 100) / 100

export interface Arc { d: string; mid: Point; largeArc: boolean }

/** Donut arc path from `start` to `end` (radians, clockwise from 12 o'clock). */
export function arcPath(cx: number, cy: number, r: number, innerR: number, start: number, end: number): Arc {
  const sweep = Math.max(0, end - start)
  const full = sweep >= Math.PI * 2 - 1e-6
  const p = (angle: number, radius: number): Point => ({ x: cx + radius * Math.cos(angle - Math.PI / 2), y: cy + radius * Math.sin(angle - Math.PI / 2) })
  if (full) {
    // Two 180-degree arcs per circle (opposite winding for inner cutout) so a 100% ring has zero seam crack.
    const circle = (radius: number, sweep: 0 | 1) => {
      const top = `${round2(cx)} ${round2(cy - radius)}`
      const arc = `A${round2(radius)} ${round2(radius)} 0 1 ${sweep} `
      return `M${top}${arc}${round2(cx)} ${round2(cy + radius)}${arc}${top}Z`
    }
    const d = innerR <= 0 ? circle(r, 1) : `${circle(r, 1)} ${circle(innerR, 0)}`
    return { d, mid: p(start + Math.PI, (r + innerR) / 2), largeArc: true }
  }
  const largeArc = sweep > Math.PI
  const point = ({ x, y }: Point) => `${round2(x)} ${round2(y)}`
  const arc = (radius: number, sweep: 0 | 1) =>
    `${point(p(sweep ? start : end, radius))}A${round2(radius)} ${round2(radius)} 0 ${Number(largeArc)} ${sweep} ${point(p(sweep ? end : start, radius))}`
  const d = innerR <= 0 ? `M${point({ x: cx, y: cy })}L${arc(r, 1)}Z` : `M${arc(r, 1)}L${arc(innerR, 0)}Z`
  const midAngle = (start + end) / 2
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

/** Semantic status color variable (for explicit `tone` props). */
export const toneVariable = (tone: ChartTone): string => semanticColors[readChartTone(tone)]

/** Categorical Quiet Surface chart palette token (`--chart-1` .. `--chart-8`). */
export const chartColorVariable = (index: number): string =>
  palette[((index % CHART_PALETTE_SIZE) + CHART_PALETTE_SIZE) % CHART_PALETTE_SIZE]!

/** Explicit semantic tone wins; otherwise pull from the categorical chart palette. */
export const seriesColorVariable = (tone: ChartTone | undefined, index: number): string =>
  tone !== undefined ? toneVariable(tone) : chartColorVariable(index)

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

export function trendText(value: number, baseline: number, decimals: number | undefined): { delta: number; pct: number | null; text: string; direction: 'up' | 'down' | 'flat' } {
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

/** Polyline path for Sparkline; includes optional `compare` baseline in the Y domain so the line and baseline/end-dot always align. */
export const sparklineGeometry = (values: ReadonlyArray<number | null>, width: number, height: number, pad = 2, compare?: number | null) => {
  const present = values.filter((v): v is number => v !== null)
  if (present.length === 0) return null
  const hasCompare = typeof compare === 'number' && Number.isFinite(compare)
  const min = Math.min(...present, ...(hasCompare ? [compare] : []))
  const max = Math.max(...present, ...(hasCompare ? [compare] : []))
  const span = max - min || 1
  const inner = width - pad * 2
  const h = height - pad * 2
  const project = (value: number) => pad + h - ((value - min) / span) * h
  const pts: Point[] = []
  values.forEach((v, i) => {
    if (v === null) return
    const x = pad + (values.length === 1 ? inner / 2 : (i / (values.length - 1)) * inner)
    pts.push({ x, y: project(v) })
  })
  return { path: linePath(pts, new Set()), last: pts.at(-1)!, baseline: hasCompare ? project(compare) : undefined }
}
