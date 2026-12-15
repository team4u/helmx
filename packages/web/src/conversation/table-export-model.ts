/** Pure table inspection and RFC-4180 CSV serialization helpers for wide Markdown tables. */
export interface TableMetrics { readonly rows: number; readonly cols: number; readonly csv: string }

function escapeCsvCell(value: string): string {
  const n = value.replace(/\r\n?|\n/g, ' ').trim()
  return n.includes('"') || n.includes(',') ? `"${n.replace(/"/g, '""')}"` : n
}

export function extractTableMetrics(table: HTMLTableElement | null): TableMetrics {
  if (table === null) return { rows: 0, cols: 0, csv: '' }
  const rowEls = Array.from(table.querySelectorAll('tr'))
  if (rowEls.length === 0) return { rows: 0, cols: 0, csv: '' }
  let maxCols = 0
  const csvRows = rowEls.map((tr) => {
    const cells = Array.from(tr.querySelectorAll('th, td'))
    if (cells.length > maxCols) maxCols = cells.length
    return cells.map((c) => escapeCsvCell(c.textContent ?? '')).join(',')
  })
  return { rows: rowEls.length, cols: maxCols, csv: csvRows.join('\n') }
}
