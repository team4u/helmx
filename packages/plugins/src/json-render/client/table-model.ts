/** Pure Table model for builtin:json-render: limits, column/row normalization, sorting, filtering, paging, summary and export serialization (no React). */
import type { HelmxLocale } from '@helmx/ui'
import { evaluateSpecValue } from './evaluator.ts'

export const MAX_TABLE_ROWS = 500
export const MAX_TABLE_COLUMNS = 32
export const MAX_FILTER_ENUM_VALUES = 50
export const MAX_SEARCH_KEYS = 16
export const MAX_EXPAND_FIELDS = 24
export const DEFAULT_PAGE_SIZE = 10
export const MAX_PAGE_SIZE = 200
const MAX_SUMMARY_ROWS = 8
export const MAX_BATCH_ACTIONS = 8

export type CellFormat = 'number' | 'currency' | 'percent' | 'date' | 'bytes' | 'duration' | 'compact' | 'text'
export type SortOrder = 'asc' | 'desc'
export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'err'
export type AggKind = 'sum' | 'avg' | 'count' | 'min' | 'max'
export type FilterOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in'
export type ExportFormat = 'csv' | 'json' | 'markdown'

const CELL_FORMATS = new Set<string>(['number', 'currency', 'percent', 'date', 'bytes', 'duration', 'compact', 'text'])
const AGG_KINDS = new Set<string>(['sum', 'avg', 'count', 'min', 'max'])
const FILTER_OPS = new Set<string>(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in'])
const EXPORT_FORMATS = new Set<string>(['csv', 'json', 'markdown'])
const ALL_FILTER_SENTINELS = new Set<string>(['*', 'all', 'All', 'ALL', 'any', ''])
const BADGE_TONES = new Set<string>(['neutral', 'accent', 'ok', 'warn', 'err'])

export interface ColumnSpec {
  key: string
  label: string
  format: CellFormat
  decimals: number | undefined
  align: 'left' | 'right' | 'center'
  width: string | undefined
  sortable: boolean
  filterable: boolean
  mono: boolean
  badge: { toneMap: ReadonlyMap<string, BadgeTone> } | null
  progress: { max: number | undefined; tone: BadgeTone | undefined } | null
}

export interface SummarySpec { key: string; agg: AggKind; label: string; format: CellFormat | undefined; decimals: number | undefined }
export interface ColumnFilter { op: FilterOp; value: unknown }
export interface TableLimitsNotice { kind: 'rows' | 'columns' | 'rowKey'; message: string }

export interface PaginationSpec { pageSize: number; pageSizeOptions: number[]; showTotal: boolean }
export interface ExternalFilter { field: string; value: unknown; allValue: unknown }

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : fallback)

const SAFE_KEY_RE = /^[A-Za-z_][\w-]{0,63}$/
export const isSafeStateKey = (key: string): boolean => SAFE_KEY_RE.test(key) && key !== '__proto__' && key !== 'constructor' && key !== 'prototype'

/** Read a possibly nested `a.b` path from a row, own-properties only. */
export function readRowPath(row: Record<string, unknown>, path: string): unknown {
  if (path === '') return undefined
  let current: unknown = row
  for (const seg of path.split('.')) {
    if (current === null || current === undefined) return undefined
    if (Array.isArray(current)) {
      const idx = Number(seg)
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined
      current = current[idx]
    } else if (typeof current === 'object') {
      current = Object.prototype.hasOwnProperty.call(current, seg) ? (current as Record<string, unknown>)[seg] : undefined
    } else {
      return undefined
    }
  }
  return current
}

export const isCellFormat = (v: unknown): v is CellFormat => typeof v === 'string' && CELL_FORMATS.has(v)
export const isExportFormat = (v: unknown): v is ExportFormat => typeof v === 'string' && EXPORT_FORMATS.has(v)

const parseWidth = (v: unknown): string | undefined => {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return `${Math.min(600, Math.round(v))}px`
  if (typeof v === 'string' && /^\d{1,4}(px|rem|em|ch|%)$/.test(v.trim())) return v.trim()
  return undefined
}

export function parseColumns(raw: unknown, rowSample: Record<string, unknown> | undefined, locale: HelmxLocale): { columns: ColumnSpec[]; notices: TableLimitsNotice[] } {
  const notices: TableLimitsNotice[] = []
  let list: Array<Record<string, unknown>>
  if (Array.isArray(raw)) {
    list = raw.map(asRecord).filter((c): c is Record<string, unknown> => c !== null && str(c['key']) !== '')
  } else if (rowSample) {
    list = Object.keys(rowSample).map((key) => ({ key }))
  } else {
    list = []
  }
  if (list.length > MAX_TABLE_COLUMNS) {
    list = list.slice(0, MAX_TABLE_COLUMNS)
    notices.push({
      kind: 'columns',
      message: locale === 'zh-CN' ? `列数超过上限，仅显示前 ${MAX_TABLE_COLUMNS} 列` : `Too many columns; only the first ${MAX_TABLE_COLUMNS} are shown`,
    })
  }
  const columns = list.map((c) => {
    const format: CellFormat = isCellFormat(c['format']) ? c['format'] : 'text'
    const decimalsRaw = c['decimals']
    const decimals = typeof decimalsRaw === 'number' && Number.isInteger(decimalsRaw) && decimalsRaw >= 0 && decimalsRaw <= 6 ? decimalsRaw : undefined
    const alignRaw = str(c['align'])
    const numeric = format !== 'text' && format !== 'date'
    const align: ColumnSpec['align'] = alignRaw === 'right' || alignRaw === 'center' ? alignRaw : numeric ? 'right' : 'left'
    const badgeRaw = c['badge']
    let badge: ColumnSpec['badge'] = null
    if (asRecord(badgeRaw)?.['toneMap']) {
      const map = new Map<string, BadgeTone>()
      for (const [k, v] of Object.entries(asRecord(asRecord(badgeRaw)!['toneMap']) ?? {})) {
        if (typeof v === 'string' && BADGE_TONES.has(v)) map.set(k, v as BadgeTone)
      }
      badge = { toneMap: map }
    } else if (badgeRaw === true) badge = { toneMap: new Map<string, BadgeTone>() }
    const progressRaw = asRecord(c['progress'])
    const progress = c['progress'] === true || progressRaw
      ? {
          max: typeof progressRaw?.['max'] === 'number' && Number.isFinite(progressRaw['max']) ? progressRaw['max'] : undefined,
          tone: typeof progressRaw?.['tone'] === 'string' && BADGE_TONES.has(progressRaw['tone']) ? progressRaw['tone'] as BadgeTone : undefined,
        }
      : null
    return {
      key: str(c['key']),
      label: str(c['label'], str(c['key'])),
      format,
      decimals,
      align,
      width: parseWidth(c['width']),
      sortable: c['sortable'] === true,
      filterable: c['filterable'] === true,
      mono: c['mono'] === true || c['monospace'] === true,
      badge,
      progress,
    }
  })
  return { columns, notices }
}

/** Normalize rows: object rows only; cap at MAX_TABLE_ROWS with an explicit notice (never silently truncate). */
export function parseRows(raw: unknown, locale: HelmxLocale): { rows: Record<string, unknown>[]; total: number; notices: TableLimitsNotice[] } {
  const list = Array.isArray(raw) ? raw : []
  const objects = list.map(asRecord).filter((r): r is Record<string, unknown> => r !== null)
  const notices: TableLimitsNotice[] = []
  if (list.length > MAX_TABLE_ROWS) {
    notices.push({
      kind: 'rows',
      message: locale === 'zh-CN'
        ? `共 ${list.length} 行，超过上限 ${MAX_TABLE_ROWS}，仅渲染前 ${MAX_TABLE_ROWS} 行（导出与汇总同样受限）`
        : `${list.length} rows exceed the limit of ${MAX_TABLE_ROWS}; only the first ${MAX_TABLE_ROWS} are rendered (export and summary are limited too)`,
    })
  }
  return { rows: objects.slice(0, MAX_TABLE_ROWS), total: objects.length, notices }
}

/** Resolve a stable row key: `rowKey` field when present and unique, else `id`, `key`, else index. Duplicates fall back to indices (flagged) so keys stay unique. */
export function resolveRowKeys(rows: Record<string, unknown>[], rowKeyProp: unknown): { keys: string[]; duplicate: boolean } {
  const preferred = typeof rowKeyProp === 'string' && rowKeyProp.trim() !== '' ? rowKeyProp.trim() : undefined
  const candidates = preferred ? [preferred] : ['id', 'key']
  for (const field of candidates) {
    const keys: string[] = []
    let usable = true
    for (const row of rows) {
      const v = readRowPath(row, field)
      if (v === undefined || v === null || typeof v === 'object') { usable = false; break }
      keys.push(String(v))
    }
    if (usable && new Set(keys).size === keys.length) return { keys, duplicate: false }
    if (usable && keys.length > 1) return { keys: rows.map((_, i) => String(i)), duplicate: true }
  }
  if (preferred) {
    return { keys: rows.map((_, i) => String(i)), duplicate: true }
  }
  return { keys: rows.map((_, i) => String(i)), duplicate: false }
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

/** Parse a date-ish cell into epoch ms; returns NaN for anything that is not a date/ISO string/epoch number. */
export function toDateMs(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? (v < 1e11 ? v * 1000 : v) : Number.NaN
  if (typeof v !== 'string') return Number.NaN
  const trimmed = v.trim()
  if (!ISO_DATE_RE.test(trimmed)) return Number.NaN
  if (DATE_ONLY_RE.test(trimmed)) return Date.parse(`${trimmed}T00:00:00`)
  return Date.parse(trimmed)
}

export function toNumber(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : Number.NaN
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim().replace(/[,，\s]/g, '').replace(/%$/, ''))
    return Number.isFinite(n) ? n : Number.NaN
  }
  return Number.NaN
}

/** Sort comparator per column format: numeric, date, or locale-aware text; missing values always sort last. */
export function compareCellValues(a: unknown, b: unknown, format: CellFormat, locale: HelmxLocale): number {
  const aMissing = a === undefined || a === null || a === ''
  const bMissing = b === undefined || b === null || b === ''
  if (aMissing && bMissing) return 0
  if (aMissing) return 1
  if (bMissing) return -1
  if (format === 'date') {
    const ta = toDateMs(a)
    const tb = toDateMs(b)
    if (Number.isNaN(ta) || Number.isNaN(tb)) return compareText(formatSpecTextForSort(a), formatSpecTextForSort(b), locale)
    return ta - tb
  }
  if (format !== 'text') {
    const na = toNumber(a)
    const nb = toNumber(b)
    if (Number.isNaN(na) || Number.isNaN(nb)) return compareText(formatSpecTextForSort(a), formatSpecTextForSort(b), locale)
    return na - nb
  }
  const na = toNumber(a)
  const nb = toNumber(b)
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb
  return compareText(formatSpecTextForSort(a), formatSpecTextForSort(b), locale)
}

const formatSpecTextForSort = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v) ?? '')
const collatorCache = new Map<string, Intl.Collator>()
const compareText = (a: string, b: string, locale: HelmxLocale): number => {
  let collator = collatorCache.get(locale)
  if (!collator) {
    collator = new Intl.Collator(locale === 'zh-CN' ? 'zh-Hans-CN' : 'en', { numeric: true, sensitivity: 'base' })
    collatorCache.set(locale, collator)
  }
  return collator.compare(a, b)
}

const SEARCHABLE_FORMATS: ReadonlySet<CellFormat> = new Set<CellFormat>(['text', 'number', 'currency', 'date'])

/** Case-insensitive, diacritic-free substring match over formatted cell text (or raw values when no columns). */
export function matchesSearch(row: Record<string, unknown>, query: string, keys: Array<{ key: string; format: CellFormat }>): boolean {
  const q = query.trim().toLowerCase()
  if (q === '') return true
  const haystack = keys.map(({ key, format }) => {
    const v = readRowPath(row, key)
    if (v === undefined || v === null) return ''
    if (SEARCHABLE_FORMATS.has(format) || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return formatCellForSearch(v, format).toLowerCase()
    return JSON.stringify(v).toLowerCase()
  })
  return haystack.some((text) => text.includes(q))
}

export interface FilterState { op: FilterOp; value: unknown }

/** Column filter predicate supporting eq/ne/gt/gte/lt/lte/in; numeric and date columns compare by typed value. */
export function matchesColumnFilter(row: Record<string, unknown>, key: string, format: CellFormat, filter: FilterState): boolean {
  const v = readRowPath(row, key)
  switch (filter.op) {
    case 'eq': return filter.value instanceof Set ? filter.value.has(cellEnumKey(v)) : cellEquals(v, filter.value, format)
    case 'ne': return !(filter.value instanceof Set ? filter.value.has(cellEnumKey(v)) : cellEquals(v, filter.value, format))
    case 'in': {
      const list = Array.isArray(filter.value) ? filter.value : []
      return list.some((item) => cellEquals(v, item, format))
    }
    case 'gt': case 'gte': case 'lt': case 'lte': {
      const cmp = compareFilterValue(v, filter.value, format)
      if (cmp === null) return false
      if (filter.op === 'gt') return cmp > 0
      if (filter.op === 'gte') return cmp >= 0
      if (filter.op === 'lt') return cmp < 0
      return cmp <= 0
    }
    default: return true
  }
}

const cellEnumKey = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))
const cellEquals = (v: unknown, target: unknown, format: CellFormat): boolean => {
  if (format === 'date') {
    const tv = toDateMs(v)
    const tt = toDateMs(target)
    if (!Number.isNaN(tv) && !Number.isNaN(tt)) return tv === tt
  }
  if (format !== 'text' && format !== 'date') {
    const nv = toNumber(v)
    const nt = toNumber(target)
    if (!Number.isNaN(nv) && !Number.isNaN(nt)) return nv === nt
  }
  return cellEnumKey(v) === cellEnumKey(target)
}
const compareFilterValue = (v: unknown, target: unknown, format: CellFormat): number | null => {
  if (format === 'date') {
    const tv = toDateMs(v)
    const tt = toDateMs(target)
    if (!Number.isNaN(tv) && !Number.isNaN(tt)) return tv - tt
  }
  const nv = toNumber(v)
  const nt = toNumber(target)
  if (!Number.isNaN(nv) && !Number.isNaN(nt)) return nv - nt
  if (typeof v === 'string' && typeof target === 'string') return v.localeCompare(target)
  return null
}

/** External `filter` prop: only rows where `row[field] === value`; `value === allValue` disables the filter. */
export function matchesExternalFilter(row: Record<string, unknown>, external: ExternalFilter | null): boolean {
  if (!external) return true
  const v = readRowPath(row, external.field)
  if (external.value === undefined || external.value === null) return true
  if (external.value === external.allValue) return true
  if (typeof external.value === 'string' && ALL_FILTER_SENTINELS.has(external.value.trim())) return true
  return cellEquals(v, external.value, 'text')
}

/** Enum filter values of a column (unique, capped at MAX_FILTER_ENUM_VALUES; null/undefined are skipped). */
export function enumValues(rows: Record<string, unknown>[], key: string, format: CellFormat): { values: string[]; truncated: boolean } {
  const seen = new Set<string>()
  const out: Array<{ raw: string; label: string }> = []
  for (const row of rows) {
    const v = readRowPath(row, key)
    if (v === undefined || v === null || v === '') continue
    const raw = cellEnumKey(v)
    if (seen.has(raw)) continue
    seen.add(raw)
    out.push({ raw, label: enumLabel(v, format) })
    if (out.length > MAX_FILTER_ENUM_VALUES) return { values: out.slice(0, MAX_FILTER_ENUM_VALUES).map((x) => x.label), truncated: true }
  }
  return { values: out.map((x) => x.label), truncated: false }
}

/** Enum option labels: numbers/booleans keep their raw text, dates show the date part, the rest uses the formatter. */
const enumLabel = (v: unknown, format: CellFormat): string => {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (format === 'date') {
    const ms = toDateMs(v)
    return Number.isNaN(ms) ? String(v) : formatDateMs(ms, 'en', false)
  }
  return formatCellForSearch(v, format)
}

export interface SummaryCell { key: string; label: string; value: number | undefined; kind: AggKind }

/** Compute tfoot summary cells over row fields (visible columns or any row path; count counts non-empty, others ignore non-numeric). */
export function computeSummary(rows: Record<string, unknown>[], columns: ColumnSpec[], rawSummary: unknown): { cells: SummaryCell[]; notices: TableLimitsNotice[] } {
  const notices: TableLimitsNotice[] = []
  if (!Array.isArray(rawSummary)) return { cells: [], notices }
  const list = rawSummary.map(asRecord).filter((s): s is Record<string, unknown> => s !== null && str(s['key']) !== '' && AGG_KINDS.has(str(s['agg'], 'sum')))
  if (list.length > MAX_SUMMARY_ROWS) {
    notices.push({ kind: 'rows', message: `Too many summary definitions; only the first ${MAX_SUMMARY_ROWS} are shown` })
  }
  const cells = list.slice(0, MAX_SUMMARY_ROWS).map((s) => {
    const key = str(s['key'])
    const agg = str(s['agg'], 'sum') as AggKind
    const values = rows.map((row) => readRowPath(row, key))
    let value: number | undefined
    if (agg === 'count') {
      value = values.filter((v) => v !== undefined && v !== null && v !== '').length
    } else {
      const nums = values.map(toNumber).filter((n) => !Number.isNaN(n))
      if (nums.length === 0) value = undefined
      else if (agg === 'sum') value = nums.reduce((a, b) => a + b, 0)
      else if (agg === 'avg') value = nums.reduce((a, b) => a + b, 0) / nums.length
      else if (agg === 'min') value = Math.min(...nums)
      else value = Math.max(...nums)
    }
    return { key, agg, label: str(s['label']), value }
  })
  return { cells: cells.map((c) => ({ key: c.key, label: c.label, value: c.value, kind: c.agg })), notices }
}

/** Parse the `pagination` prop into a normalized spec (clamped to [1, MAX_PAGE_SIZE]). */
export function parsePagination(raw: unknown): PaginationSpec | null {
  if (raw === true) return { pageSize: DEFAULT_PAGE_SIZE, pageSizeOptions: [10, 20, 50, 100], showTotal: true }
  const rec = asRecord(raw)
  if (!rec) return null
  const sizeRaw = rec['pageSize']
  const positive = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.min(MAX_PAGE_SIZE, Math.floor(n)) : undefined)
  const pageSize = positive(sizeRaw) ?? DEFAULT_PAGE_SIZE
  const optionsRaw = Array.isArray(rec['pageSizeOptions']) ? rec['pageSizeOptions'] : [10, 20, 50, 100]
  const pageSizeOptions = [...new Set(optionsRaw.map(positive).filter((n): n is number => n !== undefined))]
  if (pageSizeOptions.length === 0) pageSizeOptions.push(pageSize)
  if (!pageSizeOptions.includes(pageSize)) pageSizeOptions.unshift(pageSize)
  return { pageSize, pageSizeOptions, showTotal: rec['showTotal'] !== false }
}

/** Page slice for the current page (1-based, clamped). */
export function pageSlice<T>(items: T[], page: number, pageSize: number): { slice: T[]; page: number; pageCount: number; start: number; end: number } {
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize))
  const current = Math.min(Math.max(1, page), pageCount)
  const start = items.length === 0 ? 0 : (current - 1) * pageSize
  const slice = items.slice(start, start + pageSize)
  return { slice, page: current, pageCount, start, end: start + slice.length }
}

/** Parse `filters` prop (table-level initial filters). */
export function parseFilters(raw: unknown, columns: ColumnSpec[]): Map<string, FilterState> {
  const out = new Map<string, FilterState>()
  if (!Array.isArray(raw)) return out
  const byKey = new Map(columns.map((c) => [c.key, c]))
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec) continue
    const column = byKey.get(str(rec['key']))
    if (!column) continue
    const op = str(rec['op'], column.format === 'text' || column.format === 'date' ? 'eq' : 'eq')
    const value = evaluateSpecValue(rec['value'], {})
    out.set(column.key, { op: FILTER_OPS.has(op) ? op as FilterOp : 'eq', value })
  }
  return out
}

export function csvEscape(value: string): string {
  const needsQuote = /[",\r\n]/.test(value)
  const guarded = /^[=+\-@\t\r]/.test(value) ? `'${value}` : guardedValue(value)
  return needsQuote ? `"${guarded.replace(/"/g, '""')}"` : guarded
}
const guardedValue = (v: string): string => (/^\s*[=+\-@]/.test(v) ? `'${v}` : v)

/** Serialize rows for export: csv (formula-injection guarded, BOM for Excel), json (array of objects), markdown table. */
export function serializeTableRows(
  rows: Record<string, unknown>[],
  columns: Array<{ key: string; label: string; format: CellFormat; decimals: number | undefined }>,
  format: ExportFormat,
  locale: HelmxLocale,
): string {
  if (format === 'json') return JSON.stringify(projectRows(rows, columns), null, 2)
  if (format === 'markdown') {
    const header = `| ${columns.map((c) => c.label.replace(/\|/g, '\\|')).join(' | ')} |`
    const sep = `| ${columns.map((c) => (c.format === 'text' ? '---' : '---:')).join(' | ')} |`
    const body = rows.map((row) => `| ${columns.map((c) => serializeCell(row, c, locale).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')).join(' | ')} |`)
    return [header, sep, ...body].join('\n')
  }
  const header = columns.map((c) => csvEscape(c.label)).join(',')
  const body = rows.map((row) => columns.map((c) => csvEscape(serializeCell(row, c, locale))).join(','))
  return `\uFEFF${[header, ...body].join('\r\n')}`
}

/** JSON export keeps raw typed values (no formatting) so downstream tools can consume numbers. */
export function projectRows(rows: Record<string, unknown>[], columns: Array<{ key: string; label: string }>): Array<Record<string, unknown>> {
  return rows.map((row) => Object.fromEntries(columns.map((c) => [c.label || c.key, readRowPath(row, c.key)])))
}

const serializeCell = (row: Record<string, unknown>, column: { key: string; format: CellFormat; decimals: number | undefined }, locale: HelmxLocale): string => {
  const v = readRowPath(row, column.key)
  if (v === undefined || v === null) return ''
  if (column.format === 'text') return typeof v === 'string' ? v : JSON.stringify(v) ?? String(v)
  return formatCellForSearch(v, column.format, locale, column.decimals)
}

/* ------------------------------- formatting ------------------------------- */

export type FormatCellOptions = { decimals?: number; locale?: HelmxLocale; unit?: string }
export type FormatCellFn = (value: unknown, format: CellFormat, opts?: FormatCellOptions) => string
let formatCellImpl: FormatCellFn = defaultFormatCell

/** Swap in @data's shared formatter (same signature); falls back to the built-in one until wired. */
export function registerFormatCell(fn: FormatCellFn): void { formatCellImpl = fn }

export function formatCellForSearch(value: unknown, format: CellFormat, locale: HelmxLocale = 'en', decimals?: number): string {
  return formatCellImpl(value, format, { locale, decimals })
}

const digitGroup = (n: number, locale: HelmxLocale, decimals: number): string =>
  n.toLocaleString(locale === 'zh-CN' ? 'zh-CN' : 'en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
const roundTo = (n: number, decimals: number): number => Math.round(n * 10 ** decimals) / 10 ** decimals

export function defaultFormatCell(value: unknown, format: CellFormat, opts: FormatCellOptions = {}): string {
  const locale = opts.locale ?? 'en'
  const raw = value
  if (raw === undefined || raw === null) return '—'
  const n = toNumber(raw)
  const decimals = opts.decimals ?? (format === 'percent' ? 1 : 2)
  switch (format) {
    case 'number': case 'compact': {
      if (Number.isNaN(n)) return typeof raw === 'string' ? raw : String(raw)
      if (format === 'compact') return compactNumber(n, locale)
      return digitGroup(n, locale, decimals)
    }
    case 'currency': {
      if (Number.isNaN(n)) return typeof raw === 'string' ? raw : String(raw)
      const abs = Math.abs(n)
      const body = abs >= 1e12 ? `${digitGroup(n / 1e12, locale, decimals)}T` : abs >= 1e9 ? `${digitGroup(n / 1e9, locale, decimals)}B` : abs >= 1e6 ? `${digitGroup(n / 1e6, locale, decimals)}M` : digitGroup(n, locale, decimals)
      return `${opts.unit ?? '¥'}${body}`
    }
    case 'percent': {
      if (Number.isNaN(n)) return typeof raw === 'string' ? raw : String(raw)
      const pct = typeof raw === 'string' && raw.trim().endsWith('%') ? n : n * 100
      return `${digitGroup(pct, locale, decimals)}%`
    }
    case 'date': {
      const ms = toDateMs(raw)
      if (Number.isNaN(ms)) return typeof raw === 'string' ? raw : String(raw)
      return formatDateMs(ms, locale)
    }
    case 'bytes': {
      if (Number.isNaN(n) || n < 0) return typeof raw === 'string' ? raw : String(raw)
      if (n < 1024) return `${Math.round(n)} B`
      const units = ['KiB', 'MiB', 'GiB', 'TiB']
      let value = n
      let unit = 'B'
      for (const u of units) {
        if (value < 1024) break
        value /= 1024
        unit = u
      }
      return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`
    }
    case 'duration': {
      if (Number.isNaN(n) || n < 0) return typeof raw === 'string' ? raw : String(raw)
      return formatDurationMsLocal(n)
    }
    default: {
      return typeof raw === 'string' ? raw : typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : JSON.stringify(raw) ?? '—'
    }
  }
}

const compactNumber = (n: number, locale: HelmxLocale): string => {
  const abs = Math.abs(n)
  if (abs >= 1e9) return `${roundTo(n / 1e9, 1)}${locale === 'zh-CN' ? '十亿' : 'B'}`
  if (abs >= 1e6) return `${roundTo(n / 1e6, 1)}${locale === 'zh-CN' ? '百万' : 'M'}`
  if (abs >= 1e3) return `${roundTo(n / 1e3, 1)}${locale === 'zh-CN' ? '千' : 'K'}`
  return String(n)
}

export function formatDateMs(ms: number, locale: HelmxLocale, withTime = true): string {
  const d = new Date(ms)
  const pad = (x: number) => String(x).padStart(2, '0')
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  if (!withTime) return date
  return `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatDurationMsLocal(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`
  const total = Math.round(ms / 1000)
  if (total < 3600) return `${Math.floor(total / 60)}m${total % 60}s`
  return `${Math.floor(total / 3600)}h${Math.floor((total % 3600) / 60)}m`
}

/** Infer a Badge tone from a status-like value (ok/err/warn/neutral). */
export function inferBadgeTone(value: unknown): BadgeTone {
  const v = String(value ?? '').trim().toLowerCase()
  if (v === '') return 'neutral'
  if (/^(ok|done|success|succeeded|pass(ed)?|online|active|running|healthy|completed|已?完成|正常|在线|运行中|成功)$/.test(v)) return v === 'running' || v === 'active' ? 'accent' : 'ok'
  if (/^(fail(ed|ure)?|error|err|offline|down|异常|失败|离线|错误)$/.test(v)) return 'err'
  if (/^(warn(ing)?|pending|queued|blocked|degraded|告警|待处理|阻塞|降级)$/.test(v)) return 'warn'
  return 'neutral'
}

/* ------------------------------- selection ------------------------------- */

/** Toggle one key in an immutable selection set. */
export function toggleSelection(selected: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(selected)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

/** Filter selection to keys that still exist after a refresh (drop stale keys). */
export function pruneSelection(selected: ReadonlySet<string>, validKeys: ReadonlySet<string>): ReadonlySet<string> {
  const next = new Set<string>()
  for (const k of selected) if (validKeys.has(k)) next.add(k)
  return next
}

export interface BatchActionSpec { label: string; icon: string | undefined; variant: 'primary' | 'secondary' | 'danger' | 'ghost'; action: unknown; confirm: string | undefined }
