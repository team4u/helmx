/** Output rendering: `--json` preserves exact JSON; human mode renders aligned tables, key-value pairs, or raw text. */
import {
  createLocaleTranslator,
  DEFAULT_HELMX_LOCALE,
  isPlainObject,
  parseLocalizedText,
  type LocaleTranslator,
} from '@helmx/protocol'
import type { Io } from './options.js'

const CELL_LIMIT = 64

/**
 * Human-mode display-copy translator: the CLI keeps no locale state of its
 * own, so per the protocol copy model human output resolves `LocalizedText`
 * with the default locale ('en'); `--json` always keeps the raw shape.
 */
const humanDisplayCopy: LocaleTranslator = createLocaleTranslator(DEFAULT_HELMX_LOCALE)

/**
 * Deep display-copy resolution for human rendering only (never the --json
 * path): values shaped exactly as a LocalizedText map (validated by the
 * shared protocol parser — closed locale keys, string entries) collapse to
 * one display string; arrays and plain records recurse so nested display
 * metadata (plugin summaries, app catalog entries, config schema labels)
 * renders resolved instead of raw `{"en":...}` JSON. Non-plain objects
 * (class instances, Dates) pass through untouched.
 */
function resolveDisplayCopy(value: unknown): unknown {
  const parsed = parseLocalizedText(value)
  if (parsed !== undefined && typeof parsed !== 'string') return humanDisplayCopy(parsed)
  if (Array.isArray(value)) return value.map((item) => resolveDisplayCopy(item))
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) out[key] = resolveDisplayCopy(entry)
    return out
  }
  return value
}

function toCell(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

function truncate(text: string): string {
  return text.length > CELL_LIMIT ? `${text.slice(0, CELL_LIMIT - 1)}...` : text
}

function renderTable(io: Io, headers: readonly string[], cells: string[][]): void {
  const widths = headers.map((header, i) => Math.min(80, Math.max(header.length, ...cells.map((r) => r[i]!.length))))
  io.out(headers.map((header, i) => header.padEnd(widths[i]!)).join('  ') + '\n')
  io.out(widths.map((width) => '-'.repeat(width)).join('  ') + '\n')
  for (const row of cells) {
    io.out(row.map((cell, i) => cell.padEnd(widths[i]!)).join('  ') + '\n')
  }
}

function printTable(io: Io, rows: Record<string, unknown>[]): void {
  const keys: string[] = []
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!keys.includes(key)) keys.push(key)
    }
  }
  if (keys.length === 0) {
    io.out('(empty)\n')
    return
  }
  renderTable(io, keys, rows.map((row) => keys.map((key) => truncate(toCell(row[key])))))
}

/** Unified result output for entities/arrays returned directly by the API. */
export function printValue(io: Io, value: unknown, json: boolean): void {
  if (json) {
    io.out(`${JSON.stringify(value === undefined ? null : value, null, 2)}\n`)
    return
  }
  // human path only: resolve protocol display copy (LocalizedText maps) before
  // rendering; JSON fidelity above is never touched.
  const display = resolveDisplayCopy(value)
  if (display === undefined || display === null) {
    io.out('ok\n')
    return
  }
  if (typeof display === 'string') {
    io.out(display.endsWith('\n') ? display : `${display}\n`)
    return
  }
  if (typeof display === 'number' || typeof display === 'boolean') {
    io.out(`${display}\n`)
    return
  }
  if (Array.isArray(display)) {
    if (display.length === 0) {
      io.out('(empty)\n')
      return
    }
    if (display.every((item) => item !== null && typeof item === 'object')) {
      printTable(io, display as Record<string, unknown>[])
      return
    }
    for (const item of display) io.out(`${toCell(item)}\n`)
    return
  }
  const entries = Object.entries(display as Record<string, unknown>)
  if (entries.length === 0) {
    io.out('(empty)\n')
    return
  }
  const width = Math.max(...entries.map(([key]) => key.length))
  for (const [key, val] of entries) io.out(`${key.padEnd(width)}  ${toCell(val)}\n`)
}

/** Resolve a LocalizedText value (or plain string) into a single human-readable string. */
export function resolveDisplayString(value: unknown): string {
  const parsed = parseLocalizedText(value)
  if (parsed !== undefined) return typeof parsed === 'string' ? parsed : humanDisplayCopy(parsed)
  return toCell(value)
}

export interface TableColumn<T> {
  label: string
  value: (row: T) => string
}

/** Render an aligned human-readable table with curated columns (truncating overly long cells cleanly). */
export function printTableColumns<T>(io: Io, rows: readonly T[], columns: readonly TableColumn<T>[]): void {
  if (rows.length === 0) {
    io.out('(empty)\n')
    return
  }
  renderTable(
    io,
    columns.map((col) => col.label),
    rows.map((row) => columns.map((col) => truncate(col.value(row)))),
  )
}

/**
 * Declarative human-mode table renderer compatible with `CoreCliFormatHuman`.
 * Falls back to `printValue` when the result (or unwrapped array) is not an array.
 */
export function formatTableHuman<T>(
  columns: readonly TableColumn<T>[] | ((rows: readonly T[]) => readonly TableColumn<T>[]),
  unwrap?: (result: unknown) => readonly T[] | undefined,
): (ctx: { io: Io; json: boolean }, result: unknown) => void {
  return (ctx, result) => {
    const rows = unwrap ? unwrap(result) : Array.isArray(result) ? (result as readonly T[]) : undefined
    if (rows === undefined || !Array.isArray(rows)) {
      printValue(ctx.io, result, ctx.json)
      return
    }
    const cols = typeof columns === 'function' ? columns(rows) : columns
    printTableColumns(ctx.io, rows, cols)
  }
}

/** Raw text output (for skills read / text artifacts), ensuring a trailing newline. */
export function printText(io: Io, text: string): void {
  io.out(text.endsWith('\n') ? text : `${text}\n`)
}
