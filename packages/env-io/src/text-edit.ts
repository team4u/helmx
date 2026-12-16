/**
 * Pure text-editing engine (zero IO; shared by the `@helmx/kernel` `edit` tool and `@helmx/envfabric`
 * `ScopedNodeFs.editText`).
 *
 * Writes are exact-match only after unifying line endings (CRLF / CR -> LF): `oldText` must appear verbatim.
 * Unicode normalization (NFKC, smart quotes, dashes, Unicode / trailing whitespace) is used only to
 * *diagnose* near misses and propose retryable text — it never selects a write location. Preserves BOM and
 * per-line mixed endings, plans every operation against the original snapshot, and enforces atomic batch
 * disjointness plus the identifier-boundary guard on `replaceAll`.
 */
import { compileValidator, formatValidationIssues, s } from '@helmx/protocol'

type LineEnding = '\r\n' | '\n' | '\r'

export interface TextEditOperation {
  readonly oldText: string
  readonly newText: string
  readonly replaceAll?: boolean
  readonly allowEmbeddedMatch?: boolean
}

export interface NormalizedTextEditOperation {
  readonly oldText: string
  readonly newText: string
  readonly replaceAll: boolean
  readonly allowEmbeddedMatch: boolean
}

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
  | { readonly ok: true; readonly operations: NormalizedTextEditOperation[] }
  | { readonly ok: false; readonly error: TextEditError }

export interface ApplyTextEditsOptions {
  readonly displayPath?: string
  readonly redact?: (text: string) => string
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

const isSingleEditCandidate = (v: unknown): v is { oldText: string; newText: string } =>
  isPlainRecord(v) && typeof v['oldText'] === 'string' && typeof v['newText'] === 'string'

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
      // Falls through to schema / `extractEditOperations` validation.
    }
  } else if (isSingleEditCandidate(copy['edits'])) {
    copy['edits'] = [copy['edits']]
  }
  return copy
}

const SINGLE_EDIT_OP_VALIDATOR = compileValidator(
  s.object(
    {
      oldText: s.string({ minLength: 1 }),
      newText: s.string(),
      replaceAll: s.optional(s.boolean()),
      allowEmbeddedMatch: s.optional(s.boolean()),
    },
    { additionalProperties: true },
  ),
)

const invalidEditArgs = (detail: string, editIndex?: number): { ok: false; error: TextEditError } => ({
  ok: false,
  error: {
    code: 'invalid_args',
    message: `invalid_edit_args: ${detail}`,
    ...(editIndex !== undefined ? { editIndex } : {}),
  },
})

function parseSingleOp(
  record: Record<string, unknown>,
  label: string,
  editIndex?: number,
): { ok: true; op: NormalizedTextEditOperation } | { ok: false; error: TextEditError } {
  if (!SINGLE_EDIT_OP_VALIDATOR.check(record)) {
    return invalidEditArgs(`${label}: ${formatValidationIssues(SINGLE_EDIT_OP_VALIDATOR.errors(record))}`, editIndex)
  }
  return {
    ok: true,
    op: {
      oldText: record.oldText,
      newText: record.newText,
      replaceAll: record.replaceAll === true,
      allowEmbeddedMatch: record.allowEmbeddedMatch === true,
    },
  }
}

/** Validate and normalize either single-edit (`oldText`/`newText`) or batch (`edits[]`) request shape. */
export function extractEditOperations(rawInput: unknown): ExtractTextEditOperationsResult {
  const prepared = prepareEditArguments(rawInput)
  if (!isPlainRecord(prepared)) return invalidEditArgs('input must be an object')
  const hasTopPair =
    prepared['oldText'] !== undefined ||
    prepared['newText'] !== undefined ||
    prepared['replaceAll'] !== undefined ||
    prepared['allowEmbeddedMatch'] !== undefined
  const hasEdits = prepared['edits'] !== undefined
  if (hasTopPair && hasEdits) return invalidEditArgs('provide either top-level oldText/newText or edits[], not both')
  if (hasEdits) {
    const rawEdits = prepared['edits']
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
      return invalidEditArgs('edits must be a non-empty array of replacements')
    }
    const operations: NormalizedTextEditOperation[] = []
    for (let i = 0; i < rawEdits.length; i += 1) {
      const item = rawEdits[i]
      if (!isPlainRecord(item)) return invalidEditArgs(`edits[${i}] must be an object`, i)
      const parsed = parseSingleOp(item, `edits[${i}]`, i)
      if (!parsed.ok) return parsed
      operations.push(parsed.op)
    }
    return { ok: true, operations }
  }
  const single = parseSingleOp(prepared, 'edit')
  return single.ok ? { ok: true, operations: [single.op] } : single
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

function planSingleOperation(
  editIndex: number,
  op: TextEditOperation,
  totalOps: number,
  lfOriginal: string,
  lineStarts: readonly number[],
  displayPath: string,
  redact: (text: string) => string,
  lazyFuzzy: LazyFuzzyState,
): { ok: true; replacements: PlannedReplacement[] } | { ok: false; error: TextEditError } {
  const label = totalOps === 1 ? 'oldText' : `edits[${editIndex}].oldText`
  const replaceAll = op.replaceAll === true
  const allowEmbeddedMatch = op.allowEmbeddedMatch === true
  const needle = toLF(op.oldText)
  const newText = toLF(op.newText)

  // Writes are exact-only: the needle must occur verbatim in the LF-unified text.
  const spans = findOccurrences(lfOriginal, needle, replaceAll ? needle.length : 1).map((offset) => ({
    offset,
    length: needle.length,
  }))
  if (spans.length === 0) {
    return { ok: false, error: buildNotFoundError(editIndex, lfOriginal, needle, displayPath, label, redact, lazyFuzzy) }
  }
  if (!replaceAll && spans.length > 1) {
    return { ok: false, error: buildDuplicateError(editIndex, lfOriginal, lineStarts, spans, displayPath, label, needle, redact) }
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

/** Validate operations passed directly (not via `extractEditOperations`) with structured `invalid_args`. */
function validateDirectOperations(operations: readonly unknown[]): TextEditError | undefined {
  if (!Array.isArray(operations) || operations.length === 0) {
    return invalidEditArgs('edits must be a non-empty array of replacements').error
  }
  for (let i = 0; i < operations.length; i += 1) {
    const op = operations[i]
    const label = operations.length === 1 ? 'edit' : `edits[${i}]`
    if (!isPlainRecord(op)) return invalidEditArgs(`${label} must be an object`, i).error
    if (typeof op.oldText !== 'string' || op.oldText.length === 0) return invalidEditArgs(`${label}.oldText must be a non-empty string`, i).error
    if (typeof op.newText !== 'string') return invalidEditArgs(`${label}.newText must be a string`, i).error
    for (const flag of ['replaceAll', 'allowEmbeddedMatch'] as const) {
      if (op[flag] !== undefined && typeof op[flag] !== 'boolean') return invalidEditArgs(`${label}.${flag} must be a boolean`, i).error
    }
  }
  return undefined
}

/** Match (exactly) and apply all operations atomically against `rawContent`, preserving BOM and per-line separators. */
export function applyTextEdits(
  rawContent: string,
  operations: readonly TextEditOperation[],
  options: ApplyTextEditsOptions = {},
): ApplyTextEditsResult {
  const invalid = validateDirectOperations(operations)
  if (invalid !== undefined) return { ok: false, error: invalid }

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
  for (let i = 0; i < operations.length; i += 1) {
    const planned = planSingleOperation(i, operations[i]!, operations.length, lfOriginal, lineStarts, displayPath, redact, lazyFuzzy)
    if (!planned.ok) return planned
    allReplacements.push(...planned.replacements)
  }

  allReplacements.sort((a, b) => a.offset - b.offset)
  for (let i = 1; i < allReplacements.length; i += 1) {
    const prev = allReplacements[i - 1]!
    const curr = allReplacements[i]!
    if (prev.offset + prev.length > curr.offset) {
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
          message: `${prevLabel} overlap in ${displayPath} (merge adjacent changes into a single edit)`,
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
