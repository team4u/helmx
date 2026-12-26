/**
 * @openui display formatting (client-side: shared by Table / MetricCard / KeyValueList / charts / export).
 * Why: spec authors must never ship JS formatters, so every display format is a closed enum (data-contract.ts)
 * resolved here with one rounding rule per kind, and the same function is reused for CSV export so on-screen
 * numbers and exported numbers can never disagree. Invalid or missing input always yields the placeholder, never NaN.
 * Only this module touches `@helmx/ui` (for the host's byte/duration rounding); the enum itself stays importable
 * server-side from `data-contract.ts` without loading React.
 */
import { isRecord, pad2 } from '@helmx/plugin-client'
import { formatBytes, formatDurationMs, type HelmxLocale } from '@helmx/ui'
import { SPEC_VALUE_FORMATS, isSpecValueFormat, type SpecValueFormat } from '../data-contract.js'

export { SPEC_VALUE_FORMATS, isSpecValueFormat, type SpecValueFormat }

const CURRENCY_SYMBOL: Readonly<Record<HelmxLocale, string>> = { en: '$', 'zh-CN': '¥' }
const LOCALE_TAG: Readonly<Record<HelmxLocale, string>> = { en: 'en-US', 'zh-CN': 'zh-CN' }
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const PERCENT_SUFFIX_RE = /%\s*$/

export interface FormatSpecValueOptions {
  format?: SpecValueFormat
  /** Digits after the decimal point for numeric kinds (0..6; default 2 for number/currency, 1 for percent/compact, 0 for integer). */
  decimals?: number
  /** Plain-text prefix/suffix rendered around the formatted number (never interpreted). */
  prefix?: string
  suffix?: string
  /** Currency override: ISO 4217 code (`USD 1,234.00`) or an explicit symbol (`€1,234.00`). */
  currency?: string
  /** Alias of `currency` accepted from table/chart column specs. */
  unit?: string
  locale?: HelmxLocale
}

export const readDecimals = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 6 ? v : undefined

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

function formatDateTime(ms: number, locale: HelmxLocale, withTime: boolean): string {
  // Hand-rolled instead of Intl: identical output in happy-dom / older runtimes and no locale-data dependency.
  const d = new Date(ms)
  const date = locale === 'zh-CN' ? `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` : `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}/${d.getFullYear()}`
  return withTime ? `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : date
}

const NUMBER_INTL = new Map<string, Intl.NumberFormat>()
/** Locale-grouped fixed-point number (`1,234.50`), cached per locale+decimals. */
function groupedFixed(n: number, locale: HelmxLocale, decimals: number): string {
  const key = `${locale}:${decimals}`
  let fmt = NUMBER_INTL.get(key)
  if (!fmt) {
    fmt = new Intl.NumberFormat(LOCALE_TAG[locale], { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
    NUMBER_INTL.set(key, fmt)
  }
  return fmt.format(roundTo(n, decimals))
}

/** Format one scalar for display; missing/invalid input yields `placeholder` rather than "NaN"/"Invalid Date". */
export function formatSpecValue(value: unknown, options: FormatSpecValueOptions = {}, placeholder = '—'): string {
  const locale = options.locale ?? 'en'
  const format = options.format
  if (format === undefined || format === 'text') {
    // Mirrors spec-normalize's formatSpecText: `undefined` is a missing value, `null` is a shown literal;
    // the explicit `text` kind uses '' for both so exported cells stay empty.
    if (value === undefined || value === null || (typeof value === 'number' && !Number.isFinite(value))) return format === 'text' ? '' : value === null ? 'null' : placeholder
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
  if (format === 'percent' && typeof value === 'string' && PERCENT_SUFFIX_RE.test(value)) {
    // Already a percentage string ("42%") is echoed numerically instead of being multiplied again.
    const n = toFiniteNumber(value.replace(PERCENT_SUFFIX_RE, ''))
    return n === null ? placeholder : wrap(`${groupedFixed(n, locale, clampDecimals(options.decimals, 1))}%`)
  }
  const n = toFiniteNumber(value)
  if (n === null) return placeholder
  switch (format) {
    case 'integer': return wrap(groupedFixed(Math.round(n) === 0 ? 0 : Math.round(n), locale, 0))
    case 'number': return wrap(groupedFixed(n, locale, clampDecimals(options.decimals, 2)))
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
      return wrap(`${groupedFixed(n * 100, locale, clampDecimals(options.decimals, 1))}%`)
    }
    case 'currency': {
      const decimals = clampDecimals(options.decimals, 2)
      const code = (options.currency ?? options.unit)?.trim()
      const sign = n < 0 ? '-' : ''
      const body = groupedFixed(Math.abs(n), locale, decimals)
      if (code !== undefined && code !== '') {
        // An explicit 3-letter ISO code renders as `USD 1,234.00`; anything else is used verbatim as a symbol.
        const isIsoCode = /^[A-Z]{3}$/.test(code)
        return wrap(isIsoCode ? `${code} ${sign}${body}` : `${sign}${code}${body}`)
      }
      return wrap(`${sign}${CURRENCY_SYMBOL[locale]}${body}`)
    }
    default: return wrap(groupedFixed(n, locale, clampDecimals(options.decimals, 2)))
  }
}

/** Compact number for chart axes/tooltips (short, locale-grouped). */
export function formatChartValue(value: unknown, format: SpecValueFormat = 'number', opts: FormatSpecValueOptions = {}): string {
  return formatSpecValue(value, { ...opts, format })
}

/** Signed delta between two numbers (`+12.5` / `-3` / `0`), used by Trend / budget comparisons. */
export function formatSignedDelta(delta: number, decimals = 1): string {
  if (!Number.isFinite(delta)) return '—'
  const rounded = roundTo(Math.abs(delta), decimals)
  if (rounded === 0) return '0'
  return `${delta > 0 ? '+' : '-'}${String(rounded)}`.replace(/\.?0+$/, '')
}

/** Locale-grouped number (`1,234,567`), cached formatter; non-finite yields the placeholder. */
export function formatGroupedNumber(value: unknown, locale: HelmxLocale = 'en', placeholder = '—'): string {
  const n = toFiniteNumber(value)
  if (n === null) return placeholder
  const key = `${locale}:auto`
  let fmt = NUMBER_INTL.get(key)
  if (!fmt) { fmt = new Intl.NumberFormat(LOCALE_TAG[locale], { maximumFractionDigits: 2 }); NUMBER_INTL.set(key, fmt) }
  return fmt.format(n)
}

export const records = (raw: unknown): Record<string, unknown>[] => Array.isArray(raw) ? raw.filter(isRecord) : []

export const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : fallback)

export function formatSpecText(value: unknown): string {
  if (value === undefined) return '—'
  if (value === null) return 'null'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try { return JSON.stringify(value) ?? '—' } catch { return String(value) }
}
