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

const IDENTIFIER_CHAR_RE = /^[\p{ID_Continue}$]$/u
const FUZZY_CLUSTER_CONT_RE = /\p{M}|[\u1160-\u11FF\uD7B0-\uD7FF]/u
const MAX_MATCHES_SHOWN = 4
const MAX_HINTS = 3
const MAX_DIFF_CANDIDATE_LINES = 4_000
const MAX_CANDIDATE_LINE_CHARS = 500
const CONTEXT_CLIP_CHARS = 200
const RETRY_TEXT_MAX_CHARS = 1_024
const RETRY_TEXT_MAX_LINES = 20
const SNIPPET_BACK_CHARS = 8
const SNIPPET_RADIUS_CHARS = 24
const MAX_CONTEXT_GROWTH_LINES = 10
const MAX_CONTEXT_CHARS = 512
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/
const SMART_QUOTE_RE = /[\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F]/
const DASH_RE = /[\u2010-\u2011\u2012\u2013\u2014\u2015\u2212]/
const FULLWIDTH_RE = /[\uFF01-\uFF5E]/
const UNICODE_SPACE_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/

const CODE_POINT_NAMES: Readonly<Record<number, string>> = {
  0x0020: 'SPACE', 0x0009: 'TAB', 0x00a0: 'NO-BREAK SPACE', 0x00ad: 'SOFT HYPHEN',
  0x2000: 'EN QUAD', 0x2001: 'EM QUAD', 0x2002: 'EN SPACE', 0x2003: 'EM SPACE', 0x2004: 'THREE-PER-EM SPACE',
  0x2005: 'FOUR-PER-EM SPACE', 0x2006: 'SIX-PER-EM SPACE', 0x2007: 'FIGURE SPACE', 0x2008: 'PUNCTUATION SPACE',
  0x2009: 'THIN SPACE', 0x200a: 'HAIR SPACE', 0x200b: 'ZERO WIDTH SPACE', 0x200c: 'ZERO WIDTH NON-JOINER',
  0x200d: 'ZERO WIDTH JOINER', 0x2010: 'HYPHEN', 0x2011: 'NON-BREAKING HYPHEN', 0x2012: 'FIGURE DASH',
  0x2013: 'EN DASH', 0x2014: 'EM DASH', 0x2015: 'HORIZONTAL BAR', 0x2018: 'LEFT SINGLE QUOTATION MARK',
  0x2019: 'RIGHT SINGLE QUOTATION MARK', 0x201a: 'SINGLE LOW-9 QUOTATION MARK', 0x201b: 'SINGLE HIGH-REVERSED-9 QUOTATION MARK',
  0x201c: 'LEFT DOUBLE QUOTATION MARK', 0x201d: 'RIGHT DOUBLE QUOTATION MARK', 0x201e: 'DOUBLE LOW-9 QUOTATION MARK',
  0x201f: 'DOUBLE HIGH-REVERSED-9 QUOTATION MARK', 0x202f: 'NARROW NO-BREAK SPACE', 0x205f: 'MEDIUM MATHEMATICAL SPACE',
  0x2212: 'MINUS SIGN', 0x3000: 'IDEOGRAPHIC SPACE', 0xfeff: 'ZERO WIDTH NO-BREAK SPACE (BOM)',
}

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
const isRangeReplacement = (op: NormalizedTextEditOperation): op is NormalizedTextEditRangeReplaceOperation => 'start' in op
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

/**
 * Diagnostic-only normalization (never used to choose a write location): NFKC, smart quotes / dashes /
 * Unicode spaces to their ASCII look-alikes, zero-width characters dropped.
 */
const normalizeCluster = (text: string): string =>
  text
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')

const normalizeForDiagnosis = (line: string): string => normalizeCluster(line).trimEnd()

function buildFuzzyLineBoundaryMap(origLine: string, fuzzyLineLength: number): Int32Array {
  const map = new Int32Array(fuzzyLineLength + 1).fill(-1)
  map[0] = 0
  if (fuzzyLineLength === 0) return map
  const fullNfkc = normalizeCluster(origLine)
  let origPos = 0
  let nfkcPos = 0
  while (origPos < origLine.length && nfkcPos < fuzzyLineLength) {
    if (
      origLine.charCodeAt(origPos) < 0x80 &&
      (origPos + 1 >= origLine.length || origLine.charCodeAt(origPos + 1) < 0x80)
    ) {
      origPos += 1
      nfkcPos += 1
      if (nfkcPos <= fuzzyLineLength) map[nfkcPos] = origPos
      continue
    }
    let clusterEnd = origPos + (origLine.codePointAt(origPos)! > 0xffff ? 2 : 1)
    let clusterNorm = normalizeCluster(origLine.slice(origPos, clusterEnd))
    while (clusterEnd < origLine.length) {
      const nextStr = origLine.slice(clusterEnd, clusterEnd + (origLine.codePointAt(clusterEnd)! > 0xffff ? 2 : 1))
      const nextNorm = normalizeCluster(nextStr)
      if (
        !FUZZY_CLUSTER_CONT_RE.test(nextStr) &&
        !FUZZY_CLUSTER_CONT_RE.test(nextNorm) &&
        fullNfkc.startsWith(clusterNorm, nfkcPos) &&
        normalizeCluster(origLine.slice(origPos, clusterEnd + nextStr.length)) === clusterNorm + nextNorm
      ) {
        break
      }
      clusterEnd += nextStr.length
      clusterNorm = normalizeCluster(origLine.slice(origPos, clusterEnd))
    }
    origPos = clusterEnd
    nfkcPos += clusterNorm.length
    if (nfkcPos <= fuzzyLineLength) map[nfkcPos] = origPos
  }
  return map
}

interface LineSpan {
  start: number
  end: number
  text: string
}

function computeLineSpans(lfText: string): LineSpan[] {
  const spans: LineSpan[] = []
  let start = 0
  for (let i = 0; i < lfText.length; i += 1) {
    if (lfText.charCodeAt(i) === 10) {
      spans.push({ start, end: i + 1, text: lfText.slice(start, i) })
      start = i + 1
    }
  }
  spans.push({ start, end: lfText.length, text: lfText.slice(start) })
  return spans
}

function findOccurrences(haystack: string, needle: string, step: number): number[] {
  if (needle === '') return []
  const offsets: number[] = []
  for (let pos = haystack.indexOf(needle); pos !== -1; pos = haystack.indexOf(needle, pos + step)) {
    offsets.push(pos)
  }
  return offsets
}

const countOccurrences = (haystack: string, needle: string): number => {
  if (needle === '') return 0
  let count = 0
  for (let pos = haystack.indexOf(needle); pos !== -1; pos = haystack.indexOf(needle, pos + 1)) count += 1
  return count
}

const isUniqueOccurrence = (haystack: string, needle: string): boolean => countOccurrences(haystack, needle) === 1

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
      const token = redact(extractSurroundingToken(haystack, start, end))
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

/* ---------------------------------------------------------------------------------------------
 * Diagnostics: code-point labels, whitespace descriptions and character-level hints.
 * ------------------------------------------------------------------------------------------- */

const cpLabel = (cp: number): string => {
  const name = CODE_POINT_NAMES[cp]
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}${name ? ` ${name}` : ''}`
}

/** Printable ASCII is shown as one JSON string; anything else code point by code point (`U+XXXX NAME`). */
const describeCodePoints = (text: string): string => {
  const cps = [...text]
  if (cps.every((c) => c.length === 1 && c >= ' ' && c <= '~')) {
    return cps.length <= 24 ? JSON.stringify(text) : `${JSON.stringify(text.slice(0, 24))} (+${cps.length - 24} more)`
  }
  const shown = cps.slice(0, 4).map((c) => {
    const cp = c.codePointAt(0)!
    return cp >= 0x20 && cp <= 0x7e ? JSON.stringify(c) : cpLabel(cp)
  })
  return shown.join(', ') + (cps.length > shown.length ? `, +${cps.length - shown.length} more` : '')
}

const describeWhitespace = (ws: string): string => {
  if (ws === '') return 'nothing'
  const cps = [...ws]
  const allSpaces = cps.every((c) => c === ' ')
  const allTabs = cps.every((c) => c === '\t')
  if (allSpaces) return `${cps.length} space${cps.length === 1 ? '' : 's'}`
  if (allTabs) return `${cps.length} tab${cps.length === 1 ? '' : 's'}`
  return describeCodePoints(ws)
}

interface ClassifiedDifference {
  kind: TextEditHintKind
  message: string
  fileCodePoints: readonly string[]
  oldTextCodePoints: readonly string[]
}

/** Classify the first differing middle segment between a file line part and the corresponding `oldText` line part. */
function classifyDifference(fileLine: string, oldLine: string, line: number): { column: number } & ClassifiedDifference {
  let prefix = 0
  const minLen = Math.min(fileLine.length, oldLine.length)
  while (prefix < minLen && fileLine[prefix] === oldLine[prefix]) prefix += 1
  let suffix = 0
  while (suffix < minLen - prefix && fileLine[fileLine.length - 1 - suffix] === oldLine[oldLine.length - 1 - suffix]) suffix += 1
  const fileMid = fileLine.slice(prefix, fileLine.length - suffix)
  const oldMid = oldLine.slice(prefix, oldLine.length - suffix)
  const column = prefix + 1
  const at = `line ${line} col ${column}`
  const where = `(${at})`
  const fileCps = [...fileMid].slice(0, 4).map((c) => cpLabel(c.codePointAt(0)!))
  const oldCps = [...oldMid].slice(0, 4).map((c) => cpLabel(c.codePointAt(0)!))
  const whitespaceOnly = /^\s*$/.test(fileMid) && /^\s*$/.test(oldMid)
  const atEnd = prefix + fileMid.length >= fileLine.length && prefix + oldMid.length >= oldLine.length
  const atStart = prefix === 0
  if (whitespaceOnly) {
    if (atEnd) {
      return {
        column,
        kind: 'trailing_whitespace',
        fileCodePoints: fileCps,
        oldTextCodePoints: oldCps,
        message:
          fileMid !== '' && oldMid === ''
            ? `the file line ends with ${describeWhitespace(fileMid)} that oldText lacks ${where}`
            : oldMid !== '' && fileMid === ''
              ? `oldText ends with ${describeWhitespace(oldMid)} that the file line lacks ${where}`
              : `trailing whitespace differs ${where}: file has ${describeWhitespace(fileMid)}, oldText has ${describeWhitespace(oldMid)}`,
      }
    }
    if (atStart) {
      return {
        column,
        kind: 'indentation',
        fileCodePoints: fileCps,
        oldTextCodePoints: oldCps,
        message: `indentation differs ${where}: file has ${describeWhitespace(fileMid)}, oldText has ${describeWhitespace(oldMid)}`,
      }
    }
    return {
      column,
      kind: 'unicode_space',
      fileCodePoints: fileCps,
      oldTextCodePoints: oldCps,
      message: `whitespace differs ${where}: file has ${describeWhitespace(fileMid)}, oldText has ${describeWhitespace(oldMid)}`,
    }
  }
  const firstFile = firstCodePointOf(fileMid)
  const firstOld = firstCodePointOf(oldMid)
  const pairIsUnicodeSpace = UNICODE_SPACE_RE.test(firstFile + firstOld) || UNICODE_SPACE_RE.test(fileMid) || UNICODE_SPACE_RE.test(oldMid)
  if (ZERO_WIDTH_RE.test(fileMid) || ZERO_WIDTH_RE.test(oldMid)) {
    return {
      column, kind: 'zero_width', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: oldMid === ''
        ? `the file contains a zero-width character ${where} that oldText lacks: ${describeCodePoints(fileMid)}`
        : fileMid === ''
          ? `oldText contains a zero-width character ${where} that the file lacks: ${describeCodePoints(oldMid)}`
          : `zero-width characters differ ${where}: file has ${describeCodePoints(fileMid)}, oldText has ${describeCodePoints(oldMid)}`,
    }
  }
  if (pairIsUnicodeSpace) {
    return {
      column, kind: 'unicode_space', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: `whitespace differs ${where}: ${describeDifference(fileMid, oldMid, column)}`,
    }
  }
  if (SMART_QUOTE_RE.test(fileMid) || SMART_QUOTE_RE.test(oldMid)) {
    return {
      column, kind: 'smart_quote', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: `quote characters differ ${where}: ${describeDifference(fileMid, oldMid, column)}`,
    }
  }
  if (DASH_RE.test(fileMid) || DASH_RE.test(oldMid)) {
    return {
      column, kind: 'dash', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: `dash characters differ ${where}: ${describeDifference(fileMid, oldMid, column)}`,
    }
  }
  if (FULLWIDTH_RE.test(fileMid) || FULLWIDTH_RE.test(oldMid)) {
    return {
      column, kind: 'fullwidth', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: `fullwidth characters differ ${where}: ${describeDifference(fileMid, oldMid, column)}`,
    }
  }
  if (normalizeCluster(fileMid) === normalizeCluster(oldMid)) {
    return {
      column, kind: 'nfkc', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: `Unicode compatibility forms differ ${where}: ${describeDifference(fileMid, oldMid, column)}`,
    }
  }
  return {
    column, kind: 'character', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
    message: fileMid === ''
      ? `oldText has ${describeCodePoints(oldMid)} ${where} that the file lacks`
      : oldMid === ''
        ? `the file has ${describeCodePoints(fileMid)} ${where} that oldText lacks`
        : `the file has ${describeCodePoints(fileMid)} ${where} where oldText has ${describeCodePoints(oldMid)}`,
  }
}

/** `“ (U+201C) vs " (U+0022) at col 1; ...` for equal-length look-alike substitutions (at most 3 pairs). */
function pairDifferences(fileMid: string, oldMid: string, column: number): string | undefined {
  const fc = [...fileMid]
  const oc = [...oldMid]
  if (fc.length === 0 || fc.length !== oc.length) return undefined
  const parts: string[] = []
  let more = 0
  for (let i = 0; i < fc.length; i++) {
    if (fc[i] === oc[i]) continue
    if (parts.length >= MAX_HINTS) { more += 1; continue }
    parts.push(`${describeChar(fc[i]!)} vs ${describeChar(oc[i]!)} at col ${column + fc.slice(0, i).join('').length}`)
  }
  if (parts.length === 0) return undefined
  return parts.join('; ') + (more > 0 ? `; +${more} more` : '')
}

const describeChar = (c: string): string => (c.length === 1 && c >= ' ' && c <= '~' ? JSON.stringify(c) : cpLabel(c.codePointAt(0)!))

/** `file has X where oldText has Y`, or for look-alike substitutions the per-position pairs. */
const describeDifference = (fileMid: string, oldMid: string, column: number): string =>
  pairDifferences(fileMid, oldMid, column) ?? `file has ${describeCodePoints(fileMid)} where oldText has ${describeCodePoints(oldMid)}`

interface HintAccumulator {
  hints: TextEditHint[]
  first: { line: number; column: number } | undefined
}

const trailingWhitespaceOf = (line: string): string => (/[ \t]+$/.exec(line)?.[0] ?? '')
const stripTrailingWs = (line: string): string => line.replace(/[ \t]+$/, '')

/**
 * Compare one file line part with its `oldText` counterpart. When only trailing whitespace differs it is
 * reported as such; otherwise the cores are compared so trailing whitespace cannot mask the common suffix.
 */
function addHint(acc: HintAccumulator, fileLine: string, oldLine: string, line: number): void {
  if (fileLine === oldLine || acc.hints.length >= MAX_HINTS) return
  const fileCore = stripTrailingWs(fileLine)
  const oldCore = stripTrailingWs(oldLine)
  if (fileCore === oldCore) {
    if (trailingWhitespaceOf(fileLine) === trailingWhitespaceOf(oldLine)) return
    pushClassified(acc, fileLine, oldLine, line)
    return
  }
  pushClassified(acc, fileCore, oldCore, line)
}

function pushClassified(acc: HintAccumulator, fileLine: string, oldLine: string, line: number): void {
  if (fileLine === oldLine || acc.hints.length >= MAX_HINTS) return
  const diff = classifyDifference(fileLine, oldLine, line)
  acc.first ??= { line, column: diff.column }
  acc.hints.push({ kind: diff.kind, line, column: diff.column, message: diff.message, fileCodePoints: diff.fileCodePoints, oldTextCodePoints: diff.oldTextCodePoints })
}

const formatSnippetAround = (text: string, index: number): string =>
  JSON.stringify(text.slice(Math.max(0, index - SNIPPET_BACK_CHARS), Math.min(text.length, index + SNIPPET_RADIUS_CHARS)))

/** Redact first, then bound the retryable real text so a secret is never split back into view. */
function boundRetryText(text: string, redact: (text: string) => string): { text: string; clipped: boolean } {
  const safe = redact(text)
  const lines = safe.split('\n')
  const clippedLines = lines.length > RETRY_TEXT_MAX_LINES
  const kept = clippedLines ? lines.slice(0, RETRY_TEXT_MAX_LINES) : lines
  let joined = kept.join('\n')
  let clippedChars = false
  if (joined.length > RETRY_TEXT_MAX_CHARS) {
    joined = joined.slice(0, RETRY_TEXT_MAX_CHARS)
    clippedChars = true
  }
  if (clippedLines) joined += `\n... (+${lines.length - RETRY_TEXT_MAX_LINES} more lines)`
  else if (clippedChars) joined += '...'
  return { text: joined, clipped: clippedLines || clippedChars }
}

function charSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length)
  if (maxLen === 0) return 1
  if (a.length > MAX_CANDIDATE_LINE_CHARS || b.length > MAX_CANDIDATE_LINE_CHARS) return 0
  const minLen = Math.min(a.length, b.length)
  let prefix = 0
  while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix += 1
  let suffix = 0
  while (suffix < minLen - prefix && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) {
    suffix += 1
  }
  return (prefix + suffix) / maxLen
}

const lineRangeLabel = (startLine: number, endLine: number): string =>
  startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`

function buildNotFoundError(
  editIndex: number,
  lfOriginal: string,
  oldText: string,
  displayPath: string,
  label: string,
  redact: (text: string) => string,
  lazyFuzzy: LazyFuzzyState,
): TextEditError {
  const baseMsg = `${label} was not found in ${displayPath} (edit rejected)`
  const fileLines = lfOriginal.split('\n')
  const needleLines = oldText.split('\n')
  if (fileLines.length === 0 || needleLines.length === 0) {
    return { code: 'not_found', editIndex, message: baseMsg }
  }
  const totalLines = Math.max(1, fileLines.length - (lfOriginal.endsWith('\n') ? 1 : 0))

  // 1) Diagnose with normalization only: places that equal oldText once whitespace / look-alikes are normalized.
  const normalizedSpans = findFuzzySpans(lfOriginal, oldText, false, lazyFuzzy)
  if (normalizedSpans.length > 0) {
    const lineStarts = scanLineStarts(lfOriginal)
    const span = normalizedSpans[0]!
    const startLine = lineNumberAt(lineStarts, span.offset)
    const endLine = lineNumberAt(lineStarts, span.offset + span.length - 1)
    const acc: HintAccumulator = { hints: [], first: undefined }
    if (startLine === endLine) {
      const fileLine = fileLines[startLine - 1]!
      const spanStart = span.offset - lineStarts[startLine - 1]!
      const spanEnd = spanStart + span.length
      addHint(acc, fileLine.slice(spanStart, spanEnd) + trailingWhitespaceOf(fileLine.slice(spanEnd)), needleLines[0]!, startLine)
    } else {
      addHint(acc, fileLines[startLine - 1]!.slice(span.offset - lineStarts[startLine - 1]!), needleLines[0]!, startLine)
      for (let ln = startLine + 1; ln < endLine; ln += 1) addHint(acc, fileLines[ln - 1]!, needleLines[ln - startLine]!, ln)
      const lastFileLine = fileLines[endLine - 1]!
      const lastEnd = span.offset + span.length - lineStarts[endLine - 1]!
      addHint(acc, lastFileLine.slice(0, lastEnd) + trailingWhitespaceOf(lastFileLine.slice(lastEnd)), needleLines[endLine - startLine]!, endLine)
    }
    const embedded = embeddedIdentifierHint(lfOriginal, span, oldText, lineStarts, startLine, redact)
    if (embedded !== undefined) {
      acc.hints.unshift(embedded)
      if (acc.hints.length > MAX_HINTS) acc.hints.length = MAX_HINTS
      acc.first = { line: embedded.line, column: embedded.column }
    }
    const first = acc.first ?? { line: startLine, column: 1 }
    const retry = boundRetryText(fileLines.slice(startLine - 1, endLine).join('\n'), redact)
    const candidate = fileLines.slice(startLine - 1, endLine).join('\n')
    const mismatchIdx = firstDifferenceIndex(candidate, oldText)
    const clues = [...new Set(acc.hints.map((h) => h.kind))]
    const hintLines = acc.hints.length > 0 ? acc.hints.map((h) => `- ${h.message}`).join('\n') : '- (differences are outside the matched lines)'
    const ambiguousNote = normalizedSpans.length > 1
      ? ` After fixing these differences oldText would still match ${normalizedSpans.length} places (lines ${normalizedSpans.slice(0, MAX_MATCHES_SHOWN).map((s) => lineNumberAt(lineStarts, s.offset)).join(', ')}${normalizedSpans.length > MAX_MATCHES_SHOWN ? ', ...' : ''}); add more surrounding context.`
      : ''
    const retryText = retry.text === ''
      ? ' (empty lines)'
      : `${retry.clipped ? ' (clipped; read the file for the full text)' : ''}: ${JSON.stringify(retry.text)}`
    return {
      code: 'not_found',
      editIndex,
      closestMatch: {
        line: first.line,
        column: first.column,
        endLine,
        fileSnippet: redact(formatSnippetAround(candidate, mismatchIdx)),
        expectedSnippet: redact(formatSnippetAround(oldText, mismatchIdx)),
        normalizedMatch: true,
        fileText: retry.text,
        hints: acc.hints,
        unicodeClues: clues,
      },
      message:
        `${baseMsg}. ${startLine === endLine ? `Line ${startLine} matches` : `Lines ${startLine}-${endLine} match`} oldText only after whitespace/Unicode normalization; the file differs by:\n` +
        `${hintLines}\nRetry with oldText copied exactly from the file${retryText}.${ambiguousNote}`,
    }
  }

  // 2) Best-effort similar window (line similarity), reporting real file text for comparison.
  const windowCount = Math.max(1, fileLines.length - needleLines.length + 1)
  if (fileLines.length > MAX_DIFF_CANDIDATE_LINES) return { code: 'not_found', editIndex, message: baseMsg }
  let bestStart = -1
  let bestScore = 0
  for (let start = 0; start < windowCount; start += 1) {
    let scoreSum = 0
    let compareLines = 0
    for (let j = 0; j < needleLines.length; j += 1) {
      const candLine = fileLines[start + j] ?? ''
      const needLine = needleLines[j] ?? ''
      if (candLine.trim() === '' && needLine.trim() === '') continue
      compareLines += 1
      scoreSum += charSimilarity(candLine, needLine)
    }
    if (compareLines > 0 && scoreSum / compareLines > bestScore) {
      bestScore = scoreSum / compareLines
      bestStart = start
    }
  }
  if (bestStart !== -1 && bestScore >= 0.55) {
    const startLine = bestStart + 1
    const endLine = Math.min(totalLines, bestStart + needleLines.length)
    const candidate = fileLines.slice(bestStart, bestStart + needleLines.length).join('\n')
    const acc: HintAccumulator = { hints: [], first: undefined }
    for (let j = 0; j < needleLines.length && bestStart + j < fileLines.length; j += 1) {
      addHint(acc, fileLines[bestStart + j]!, needleLines[j]!, bestStart + j + 1)
    }
    const first = acc.first ?? { line: startLine, column: 1 }
    const mismatchIdx = firstDifferenceIndex(candidate, oldText)
    const retry = boundRetryText(candidate, redact)
    const clues = [...new Set(acc.hints.map((h) => h.kind))]
    const hintLines = acc.hints.length > 0 ? ` differs from oldText:\n${acc.hints.map((h) => `- ${h.message}`).join('\n')}` : ' is not identical to oldText'
    return {
      code: 'not_found',
      editIndex,
      closestMatch: {
        line: first.line,
        column: first.column,
        endLine,
        fileSnippet: redact(formatSnippetAround(candidate, mismatchIdx)),
        expectedSnippet: redact(formatSnippetAround(oldText, mismatchIdx)),
        normalizedMatch: false,
        fileText: retry.text,
        hints: acc.hints,
        unicodeClues: clues,
      },
      message:
        `${baseMsg}. Closest match near ${lineRangeLabel(startLine, endLine)}${hintLines}\n` +
        `Real file text of ${lineRangeLabel(startLine, endLine)}${retry.clipped ? ' (clipped)' : ''}: ${JSON.stringify(retry.text)}`,
    }
  }

  // 3) Nothing similar: point at lines where oldText's first line occurs on its own.
  const firstNeedle = needleLines[0]!.trim()
  if (firstNeedle !== '') {
    const hits: number[] = []
    for (let i = 0; i < fileLines.length && hits.length < MAX_MATCHES_SHOWN; i += 1) {
      if (fileLines[i]!.trim().startsWith(firstNeedle)) hits.push(i + 1)
    }
    if (hits.length > 0) {
      return {
        code: 'not_found',
        editIndex,
        matchLines: hits,
        message: `${baseMsg}. The first line of oldText occurs at ${hits.map((l) => `line ${l}`).join(', ')} but the following lines differ there.`,
      }
    }
  }
  return { code: 'not_found', editIndex, message: `${baseMsg}. No similar text found; read the file to copy the exact text.` }
}

function firstDifferenceIndex(a: string, b: string): number {
  const max = Math.min(a.length, b.length)
  let i = 0
  while (i < max && a[i] === b[i]) i += 1
  return i
}

/**
 * A normalized match that sits inside a longer identifier while `oldText` does not (e.g. `"user "` only
 * matching inside `userName`): the file has no standalone occurrence, which is the actionable fact.
 */
function embeddedIdentifierHint(
  lfOriginal: string,
  span: { offset: number; length: number },
  needle: string,
  lineStarts: readonly number[],
  line: number,
  redact: (text: string) => string,
): TextEditHint | undefined {
  const before = codePointBefore(lfOriginal, span.offset)
  const after = firstCodePointOf(lfOriginal.slice(span.offset + span.length))
  const needleFirst = firstCodePointOf(needle)
  const needleLast = codePointBefore(needle, needle.length)
  const embeddedLeft = IDENTIFIER_CHAR_RE.test(before) && !IDENTIFIER_CHAR_RE.test(needleFirst)
  const embeddedRight = IDENTIFIER_CHAR_RE.test(after) && !IDENTIFIER_CHAR_RE.test(needleLast)
  if (!embeddedLeft && !embeddedRight) return undefined
  const token = redact(extractSurroundingToken(lfOriginal, span.offset, span.offset + span.length))
  const column = span.offset - lineStarts[line - 1]! + 1
  return {
    kind: 'embedded_identifier',
    line,
    column,
    fileCodePoints: [...token].slice(0, 4).map((c) => cpLabel(c.codePointAt(0)!)),
    oldTextCodePoints: [],
    message: `the only match is embedded inside the identifier "${token}" (line ${line} col ${column}); the file has no standalone occurrence of oldText`,
  }
}

/**
 * Adaptive minimal distinguishing context: the match's own whole line(s), growing one line up / down at a
 * time until the text occurs exactly once in the file *and* contains the needle only once (bounded).
 */
function minimalDistinguishingContext(fileLines: readonly string[], lfOriginal: string, needle: string, lineStart: number, lineEnd: number): string | undefined {
  for (let growth = 0; growth <= MAX_CONTEXT_GROWTH_LINES; growth += 1) {
    const steps: ReadonlyArray<readonly [number, number]> = growth === 0 ? [[0, 0]] : [[growth, 0], [0, growth]]
    for (const [up, down] of steps) {
      const s = Math.max(1, lineStart - up)
      const e = Math.min(fileLines.length, lineEnd + down)
      const text = fileLines.slice(s - 1, e).join('\n')
      if (text.length > MAX_CONTEXT_CHARS) continue
      if (isUniqueOccurrence(lfOriginal, text) && countOccurrences(text, needle) === 1) return text
    }
  }
  return undefined
}

function buildDuplicateError(
  editIndex: number,
  lfOriginal: string,
  lineStarts: readonly number[],
  matches: ReadonlyArray<{ offset: number; length: number }>,
  displayPath: string,
  label: string,
  needle: string,
  redact: (text: string) => string,
): TextEditError {
  const fileLines = lfOriginal.split('\n')
  const matchLines = matches.map((m) => lineNumberAt(lineStarts, m.offset))
  const shown = matches.slice(0, MAX_MATCHES_SHOWN)
  const items: TextEditAmbiguousMatch[] = []
  const rows = shown.map((match, idx) => {
    const line = matchLines[idx]!
    const endLine = lineNumberAt(lineStarts, Math.max(match.offset, match.offset + match.length - 1))
    let context = minimalDistinguishingContext(fileLines, lfOriginal, needle, line, endLine)
    if (context !== undefined) {
      const safe = redact(context)
      if (safe.length > CONTEXT_CLIP_CHARS) context = `${safe.slice(0, CONTEXT_CLIP_CHARS)}...`
      else context = safe
    }
    items.push({ line, endLine, ...(context !== undefined ? { distinguishingOldText: context } : {}) })
    return context === undefined
      ? `- Match ${idx + 1} (${lineRangeLabel(line, endLine)}): not unique even with +/-${MAX_CONTEXT_GROWTH_LINES} lines of context; use replaceAll: true or a different anchor`
      : `- Match ${idx + 1} (${lineRangeLabel(line, endLine)}): retry with oldText ${JSON.stringify(context)}`
  })
  const omitted = matches.length > shown.length ? `\n... and ${matches.length - shown.length} more occurrences.` : ''
  return {
    code: 'ambiguous',
    editIndex,
    matchCount: matches.length,
    matchLines,
    matches: items,
    message:
      `${label} appeared ${matches.length} times in ${displayPath} (must match uniquely; include more surrounding context or pass replaceAll: true):\n${rows.join('\n')}${omitted}`,
  }
}

interface PlannedReplacement {
  readonly editIndex: number
  readonly offset: number
  readonly length: number
  readonly replacementText: string
}

interface LazyFuzzyState {
  lines?: LineSpan[]
  origLines?: LineSpan[]
  fuzzyText?: string
  fuzzyLineStarts?: number[]
  lineMaps?: Map<number, Int32Array>
}

function mapFuzzyCol(
  lineIndex: number,
  col: number,
  origSpan: LineSpan,
  fuzzySpan: LineSpan,
  lineMaps: Map<number, Int32Array>,
): number | undefined {
  let cached = lineMaps.get(lineIndex)
  if (cached === undefined) {
    cached = buildFuzzyLineBoundaryMap(origSpan.text, fuzzySpan.text.length)
    lineMaps.set(lineIndex, cached)
  }
  const mapped = cached[col]
  return mapped === undefined || mapped < 0 ? undefined : origSpan.start + mapped
}

/** Diagnostic-only: spans whose normalized text equals the normalized needle (mapped back to original offsets). */
function findFuzzySpans(
  lfOriginal: string,
  needle: string,
  replaceAll: boolean,
  lazyFuzzy: LazyFuzzyState,
): Array<{ offset: number; length: number }> {
  const fuzzyOld = needle.split('\n').map(normalizeForDiagnosis).join('\n')
  if (fuzzyOld.length === 0) return []
  if (lazyFuzzy.fuzzyText === undefined) {
    lazyFuzzy.origLines = computeLineSpans(lfOriginal)
    const fuzzyText = lfOriginal.split('\n').map(normalizeForDiagnosis).join('\n')
    lazyFuzzy.fuzzyText = fuzzyText
    lazyFuzzy.lines = computeLineSpans(fuzzyText)
    lazyFuzzy.fuzzyLineStarts = scanLineStarts(fuzzyText)
    lazyFuzzy.lineMaps = new Map()
  }
  const { origLines, lines: fuzzyLines, fuzzyText, fuzzyLineStarts, lineMaps } = lazyFuzzy as Required<LazyFuzzyState>
  if (origLines.length !== fuzzyLines.length) return []

  const spans: Array<{ offset: number; length: number }> = []
  let searchFrom = 0
  while (searchFrom <= fuzzyText.length - fuzzyOld.length) {
    const pos = fuzzyText.indexOf(fuzzyOld, searchFrom)
    if (pos === -1) break
    const fEnd = pos + fuzzyOld.length
    const sLine = lineNumberAt(fuzzyLineStarts, pos) - 1
    const sCol = pos - fuzzyLines[sLine]!.start
    const origStart =
      sCol === fuzzyLines[sLine]!.text.length
        ? origLines[sLine]!.start + origLines[sLine]!.text.length
        : mapFuzzyCol(sLine, sCol, origLines[sLine]!, fuzzyLines[sLine]!, lineMaps)
    const eLine = lineNumberAt(fuzzyLineStarts, fEnd - 1) - 1
    const eCol = fEnd - fuzzyLines[eLine]!.start
    const origEnd =
      eCol > fuzzyLines[eLine]!.text.length
        ? origLines[eLine]!.end
        : mapFuzzyCol(eLine, eCol, origLines[eLine]!, fuzzyLines[eLine]!, lineMaps)
    if (origStart !== undefined && origEnd !== undefined && origEnd >= origStart) {
      spans.push({ offset: origStart, length: origEnd - origStart })
      searchFrom = pos + (replaceAll ? fuzzyOld.length : 1)
    } else {
      searchFrom = pos + 1
    }
  }
  return spans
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
  lazyFuzzy: LazyFuzzyState,
): PlannedOperation {
  const { item: itemLabel, needle: label } = labelsOf(editIndex, totalOps)
  const { replaceAll, allowEmbeddedMatch } = op
  const needle = toLF(op.oldText)
  const newText = toLF(op.newText)

  let haystack = lfOriginal
  let base = 0
  let where = displayPath
  let region: LineRegion | undefined
  if (isRangeReplacement(op)) {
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
  if (spans.length === 0) {
    if (region !== undefined) {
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
    return { ok: false, error: buildNotFoundError(editIndex, lfOriginal, needle, where, label, redact, lazyFuzzy) }
  }
  if (!replaceAll && spans.length > 1) {
    return { ok: false, error: buildDuplicateError(editIndex, lfOriginal, lineStarts, spans, where, label, needle, redact) }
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
  lazyFuzzy: LazyFuzzyState,
): PlannedOperation {
  const { item: itemLabel } = labelsOf(editIndex, totalOps)
  if (isInsertBefore(op) || isInsertAfter(op)) return planInsertion(editIndex, op, lfOriginal, lineStarts, itemLabel, displayPath)
  if (isLinesReplacement(op)) return planLineReplacement(editIndex, op, lfOriginal, lineStarts, itemLabel, displayPath)
  return planTextReplacement(editIndex, op, totalOps, lfOriginal, lineStarts, displayPath, redact, lazyFuzzy)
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
  const lazyFuzzy: LazyFuzzyState = {}

  const allReplacements: PlannedReplacement[] = []
  for (let i = 0; i < normalized.length; i += 1) {
    const planned = planOperation(i, normalized[i]!, normalized.length, lfOriginal, lineStarts, displayPath, redact, lazyFuzzy)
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
