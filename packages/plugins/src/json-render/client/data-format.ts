/**
 * @json-render value formatting (pure, shared by Table / MetricCard / KeyValueList / charts / export).
 * Why: spec authors must never ship JS formatters, so every display format is a closed enum resolved here
 * with one rounding rule per kind, and the same function is reused for CSV export so on-screen numbers and
 * exported numbers can never disagree.
 */
import { formatBytes, formatDurationMs, type HelmxLocale } from '@helmx/ui'

export type SpecValueFormat = 'number' | 'integer' | 'currency' | 'percent' | 'date' | 'datetime' | 'bytes' | 'duration' | 'compact'
export const SPEC_VALUE_FORMATS: readonly SpecValueFormat[] = [
  'number', 'integer', 'currency', 'percent', 'date', 'datetime', 'bytes', 'duration', 'compact',
]

const CURRENCY_SYMBOL: Readonly<Record<HelmxLocale, string>> = { en: '$', 'zh-CN': '¥' }
const LOCALE_TAG: Readonly<Record<HelmxLocale, string>> = { en: 'en-US', 'zh-CN': 'zh-CN' }
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

export interface FormatSpecValueOptions {
  format?: SpecValueFormat
  /** Digits after the decimal point for numeric kinds (0..6, default 2 for number/currency, 0 for integer/compact). */
  decimals?: number
  /** Plain-text prefix/suffix rendered around the formatted number (never interpreted). */
  prefix?: string
  suffix?: string
  /** Currency overrides: ISO 4217 code shown before the amount, or an explicit symbol. */
  currency?: string
  locale?: HelmxLocale
}

export const isSpecValueFormat = (v: unknown): v is SpecValueFormat =>
  typeof v === 'string' && (SPEC_VALUE_FORMATS as readonly string[]).includes(v)

const clampDecimals = (n: unknown, fallback: number): number =>
  typeof n === 'number' && Number.isFinite(n) ? Math.min(6, Math.max(0, Math.round(n))) : fallback

/** Decimal rounding that avoids binary-float artifacts (`0.42345 * 100 -> 42.35`, not `42.34`). */
const roundTo = (n: number, decimals: number): number => {
  if (!Number.isFinite(n)) return n
  const f = 10 ** decimals
  // Scale through a string to dodge `1.005 * 100 === 100.49999`; falls back to plain scaling for huge magnitudes.
  const scaled = Math.abs(n) < 1e15 ? Number(`${n}e${decimals}`) : n * f
  return Math.round(scaled) / f
}
const fixed = (n: number, decimals: number): string => roundTo(n, decimals).toFixed(decimals)

/** Number of a `value` regardless of whether the spec author passed a number or a numeric string. */
export const toFiniteNumber = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); return Number.isFinite(n) ? n : null }
  return null
}

/** Milliseconds since epoch from a number / ISO string / `YYYY-MM-DD`; anything else is `null` (never `NaN`).
 * Date-only strings resolve to *local* midnight so a `YYYY-MM-DD` value never shifts a calendar day in `datetime` output. */
export function toEpochMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const dateOnly = DATE_ONLY_RE.exec(v.trim())
    if (dateOnly) {
      const local = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])).getTime()
      return Number.isFinite(local) ? local : null
    }
    const ms = Date.parse(v)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

function formatDateTime(ms: number, locale: HelmxLocale, withTime: boolean): string {
  // Hand-rolled instead of Intl: identical output in happy-dom / older runtimes and no locale-data dependency.
  const d = new Date(ms)
  const date = locale === 'zh-CN' ? `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` : `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}/${d.getFullYear()}`
  return withTime ? `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : date
}

/** Format one scalar for display; missing/invalid input yields `placeholder` rather than "NaN"/"Invalid Date". */
export function formatSpecValue(value: unknown, options: FormatSpecValueOptions = {}, placeholder = '—'): string {
  const locale = options.locale ?? 'en'
  const format = options.format
  if (format === undefined) {
    // Mirrors spec-normalize's formatSpecText: `undefined` is a missing value, `null` is a shown literal.
    if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) return placeholder
    if (value === null) return 'null'
    if (typeof value === 'string') return value
    if (typeof value === 'number') return String(value)
    if (typeof value === 'boolean') return String(value)
    try { return JSON.stringify(value) ?? placeholder } catch { return String(value) }
  }
  const wrap = (text: string): string => `${options.prefix ?? ''}${text}${options.suffix ?? ''}`
  if (format === 'date' || format === 'datetime') {
    const ms = toEpochMs(value)
    return ms === null ? placeholder : wrap(formatDateTime(ms, locale, format === 'datetime'))
  }
  if (format === 'bytes') {
    const n = toFiniteNumber(value)
    if (n === null || n < 0) return placeholder
    // formatBytes emits its own placeholder for undefined; we pre-validate so a real value never degrades.
    return wrap(formatBytes(n))
  }
  if (format === 'duration') {
    const n = toFiniteNumber(value)
    if (n === null || n < 0) return placeholder
    const text = formatDurationMs(n)
    return text === '' ? placeholder : wrap(text)
  }
  const n = toFiniteNumber(value)
  if (n === null) return placeholder
  switch (format) {
    case 'integer': return wrap(String(Math.round(n) === 0 ? 0 : Math.round(n)))
    case 'number': return wrap(fixed(n, clampDecimals(options.decimals, 2)))
    case 'compact': {
      const decimals = clampDecimals(options.decimals, 1)
      const abs = Math.abs(n)
      const units = ['', 'K', 'M', 'B', 'T']
      let unit = 0
      let scaled = abs
      while (scaled >= 1000 && unit < units.length - 1) { scaled /= 1000; unit++ }
      return wrap(`${n < 0 ? '-' : ''}${fixed(scaled, decimals)}${units[unit]}`)
    }
    case 'percent': {
      // Contract: `value` is a fraction (0.42 -> "42.0%"), matching Progress and most APIs.
      return wrap(`${fixed(n * 100, clampDecimals(options.decimals, 1))}%`)
    }
    case 'currency': {
      const decimals = clampDecimals(options.decimals, 2)
      const code = options.currency?.trim()
      const sign = n < 0 ? '-' : ''
      const [intPart, fracPart] = fixed(Math.abs(n), decimals).split('.')
      const grouped = intPart!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
      const body = fracPart !== undefined ? `${grouped}.${fracPart}` : grouped
      if (code !== undefined && code !== '') {
        // An explicit 3-letter ISO code renders as `USD 1,234.00`; anything else is used verbatim as a symbol.
        const isIsoCode = /^[A-Z]{3}$/.test(code)
        return wrap(isIsoCode ? `${code} ${sign}${body}` : `${sign}${code}${body}`)
      }
      return wrap(`${sign}${CURRENCY_SYMBOL[locale]}${body}`)
    }
    default: return wrap(fixed(n, clampDecimals(options.decimals, 2)))
  }
}

/** Compact number for chart axes/tooltips (short, locale-grouped). */
export function formatChartValue(value: unknown, format: SpecValueFormat = 'number', opts: FormatSpecValueOptions = {}): string {
  return formatSpecValue(value, { ...opts, format })
}

/** Signed delta between two numbers (`+12.5` / `-3` / `0`), used by Trend / budget comparisons. */
export function formatSignedDelta(delta: number, decimals = 1): string {
  if (!Number.isFinite(delta)) return '—'
  const rounded = Math.round(Math.abs(delta) * 10 ** decimals) / 10 ** decimals
  if (rounded === 0) return '0'
  return `${delta > 0 ? '+' : '-'}${rounded.toFixed(decimals).replace(/\.?0+$/, '')}`
}

const NUMBER_INTL = new Map<HelmxLocale, Intl.NumberFormat>()
/** Locale-grouped number (`1,234,567`), cached formatter; non-finite yields the placeholder. */
export function formatGroupedNumber(value: unknown, locale: HelmxLocale = 'en', placeholder = '—'): string {
  const n = toFiniteNumber(value)
  if (n === null) return placeholder
  let fmt = NUMBER_INTL.get(locale)
  if (!fmt) { fmt = new Intl.NumberFormat(LOCALE_TAG[locale], { maximumFractionDigits: 2 }); NUMBER_INTL.set(locale, fmt) }
  return fmt.format(n)
}
