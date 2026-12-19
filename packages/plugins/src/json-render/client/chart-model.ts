/** Pure chart data model for builtin:json-render chart primitives: numeric coercion, limits, scales, formatting (no React). */
import { SPEC_LIMITS } from '../spec-contract.js'

export const MAX_CHART_POINTS = SPEC_LIMITS.maxChartPoints
export const MAX_CHART_SERIES = SPEC_LIMITS.maxChartSeries
export const MAX_HEATMAP_COLS = 40
export const MAX_HEATMAP_ROWS = SPEC_LIMITS.maxHeatmapCells / MAX_HEATMAP_COLS

/** Semantic tone closed set - identical to spec-contract CHART_TONE so validate_spec and rendering agree. */
export type ChartTone = 'accent' | 'ok' | 'warn' | 'err'
export type ChartLocale = 'en' | 'zh-CN'
export type { SpecValueFormat as ChartFormat } from '../data-contract.js'
export { isSpecValueFormat as isChartFormat } from '../data-contract.js'

const CHART_TONES: ReadonlySet<string> = new Set<ChartTone>(['accent', 'ok', 'warn', 'err'])

export const isChartTone = (v: unknown): v is ChartTone => typeof v === 'string' && CHART_TONES.has(v)

/** Numeric chart values: only finite numbers count; null/undefined/strings/NaN/Infinity are "empty" (zero is a real value). */
export const toChartNumber = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null

export const clampNumber = (v: unknown, fallback: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback

export const readChartTone = (v: unknown, fallback: ChartTone = 'accent'): ChartTone => (isChartTone(v) ? v : fallback)

export interface ChartRecord { [key: string]: unknown }

/** Rows must be plain objects; non-object entries are dropped. */
export const readChartRows = (raw: unknown): ChartRecord[] =>
  Array.isArray(raw)
    ? raw.filter((r): r is ChartRecord => r !== null && typeof r === 'object' && !Array.isArray(r))
    : []

/** `tone` is defined only when the spec explicitly chose a valid semantic tone; omitted/invalid falls back to the categorical chart palette. */
export interface ChartSeries { field: string; label: string; tone?: ChartTone }

/** `series: [{ field, label?, tone? }]`; entries without a string `field` are dropped. */
export function readChartSeries(raw: unknown): ChartSeries[] {
  if (!Array.isArray(raw)) return []
  const out: ChartSeries[] = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const field = typeof rec['field'] === 'string' ? rec['field'].trim() : ''
    if (!field) continue
    const label = typeof rec['label'] === 'string' && rec['label'].trim() !== '' ? rec['label'] : field
    const tone = isChartTone(rec['tone']) ? rec['tone'] : undefined
    out.push(tone !== undefined ? { field, label, tone } : { field, label })
  }
  return out
}

/** Semantic tone cycle retained for explicit semantic contexts. */
const SERIES_TONES: readonly ChartTone[] = ['accent', 'ok', 'warn', 'err']
export const seriesToneByIndex = (index: number): ChartTone => SERIES_TONES[index % SERIES_TONES.length]!

export interface ChartTruncation { shown: number; total: number; kind: 'rows' | 'series' | 'cells' }

export interface ChartLimitResult<T> { items: T[]; truncated: ChartTruncation | null }

/** Cap rows/series; report what was cut so the UI can say so explicitly (never silently). */
export function applyChartLimit<T>(items: T[], max: number, kind: ChartTruncation['kind']): ChartLimitResult<T> {
  if (items.length <= max) return { items, truncated: null }
  return { items: items.slice(0, max), truncated: { shown: max, total: items.length, kind } }
}

export interface ValueDomain { min: number; max: number }

/** Domain over present values; forced to include zero unless every value is strictly one-signed and `includeZero` is false. */
export function valueDomain(values: ReadonlyArray<number | null>, includeZero: boolean): ValueDomain | null {
  let min = Infinity
  let max = -Infinity
  for (const v of values) {
    if (v === null) continue
    if (v < min) min = v
    if (v > max) max = v
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null
  if (includeZero) { min = Math.min(0, min); max = Math.max(0, max) }
  if (min === max) { const pad = Math.max(Math.abs(min), 1) / 2; min -= pad; max += pad }
  return { min, max }
}

export const niceTicks = (domain: ValueDomain, count = 4): number[] => {
  const span = domain.max - domain.min
  const rawStep = span / Math.max(1, count)
  const mag = 10 ** Math.floor(Math.log10(rawStep || 1))
  const norm = rawStep / mag
  const step = (norm > 5 ? 10 : norm > 2.5 ? 5 : norm > 1 ? 2.5 : norm > 0.5 ? 1 : 0.5) * mag
  const start = Math.ceil(domain.min / step - 1e-9) * step
  const ticks: number[] = []
  for (let t = start; t <= domain.max + step / 2 && ticks.length <= count + 2; t += step) ticks.push(Math.round(t * 1e9) / 1e9 + 0)
  return ticks
}

/** Linear scale with explicit `clamp` so out-of-range values are drawn at the edge instead of exploding the viewBox. */
export const linearScale = (domain: ValueDomain, rangeMin: number, rangeMax: number, clamp = true) => (v: number): number => {
  const d = domain.max - domain.min || 1
  const t = (v - domain.min) / d
  const out = rangeMin + t * (rangeMax - rangeMin)
  if (!clamp) return out
  const lo = Math.min(rangeMin, rangeMax)
  const hi = Math.max(rangeMin, rangeMax)
  return Math.min(hi, Math.max(lo, out))
}

/** Index stride so at most `maxLabels` ticks are labelled on narrow viewports. */
export const labelStride = (count: number, maxLabels: number): number => (count <= maxLabels ? 1 : Math.ceil(count / maxLabels))

/** Pick evenly spaced x-axis indices keeping first and last while avoiding collision between the final two ticks. */
export function thinLabelIndices(count: number, maxLabels: number): ReadonlySet<number> {
  const out = new Set<number>()
  if (count <= 0) return out
  const cap = Math.max(2, Math.floor(maxLabels))
  if (count <= cap) {
    for (let i = 0; i < count; i++) out.add(i)
    return out
  }
  const last = count - 1
  const stride = Math.max(1, Math.ceil(last / (cap - 1)))
  const minGap = Math.max(1, Math.ceil(stride * 0.65))
  for (let i = 0; i < last; i += stride) {
    if (last - i >= minGap || i === 0) out.add(i)
  }
  out.add(last)
  return out
}

/** Approximate rendered SVG text width in CSS px (ASCII ~0.62em, CJK/wide ~1.05em) for dynamic axis gutters. */
export function estimateTextWidth(text: string, fontSize = 10): number {
  let units = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    units += cp > 0x2e7f ? 1.05 : 0.62
  }
  return Math.ceil(units * fontSize)
}
