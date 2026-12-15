/**
 * @json-render data export (CSV / Markdown / JSON) + copy serialization.
 * Why: `data:export` must produce files that open safely in spreadsheet apps, so every *string* CSV cell is
 * neutralised against formula injection (`=`, `+`, `-`, `@`, tab/CR leading), filenames are reduced to a portable
 * ASCII stem, and the data is normalised to a flat row/column table once so all three formats share one shape.
 * Genuine finite numbers (raw numbers, numeric strings, and cells of a numeric-formatted column) are written
 * unquoted and unguarded so spreadsheets keep them computable — including negatives like `-2` and `-¥2.00`'s
 * raw `-2`; the guard only ever applies to non-numeric text.
 */
import { formatSpecValue, isSpecValueFormat, toEpochMs, toFiniteNumber, type SpecValueFormat } from './data-format.ts'
import {
  EXPORT_FORMATS, MAX_EXPORT_BYTES, MAX_EXPORT_CELL_LENGTH, MAX_EXPORT_CELLS, NUMERIC_VALUE_FORMATS,
  extensionFor, isExportFormat, mimeTypeFor, type ExportFormat,
} from '../data-contract.ts'

// Re-exported for callers that import everything from this module (single source: data-contract.ts).
export { EXPORT_FORMATS, MAX_EXPORT_BYTES, MAX_EXPORT_CELL_LENGTH, MAX_EXPORT_CELLS, extensionFor, isExportFormat, mimeTypeFor, type ExportFormat }

export class ExportError extends Error {
  constructor(message: string) { super(message); this.name = 'ExportError' }
}

export interface ExportColumn { key: string; label?: string; format?: SpecValueFormat; decimals?: number }

export interface ExportOptions {
  format: ExportFormat
  /** Explicit columns (`"key"` shorthand or `{ key, label?, format?, decimals? }`); omitted -> inferred from the data. */
  columns?: ReadonlyArray<ExportColumn | string>
  filename?: string
  locale?: 'en' | 'zh-CN'
  /** Title line for Markdown (`# Title`) and JSON metadata; never written into CSV. */
  title?: string
  /**
   * CSV numeric-column cell source: `'raw'` (default) writes the raw finite number so spreadsheets can compute
   * (`-2`, `0.42`); `'formatted'` writes the display string (`-¥2.00`, `42.0%`), still unguarded because the
   * raw value is known numeric. Markdown always uses formatted text; JSON always keeps raw values.
   */
  numericCells?: 'raw' | 'formatted'
}

export interface FlatTable {
  columns: Array<{ key: string; label: string; format?: SpecValueFormat; decimals?: number }>
  rows: Array<Record<string, unknown>>
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * Normalise export data to `{ columns, rows }`:
 *  - array of objects -> rows (column order = first-seen key order across rows)
 *  - single object -> one row of its primitive/array leaves (nested objects JSON-encoded)
 *  - `{ columns, rows }` -> used as-is
 *  - array of scalars -> single `value` column
 */
export function flattenExportData(data: unknown, columns?: readonly (ExportColumn | string)[]): FlatTable {
  const declared = columns?.map(parseColumn)
  if (isRecord(data) && Array.isArray(data['rows']) && (declared !== undefined || Array.isArray(data['columns']) || !('columns' in data))) {
    const cols = declared ?? (Array.isArray(data['columns']) ? (data['columns'] as unknown[]).map(parseColumn) : undefined)
    return toFlatTable(data['rows'], cols)
  }
  if (isRecord(data) && Array.isArray(data['columns']) && Array.isArray(data['rows'])) return toFlatTable(data['rows'], (data['columns'] as unknown[]).map(parseColumn))
  return toFlatTable(data, declared)
}

const parseColumn = (raw: unknown): ExportColumn | null => {
  if (typeof raw === 'string') return raw.trim() === '' ? null : { key: raw }
  if (!isRecord(raw) || typeof raw['key'] !== 'string' || raw['key'] === '') return null
  const format = raw['format']
  const decimals = raw['decimals']
  return {
    key: raw['key'],
    ...(typeof raw['label'] === 'string' ? { label: raw['label'] } : {}),
    ...(isSpecValueFormat(format) ? { format } : {}),
    ...(typeof decimals === 'number' ? { decimals } : {}),
  }
}

export type NumericCellMode = 'raw' | 'formatted'

/** Raw finite number behind a cell when its column is numeric-formatted (or it is already a number); else `null`. */
export const rawNumericCell = (value: unknown, col: { format?: SpecValueFormat }): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (col.format !== undefined && NUMERIC_VALUE_FORMATS.has(col.format)) return toFiniteNumber(value)
  return null
}

const pad2 = (n: number): string => String(n).padStart(2, '0')
/** Machine-readable ISO form of a date/datetime cell (`2024-05-01`, `2024-05-01T09:07`) for raw CSV export. */
const isoDateCell = (value: unknown, withTime: boolean): string | null => {
  const ms = toEpochMs(value)
  if (ms === null) return null
  const d = new Date(ms)
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  return withTime ? `${date}T${pad2(d.getHours())}:${pad2(d.getMinutes())}` : date
}

const encodeCell = (value: unknown, col: { format?: SpecValueFormat; decimals?: number }, locale: 'en' | 'zh-CN', numeric: NumericCellMode = 'formatted'): string => {
  if (col.format !== undefined) {
    if (numeric === 'raw') {
      const n = rawNumericCell(value, col)
      if (n !== null) return String(n)
      if (col.format === 'date' || col.format === 'datetime') { const iso = isoDateCell(value, col.format === 'datetime'); if (iso !== null) return iso }
    }
    const text = formatSpecValue(value, { format: col.format, decimals: col.decimals, locale }, '')
    // A non-numeric value in a numeric/date column must not vanish from the export: fall back to its raw text (guarded as text).
    return text === '' && value !== undefined && value !== null && value !== '' ? (typeof value === 'object' ? JSON.stringify(value) : String(value)) : text
  }
  if (value === undefined || value === null) return ''
  if (typeof value === 'object') { try { return JSON.stringify(value) } catch { return String(value) } }
  return String(value)
}

/** Guard only non-numeric text: numbers, numeric strings of numeric columns and parsed dates stay computable. */
const csvCell = (raw: unknown, text: string, col: { format?: SpecValueFormat }, guard: boolean): string => {
  const isDateCol = col.format === 'date' || col.format === 'datetime'
  const numeric = typeof raw === 'number' || rawNumericCell(raw, col) !== null || (isDateCol && toEpochMs(raw) !== null)
  return csvQuote(guard && !numeric ? escapeCsvFormula(text) : text)
}

function toFlatTable(data: unknown, declared?: ReadonlyArray<ExportColumn | null>): FlatTable {
  const explicit = declared?.filter((c): c is ExportColumn => c !== null)
  let rows: Array<Record<string, unknown>>
  if (Array.isArray(data)) {
    if (data.every((item) => isRecord(item))) rows = data as Array<Record<string, unknown>>
    else rows = data.map((item) => ({ value: item }))
  } else if (isRecord(data)) {
    rows = [flattenObject(data)]
  } else if (data === undefined || data === null) {
    rows = []
  } else {
    rows = [{ value: data }]
  }

  let columns: FlatTable['columns']
  if (explicit !== undefined && explicit.length > 0) {
    columns = explicit.map((c) => ({ key: c.key, label: c.label ?? c.key, ...(c.format !== undefined ? { format: c.format } : {}), ...(c.decimals !== undefined ? { decimals: c.decimals } : {}) }))
  } else {
    const order: string[] = []
    for (const row of rows) for (const k of Object.keys(row)) if (!order.includes(k)) order.push(k)
    columns = order.map((k) => ({ key: k, label: k }))
  }
  const cells = columns.length * Math.max(1, rows.length)
  if (cells > MAX_EXPORT_CELLS) throw new ExportError(`export exceeds the cell limit (${MAX_EXPORT_CELLS} cells)`)
  return { columns, rows }
}

/** Nested object -> single row: only *leaf* objects (no nested object/array values) are expanded to dotted keys, so recursion
 * is bounded at 2 levels; anything deeper is JSON-encoded so CSV stays rectangular. */
function flattenObject(obj: Record<string, unknown>, prefix = ''): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix === '' ? k : `${prefix}.${k}`
    const isLeafObject = isRecord(v) && Object.keys(v).length > 0 && !Object.values(v).some((x) => isRecord(x) || Array.isArray(x))
    if (isLeafObject) Object.assign(out, flattenObject(v, key))
    else out[key] = v
  }
  return out
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

const FORMULA_LEAD_RE = /^[\s]*[=+\-@]/
const DANGEROUS_LEAD_RE = /^[\t\r]/

/** Neutralise spreadsheet formulas while preserving the visible text: prefix a leading `= + - @` (after whitespace) with `'`. */
export function escapeCsvFormula(text: string): string {
  let out = text
  if (DANGEROUS_LEAD_RE.test(out)) out = `'${out}`
  else if (FORMULA_LEAD_RE.test(out)) out = `'${out}`
  return out
}

export function csvQuote(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** UTF-8 BOM so Excel opens CJK/CSV text correctly; `parseCsv` strips it. */
export const CSV_BOM = '\uFEFF'

export function toCsv(
  table: FlatTable,
  options: { locale?: 'en' | 'zh-CN'; formulaGuard?: boolean; bom?: boolean; numericCells?: NumericCellMode } = {},
): string {
  const locale = options.locale ?? 'en'
  const guard = options.formulaGuard !== false
  const numeric = options.numericCells ?? 'raw'
  const header = table.columns.map((c) => csvQuote(c.label)).join(',')
  const lines = [header]
  for (const row of table.rows) {
    const cells = table.columns.map((col) => {
      const raw = row[col.key]
      let text = encodeCell(raw, col, locale, numeric)
      if (text.length > MAX_EXPORT_CELL_LENGTH) text = `${text.slice(0, MAX_EXPORT_CELL_LENGTH)}…`
      return csvCell(raw, text, col, guard)
    })
    lines.push(cells.join(','))
  }
  const csv = `${options.bom === false ? '' : CSV_BOM}${lines.join('\r\n')}`
  assertExportSize(csv)
  return csv
}

export interface CsvParseOptions { formulaGuard?: boolean }
/** Minimal RFC 4180 parser for tests and the workbench "paste CSV" path; returns rows of strings. */
export function parseCsv(text: string, _options: CsvParseOptions = {}): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  const src = text.startsWith(CSV_BOM) ? text.slice(1) : text
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!
    if (inQuotes) {
      if (ch === '"') { if (src[i + 1] === '"') { cell += '"'; i++ } else inQuotes = false }
      else cell += ch
    } else if (ch === '"') inQuotes = true
    else if (ch === ',') { row.push(cell); cell = '' }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = '' }
    else if (ch === '\r') { if (src[i + 1] !== '\n') { row.push(cell); rows.push(row); row = []; cell = '' } }
    else cell += ch
  }
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row) }
  return rows
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

const escapeMarkdownCell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')

export function toMarkdown(table: FlatTable, options: { title?: string; locale?: 'en' | 'zh-CN' } = {}): string {
  const locale = options.locale ?? 'en'
  const lines: string[] = []
  if (options.title) lines.push(`# ${options.title.replace(/\r?\n/g, ' ')}`, '')
  if (table.columns.length === 0) { lines.push(options.locale === 'zh-CN' ? '（无数据）' : '(no data)'); return lines.join('\n') }
  lines.push(`| ${table.columns.map((c) => escapeMarkdownCell(c.label)).join(' | ')} |`)
  lines.push(`| ${table.columns.map(() => '---').join(' | ')} |`)
  for (const row of table.rows) {
    lines.push(`| ${table.columns.map((col) => escapeMarkdownCell(encodeCell(row[col.key], col, locale))).join(' | ')} |`)
  }
  const md = lines.join('\n')
  assertExportSize(md)
  return md
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

export function toJson(table: FlatTable, options: { title?: string; pretty?: boolean } = {}): string {
  const payload = options.title ? { title: options.title, columns: table.columns.map((c) => c.label), rows: table.rows } : table.rows
  let json: string
  try { json = JSON.stringify(payload, null, options.pretty === false ? undefined : 2) ?? '[]' } catch (err) { throw new ExportError(`cannot serialize export data: ${err instanceof Error ? err.message : String(err)}`) }
  assertExportSize(json)
  return json
}

function assertExportSize(text: string): void {
  if (text.length > MAX_EXPORT_BYTES) throw new ExportError(`export exceeds the size limit (${MAX_EXPORT_BYTES} bytes)`)
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export interface ExportResult {
  format: ExportFormat
  filename: string
  mimeType: string
  text: string
  columns: FlatTable['columns']
  rowCount: number
}

/** Serialize `data` for `data:export`; throws `ExportError` on unsupported shapes or budget overflow. */
export function serializeExport(data: unknown, options: ExportOptions): ExportResult {
  const table = flattenExportData(data, options.columns)
  const locale = options.locale ?? 'en'
  const text = options.format === 'csv' ? toCsv(table, { locale, numericCells: options.numericCells })
    : options.format === 'markdown' ? toMarkdown(table, { title: options.title, locale })
    : toJson(table, { title: options.title })
  return {
    format: options.format,
    filename: `${safeExportFilename(options.filename, options.title)}${extensionFor(options.format)}`,
    mimeType: mimeTypeFor(options.format),
    text,
    columns: table.columns,
    rowCount: table.rows.length,
  }
}


/** Portable filename stem: ASCII letters/digits/`-`/`_`, max 64 chars, reserved device names and dot/trailing-space tricks removed. */
export function safeExportFilename(raw: unknown, fallback = 'export'): string {
  let stem = typeof raw === 'string' ? raw : ''
  stem = stem.normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 64).replace(/[-.]+$/g, '')
  if (stem === '') stem = fallback.replace(/[^\w-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 64)
  if (stem === '') stem = 'export'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) stem = `_${stem}`
  return stem
}

/** Blob-free download helper (DOM only); kept separate so pure serialization stays testable in Node. */
export function downloadExport(result: ExportResult, doc: Pick<Document, 'createElement' | 'body'> = document): void {
  const blob = new Blob([result.text], { type: result.mimeType })
  const url = URL.createObjectURL(blob)
  const a = doc.createElement('a')
  a.href = url
  a.download = result.filename
  a.rel = 'noopener'
  doc.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

/** Clipboard text for "copy as …": CSV is copied verbatim (with the formula guard intact so pasting into sheets is safe). */
export async function copyExportText(result: ExportResult, writeText?: (text: string) => Promise<void>): Promise<boolean> {
  try {
    if (writeText) { await writeText(result.text); return true }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) { await navigator.clipboard.writeText(result.text); return true }
    return false
  } catch { return false }
}
