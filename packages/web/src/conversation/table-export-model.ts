/**
 * Pure table inspection and RFC-4180 CSV serialization helpers for wide Markdown tables.
 */

export interface TableMetrics {
  readonly rows: number
  readonly cols: number
  readonly csv: string
}

function escapeCsvCell(value: string): string {
  const normalized = value.replace(/\r?\n/g, ' ').trim()
  if (normalized.includes('"') || normalized.includes(',') || normalized.includes('\n')) {
    return `"${normalized.replace(/"/g, '""')}"`
  }
  return normalized
}

/** Extract row/col dimensions and CSV text from a rendered HTMLTableElement. */
export function extractTableMetrics(table: HTMLTableElement | null): TableMetrics {
  if (table === null) return { rows: 0, cols: 0, csv: '' }
  const rowEls = Array.from(table.querySelectorAll('tr'))
  if (rowEls.length === 0) return { rows: 0, cols: 0, csv: '' }
  let maxCols = 0
  const csvRows: string[] = []
  for (const tr of rowEls) {
    const cells = Array.from(tr.querySelectorAll('th, td'))
    if (cells.length > maxCols) maxCols = cells.length
    csvRows.push(cells.map((cell) => escapeCsvCell(cell.textContent ?? '')).join(','))
  }
  return {
    rows: rowEls.length,
    cols: maxCols,
    csv: csvRows.join('\n'),
  }
}
