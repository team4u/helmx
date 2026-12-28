/**
 * Pure text-editing engine (zero IO; shared by the `@helmx/kernel` `edit` tool and `@helmx/envfabric`
 * `ScopedNodeFs.editText`).
 *
 * Every operation is planned against the same original snapshot and applied once with unified offsets.
 * Four strictly mutually exclusive forms:
 *   - `{ oldText, newText, replaceAll?, allowEmbeddedMatch? }`                 exact text replacement (whole file);
 *   - `{ start, end, oldText, newText, replaceAll?, allowEmbeddedMatch? }`     exact text replacement inside a line range;
 *   - `{ start, end, newText }`                                                whole-line replacement (`""` deletes the lines);
 *   - `{ before, text }` / `{ after, text }`                                   directed whole-line insertion.
 * Line numbers are 1-based and inclusive; an empty file is one empty line. Whole-line text treats a trailing
 * newline as the terminator of its last line and otherwise preserves the file's original EOF newline state
 * (lines followed by more content are always terminated).
 *
 * Writes are exact-match only after unifying line endings (CRLF / CR -> LF): `oldText` must appear verbatim.
 * Unicode normalization (NFKC, smart quotes, dashes, Unicode / trailing whitespace) is used only to
 * *diagnose* near misses and propose retryable text — it never selects a write location. Preserves BOM and
 * per-line mixed endings, plans every operation against the original snapshot, and enforces atomic batch
 * disjointness plus the identifier-boundary guard on `replaceAll`.
 */
import type { ScopedFsTextEdit } from '@helmx/protocol'
import { lineNumberAt, scanLineStarts } from './text-lines.js'
import { diagnoseAmbiguousText, diagnoseMissingText } from './text-edit-diagnostics.js'

type Match = Extract<ScopedFsTextEdit, { readonly oldText: string }>
export type TextEditOperation = ScopedFsTextEdit
export type NormalizedTextEditOperation = Required<Match> | Exclude<TextEditOperation, Match>

export interface TextEditReplacedSpan {
  readonly matchOffset: number
  readonly replacedLength: number
  readonly insertedLength: number
}

export interface TextEditRange {
  readonly start: number
  readonly end: number
}

export type TextEditErrorCode = 'not_found' | 'ambiguous' | 'overlap' | 'embedded_match' | 'invalid_args' | 'protected_range'

export type TextEditHintKind =
  | 'embedded_identifier'
  | 'trailing_whitespace'
  | 'indentation'
  | 'unicode_space'
  | 'zero_width'
  | 'smart_quote'
  | 'dash'
  | 'fullwidth'
  | 'nfkc'
  | 'character'

/** One high-confidence character-level difference between the file and `oldText` (diagnostic only). */
export interface TextEditHint {
  readonly kind: TextEditHintKind
  /** 1-based file line of the difference. */
  readonly line: number
  /** 1-based UTF-16 column of the difference within that file line. */
  readonly column: number
  readonly message: string
  readonly fileCodePoints: readonly string[]
  readonly oldTextCodePoints: readonly string[]
}

export interface TextEditNotFoundDiagnostic {
  /** 1-based file line / UTF-16 column of the first differing character. */
  readonly line: number
  readonly column: number
  /** Inclusive end of the closest candidate's 1-based line range. */
  readonly endLine: number
  readonly fileSnippet: string
  readonly expectedSnippet: string
  /** The candidate equals `oldText` once diagnostic normalization is applied (only whitespace / Unicode look-alikes differ). */
  readonly normalizedMatch: boolean
  /** Real file text of lines [line, endLine] (LF-joined, redacted, bounded): a directly retryable `oldText`. */
  readonly fileText?: string
  readonly hints: readonly TextEditHint[]
  readonly unicodeClues: readonly string[]
}

export interface TextEditAmbiguousMatch {
  readonly line: number
  readonly endLine: number
  /** Minimal surrounding context that makes this occurrence unique in the file (LF, redacted, clipped); absent when none was found within the growth budget. */
  readonly distinguishingOldText?: string
}

export interface TextEditError {
  readonly code: TextEditErrorCode
  readonly message: string
  readonly editIndex?: number
  readonly matchCount?: number
  readonly matchLines?: readonly number[]
  readonly matches?: readonly TextEditAmbiguousMatch[]
  readonly conflictingEditIndex?: number
  readonly line?: number
  readonly surroundingToken?: string
  readonly closestMatch?: TextEditNotFoundDiagnostic
}

export type ExtractTextEditOperationsResult =
  | { readonly ok: true; readonly operations: NormalizedTextEditOperation[]; readonly revision?: string }
  | { readonly ok: false; readonly error: TextEditError }

export interface ApplyTextEditsOptions {
  readonly displayPath?: string
  readonly redact?: (text: string) => string
  /**
   * Line-number operations (`{start, end, ...}`, `{before, text}`, `{after, text}`) are rejected by default:
   * they are only meaningful against the exact snapshot the caller read, so the caller must verify the
   * request's `revision` against that snapshot before opting in.
   */
  readonly allowLineOperations?: boolean
  /** Opaque ranges in LF-normalized original text. Replacements may cover a whole range. */
  readonly protectedRanges?: readonly TextEditRange[]
  /** Already-protected LF text used only for error locations and hints. */
  readonly diagnosticText?: string
}

export type ApplyTextEditsResult =
  | {
      readonly ok: true
      readonly updatedContent: string
      readonly lfOriginal: string
      readonly lfUpdated: string
      readonly appliedSpans: TextEditReplacedSpan[]
      /** Inserted ranges in updatedContent, after restoring the original line endings and BOM. */
      readonly insertedRanges: readonly TextEditRange[]
      readonly totalReplacements: number
      /** `false` when the result is byte-identical to the input (callers may skip the write). */
      readonly changed: boolean
    }
  | { readonly ok: false; readonly error: TextEditError }

const MAX_MATCHES_SHOWN = 4
const IDENTIFIER_CHAR_RE = /^[\p{ID_Continue}$]$/u
const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/* ---------------------------------------------------------------------------------------------
 * Argument normalization: exactly one of the four edit forms per record (strict mutual exclusion).
 * ------------------------------------------------------------------------------------------- */

export const FILE_REVISION_RE = /^[0-9a-f]{64}$/
const OP_KEYS = ['oldText', 'newText', 'replaceAll', 'allowEmbeddedMatch', 'start', 'end', 'before', 'after', 'text'] as const
type OpKey = (typeof OP_KEYS)[number]
const OP_FLAG_KEYS = ['replaceAll', 'allowEmbeddedMatch'] as const
const EDIT_FORMS = '{oldText, newText}, {start, end, newText}, {start, end, oldText, newText}, {before, text} or {after, text}'

const isPositiveSafeInteger = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0

const invalidEditArgs = (detail: string, editIndex?: number): { ok: false; error: TextEditError } => ({
  ok: false,
  error: {
    code: 'invalid_args',
    message: `invalid_edit_args: ${detail}`,
    ...(editIndex !== undefined ? { editIndex } : {}),
  },
})

type NormalizedOperationResult = { ok: true; op: NormalizedTextEditOperation } | { ok: false; error: TextEditError }

/** Validate one edit record and normalize it into exactly one of the four forms (`undefined` counts as absent). */
function normalizeOperation(record: Record<string, unknown>, label: string, editIndex: number | undefined): NormalizedOperationResult {
  const fail = (detail: string) => invalidEditArgs(`${label}: ${detail}`, editIndex)
  const extra = Object.keys(record).find((key) => !OP_KEYS.includes(key as OpKey) && !(editIndex === undefined && ['path', 'artifact', 'revision'].includes(key)))
  if (extra) return fail(`unexpected property ${extra}`)
  for (const key of ['text', 'newText', 'oldText']) {
    const value = record[key]
    if (typeof value === 'string' && /[\u0000\uD800-\uDFFF]/u.test(value)) return fail(`${key} must be valid Unicode text without NUL`)
  }
  for (const flag of OP_FLAG_KEYS) {
    if (record[flag] !== undefined && typeof record[flag] !== 'boolean') return invalidEditArgs(`${label}.${flag} must be a boolean`, editIndex)
  }

  // Directed insertion: { before | after, text }
  const { before, after, text } = record
  if (before !== undefined || after !== undefined || text !== undefined) {
    const present = OP_KEYS.filter((k) => record[k] !== undefined)
    const foreign = present.filter((k) => !['before', 'after', 'text'].includes(k))
    if (foreign.length) {
      const own = present.filter((k) => !foreign.includes(k))
      return fail(`{${foreign.join(', ')}} cannot be combined with {${own.join(', ')}}; use exactly one edit form: ${EDIT_FORMS}`)
    }
    if (before !== undefined && after !== undefined) return fail('provide exactly one of before / after, not both')
    if (before === undefined && after === undefined) return fail('provide before or after (1-based line number)')
    const anchorKey = before !== undefined ? 'before' : 'after'
    const anchor = before ?? after
    if (!isPositiveSafeInteger(anchor)) return fail(`${anchorKey} must be a positive safe integer line number`)
    if (!isNonEmptyString(text)) return fail('text must be a non-empty string')
    return { ok: true, op: before !== undefined ? { before: anchor, text } : { after: anchor, text } }
  }

  // Line-anchored forms: { start, end, newText } or { start, end, oldText, newText }
  const { start, end, oldText, newText } = record
  if (start !== undefined || end !== undefined) {
    if (start === undefined || end === undefined) return fail('start and end must be provided together (1-based inclusive line numbers)')
    if (!isPositiveSafeInteger(start)) return fail('start must be a positive safe integer line number')
    if (!isPositiveSafeInteger(end)) return fail('end must be a positive safe integer line number')
    if (start > end) return fail(`start (${start}) must not be greater than end (${end})`)
    if (oldText === undefined) {
      if (OP_FLAG_KEYS.some((key) => record[key] !== undefined)) {
        return fail('replaceAll / allowEmbeddedMatch only apply to oldText matching; remove them or provide oldText')
      }
      if (typeof newText !== 'string') return fail('provide newText ("" to delete the lines)')
      return { ok: true, op: { start, end, newText } }
    }
  }

  // Exact text replacement, optionally scoped to a validated line range.
  if (!isNonEmptyString(oldText)) return fail('oldText must be a non-empty string')
  if (typeof newText !== 'string') return fail('newText must be a string')
  const match = { oldText, newText, replaceAll: record['replaceAll'] === true, allowEmbeddedMatch: record['allowEmbeddedMatch'] === true }
  return { ok: true, op: start === undefined ? match : { start, end, ...match } }
}

/** Operations addressed by line number; valid only against the exact snapshot the caller read. */
const isLineOperation = (op: NormalizedTextEditOperation): boolean => 'start' in op || 'before' in op || 'after' in op

const isSingleEditCandidate = (v: unknown): v is Record<string, unknown> =>
  isPlainRecord(v) && OP_KEYS.some((k) => v[k] !== undefined)

/** Repair malformed `edits` shapes models emit (JSON-stringified array/object or single object). */
export function prepareEditArguments(input: unknown): unknown {
  if (!isPlainRecord(input)) return input
  const copy: Record<string, unknown> = { ...input }
  if (typeof copy['edits'] === 'string') {
    try {
      const parsed: unknown = JSON.parse(copy['edits'])
      if (Array.isArray(parsed)) copy['edits'] = parsed
      else if (isSingleEditCandidate(parsed)) copy['edits'] = [parsed]
    } catch {
      // Falls through to `extractEditOperations` validation.
    }
  } else if (isSingleEditCandidate(copy['edits'])) {
    copy['edits'] = [copy['edits']]
  }
  return copy
}

/**
 * Validate and normalize a request: top-level `path` / `artifact` / `revision` plus either a single edit or
 * `edits[]` (never both). `revision` (sha256 of the file snapshot, 64 lowercase hex) is mandatory whenever
 * any operation is addressed by line number; the snapshot itself is verified by the caller.
 */
export function extractEditOperations(rawInput: unknown): ExtractTextEditOperationsResult {
  const prepared = prepareEditArguments(rawInput)
  if (!isPlainRecord(prepared)) return invalidEditArgs('input must be an object')
  if (Object.keys(prepared).some((key) => !OP_KEYS.includes(key as OpKey) && !['path', 'artifact', 'revision', 'edits'].includes(key))) return invalidEditArgs('unexpected edit field')
  const hasTopOp = OP_KEYS.some((k) => prepared[k] !== undefined)
  const hasEdits = prepared['edits'] !== undefined
  if (hasTopOp && hasEdits) return invalidEditArgs('provide either top-level oldText/newText or edits[], not both')
  const revision = prepared['revision']
  if (revision !== undefined && (typeof revision !== 'string' || !FILE_REVISION_RE.test(revision))) {
    return invalidEditArgs('revision must be the sha256 of the file snapshot (64 lowercase hex characters)')
  }
  const parsed = normalizeBatch(hasEdits ? prepared['edits'] : [prepared], hasEdits ? 'batch' : 'top')
  if (!parsed.ok) return parsed
  const { operations } = parsed
  if (revision === undefined && operations.some(isLineOperation)) {
    return invalidEditArgs('revision (sha256 of the file snapshot, 64 lowercase hex) is required for line-number edits (start/end/before/after)')
  }
  return { ok: true, operations, ...(revision !== undefined ? { revision } : {}) }
}

const toLF = (text: string): string => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')

function normalizeBatch(items: unknown, mode: 'top' | 'batch' | 'apply'): ExtractTextEditOperationsResult {
  if (!Array.isArray(items) || items.length === 0) return invalidEditArgs('edits must be a non-empty array of replacements')
  const operations: NormalizedTextEditOperation[] = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const label = mode === 'batch' || items.length > 1 ? `edits[${i}]` : 'edit'
    if (!isPlainRecord(item)) return invalidEditArgs(`${label} must be an object`, i)
    const parsed = normalizeOperation(item, label, mode === 'top' ? undefined : i)
    if (!parsed.ok) return parsed
    operations.push(parsed.op)
  }
  return { ok: true, operations }
}

function countNewlines(text: string, start: number, end: number): number {
  let count = 0
  for (let i = start; i < end; i += 1) if (text.charCodeAt(i) === 10) count += 1
  return count
}

function restorePerLineSeparators(
  lfOriginal: string,
  baseSeparators: readonly string[],
  replacements: readonly PlannedReplacement[],
  bom: string,
): { updatedContent: string; insertedRanges: TextEditRange[] } {
  const dominantEnding = baseSeparators[0] ?? '\n'
  const parts: string[] = [bom]
  const insertedRanges: TextEditRange[] = []
  let origCursor = 0, sepCursor = 0, size = bom.length
  const push = (part: string) => { parts.push(part); size += part.length }
  const emit = (text: string, nextSeparator: () => string): void => {
    let cursor = 0
    for (let pos = text.indexOf('\n'); pos >= 0; pos = text.indexOf('\n', cursor)) {
      if (pos > cursor) push(text.slice(cursor, pos))
      const ending = nextSeparator()
      // Adjacent CR and LF from separate lines would collapse into a single CRLF on the next read.
      push(ending === '\n' && parts.at(-1) === '\r' ? '\r\n' : ending)
      cursor = pos + 1
    }
    if (cursor < text.length) push(text.slice(cursor))
  }
  const originalSeparator = () => baseSeparators[sepCursor++] ?? dominantEnding
  for (const r of replacements) {
    emit(lfOriginal.slice(origCursor, r.offset), originalSeparator)
    const spanNl = countNewlines(lfOriginal, r.offset, r.offset + r.length)
    let index = sepCursor
    const last = sepCursor + Math.max(0, spanNl - 1)
    const start = size
    emit(r.replacementText, () => baseSeparators[Math.min(index++, last)] ?? baseSeparators[sepCursor - 1] ?? dominantEnding)
    insertedRanges.push({ start, end: size })
    origCursor = r.offset + r.length
    sepCursor += spanNl
  }
  emit(lfOriginal.slice(origCursor), originalSeparator)
  return { updatedContent: parts.join(''), insertedRanges }
}

function findOccurrences(haystack: string, needle: string, step: number, limit = Infinity): number[] {
  if (needle === '') return []
  const offsets: number[] = []
  for (let pos = haystack.indexOf(needle); pos !== -1 && offsets.length < limit; pos = haystack.indexOf(needle, pos + step)) {
    offsets.push(pos)
  }
  return offsets
}

function firstCodePointOf(text: string): string {
  const cp = text.codePointAt(0)
  return cp === undefined ? '' : String.fromCodePoint(cp)
}

function codePointBefore(text: string, offset: number): string {
  if (offset <= 0) return ''
  const last = text.charCodeAt(offset - 1)
  if (last >= 0xdc00 && last <= 0xdfff && offset >= 2) {
    const prev = text.charCodeAt(offset - 2)
    if (prev >= 0xd800 && prev <= 0xdbff) return text.slice(offset - 2, offset)
  }
  return text[offset - 1]!
}

function extractSurroundingToken(text: string, start: number, end: number): string {
  let left = start
  while (left > 0) {
    const cp = codePointBefore(text, left)
    if (!IDENTIFIER_CHAR_RE.test(cp)) break
    left -= cp.length
  }
  let right = end
  while (right < text.length) {
    const cp = firstCodePointOf(text.slice(right))
    if (!cp || !IDENTIFIER_CHAR_RE.test(cp)) break
    right += cp.length
  }
  const token = text.slice(left, right)
  return token.length > 80 ? `${token.slice(0, 77)}...` : token
}

function checkMatchIsolation(
  editIndex: number,
  haystack: string,
  lineStarts: readonly number[],
  spans: ReadonlyArray<{ offset: number; length: number }>,
  previewSource: string,
  redact: (text: string) => string,
  safeSource: () => string,
): TextEditError | undefined {
  const checkLeft = IDENTIFIER_CHAR_RE.test(firstCodePointOf(previewSource))
  const checkRight = IDENTIFIER_CHAR_RE.test(codePointBefore(previewSource, previewSource.length))
  if (!checkLeft && !checkRight) return undefined
  for (const { offset: start, length } of spans) {
    const end = start + length
    if (
      (checkLeft && IDENTIFIER_CHAR_RE.test(codePointBefore(haystack, start))) ||
      (checkRight && IDENTIFIER_CHAR_RE.test(firstCodePointOf(haystack.slice(end))))
    ) {
      const line = lineNumberAt(lineStarts, start)
      const token = safeSource() === haystack ? extractSurroundingToken(haystack, start, end) : '[REDACTED]'
      const singleLinePreview = (redact(previewSource).split('\n')[0] ?? '').slice(0, 60)
      return {
        code: 'embedded_match',
        editIndex,
        line,
        surroundingToken: token,
        message:
          `replaceAll match for "${singleLinePreview}" at line ${line} is embedded inside ` +
          `identifier "${token}". Include surrounding context or pass allowEmbeddedMatch: true if substring replacement is intended.`,
      }
    }
  }
  return undefined
}

interface PlannedReplacement {
  readonly editIndex: number
  readonly offset: number
  readonly length: number
  readonly replacementText: string
}

interface LineRegion {
  readonly start: number
  readonly end: number
  readonly regionStart: number
  readonly regionEnd: number
}

type PlannedOperation = { ok: true; replacements: PlannedReplacement[] } | { ok: false; error: TextEditError }
/**
 * Whole-line text semantics: a trailing newline terminates the last line. Without one, the file's original
 * EOF newline state is preserved (`""` deletes); lines followed by more content are always terminated.
 */
function completeLineBlock(text: string, atEof: boolean, lfOriginal: string): string {
  if (text === '' || text.endsWith('\n')) return text
  return atEof && !lfOriginal.endsWith('\n') ? text : `${text}\n`
}

const labelsOf = (editIndex: number, totalOps: number): { item: string; needle: string } =>
  totalOps === 1 ? { item: 'edit', needle: 'oldText' } : { item: `edits[${editIndex}]`, needle: `edits[${editIndex}].oldText` }

/** First occurrence of `needle` that touches the region without lying fully inside it (diagnostic only). */
function firstStraddlingOccurrence(lfOriginal: string, needle: string, region: LineRegion): number {
  const windowStart = Math.max(0, region.regionStart - needle.length + 1)
  const windowEnd = Math.min(lfOriginal.length, region.regionEnd + needle.length - 1)
  const window = lfOriginal.slice(windowStart, windowEnd)
  for (let pos = window.indexOf(needle); pos !== -1; pos = window.indexOf(needle, pos + 1)) {
    const offset = windowStart + pos
    if (offset < region.regionEnd && offset + needle.length > region.regionStart) return offset
  }
  return -1
}

interface EditSnapshot {
  lfOriginal: string
  lineStarts: readonly number[]
  displayPath: string
  redact: (text: string) => string
  safeSource: () => string
}

function planOperation(snapshot: EditSnapshot, editIndex: number, op: NormalizedTextEditOperation, totalOps: number): PlannedOperation {
  const { lfOriginal, lineStarts, displayPath } = snapshot
  const { item, needle: label } = labelsOf(editIndex, totalOps)
  const lineCount = lineStarts.length
  const beyondEnd = (anchor: string, value: number) => invalidEditArgs(
    `${item}: ${anchor} ${value} is beyond the end of ${displayPath} (${lineCount} line${lineCount === 1 ? '' : 's'}); use 1-${lineCount}`,
    editIndex,
  )
  const block = (offset: number, length: number, text: string, atEof: boolean): PlannedOperation => ({
    ok: true,
    replacements: [{ editIndex, offset, length, replacementText: completeLineBlock(text, atEof, lfOriginal) }],
  })
  if ('text' in op) {
    const before = 'before' in op
    const line = before ? op.before : op.after
    if (line > lineCount) return beyondEnd(before ? 'before' : 'after', line)
    // Line `before` still follows the block. Only an insertion after the last line can reach EOF.
    const atEof = !before && line === lineCount
    const offset = atEof ? lfOriginal.length : lineStarts[before ? line - 1 : line]!
    // An unterminated last line must be closed before a block appended at EOF.
    const prefix = atEof && !lfOriginal.endsWith('\n') ? '\n' : ''
    return block(offset, 0, prefix + toLF(op.text), atEof)
  }

  // Convert inclusive lines to offsets once, including any terminator of the last line in the range.
  let region: LineRegion | undefined
  if ('start' in op) {
    const { start, end } = op
    if (start > lineCount) return beyondEnd('start', start)
    if (end > lineCount) return beyondEnd('end', end)
    // A range through the file's last line preserves its EOF newline state.
    const atEof = end === lineCount
    const regionStart = lineStarts[start - 1]!
    const regionEnd = atEof ? lfOriginal.length : lineStarts[end]!
    if (!('oldText' in op)) return block(regionStart, regionEnd - regionStart, toLF(op.newText), atEof)
    region = { start, end, regionStart, regionEnd }
  }
  return planTextReplacement(snapshot, editIndex, op, label, region)
}

function planTextReplacement(snapshot: EditSnapshot, editIndex: number, op: Required<Match>, label: string, region?: LineRegion): PlannedOperation {
  const { lfOriginal, lineStarts, displayPath, redact, safeSource } = snapshot
  const { replaceAll, allowEmbeddedMatch } = op
  const needle = toLF(op.oldText)
  const newText = toLF(op.newText)
  const base = region?.regionStart ?? 0
  const haystack = region ? lfOriginal.slice(base, region.regionEnd) : lfOriginal
  const where = region ? `${displayPath} (lines ${region.start}-${region.end})` : displayPath

  // Writes are exact-only: the needle must occur verbatim (fully inside the range when one is given).
  const spans = findOccurrences(haystack, needle, replaceAll ? needle.length : 1).map((offset) => ({
    offset: offset + base,
    length: needle.length,
  }))
  if (spans.length === 0 && region !== undefined) {
    const straddling = firstStraddlingOccurrence(lfOriginal, needle, region)
    if (straddling !== -1) {
      const line = lineNumberAt(lineStarts, straddling)
      return {
        ok: false,
        error: {
          code: 'not_found',
          editIndex,
          matchLines: [line],
          message:
            `${label} is not fully inside lines ${region.start}-${region.end} of ${displayPath}: it matches at line ${line} ` +
            `but crosses the range boundary (edit rejected). Adjust start/end to cover the whole match.`,
        },
      }
    }
    const elsewhere = findOccurrences(lfOriginal, needle, 1, MAX_MATCHES_SHOWN)
    if (elsewhere.length > 0) {
      const lines = [...new Set(elsewhere.map((offset) => lineNumberAt(lineStarts, offset)))]
      return {
        ok: false,
        error: {
          code: 'not_found',
          editIndex,
          matchLines: lines,
          message:
            `${label} was not found inside lines ${region.start}-${region.end} of ${displayPath} (edit rejected). ` +
            `It occurs at line ${lines.join(', ')} outside the range; adjust start/end or use plain oldText/newText.`,
        },
      }
    }
  }
  if (!spans.length || (!replaceAll && spans.length > 1)) {
    const safe = safeSource()
    const expected = redact(toLF(redact(op.oldText)))
    const redacted = safe !== lfOriginal || expected !== needle
    const firstLine = region?.start ?? 1
    const visible = region ? safe.split('\n').slice(firstLine - 1, region.end).join('\n') : safe
    if (!spans.length) {
      return { ok: false, error: diagnoseMissingText(editIndex, visible, expected, label, where, firstLine, redacted) }
    }
    const locations = spans.slice(0, MAX_MATCHES_SHOWN).map(({ offset, length }) => ({
      line: lineNumberAt(lineStarts, offset), endLine: lineNumberAt(lineStarts, offset + length - 1),
    }))
    return { ok: false, error: diagnoseAmbiguousText(editIndex, visible, expected, label, where, firstLine, locations, spans.length, redacted) }
  }
  if (replaceAll && !allowEmbeddedMatch) {
    const isolationErr = checkMatchIsolation(editIndex, lfOriginal, lineStarts, spans, needle, redact, safeSource)
    if (isolationErr !== undefined) return { ok: false, error: isolationErr }
  }
  return {
    ok: true,
    replacements: spans.map((s) => ({ editIndex, offset: s.offset, length: s.length, replacementText: newText })),
  }
}

/**
 * Match (exactly) and apply all operations atomically against `rawContent`, preserving BOM and per-line
 * separators. Every operation is planned against the same original snapshot; line-number operations are
 * rejected unless the caller opts in (see `ApplyTextEditsOptions.allowLineOperations`).
 */
export function applyTextEdits(
  rawContent: string,
  operations: readonly TextEditOperation[],
  options: ApplyTextEditsOptions = {},
): ApplyTextEditsResult {
  const parsed = normalizeBatch(operations, 'apply')
  if (!parsed.ok) return parsed
  const normalized = parsed.operations
  if (options.allowLineOperations !== true) {
    const lineIndex = normalized.findIndex(isLineOperation)
    if (lineIndex !== -1) {
      return invalidEditArgs(
        `${labelsOf(lineIndex, normalized.length).item}: line-number edits (start/end/before/after) are not allowed here; ` +
          'this path only supports exact-text replacements ({oldText, newText})',
        lineIndex,
      )
    }
  }

  const displayPath = options.displayPath ?? '<text>'
  const redact = options.redact ?? ((text: string) => text)
  const bom = rawContent.startsWith('\uFEFF') ? '\uFEFF' : ''
  const rawNoBom = bom ? rawContent.slice(1) : rawContent
  const baseSeparators = rawNoBom.match(/\r\n?|\n/g) ?? []
  const lfOriginal = toLF(rawNoBom)
  const lineStarts = scanLineStarts(lfOriginal)
  const safeSource = () => options.diagnosticText ?? redact(toLF(redact(rawContent).replace(/^\uFEFF/, '')))

  const snapshot = { lfOriginal, lineStarts, displayPath, redact, safeSource }
  const allReplacements: PlannedReplacement[] = []
  for (let i = 0; i < normalized.length; i += 1) {
    const planned = planOperation(snapshot, i, normalized[i]!, normalized.length)
    if (!planned.ok) return planned
    for (const replacement of planned.replacements) allReplacements.push(replacement)
  }

  // A boundary insertion appears before the replacement starting at the same offset.
  allReplacements.sort((a, b) => a.offset - b.offset || a.length - b.length)
  for (let i = 1; i < allReplacements.length; i += 1) {
    const prev = allReplacements[i - 1]!
    const curr = allReplacements[i]!
    const samePoint = prev.offset === curr.offset && prev.length === 0 && curr.length === 0
    if (samePoint || prev.offset + prev.length > curr.offset) {
      const prevLabel =
        prev.editIndex === curr.editIndex
          ? `edits[${prev.editIndex}] matches`
          : `edits[${prev.editIndex}] and edits[${curr.editIndex}]`
      return {
        ok: false,
        error: {
          code: 'overlap',
          editIndex: prev.editIndex,
          conflictingEditIndex: curr.editIndex,
          message: samePoint
            ? `${prevLabel} insert at the same position in ${displayPath} (merge into a single edit)`
            : `${prevLabel} overlap in ${displayPath} (merge adjacent changes into a single edit)`,
        },
      }
    }
  }

  for (const replacement of allReplacements) {
    const { offset, length } = replacement
    const end = offset + length
    const splitsProtected = options.protectedRanges?.some((range) =>
      offset < range.end && end > range.start && (offset > range.start || end < range.end),
    )
    if (splitsProtected) {
      return { ok: false, error: { code: 'protected_range', editIndex: replacement.editIndex,
        message: 'This edit splits protected content. Replace the complete protected line range or edit a different line.' } }
    }
  }

  const { updatedContent, insertedRanges } = restorePerLineSeparators(lfOriginal, baseSeparators, allReplacements, bom)

  return {
    ok: true,
    updatedContent,
    lfOriginal,
    lfUpdated: toLF(updatedContent.slice(bom.length)),
    insertedRanges,
    appliedSpans: allReplacements.map((r) => ({
      matchOffset: r.offset,
      replacedLength: r.length,
      insertedLength: r.replacementText.length,
    })),
    totalReplacements: allReplacements.length,
    changed: updatedContent !== rawContent,
  }
}
