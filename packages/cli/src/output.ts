/** Output rendering: `--json` preserves exact JSON; human mode resolves LocalizedText and renders aligned tables/KV. */
import { createLocaleTranslator, DEFAULT_HELMX_LOCALE, isPlainObject, parseLocalizedText } from '@helmx/protocol'
import type { Io } from './options.js'

const CELL_LIMIT = 64
const humanDisplayCopy = createLocaleTranslator(DEFAULT_HELMX_LOCALE)

function resolveDisplayCopy(value: unknown): unknown {
  const parsed = parseLocalizedText(value)
  if (parsed !== undefined && typeof parsed !== 'string') return humanDisplayCopy(parsed)
  if (Array.isArray(value)) return value.map(resolveDisplayCopy)
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveDisplayCopy(v)]))
  return value
}

const toCell = (value: unknown): string =>
  value === undefined || value === null
    ? ''
    : typeof value === 'string'
      ? value
      : typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : JSON.stringify(value)

const truncate = (text: string): string => (text.length > CELL_LIMIT ? `${text.slice(0, CELL_LIMIT - 1)}...` : text)

function renderTable(io: Io, headers: readonly string[], cells: string[][]): void {
  const widths = headers.map((header, i) => Math.min(80, Math.max(header.length, ...cells.map((r) => r[i]!.length))))
  io.out(headers.map((header, i) => header.padEnd(widths[i]!)).join('  ') + '\n')
  io.out(widths.map((width) => '-'.repeat(width)).join('  ') + '\n')
  for (const row of cells) io.out(row.map((cell, i) => cell.padEnd(widths[i]!)).join('  ') + '\n')
}

export function printValue(io: Io, value: unknown, json: boolean): void {
  if (json) {
    io.out(`${JSON.stringify(value === undefined ? null : value, null, 2)}\n`)
    return
  }
  const display = resolveDisplayCopy(value)
  if (display === undefined || display === null) return io.out('ok\n')
  if (typeof display === 'string') return printText(io, display)
  if (typeof display === 'number' || typeof display === 'boolean') return io.out(`${display}\n`)
  if (Array.isArray(display)) {
    if (display.length === 0) return io.out('(empty)\n')
    if (display.every((item) => item !== null && typeof item === 'object')) {
      const keys = [...new Set((display as Record<string, unknown>[]).flatMap((row) => Object.keys(row)))]
      if (keys.length === 0) return io.out('(empty)\n')
      return renderTable(io, keys, (display as Record<string, unknown>[]).map((row) => keys.map((k) => truncate(toCell(row[k])))))
    }
    for (const item of display) io.out(`${toCell(item)}\n`)
    return
  }
  const entries = Object.entries(display as Record<string, unknown>)
  if (entries.length === 0) return io.out('(empty)\n')
  const width = Math.max(...entries.map(([key]) => key.length))
  for (const [key, val] of entries) io.out(`${key.padEnd(width)}  ${toCell(val)}\n`)
}

export function resolveDisplayString(value: unknown): string {
  const parsed = parseLocalizedText(value)
  return parsed !== undefined ? (typeof parsed === 'string' ? parsed : humanDisplayCopy(parsed)) : toCell(value)
}

// Preserve order and repeated headings (forwarding has both a listen and a target port).
type TextField<T> = { [K in keyof T]-?: T[K] extends string ? K : never }[keyof T] & string
type TableColumn<T> = TextField<T> | readonly [label: string, value: (row: T) => string]

export function printTableColumns<T>(io: Io, rows: readonly T[], columns: readonly TableColumn<T>[]): void {
  if (rows.length === 0) return io.out('(empty)\n')
  const labels = columns.map(col => typeof col === 'string' ? col : col[0])
  const values = columns.map(col => typeof col === 'string' ? (row: T) => row[col] as string : col[1])
  renderTable(io, labels, rows.map(row => values.map(value => truncate(value(row)))))
}

export function formatTableHuman<T>(
  columns: readonly TableColumn<T>[] | ((rows: readonly T[]) => readonly TableColumn<T>[]),
  unwrap?: (result: unknown) => readonly T[] | undefined,
): (ctx: { io: Io; json: boolean }, result: unknown) => void {
  return (ctx, result) => {
    const rows = unwrap ? unwrap(result) : Array.isArray(result) ? (result as readonly T[]) : undefined
    if (!Array.isArray(rows)) return printValue(ctx.io, result, ctx.json)
    printTableColumns(ctx.io, rows, typeof columns === 'function' ? columns(rows) : columns)
  }
}

export const printText = (io: Io, text: string): void => io.out(text.endsWith('\n') ? text : `${text}\n`)

/** Local commands return an exit status and keep their human banners out of JSON output. */
export function printSuccess(io: Pick<Io, 'out'>, json: boolean | undefined, result: object, lines: () => string[]): number {
  io.out(`${json ? JSON.stringify(result, null, 2) : lines().join('\n')}\n`)
  return 0
}
