/**
 * Stateless file revision and the reusable numbered-line view shared by the `read` editable view and the
 * `edit` staleness check. Pure functions, zero IO.
 *
 * A revision fingerprints exactly what an exact-match edit runs against: the node, the canonical path on that
 * node, and the complete raw text with UTF-8 BOM and original line breaks intact. The same bytes under another
 * node or path, or any rewrite (even one that only swaps line endings), therefore yield a different revision.
 *
 * The numbered view budgets its complete model text (revision header, numbered lines, continuation line) against
 * the read caps (2000 lines / 50 KiB), which are also the harness's default result bound: a page that exceeded them
 * would have its tail — the continuation line — cut by the harness.
 */
import { createHash } from 'node:crypto'
import { characterEnd } from '@earendil-works/chord/output'

export const FILE_REVISION_HEX_LENGTH = 64
const FILE_REVISION_RE = /^[0-9a-f]{64}$/

/** Opening line of the editable `read` text; `edit` conflict messages reuse it to name a revision. */
export const REVISION_LINE_PREFIX = 'Revision: '

/** How to obtain a fresh revision, for every message that refuses or invalidates an editable view. */
export const EDITABLE_REREAD_HINT = 'Re-read the file with editable: true to get its current Revision.'

export const EDITABLE_PAGE_MAX_LINES = 2000
export const EDITABLE_PAGE_MAX_BYTES = 50 * 1024
/** Bytes kept free for the continuation line so the complete text stays within the byte cap. */
const CONTINUATION_RESERVE_BYTES = 192

const UTF8_BOM = '\uFEFF'
/** `\r\n` before `\r` so CRLF counts as one terminator; the edit engine numbers lines the same way. */
const LINE_TERMINATORS = /\r\n|\r|\n/

const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8')

/**
 * SHA-256 (64 lowercase hex) over the node ID, the canonical path and the full raw content. Node IDs and paths are
 * free-form strings, so the framing is length-prefixed rather than separator-delimited: no split of the same
 * character stream into `(nodeId, path, content)` can be read two ways.
 */
export function fileRevision(nodeId: string, canonicalPath: string, rawContent: string): string {
  const hash = createHash('sha256')
  hash.update(`${nodeId.length}\n${nodeId}\n${canonicalPath.length}\n${canonicalPath}\n`, 'utf8')
  hash.update(rawContent, 'utf8')
  return hash.digest('hex')
}

export function isFileRevision(value: unknown): value is string {
  return typeof value === 'string' && FILE_REVISION_RE.test(value)
}

export function formatRevisionLine(revision: string): string {
  return `${REVISION_LINE_PREFIX}${revision}`
}

/**
 * Lines the way the edit engine numbers them: `\r\n`, `\r` and `\n` all end a line, a trailing terminator ends the
 * last line instead of adding an empty one, an empty file is one empty line, and a leading UTF-8 BOM is hidden (it
 * stays in the raw text the revision covers).
 */
export function splitRawLines(raw: string): string[] {
  const body = raw.startsWith(UTF8_BOM) ? raw.slice(1) : raw
  const lines = body.split(LINE_TERMINATORS)
  // `split` yields a trailing '' only when the body ends with a terminator (an empty body yields a single '').
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

export interface EditablePageRequest {
  offset?: number | undefined
  limit?: number | undefined
}

/** Same shape as the default read's `truncation` details (`READ_TOOL_TRUNCATION_SCHEMA`). */
export interface EditablePageTruncation {
  truncated: true
  truncatedBy: 'lines' | 'bytes'
  totalLines: number
  totalBytes: number
  outputLines: number
  /** UTF-8 bytes of the numbered lines (prefixes included). */
  outputBytes: number
  firstLineExceedsLimit?: true
  maxLines: number
  maxBytes: number
}

export interface EditablePage {
  /** 1-based number of `lines[0]`. */
  startLine: number
  /** Shown lines without their terminators; one partial head of the first line when `firstLineExceedsLimit`. */
  lines: string[]
  totalLines: number
  /** UTF-8 bytes of the whole raw text (file size). */
  totalBytes: number
  /** Present only when the caps (not the caller's `limit`) cut the page. */
  truncation?: EditablePageTruncation
  /** Next `offset` when lines remain after the page. */
  nextOffset?: number
  /** The first line alone did not fit; its full size and the shown size in bytes. */
  firstLineExceedsLimit?: { lineBytes: number; shownBytes: number }
}

export type EditablePageResult = EditablePage | { error: string }

export interface EditablePageLimits {
  maxLines: number
  maxBytes: number
}

const DEFAULT_LIMITS: EditablePageLimits = { maxLines: EDITABLE_PAGE_MAX_LINES, maxBytes: EDITABLE_PAGE_MAX_BYTES }

const numberPrefix = (line: number): string => `${line} | `

/**
 * One page of `raw` starting at the 1-based `offset`, at most `limit` lines, cut on whole lines so the complete
 * numbered text (header, lines, continuation) fits the caps. The one exception mirrors the default read: a first
 * line that cannot fit is shown as its head on a character boundary (`firstLineExceedsLimit`), which still supports
 * exact-match edits of the visible part.
 */
export function paginateRawLines(raw: string, request: EditablePageRequest, limits: EditablePageLimits = DEFAULT_LIMITS): EditablePageResult {
  const { offset, limit } = request
  if (offset !== undefined && !(Number.isInteger(offset) && offset >= 1)) {
    return { error: `invalid_arguments: offset must be a positive integer (1-based line), got ${offset}` }
  }
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1)) {
    return { error: `invalid_arguments: limit must be a positive integer, got ${limit}` }
  }
  const lines = splitRawLines(raw)
  const totalLines = lines.length
  const totalBytes = utf8Bytes(raw)
  const start = (offset ?? 1) - 1
  if (start >= totalLines) return { error: `Offset ${offset} is beyond end of file (${totalLines} lines total)` }

  // The header always takes a line; a page the caps cut also carries a continuation line, which then takes the
  // place of the last content line. Bytes for that line are reserved up front so it always fits.
  const maxContent = Math.max(0, limits.maxLines - 1)
  const capLines = Math.min(maxContent, totalLines - start)
  const requested = limit ?? Number.POSITIVE_INFINITY
  const lineCap = Math.min(requested, capLines)
  const byteCap = Math.max(0, limits.maxBytes - (utf8Bytes(formatRevisionLine('0'.repeat(FILE_REVISION_HEX_LENGTH))) + 1) - CONTINUATION_RESERVE_BYTES)
  const costOf = (index: number): number => utf8Bytes(numberPrefix(index + 1)) + utf8Bytes(lines[index]!) + (index > start ? 1 : 0)

  const prefixBytes = utf8Bytes(numberPrefix(start + 1))
  const firstLineBytes = utf8Bytes(lines[start]!)
  if (prefixBytes + firstLineBytes > byteCap) {
    const head = headWithinBytes(lines[start]!, byteCap - prefixBytes)
    const shownBytes = utf8Bytes(head)
    return {
      startLine: start + 1,
      lines: [head],
      totalLines,
      totalBytes,
      truncation: {
        truncated: true,
        truncatedBy: 'bytes',
        totalLines,
        totalBytes,
        outputLines: 1,
        outputBytes: utf8Bytes(numberPrefix(start + 1) + head),
        firstLineExceedsLimit: true,
        maxLines: limits.maxLines,
        maxBytes: limits.maxBytes,
      },
      ...(start + 1 < totalLines ? { nextOffset: start + 2 } : {}),
      firstLineExceedsLimit: { lineBytes: firstLineBytes, shownBytes },
    }
  }

  let count = 0
  let bytes = 0
  let byteStop = false
  while (count < lineCap) {
    const cost = costOf(start + count)
    if (bytes + cost > byteCap) {
      byteStop = true
      break
    }
    bytes += cost
    count += 1
  }
  const more = start + count < totalLines
  if (more && count > 0 && count === maxContent) {
    count -= 1
    bytes -= costOf(start + count)
  }
  const capped = more && (byteStop || lineCap === capLines)
  return {
    startLine: start + 1,
    lines: lines.slice(start, start + count),
    totalLines,
    totalBytes,
    ...(more ? { nextOffset: start + count + 1 } : {}),
    ...(capped
      ? {
          truncation: {
            truncated: true as const,
            truncatedBy: byteStop ? 'bytes' as const : 'lines' as const,
            totalLines,
            totalBytes,
            outputLines: count,
            outputBytes: bytes,
            maxLines: limits.maxLines,
            maxBytes: limits.maxBytes,
          },
        }
      : {}),
  }
}

/**
 * The leading part of `text` that fits `maxBytes` UTF-8 bytes, cut on a character boundary. Only the head is
 * encoded (a code unit is at least one byte, so `maxBytes + 2` units always reach the boundary), which keeps a
 * multi-megabyte line from being encoded whole.
 */
function headWithinBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const bytes = Buffer.from(text.slice(0, maxBytes + 2), 'utf8')
  return bytes.subarray(0, characterEnd(bytes, Math.min(maxBytes, bytes.length))).toString('utf8')
}

/** `42 | text` for each line, unpadded so the first number is always the line number. */
export function formatNumberedLines(startLine: number, lines: readonly string[]): string {
  return lines.map((line, index) => `${numberPrefix(startLine + index)}${line}`).join('\n')
}

/** Same human sizes as the default read's truncation diagnostics. */
export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

/** Continuation guidance; `undefined` when the page ends the file and nothing was cut. */
export function formatContinuationLine(page: EditablePage): string | undefined {
  const truncation = page.truncation
  if (page.firstLineExceedsLimit !== undefined) {
    const size = formatByteSize(page.firstLineExceedsLimit.lineBytes)
    const shown = formatByteSize(page.firstLineExceedsLimit.shownBytes)
    const partial = `Line ${page.startLine} is ${size}, more than the ${formatByteSize(truncation?.maxBytes ?? EDITABLE_PAGE_MAX_BYTES)} limit; showing its first ${shown} only.`
    return page.nextOffset === undefined ? partial : `${partial} Use offset=${page.nextOffset} to continue after it.`
  }
  if (page.nextOffset === undefined) return undefined
  if (truncation === undefined) {
    return `${page.totalLines - (page.startLine + page.lines.length - 1)} more lines in file. Use offset=${page.nextOffset} to continue.`
  }
  const endLine = page.startLine + page.lines.length - 1
  const limitText = truncation.truncatedBy === 'lines' ? '' : ` (${formatByteSize(truncation.maxBytes)} limit)`
  return `Showing lines ${page.startLine}-${endLine} of ${page.totalLines}${limitText}. Use offset=${page.nextOffset} to continue.`
}

/** The complete model text of an editable page: revision header, numbered lines, continuation line. */
export function formatEditablePage(revision: string, page: EditablePage): string {
  const numbered = formatNumberedLines(page.startLine, page.lines)
  const continuation = formatContinuationLine(page)
  return [formatRevisionLine(revision), numbered, ...(continuation === undefined ? [] : [continuation])].join('\n')
}
