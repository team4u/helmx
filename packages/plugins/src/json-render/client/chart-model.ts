/** Pure chart data model for builtin:json-render chart primitives: numeric coercion, limits, scales, formatting (no React). */
export const MAX_CHART_POINTS = 500
export const MAX_CHART_SERIES = 12
export const MAX_HEATMAP_COLS = 40
export const MAX_HEATMAP_ROWS = 24

export type ChartFormat = 'number' | 'percent' | 'bytes' | 'duration' | 'currency' | 'compact'
export type ChartTone = 'accent' | 'ok' | 'warn' | 'err' | 'muted'
export type ChartLocale = 'en' | 'zh-CN'

const CHART_FORMATS: ReadonlySet<string> = new Set<ChartFormat>(['number', 'percent', 'bytes', 'duration', 'currency', 'compact'])
const CHART_TONES: ReadonlySet<string> = new Set<ChartTone>(['accent', 'ok', 'warn', 'err', 'muted'])

export const isChartFormat = (v: unknown): v is ChartFormat => typeof v === 'string' && CHART_FORMATS.has(v)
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

export interface ChartSeries { field: string; label: string; tone: ChartTone }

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
    out.push({ field, label, tone: readChartTone(rec['tone'], seriesToneByIndex(out.length)) })
  }
  return out
}

/** Series without an explicit tone cycle through the semantic token palette in order. */
const SERIES_TONES: readonly ChartTone[] = ['accent', 'ok', 'warn', 'err', 'muted']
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

export const formatChartPercent = (v: number, decimals = 1): string => `${(v * 100).toFixed(decimals)}%`

/**
 * Minimal shared chart formatter (@data may replace this with its single source; signature stays stable).
 * `percent` expects a 0..1 ratio; `bytes` is base 1024 (KiB/MiB/GiB); `duration` is milliseconds.
 */
export function formatChartValue(
  value: number,
  format: ChartFormat = 'number',
  options: { decimals?: number; unit?: string; locale?: ChartLocale } = {},
): string {
  const { decimals: rawDecimals, unit, locale = 'en' } = options
  const decimals = typeof rawDecimals === 'number' && Number.isFinite(rawDecimals) ? Math.min(6, Math.max(0, Math.trunc(rawDecimals))) : undefined
  let text: string
  switch (format) {
    case 'percent':
      text = formatChartPercent(value, decimals ?? 1)
      break
    case 'bytes': {
      const abs = Math.abs(value)
      const sign = value < 0 ? '-' : ''
      if (abs < 1024) text = `${sign}${Math.round(abs)} B`
      else if (abs < 1024 ** 2) text = `${sign}${(abs / 1024).toFixed(abs < 100 * 1024 ? 1 : 0)} KiB`
      else if (abs < 1024 ** 3) text = `${sign}${(abs / 1024 ** 2).toFixed(abs < 100 * 1024 ** 2 ? 1 : 0)} MiB`
      else text = `${sign}${(abs / 1024 ** 3).toFixed(1)} GiB`
      break
    }
    case 'duration': {
      const abs = Math.abs(value)
      const sign = value < 0 ? '-' : ''
      if (abs < 1000) text = `${sign}${Math.round(abs)}ms`
      else if (abs < 59_950) text = `${sign}${(abs / 1000).toFixed(1)}s`
      else {
        const total = Math.round(abs / 1000)
        if (total < 3600) text = `${sign}${Math.floor(total / 60)}m${total % 60}s`
        else text = `${sign}${Math.floor(total / 3600)}h${Math.floor((total % 3600) / 60)}m`
      }
      break
    }
    case 'currency': {
      const fixed = value.toFixed(decimals ?? 2)
      text = locale === 'zh-CN' ? `¥${fixed}` : `$${fixed}`
      break
    }
    case 'compact':
      text = compactNumber(value, locale)
      break
    default:
      text = decimals !== undefined ? value.toFixed(decimals) : Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000)
  }
  return unit ? `${text}${unit.startsWith(' ') || unit.endsWith(' ') ? unit : ` ${unit}`}` : text
}

const COMPACT_UNITS_EN = ['', 'K', 'M', 'B', 'T']
const COMPACT_UNITS_ZH = ['', '万', '亿', '万亿']

export function compactNumber(value: number, locale: ChartLocale = 'en'): string {
  const abs = Math.abs(value)
  const sign = value < 0 ? '-' : ''
  if (abs < 1000) return `${sign}${Number.isInteger(abs) ? abs : abs.toFixed(1)}`
  if (locale === 'zh-CN') {
    if (abs < 1e4) return `${sign}${(abs / 1e3).toFixed(abs >= 100_000 ? 0 : 1)}K`
    for (let i = 1; i < COMPACT_UNITS_ZH.length; i++) {
      const base = 10 ** (i === 1 ? 4 : i === 2 ? 8 : 12)
      if (abs < base * (i === 1 ? 1e4 : i === 2 ? 1e4 : 10)) return `${sign}${(abs / base).toFixed(abs / base >= 100 ? 0 : 1)}${COMPACT_UNITS_ZH[i]}`
    }
    return `${sign}${(abs / 1e12).toFixed(1)}万亿`
  }
  for (let i = 1; i < COMPACT_UNITS_EN.length; i++) {
    const base = 10 ** (i * 3)
    if (abs < base * 1000) return `${sign}${(abs / base).toFixed(abs / base >= 100 ? 0 : 1)}${COMPACT_UNITS_EN[i]}`
  }
  return `${sign}${(abs / 1e12).toFixed(1)}T`
}

/** Index stride so at most `maxLabels` ticks are labelled on narrow viewports (first and last always kept). */
export const labelStride = (count: number, maxLabels: number): number => (count <= maxLabels ? 1 : Math.ceil(count / maxLabels))
