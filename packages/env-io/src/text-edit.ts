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
import { diagnoseAmbiguousText, diagnoseMissingText } from './text-edit-diagnostics.js'

type LineEnding = '\r\n' | '\n' | '\r'

export interface TextEditReplaceOperation {
  readonly oldText: string
  readonly newText: string
  readonly replaceAll?: boolean
  readonly allowEmbeddedMatch?: boolean
}

/** Replace whole lines `[start, end]` (1-based, inclusive) with `newText` (`""` deletes the lines). */
export interface TextEditLinesOperation {
  readonly start: number
  readonly end: number
  readonly newText: string
}

/** Insert `text` as whole line(s) before or after a 1-based line (exactly one of `before` / `after`). */
export interface TextEditInsertOperation {
  readonly before?: number
  readonly after?: number
  readonly text: string
}

/** Exact text replacement restricted to lines `[start, end]` (1-based, inclusive). */
export interface TextEditRangeReplaceOperation {
  readonly start: number
  readonly end: number
  readonly oldText: string
  readonly newText: string
  readonly replaceAll?: boolean
  readonly allowEmbeddedMatch?: boolean
}

export type TextEditOperation =
  | TextEditReplaceOperation
  | TextEditLinesOperation
  | TextEditInsertOperation
  | TextEditRangeReplaceOperation

export interface NormalizedTextEditReplaceOperation {
  readonly oldText: string
  readonly newText: string
  readonly replaceAll: boolean
  readonly allowEmbeddedMatch: boolean
}

export interface NormalizedTextEditLinesOperation {
  readonly start: number
  readonly end: number
  readonly newText: string
}

export interface NormalizedTextEditInsertBeforeOperation {
  readonly before: number
  readonly text: string
}

export interface NormalizedTextEditInsertAfterOperation {
  readonly after: number
  readonly text: string
}

export interface NormalizedTextEditRangeReplaceOperation {
  readonly start: number
  readonly end: number
  readonly oldText: string
  readonly newText: string
  readonly replaceAll: boolean
  readonly allowEmbeddedMatch: boolean
}

export type NormalizedTextEditOperation =
  | NormalizedTextEditReplaceOperation
  | NormalizedTextEditLinesOperation
  | NormalizedTextEditInsertBeforeOperation
  | NormalizedTextEditInsertAfterOperation
  | NormalizedTextEditRangeReplaceOperation

export interface TextEditReplacedSpan {
  readonly matchOffset: number
  readonly replacedLength: number
  readonly insertedLength: number
}

export type TextEditErrorCode = 'not_found' | 'ambiguous' | 'overlap' | 'embedded_match' | 'invalid_args'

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
   * request's `revision` against that snapshot itself before opting in. Text-only paths (e.g.
   * `ScopedNodeFs.editText`) never set it.
   */
  readonly allowLineOperations?: boolean
}

export type ApplyTextEditsResult =
  | {
      readonly ok: true
      readonly updatedContent: string
      readonly lfOriginal: string
      readonly lfUpdated: string
      readonly appliedSpans: TextEditReplacedSpan[]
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
 * Keys outside the edit vocabulary (top-level `path`, `artifact`, `revision`) are ignored here.
 * ------------------------------------------------------------------------------------------- */

const REVISION_RE = /^[0-9a-f]{64}$/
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

const mixingError = (label: string, editIndex: number | undefined, foreign: readonly string[], own: readonly string[]): TextEditError =>
  invalidEditArgs(`${label}: {${foreign.join(', ')}} cannot be combined with {${own.join(', ')}}; use exactly one edit form: ${EDIT_FORMS}`, editIndex).error

function checkFlagTypes(record: Record<string, unknown>, label: string, editIndex: number | undefined): TextEditError | undefined {
  for (const flag of OP_FLAG_KEYS) {
    if (record[flag] !== undefined && typeof record[flag] !== 'boolean') return invalidEditArgs(`${label}.${flag} must be a boolean`, editIndex).error
  }
  return undefined
}

const normalizedFlags = (record: Record<string, unknown>): { replaceAll: boolean; allowEmbeddedMatch: boolean } => ({
  replaceAll: record['replaceAll'] === true,
  allowEmbeddedMatch: record['allowEmbeddedMatch'] === true,
})

type NormalizedOperationResult = { ok: true; op: NormalizedTextEditOperation } | { ok: false; error: TextEditError }

/** Validate one edit record and normalize it into exactly one of the four forms (`undefined` counts as absent). */
function normalizeOperation(record: Record<string, unknown>, label: string, editIndex: number | undefined): NormalizedOperationResult {
  const fail = (detail: string): NormalizedOperationResult => ({ ok: false, error: invalidEditArgs(`${label}: ${detail}`, editIndex).error })
  const present = OP_KEYS.filter((k) => record[k] !== undefined)
  const foreignTo = (allowed: readonly OpKey[]): OpKey[] => present.filter((k) => !allowed.includes(k))
  const flagsError = checkFlagTypes(record, label, editIndex)
  if (flagsError !== undefined) return { ok: false, error: flagsError }

  // Directed insertion: { before | after, text }
  const { before, after, text } = record
  if (before !== undefined || after !== undefined || text !== undefined) {
    const foreign = foreignTo(['before', 'after', 'text'])
    if (foreign.length > 0) return { ok: false, error: mixingError(label, editIndex, foreign, present.filter((k) => !foreign.includes(k))) }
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
    if (oldText !== undefined) {
      if (!isNonEmptyString(oldText)) return fail('oldText must be a non-empty string')
      if (typeof newText !== 'string') return fail('newText must be a string')
      return { ok: true, op: { start, end, oldText, newText, ...normalizedFlags(record) } }
    }
    if (record['replaceAll'] !== undefined || record['allowEmbeddedMatch'] !== undefined) {
      return fail('replaceAll / allowEmbeddedMatch only apply to oldText matching; remove them or provide oldText')
    }
    if (typeof newText !== 'string') return fail('provide newText ("" to delete the lines)')
    return { ok: true, op: { start, end, newText } }
  }

  // Exact text replacement: { oldText, newText }
  if (!isNonEmptyString(oldText)) return fail('oldText must be a non-empty string')
  if (typeof newText !== 'string') return fail('newText must be a string')
  return { ok: true, op: { oldText, newText, ...normalizedFlags(record) } }
}

const isInsertBefore = (op: NormalizedTextEditOperation): op is NormalizedTextEditInsertBeforeOperation => 'before' in op
const isInsertAfter = (op: NormalizedTextEditOperation): op is NormalizedTextEditInsertAfterOperation => 'after' in op
const isLinesReplacement = (op: NormalizedTextEditOperation): op is NormalizedTextEditLinesOperation => 'start' in op && !('oldText' in op)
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
  const hasTopOp = OP_KEYS.some((k) => prepared[k] !== undefined)
  const hasEdits = prepared['edits'] !== undefined
  if (hasTopOp && hasEdits) return invalidEditArgs('provide either top-level oldText/newText or edits[], not both')
  const revision = prepared['revision']
  if (revision !== undefined && (typeof revision !== 'string' || !REVISION_RE.test(revision))) {
    return invalidEditArgs('revision must be the sha256 of the file snapshot (64 lowercase hex characters)')
  }
  let operations: NormalizedTextEditOperation[]
  if (hasEdits) {
    const rawEdits = prepared['edits']
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
      return invalidEditArgs('edits must be a non-empty array of replacements')
    }
    operations = []
    for (let i = 0; i < rawEdits.length; i += 1) {
      const item = rawEdits[i]
      if (!isPlainRecord(item)) return invalidEditArgs(`edits[${i}] must be an object`, i)
      const parsed = normalizeOperation(item, `edits[${i}]`, i)
      if (!parsed.ok) return parsed
      operations.push(parsed.op)
    }
  } else {
    const single = normalizeOperation(prepared, 'edit', undefined)
    if (!single.ok) return single
    operations = [single.op]
  }
  if (revision === undefined && operations.some(isLineOperation)) {
    return invalidEditArgs('revision (sha256 of the file snapshot, 64 lowercase hex) is required for line-number edits (start/end/before/after)')
  }
  return { ok: true, operations, ...(revision !== undefined ? { revision } : {}) }
}

const toLF = (text: string): string => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')

function splitSeparators(text: string): LineEnding[] {
  const separators: LineEnding[] = []
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i)
    if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        separators.push('\r\n')
        i += 1
      } else {
        separators.push('\r')
      }
    } else if (ch === 10) {
      separators.push('\n')
    }
  }
  return separators
}

function countNewlines(text: string, start: number, end: number): number {
  let count = 0
  for (let i = start; i < end; i += 1) if (text.charCodeAt(i) === 10) count += 1
  return count
}

function restorePerLineSeparators(
  lfOriginal: string,
  baseSeparators: readonly LineEnding[],
  dominantEnding: LineEnding,
  replacements: readonly { offset: number; length: number; text: string }[],
): string {
  let out = ''
  let origCursor = 0
  let sepCursor = 0
  const emitOriginalSlice = (upto: number): void => {
    for (let i = origCursor; i < upto; i += 1) {
      if (lfOriginal.charCodeAt(i) === 10) {
        out += baseSeparators[sepCursor] ?? dominantEnding
        sepCursor += 1
      } else {
        out += lfOriginal[i]!
      }
    }
    origCursor = upto
  }
  for (const r of replacements) {
    emitOriginalSlice(r.offset)
    const spanNl = countNewlines(lfOriginal, r.offset, r.offset + r.length)
    const spanSeps = baseSeparators.slice(sepCursor, sepCursor + spanNl)
    const fallbackSep = spanSeps[0] ?? baseSeparators[sepCursor] ?? baseSeparators[sepCursor - 1] ?? dominantEnding
    let localIdx = 0
    for (let i = 0; i < r.text.length; i += 1) {
      if (r.text.charCodeAt(i) === 10) {
        out += spanSeps.length > 0 ? (spanSeps[Math.min(localIdx, spanSeps.length - 1)] ?? fallbackSep) : fallbackSep
        localIdx += 1
      } else {
        out += r.text[i]!
      }
    }
    origCursor = r.offset + r.length
    sepCursor += spanNl
  }
  emitOriginalSlice(lfOriginal.length)
  return out
}

function scanLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10 && i + 1 < text.length) starts.push(i + 1)
  }
  return starts
}

function lineNumberAt(lineStarts: readonly number[], offset: number): number {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid]! <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

function findOccurrences(haystack: string, needle: string, step: number): number[] {
  if (needle === '') return []
  const offsets: number[] = []
  for (let pos = haystack.indexOf(needle); pos !== -1; pos = haystack.indexOf(needle, pos + step)) {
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
      const token = redact(haystack) === haystack ? extractSurroundingToken(haystack, start, end) : '[REDACTED]'
      const singleLinePreview = redact(previewSource.split('\n')[0] ?? previewSource).slice(0, 60)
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
  /** The range includes the file's last line, so EOF newline semantics apply to the replacement. */
  readonly atEof: boolean
}

type PlannedOperation = { ok: true; replacements: PlannedReplacement[] } | { ok: false; error: TextEditError }
type LineAnchor = 'start' | 'end' | 'before' | 'after'

function beyondEndError(itemLabel: string, displayPath: string, editIndex: number, anchor: LineAnchor, value: number, lineCount: number): TextEditError {
  return invalidEditArgs(
    `${itemLabel}: ${anchor} ${value} is beyond the end of ${displayPath} (${lineCount} line${lineCount === 1 ? '' : 's'}); use 1-${lineCount}`,
    editIndex,
  ).error
}

/** Map a 1-based inclusive line range onto `[regionStart, regionEnd)` of the LF original (a present terminator of line `end` is part of the region). */
function resolveLineRegion(
  start: number,
  end: number,
  lfOriginal: string,
  lineStarts: readonly number[],
  itemLabel: string,
  displayPath: string,
  editIndex: number,
): { ok: true; region: LineRegion } | { ok: false; error: TextEditError } {
  const lineCount = lineStarts.length
  if (start > lineCount) return { ok: false, error: beyondEndError(itemLabel, displayPath, editIndex, 'start', start, lineCount) }
  if (end > lineCount) return { ok: false, error: beyondEndError(itemLabel, displayPath, editIndex, 'end', end, lineCount) }
  const atEof = end === lineCount
  return {
    ok: true,
    region: { start, end, regionStart: lineStarts[start - 1]!, regionEnd: atEof ? lfOriginal.length : lineStarts[end]!, atEof },
  }
}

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

function findOccurrencesUpTo(haystack: string, needle: string, limit: number): number[] {
  const offsets: number[] = []
  for (let pos = haystack.indexOf(needle); pos !== -1 && offsets.length < limit; pos = haystack.indexOf(needle, pos + 1)) offsets.push(pos)
  return offsets
}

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

function planInsertion(
  editIndex: number,
  op: NormalizedTextEditInsertBeforeOperation | NormalizedTextEditInsertAfterOperation,
  lfOriginal: string,
  lineStarts: readonly number[],
  itemLabel: string,
  displayPath: string,
): PlannedOperation {
  const lineCount = lineStarts.length
  if (isInsertBefore(op)) {
    if (op.before > lineCount) return { ok: false, error: beyondEndError(itemLabel, displayPath, editIndex, 'before', op.before, lineCount) }
    // Line `before` still follows the block, so the block is always terminated.
    return {
      ok: true,
      replacements: [{ editIndex, offset: lineStarts[op.before - 1]!, length: 0, replacementText: completeLineBlock(toLF(op.text), false, lfOriginal) }],
    }
  }
  if (op.after > lineCount) return { ok: false, error: beyondEndError(itemLabel, displayPath, editIndex, 'after', op.after, lineCount) }
  const atEof = op.after === lineCount
  let text = toLF(op.text)
  // An unterminated last line must be closed before a block appended at EOF.
  if (atEof && !lfOriginal.endsWith('\n')) text = `\n${text}`
  return {
    ok: true,
    replacements: [{ editIndex, offset: atEof ? lfOriginal.length : lineStarts[op.after]!, length: 0, replacementText: completeLineBlock(text, atEof, lfOriginal) }],
  }
}

function planLineReplacement(
  editIndex: number,
  op: NormalizedTextEditLinesOperation,
  lfOriginal: string,
  lineStarts: readonly number[],
  itemLabel: string,
  displayPath: string,
): PlannedOperation {
  const resolved = resolveLineRegion(op.start, op.end, lfOriginal, lineStarts, itemLabel, displayPath, editIndex)
  if (!resolved.ok) return resolved
  const { region } = resolved
  return {
    ok: true,
    replacements: [{
      editIndex,
      offset: region.regionStart,
      length: region.regionEnd - region.regionStart,
      replacementText: completeLineBlock(toLF(op.newText), region.atEof, lfOriginal),
    }],
  }
}

function planTextReplacement(
  editIndex: number,
  op: NormalizedTextEditReplaceOperation | NormalizedTextEditRangeReplaceOperation,
  totalOps: number,
  lfOriginal: string,
  lineStarts: readonly number[],
  displayPath: string,
  redact: (text: string) => string,
  safeSource: () => string,
): PlannedOperation {
  const { item: itemLabel, needle: label } = labelsOf(editIndex, totalOps)
  const { replaceAll, allowEmbeddedMatch } = op
  const needle = toLF(op.oldText)
  const newText = toLF(op.newText)

  let haystack = lfOriginal
  let base = 0
  let where = displayPath
  let region: LineRegion | undefined
  if ('start' in op) {
    const resolved = resolveLineRegion(op.start, op.end, lfOriginal, lineStarts, itemLabel, displayPath, editIndex)
    if (!resolved.ok) return resolved
    region = resolved.region
    haystack = lfOriginal.slice(region.regionStart, region.regionEnd)
    base = region.regionStart
    where = `${displayPath} (lines ${region.start}-${region.end})`
  }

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
    const elsewhere = findOccurrencesUpTo(lfOriginal, needle, MAX_MATCHES_SHOWN)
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
    const isolationErr = checkMatchIsolation(editIndex, lfOriginal, lineStarts, spans, needle, redact)
    if (isolationErr !== undefined) return { ok: false, error: isolationErr }
  }
  return {
    ok: true,
    replacements: spans.map((s) => ({ editIndex, offset: s.offset, length: s.length, replacementText: newText })),
  }
}

function planOperation(
  editIndex: number,
  op: NormalizedTextEditOperation,
  totalOps: number,
  lfOriginal: string,
  lineStarts: readonly number[],
  displayPath: string,
  redact: (text: string) => string,
  safeSource: () => string,
): PlannedOperation {
  const { item: itemLabel } = labelsOf(editIndex, totalOps)
  if (isInsertBefore(op) || isInsertAfter(op)) return planInsertion(editIndex, op, lfOriginal, lineStarts, itemLabel, displayPath)
  if (isLinesReplacement(op)) return planLineReplacement(editIndex, op, lfOriginal, lineStarts, itemLabel, displayPath)
  return planTextReplacement(editIndex, op, totalOps, lfOriginal, lineStarts, displayPath, redact, safeSource)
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
  if (!Array.isArray(operations) || operations.length === 0) {
    return { ok: false, error: invalidEditArgs('edits must be a non-empty array of replacements').error }
  }
  const itemLabel = (i: number): string => (operations.length === 1 ? 'edit' : `edits[${i}]`)
  const normalized: NormalizedTextEditOperation[] = []
  for (let i = 0; i < operations.length; i += 1) {
    const op = operations[i]
    if (!isPlainRecord(op)) return { ok: false, error: invalidEditArgs(`${itemLabel(i)} must be an object`, i).error }
    const parsed = normalizeOperation(op, itemLabel(i), i)
    if (!parsed.ok) return parsed
    normalized.push(parsed.op)
  }
  if (options.allowLineOperations !== true) {
    const lineIndex = normalized.findIndex(isLineOperation)
    if (lineIndex !== -1) {
      return {
        ok: false,
        error: invalidEditArgs(
          `${itemLabel(lineIndex)}: line-number edits (start/end/before/after) are not allowed here; ` +
            'this path only supports exact-text replacements ({oldText, newText})',
          lineIndex,
        ).error,
      }
    }
  }

  const displayPath = options.displayPath ?? '<text>'
  const redact = options.redact ?? ((text: string) => text)
  const bom = rawContent.startsWith('\uFEFF') ? '\uFEFF' : ''
  const rawNoBom = bom ? rawContent.slice(1) : rawContent
  const baseSeparators = splitSeparators(rawNoBom)
  const dominantEnding: LineEnding = baseSeparators[0] ?? '\n'
  const lfOriginal = toLF(rawNoBom)
  const lineStarts = scanLineStarts(lfOriginal)
  const safeSource = () => redact(toLF(redact(rawNoBom)))

  const allReplacements: PlannedReplacement[] = []
  for (let i = 0; i < normalized.length; i += 1) {
    const planned = planOperation(i, normalized[i]!, normalized.length, lfOriginal, lineStarts, displayPath, redact, safeSource)
    if (!planned.ok) return planned
    allReplacements.push(...planned.replacements)
  }

  // Zero-width insertions sort before a replaced range that starts at the same offset (reverse application depends on it).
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

  let lfUpdated = lfOriginal
  for (let i = allReplacements.length - 1; i >= 0; i -= 1) {
    const r = allReplacements[i]!
    lfUpdated = lfUpdated.slice(0, r.offset) + r.replacementText + lfUpdated.slice(r.offset + r.length)
  }

  const restored = restorePerLineSeparators(
    lfOriginal,
    baseSeparators,
    dominantEnding,
    allReplacements.map((r) => ({ offset: r.offset, length: r.length, text: r.replacementText })),
  )
  const updatedContent = bom + restored

  return {
    ok: true,
    updatedContent,
    lfOriginal,
    lfUpdated,
    appliedSpans: allReplacements.map((r) => ({
      matchOffset: r.offset,
      replacedLength: r.length,
      insertedLength: r.replacementText.length,
    })),
    totalReplacements: allReplacements.length,
    changed: updatedContent !== rawContent,
  }
}
