/**
 * Model-facing text for the built-in `edit` tool: a compact, bounded rendering of the already-redacted
 * `ToolEditDiff` (the Web keeps the larger diff from `details`). Pure functions, zero IO.
 */
import type { ToolDiffRow, ToolEditDiff } from '@helmx/protocol'

export const EDIT_MODEL_DIFF_MAX_BYTES = 2_048
export const EDIT_MODEL_DIFF_MAX_ROWS = 30
export const EDIT_MODEL_DIFF_ROW_CHARS = 160

const clipRow = (text: string): string => (text.length <= EDIT_MODEL_DIFF_ROW_CHARS ? text : `${text.slice(0, EDIT_MODEL_DIFF_ROW_CHARS - 1)}…`)

const rowOldLine = (row: ToolDiffRow): number | undefined => (row.kind === 'add' ? undefined : row.oldLine)
const rowNewLine = (row: ToolDiffRow): number | undefined => (row.kind === 'remove' ? undefined : row.newLine)

/** Rows belong to the same hunk while both their old and new line numbers continue the previous row's. */
function splitHunks(rows: readonly ToolDiffRow[]): ToolDiffRow[][] {
  const hunks: ToolDiffRow[][] = []
  let prev: ToolDiffRow | undefined
  for (const row of rows) {
    const last = hunks[hunks.length - 1]
    const continues =
      last !== undefined && prev !== undefined &&
      (rowOldLine(row) === undefined || rowOldLine(prev) === undefined || rowOldLine(row) === rowOldLine(prev)! + 1) &&
      (rowNewLine(row) === undefined || rowNewLine(prev) === undefined || rowNewLine(row) === rowNewLine(prev)! + 1)
    if (!continues) hunks.push([])
    hunks[hunks.length - 1]!.push(row)
    prev = row
  }
  return hunks
}

/** Unified-diff range: `-start,count` (count omitted when 1; a pure insertion anchors to the line before). */
function hunkHeader(rows: readonly ToolDiffRow[]): string {
  const oldRows = rows.map(rowOldLine).filter((n): n is number => n !== undefined)
  const newRows = rows.map(rowNewLine).filter((n): n is number => n !== undefined)
  const range = (start: number, count: number): string => `${start}${count === 1 ? '' : `,${count}`}`
  const oldStart = oldRows[0] ?? Math.max(0, (newRows[0] ?? 1) - 1)
  const newStart = newRows[0] ?? Math.max(0, (oldRows[0] ?? 1) - 1)
  return `@@ -${range(oldStart, oldRows.length)} +${range(newStart, newRows.length)} @@`
}

const formatRow = (row: ToolDiffRow): string => {
  if (row.kind === 'context') return ` ${row.oldLine} ${clipRow(row.text)}`
  if (row.kind === 'remove') return `-${row.oldLine} ${clipRow(row.text)}`
  return `+${row.newLine} ${clipRow(row.text)}`
}

/**
 * Unified-diff-style snippet bounded to ~2 KiB / 30 lines for the model. Returns `undefined` when there is
 * nothing to show (noop). Omitted rows are summarized together with the full +/− counts.
 */
export function formatCompactEditDiff(diff: ToolEditDiff): string | undefined {
  if (diff.rows.length === 0) return undefined
  const out: string[] = []
  let bytes = 0
  let shownRows = 0
  let complete = true
  const push = (line: string): boolean => {
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1
    if (out.length >= EDIT_MODEL_DIFF_MAX_ROWS || bytes + lineBytes > EDIT_MODEL_DIFF_MAX_BYTES) return false
    out.push(line)
    bytes += lineBytes
    return true
  }
  outer: for (const hunk of splitHunks(diff.rows)) {
    if (!push(hunkHeader(hunk))) { complete = false; break }
    for (const row of hunk) {
      if (!push(formatRow(row))) { complete = false; break outer }
      shownRows += 1
    }
  }
  if (!complete || diff.truncated) {
    out.push(`… (${diff.rows.length - shownRows} more diff rows${diff.truncated ? ' / part of the diff' : ''} omitted; +${diff.addedLines} -${diff.removedLines} lines in total)`)
  }
  return out.join('\n')
}

export const editStatsSuffix = (diff: ToolEditDiff): string => `+${diff.addedLines} -${diff.removedLines} lines`
