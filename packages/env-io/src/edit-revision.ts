import { createHash } from 'node:crypto'
import type { Infer, READ_TOOL_TRUNCATION_SCHEMA } from '@helmx/protocol'
import { diffArrays } from 'diff'
import type { NormalizedTextEditOperation, TextEditRange } from './text-edit.js'

export const EDITABLE_PAGE_MAX_LINES = 2_000
export const EDITABLE_PAGE_MAX_BYTES = 50 * 1024
export const formatRevisionLine = (revision: string) => `Revision: ${revision}`
// The harness caps the entire tool response, including both the header and pagination guidance.
const CONTENT_BYTES = EDITABLE_PAGE_MAX_BYTES - Buffer.byteLength(formatRevisionLine('0'.repeat(64))) - 1 - 192

/** Length framing keeps paths containing separators unambiguous. Hash the raw BOM and EOLs too. */
export function fileRevision(nodeId: string, canonicalPath: string, rawContent: string): string {
  return createHash('sha256')
    .update(`${nodeId.length}\n${nodeId}\n${canonicalPath.length}\n${canonicalPath}\n`)
    .update(rawContent).digest('hex')
}

export function containsRedactions(raw: string, redact: (s: string) => string): boolean {
  if (redact(raw) !== raw) return true
  if (!raw.includes('\r')) return false
  const normalized = raw.replace(/\r\n?/g, '\n')
  return redact(normalized) !== normalized
}

export function splitRawLines(raw: string): string[] {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r\n?|\n/)
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  return lines
}

export interface EditableProjection {
  text: string
  protectedRanges: readonly TextEditRange[]
}

/** Capture can collapse several rows into one reference. Keep the original line coordinates, using only captured text for display. */
export function projectEditableText(raw: string, captured: string): EditableProjection {
  if (raw === captured) return { text: raw, protectedRanges: [] }
  const original = splitRawLines(raw)
  const visible = splitRawLines(captured)
  const rawLength = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').length
  if (original.length === visible.length) {
    const protectedRanges: TextEditRange[] = []
    let start = 0
    for (let i = 0; i < original.length; i++) {
      const end = Math.min(rawLength, start + original[i]!.length + 1)
      if (original[i] !== visible[i]) {
        const previous = protectedRanges.at(-1)
        if (previous?.end === start) protectedRanges[protectedRanges.length - 1] = { start: previous.start, end }
        else protectedRanges.push({ start, end })
      }
      start = end
    }
    return { text: captured, protectedRanges }
  }
  const changes = diffArrays(original, visible, { maxEditLength: 2_000, timeout: 250 })
  const rows: string[] = []
  const protectedRanges: TextEditRange[] = []
  let offset = 0
  let removed: string[] = [], added: string[] = []
  const length = (lines: string[]) => lines.reduce((sum, line) => sum + line.length + 1, 0)
  const flush = () => {
    if (removed.length === 0) { added = []; return }
    const end = Math.min(rawLength, offset + length(removed))
    protectedRanges.push({ start: offset, end })
    for (let i = 0; i < removed.length; i++) rows.push(added.length <= removed.length ? added[i] ?? '[PROTECTED]' : '[PROTECTED]')
    offset = end
    removed = []; added = []
  }
  for (const change of changes ?? [{ removed: true, value: original }]) {
    if (change.removed) removed = change.value
    else if (change.added) added = change.value
    else {
      flush()
      for (const line of change.value) rows.push(line)
      offset += length(change.value)
    }
  }
  flush()
  const trailingBreak = /[\r\n]$/.test(raw) || rows.at(-1) === '' && rows.length > 1
  return { text: rows.join('\n') + (trailingBreak ? '\n' : ''), protectedRanges }
}

const prefix = (line: number) => `${line} | `
const rowSize = (line: number, text: string) => prefix(line).length + Buffer.byteLength(text)
export const lineFitsView = (line: number, text: string) => rowSize(line, text) <= CONTENT_BYTES

export interface EditablePage {
  startLine: number
  lines: string[]
  totalLines: number
  totalBytes: number
  truncation?: Infer<typeof READ_TOOL_TRUNCATION_SCHEMA>
  nextOffset?: number
}

export function paginateRawLines(raw: string, request: { offset?: number; limit?: number }): EditablePage | { error: string } {
  const { offset = 1, limit = Number.MAX_SAFE_INTEGER } = request
  if (!Number.isSafeInteger(offset) || offset < 1) return { error: `invalid_arguments: offset must be a positive integer (1-based line), got ${offset}` }
  if (!Number.isSafeInteger(limit) || limit < 1) return { error: `invalid_arguments: limit must be a positive integer, got ${limit}` }
  const lines = splitRawLines(raw)
  const totalLines = lines.length
  if (offset > totalLines) return { error: `Offset ${offset} is beyond end of file (${totalLines} lines total)` }
  const start = offset - 1
  const remaining = totalLines - start
  const maxLines = EDITABLE_PAGE_MAX_LINES
  const maxBytes = EDITABLE_PAGE_MAX_BYTES
  const requested = Math.min(remaining, limit)
  const cap = Math.min(requested, remaining > maxLines - 1 ? maxLines - 2 : maxLines - 1)
  let count = 0, bytes = 0
  for (; count < cap; count++) {
    const size = rowSize(offset + count, lines[start + count]!) + Number(count > 0)
    if (bytes + size > CONTENT_BYTES) break
    bytes += size
  }
  if (count === 0) {
    const more = remaining > 1 ? ` Use offset=${offset + 1} to continue after it.` : ''
    return { error: `editable_unavailable: Line ${offset} is too long for a complete editable row. Use default read and an exact text edit.${more}` }
  }
  const totalBytes = Buffer.byteLength(raw)
  return {
    startLine: offset, lines: lines.slice(start, start + count), totalBytes, totalLines,
    ...(count < remaining ? { nextOffset: offset + count } : {}),
    ...(count < requested ? { truncation: {
      truncated: true, truncatedBy: count < cap ? 'bytes' : 'lines', totalLines, totalBytes,
      outputLines: count, outputBytes: bytes, maxLines, maxBytes,
    } } : {}),
  }
}

export function formatNumberedLines(startLine: number, lines: readonly string[]): string {
  return lines.map((line, index) => `${prefix(startLine + index)}${line}`).join('\n')
}

export function formatEditablePage(revision: string, page: EditablePage): string {
  const text = [formatRevisionLine(revision), formatNumberedLines(page.startLine, page.lines)]
  if (page.nextOffset !== undefined) {
    const limit = page.truncation?.truncatedBy === 'bytes' ? ` (${(EDITABLE_PAGE_MAX_BYTES / 1024).toFixed(1)}KB limit)` : ''
    const info = page.truncation ? `Showing lines ${page.startLine}-${page.nextOffset - 1} of ${page.totalLines}${limit}`
      : `${page.totalLines - page.nextOffset + 1} more lines in file`
    text.push(`${info}. Use offset=${page.nextOffset} to continue.`)
  }
  return text.join('\n')
}

export function editableRevision(nodeId: string, path: string, raw: string, redact: (text: string) => string): string | undefined {
  return raw.includes('\0') || containsRedactions(raw, redact) ? undefined : fileRevision(nodeId, path, raw)
}

type EditSnapshotError =
  | { code: 'unsafe_snapshot'; message: string; line?: number }
  | { code: 'revision_conflict'; message: string; line: number; startLine: number; numberedContent: string; revision: string }

export function checkEditSnapshot(
  raw: string, nodeId: string, path: string, expected: string | undefined,
  ops: readonly NormalizedTextEditOperation[], redact: (text: string) => string, projection?: EditableProjection,
): EditSnapshotError | undefined {
  const revision = projection === undefined ? editableRevision(nodeId, path, raw, redact)
    : raw.includes('\0') ? undefined : fileRevision(nodeId, path, raw)
  if (revision === undefined) return { code: 'unsafe_snapshot', message: projection ? 'Versioned editing requires UTF-8 text without NUL bytes.' : 'Versioned editing requires unredacted UTF-8 text.' }
  if (revision !== expected) {
    const lines = splitRawLines(projection?.text ?? raw)
    const op = ops.find((item) => 'start' in item || 'before' in item || 'after' in item)
    const anchor = !op ? 1 : 'start' in op ? op.start : 'before' in op ? op.before : op.after
    const line = Math.min(lines.length, anchor)
    const startLine = Math.max(1, line - 2)
    const rows = lines.slice(startLine - 1, line + 2).map((text) => text.length > 180 ? '[long line omitted]' : text)
    return {
      code: 'revision_conflict', line, startLine, revision, numberedContent: formatNumberedLines(startLine, rows),
      message: 'File changed concurrently or the revision belongs to another target. Nothing was written.',
    }
  }
  let lines: string[] | undefined
  for (const op of ops) {
    if (!('start' in op) || 'oldText' in op) continue
    lines ??= splitRawLines(projection?.text ?? raw)
    for (let line = op.start; line <= Math.min(op.end, lines.length); line++) {
      if (!lineFitsView(line, lines[line - 1]!)) {
        return { code: 'unsafe_snapshot', line, message: `Line ${line} exceeds the editable view. Use an exact text match.` }
      }
    }
  }
  return undefined
}
