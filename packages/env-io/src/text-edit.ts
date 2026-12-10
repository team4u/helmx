/**
 * Pure text-editing engine (zero IO; shared by `@helmx/kernel` `edit` tool and `@helmx/envfabric` `ScopedNodeFs.editText`).
 *
 * Design highlights:
 * - Supports both single replacement (`oldText`/`newText` + `replaceAll`/`allowEmbeddedMatch`) and atomic batch
 *   (`edits[]`) mutually exclusively, with `prepareEditArguments` repairing JSON-stringified or single-object
 *   `edits` shapes commonly emitted by models;
 * - Preserves UTF-8 BOM and per-line mixed line endings (`\r\n` / `\n` / `\r`): untouched lines keep their exact
 *   original line separators, avoiding noisy CRLF/LF whole-file diffs on Windows/cross-platform repositories;
 * - Snapshot-based atomic batch matching: every edit item is matched against the original file snapshot and
 *   disjointness is verified before applying in reverse offset order;
 * - Exact matching first, with optional per-item NFKC/smart-quote/dash/NBSP/trailing-whitespace fuzzy fallback
 *   (`fuzzy?: boolean`, defaulting to `false` so callers opt in explicitly; never downgrades unrelated exact items
 *   in the same batch);
 * - Guards `replaceAll: true` against accidental partial-identifier corruption via Unicode `\p{ID_Continue}$`
 *   boundary checks unless `allowEmbeddedMatch: true` is specified;
 * - Returns structured errors (`not_found`, `ambiguous`, `overlap`, `embedded_match`, `invalid_args`) carrying
 *   both machine-readable fields and redacted human-readable diagnostics so kernel tools can emit `edit_failed: ...`
 *   verbatim and `ScopedNodeFs`/plugins can map cleanly to `HelmxError` (`400`/`409`) using relative paths.
 */
import { compileValidator, formatValidationIssues, s } from '@helmx/protocol'

type LineEnding = '\r\n' | '\n' | '\r'

/** Input replacement operation accepted by `applyTextEdits`. */
export interface TextEditOperation {
  readonly oldText: string
  readonly newText: string
  readonly replaceAll?: boolean
  readonly allowEmbeddedMatch?: boolean
  /** Override engine-level `fuzzy` setting for this individual edit operation. */
  readonly fuzzy?: boolean
}

/** Normalized replacement operation produced by `extractEditOperations`. */
export interface NormalizedTextEditOperation {
  readonly oldText: string
  readonly newText: string
  readonly replaceAll: boolean
  readonly allowEmbeddedMatch: boolean
}

/** Single disjoint replacement span in LF-normalized original coordinates (used for diff computation). */
export interface TextEditReplacedSpan {
  readonly matchOffset: number
  readonly replacedLength: number
  readonly insertedLength: number
}

/** Structured failure categories returned by `extractEditOperations` and `applyTextEdits`. */
export type TextEditErrorCode =
  | 'not_found'
  | 'ambiguous'
  | 'overlap'
  | 'embedded_match'
  | 'invalid_args'

/** Redacted closest-candidate diagnostic emitted when `code === 'not_found'`. */
export interface TextEditNotFoundDiagnostic {
  readonly line: number
  readonly column: number
  readonly fileSnippet: string
  readonly expectedSnippet: string
  readonly unicodeClues: readonly string[]
}

/** Structured error returned by `extractEditOperations` and `applyTextEdits`. */
export interface TextEditError {
  readonly code: TextEditErrorCode
  /** Formatted diagnostic string (`edit_failed: ...`), already redacted. */
  readonly message: string
  /** Zero-based index of the edit operation that failed (when applicable). */
  readonly editIndex?: number
  /** Total occurrences found (set when `code === 'ambiguous'`). */
  readonly matchCount?: number
  /** 1-based start line numbers of all matched occurrences (set when `code === 'ambiguous'`). */
  readonly matchLines?: readonly number[]
  /** Zero-based index of the second conflicting edit (set when `code === 'overlap'`). */
  readonly conflictingEditIndex?: number
  /** 1-based line number of the embedded identifier hit (set when `code === 'embedded_match'`). */
  readonly line?: number
  /** Redacted surrounding identifier token (set when `code === 'embedded_match'`). */
  readonly surroundingToken?: string
  /** Closest near-miss candidate diagnostic (set when `code === 'not_found'` and a close match exists). */
  readonly closestMatch?: TextEditNotFoundDiagnostic
}

export type ExtractTextEditOperationsResult =
  | { readonly ok: true; readonly operations: NormalizedTextEditOperation[] }
  | { readonly ok: false; readonly error: TextEditError }

export interface ApplyTextEditsOptions {
  /** Path shown in failure diagnostics (relative path for scoped callers, abs path for kernel edit tool). */
  readonly displayPath?: string
  /** Redaction callback applied to snippets/tokens embedded in failure diagnostics. Defaults to identity. */
  readonly redact?: (text: string) => string
  /** Enable per-item NFKC/smart-quote/dash/NBSP/trailing-space fuzzy fallback when exact match yields 0 hits. Defaults to `false`. */
  readonly fuzzy?: boolean
}

export type ApplyTextEditsResult =
  | {
      readonly ok: true
      readonly updatedContent: string
      readonly lfOriginal: string
      readonly lfUpdated: string
      readonly appliedSpans: TextEditReplacedSpan[]
      readonly totalReplacements: number
    }
  | {
      readonly ok: false
      readonly error: TextEditError
    }

const IDENTIFIER_CHAR_RE = /^[\p{ID_Continue}$]$/u
const MAX_DUPLICATE_MATCHES_SHOWN = 5
const MAX_DIFF_CANDIDATE_LINES = 4_000
const MAX_CANDIDATE_LINE_CHARS = 500
const DUPLICATE_LINE_CLIP_CHARS = 160

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSingleEditCandidate(value: unknown): value is { oldText: string; newText: string } {
  return (
    isPlainRecord(value) &&
    typeof value['oldText'] === 'string' &&
    typeof value['newText'] === 'string'
  )
}

/**
 * Repair malformed argument shapes models commonly emit:
 * - `edits` serialized as a JSON string (array or single edit object);
 * - `edits` passed directly as a single `{ oldText, newText }` object.
 * Mutates nothing; leaves top-level `{ oldText, newText }` untouched so mutual-exclusivity validation stays strict.
 */
export function prepareEditArguments(input: unknown): unknown {
  if (!isPlainRecord(input)) return input
  const copy: Record<string, unknown> = { ...input }
  if (typeof copy['edits'] === 'string') {
    try {
      const parsed: unknown = JSON.parse(copy['edits'])
      if (Array.isArray(parsed)) {
        copy['edits'] = parsed
      } else if (isSingleEditCandidate(parsed)) {
        copy['edits'] = [parsed]
      }
    } catch {
      // Invalid JSON string falls through cleanly to schema / `extractEditOperations` validation.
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

function invalidEditArgs(detail: string, editIndex?: number): { ok: false; error: TextEditError } {
  return {
    ok: false,
    error: {
      code: 'invalid_args',
      message: `edit_failed: invalid_edit_args: ${detail}`,
      ...(editIndex !== undefined ? { editIndex } : {}),
    },
  }
}

function parseSingleOp(
  record: Record<string, unknown>,
  label: string,
  editIndex?: number,
): { ok: true; op: NormalizedTextEditOperation } | { ok: false; error: TextEditError } {
  if (!SINGLE_EDIT_OP_VALIDATOR.check(record)) {
    return invalidEditArgs(
      `${label}: ${formatValidationIssues(SINGLE_EDIT_OP_VALIDATOR.errors(record))}`,
      editIndex,
    )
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
  if (!isPlainRecord(prepared)) {
    return invalidEditArgs('input must be an object')
  }
  const hasTopPair =
    prepared['oldText'] !== undefined ||
    prepared['newText'] !== undefined ||
    prepared['replaceAll'] !== undefined ||
    prepared['allowEmbeddedMatch'] !== undefined
  const hasEdits = prepared['edits'] !== undefined
  if (hasTopPair && hasEdits) {
    return invalidEditArgs('provide either top-level oldText/newText or edits[], not both')
  }
  if (hasEdits) {
    const rawEdits = prepared['edits']
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
      return invalidEditArgs('edits must be a non-empty array of replacements')
    }
    const operations: NormalizedTextEditOperation[] = []
    for (let i = 0; i < rawEdits.length; i += 1) {
      const item = rawEdits[i]
      if (!isPlainRecord(item)) {
        return invalidEditArgs(`edits[${i}] must be an object`, i)
      }
      const parsed = parseSingleOp(item, `edits[${i}]`, i)
      if (!parsed.ok) return parsed
      operations.push(parsed.op)
    }
    return { ok: true, operations }
  }
  const single = parseSingleOp(prepared, 'edit')
  if (!single.ok) return single
  return { ok: true, operations: [single.op] }
}

// ---------------------------------------------------------------------------
// BOM and per-line separator preservation
// ---------------------------------------------------------------------------

function stripBom(content: string): { bom: string; text: string } {
  return content.startsWith('\uFEFF')
    ? { bom: '\uFEFF', text: content.slice(1) }
    : { bom: '', text: content }
}

function toLF(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function detectDominantEnding(text: string): LineEnding {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i)
    if (ch === 13) return text.charCodeAt(i + 1) === 10 ? '\r\n' : '\r'
    if (ch === 10) return '\n'
  }
  return '\n'
}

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

function countNewlinesInSlice(text: string, start = 0, end = text.length): number {
  let count = 0
  for (let i = start; i < end; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
}

/**
 * Reconstruct original line endings after applying disjoint replacements in LF space.
 * Untouched `\n` characters keep their exact original separator (`\r\n` | `\n` | `\r`); newlines added
 * by a replacement inherit the separator(s) from the replaced span, or nearest adjacent/dominant ending.
 */
function restorePerLineSeparators(
  lfOriginal: string,
  baseSeparators: readonly LineEnding[],
  dominantEnding: LineEnding,
  replacements: readonly { offset: number; length: number; text: string }[],
): string {
  if (replacements.length === 0) {
    let out = ''
    let sepIdx = 0
    for (let i = 0; i < lfOriginal.length; i += 1) {
      if (lfOriginal.charCodeAt(i) === 10) {
        out += baseSeparators[sepIdx] ?? dominantEnding
        sepIdx += 1
      } else {
        out += lfOriginal[i]!
      }
    }
    return out
  }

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
    const spanNewlineCount = countNewlinesInSlice(lfOriginal, r.offset, r.offset + r.length)
    const spanSeps = baseSeparators.slice(sepCursor, sepCursor + spanNewlineCount)
    const fallbackSep =
      spanSeps[0] ??
      baseSeparators[sepCursor] ??
      baseSeparators[sepCursor - 1] ??
      dominantEnding
    let localNewlineIdx = 0
    for (let i = 0; i < r.text.length; i += 1) {
      if (r.text.charCodeAt(i) === 10) {
        out +=
          spanSeps.length > 0
            ? (spanSeps[Math.min(localNewlineIdx, spanSeps.length - 1)] ?? fallbackSep)
            : fallbackSep
        localNewlineIdx += 1
      } else {
        out += r.text[i]!
      }
    }
    origCursor = r.offset + r.length
    sepCursor += spanNewlineCount
  }

  emitOriginalSlice(lfOriginal.length)
  return out
}

// ---------------------------------------------------------------------------
// Line indexing & fuzzy normalization
// ---------------------------------------------------------------------------

function scanLineStarts(text: string): number[] {
  if (text === '') return [0]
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

function normalizeFuzzyLine(line: string): string {
  return line
    .normalize('NFKC')
    .trimEnd()
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ')
}

function normalizeForFuzzyMatch(text: string): string {
  return text.split('\n').map(normalizeFuzzyLine).join('\n')
}

const FUZZY_CLUSTER_CONT_RE = /\p{M}|[\u1160-\u11FF\uD7B0-\uD7FF]/u

/**
 * Build a boundary offset table mapping every index `0..fuzzyLine.length` back to the exact
 * UTF-16 offset in `origLine`, or `-1` when an index lies strictly inside an expanded NFKC
 * source character (e.g. `'ﬁ' -> 'fi'`, `'㎡' -> 'm2'`) or inside a surrogate pair.
 * Trailing whitespace trimmed by `trimEnd()` sits strictly beyond `fuzzyLine.length` and is
 * therefore never absorbed by single-line matches.
 */
function buildFuzzyLineBoundaryMap(origLine: string, fuzzyLineLength: number): Int32Array {
  const map = new Int32Array(fuzzyLineLength + 1)
  map.fill(-1)
  map[0] = 0
  if (fuzzyLineLength === 0) return map

  const fullNfkc = origLine.normalize('NFKC')
  let origPos = 0
  let nfkcPos = 0

  while (origPos < origLine.length && nfkcPos < fuzzyLineLength) {
    const code = origLine.charCodeAt(origPos)
    if (
      code < 0x80 &&
      (origPos + 1 >= origLine.length || origLine.charCodeAt(origPos + 1) < 0x80)
    ) {
      origPos += 1
      nfkcPos += 1
      if (nfkcPos <= fuzzyLineLength) map[nfkcPos] = origPos
      continue
    }

    const firstCp = origLine.codePointAt(origPos)!
    let clusterEnd = origPos + (firstCp > 0xffff ? 2 : 1)
    let clusterNorm = origLine.slice(origPos, clusterEnd).normalize('NFKC')

    while (clusterEnd < origLine.length) {
      const nextCp = origLine.codePointAt(clusterEnd)!
      const nextStr = origLine.slice(clusterEnd, clusterEnd + (nextCp > 0xffff ? 2 : 1))
      const nextNorm = nextStr.normalize('NFKC')
      const mustExtend =
        FUZZY_CLUSTER_CONT_RE.test(nextStr) ||
        FUZZY_CLUSTER_CONT_RE.test(nextNorm) ||
        !fullNfkc.startsWith(clusterNorm, nfkcPos) ||
        origLine.slice(origPos, clusterEnd + nextStr.length).normalize('NFKC') !== clusterNorm + nextNorm
      if (!mustExtend) break
      clusterEnd += nextStr.length
      clusterNorm = origLine.slice(origPos, clusterEnd).normalize('NFKC')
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
  // Always include the final line span (even when empty after a trailing `\n`) so
  // `computeLineSpans(lfOriginal).length === computeLineSpans(fuzzyText).length`.
  spans.push({ start, end: lfText.length, text: lfText.slice(start) })
  return spans
}

function findOccurrences(haystack: string, needle: string, step: number): number[] {
  if (needle === '') return []
  const offsets: number[] = []
  let pos = haystack.indexOf(needle)
  while (pos !== -1) {
    offsets.push(pos)
    pos = haystack.indexOf(needle, pos + step)
  }
  return offsets
}

// ---------------------------------------------------------------------------
// Identifier isolation guard & failure diagnostics
// ---------------------------------------------------------------------------

function firstCodePointOf(text: string): string {
  const cp = text.codePointAt(0)
  return cp === undefined ? '' : String.fromCodePoint(cp)
}

function lastCodePointOf(text: string): string {
  if (text.length === 0) return ''
  const last = text.charCodeAt(text.length - 1)
  if (last >= 0xdc00 && last <= 0xdfff && text.length >= 2) {
    const prev = text.charCodeAt(text.length - 2)
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return text.slice(text.length - 2)
    }
  }
  return text[text.length - 1]!
}

function codePointBefore(text: string, offset: number): string {
  if (offset <= 0) return ''
  const last = text.charCodeAt(offset - 1)
  if (last >= 0xdc00 && last <= 0xdfff && offset >= 2) {
    const prev = text.charCodeAt(offset - 2)
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return text.slice(offset - 2, offset)
    }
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
  const checkRight = IDENTIFIER_CHAR_RE.test(lastCodePointOf(previewSource))
  if (!checkLeft && !checkRight) return undefined

  for (const span of spans) {
    const start = span.offset
    const end = span.offset + span.length
    const leftTouch = checkLeft && IDENTIFIER_CHAR_RE.test(codePointBefore(haystack, start))
    const rightTouch = checkRight && IDENTIFIER_CHAR_RE.test(firstCodePointOf(haystack.slice(end)))
    if (leftTouch || rightTouch) {
      const line = lineNumberAt(lineStarts, start)
      const token = redact(extractSurroundingToken(haystack, start, end))
      const singleLinePreview = redact(previewSource.split('\n')[0] ?? previewSource).slice(0, 60)
      return {
        code: 'embedded_match',
        editIndex,
        line,
        surroundingToken: token,
        message:
          `edit_failed: replaceAll match for "${singleLinePreview}" at line ${line} is embedded inside ` +
          `identifier "${token}". Include surrounding context or pass allowEmbeddedMatch: true if substring replacement is intended.`,
      }
    }
  }
  return undefined
}

function clipLine(text: string, max = DUPLICATE_LINE_CLIP_CHARS): string {
  const clean = text.replace(/\n$/, '')
  return clean.length <= max ? clean : `${clean.slice(0, max - 3)}...`
}

function buildDuplicateError(
  editIndex: number,
  lfOriginal: string,
  lineStarts: readonly number[],
  matches: ReadonlyArray<{ offset: number; length: number }>,
  displayPath: string,
  label: string,
  redact: (text: string) => string,
): TextEditError {
  const lines = lfOriginal.split('\n')
  const matchLines = matches.map((m) => lineNumberAt(lineStarts, m.offset))
  const shown = matches.slice(0, MAX_DUPLICATE_MATCHES_SHOWN)
  const items = shown.map((match, idx) => {
    const startLine = matchLines[idx]!
    const endOffset = Math.max(match.offset, match.offset + match.length - 1)
    const endLine = lineNumberAt(lineStarts, endOffset)
    const ctxFrom = Math.max(1, startLine - 1)
    const ctxTo = Math.min(lines.length, endLine + 1)
    const snippetRows: string[] = []
    for (let ln = ctxFrom; ln <= ctxTo; ln += 1) {
      snippetRows.push(`  ${ln} | ${redact(clipLine(lines[ln - 1] ?? ''))}`)
    }
    const rangeLabel = startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`
    return `- Match ${idx + 1} (${rangeLabel}):\n${snippetRows.join('\n')}`
  })
  const omittedNote =
    matches.length > shown.length ? `\n... and ${matches.length - shown.length} more occurrences.` : ''
  return {
    code: 'ambiguous',
    editIndex,
    matchCount: matches.length,
    matchLines,
    message:
      `edit_failed: ${label} appeared ${matches.length} times in ${displayPath} ` +
      `(must match uniquely; include more surrounding context or pass replaceAll: true):\n` +
      `${items.join('\n')}${omittedNote}`,
  }
}

function detectUnicodeClues(needle: string, candidate: string): string[] {
  const clues: string[] = []
  const invisibleRe = /[\u200B-\u200D\uFEFF]/
  if (invisibleRe.test(needle) !== invisibleRe.test(candidate)) {
    clues.push('zero-width character (U+200B..U+200D/U+FEFF) difference')
  }
  if (needle.includes('\u00A0') !== candidate.includes('\u00A0')) {
    clues.push('non-breaking space (U+00A0) difference')
  }
  const hasTabsNeedle = /^\t+/m.test(needle)
  const hasTabsCand = /^\t+/m.test(candidate)
  if (hasTabsNeedle !== hasTabsCand) {
    clues.push('tab vs space indentation difference')
  }
  const smartQuotesRe = /[\u2018\u2019\u201C\u201D\uFF01-\uFF5E]/
  if (smartQuotesRe.test(needle) !== smartQuotesRe.test(candidate)) {
    clues.push('smart-quote or fullwidth Unicode punctuation difference')
  }
  return clues
}

function charSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length)
  if (maxLen === 0) return 1
  if (a.length > MAX_CANDIDATE_LINE_CHARS || b.length > MAX_CANDIDATE_LINE_CHARS) {
    return 0
  }
  let prefix = 0
  const minLen = Math.min(a.length, b.length)
  while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix += 1
  let suffix = 0
  while (
    suffix < minLen - prefix &&
    a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
  ) {
    suffix += 1
  }
  return (prefix + suffix) / maxLen
}

function formatSnippetAround(text: string, index: number, radius = 24): string {
  const start = Math.max(0, index - 8)
  const end = Math.min(text.length, index + radius)
  const slice = text.slice(start, end)
  return JSON.stringify(slice)
}

function buildNotFoundError(
  editIndex: number,
  lfOriginal: string,
  oldText: string,
  displayPath: string,
  label: string,
  redact: (text: string) => string,
): TextEditError {
  const baseMsg = `edit_failed: ${label} was not found in ${displayPath} (edit rejected)`
  const fileLines = lfOriginal.split('\n')
  const needleLines = oldText.split('\n')
  if (fileLines.length === 0 || needleLines.length === 0 || fileLines.length > MAX_DIFF_CANDIDATE_LINES) {
    return { code: 'not_found', editIndex, message: baseMsg }
  }

  const windowCount = Math.max(1, fileLines.length - needleLines.length + 1)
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
    if (compareLines === 0) continue
    const avg = scoreSum / compareLines
    if (avg > bestScore) {
      bestScore = avg
      bestStart = start
    }
  }

  if (bestStart === -1 || bestScore < 0.55) {
    return { code: 'not_found', editIndex, message: baseMsg }
  }

  const candidate = fileLines.slice(bestStart, bestStart + needleLines.length).join('\n')
  let mismatchIdx = 0
  const maxCheck = Math.min(candidate.length, oldText.length)
  while (mismatchIdx < maxCheck && candidate[mismatchIdx] === oldText[mismatchIdx]) {
    mismatchIdx += 1
  }
  const candSubStarts = scanLineStarts(candidate)
  const relLine = lineNumberAt(candSubStarts, mismatchIdx)
  const fileLine = bestStart + relLine
  const col = mismatchIdx - candSubStarts[relLine - 1]! + 1
  const fileGot = redact(formatSnippetAround(candidate, mismatchIdx))
  const expectedGot = redact(formatSnippetAround(oldText, mismatchIdx))
  const clues = detectUnicodeClues(oldText, candidate)
  const clueText = clues.length > 0 ? ` [${clues.join('; ')}]` : ''
  return {
    code: 'not_found',
    editIndex,
    closestMatch: {
      line: fileLine,
      column: col,
      fileSnippet: fileGot,
      expectedSnippet: expectedGot,
      unicodeClues: clues,
    },
    message:
      `${baseMsg}. Closest match near line ${fileLine}, col ${col}: ` +
      `file has ${fileGot} where oldText has ${expectedGot}${clueText}`,
  }
}

// ---------------------------------------------------------------------------
// Main batched/single edit application
// ---------------------------------------------------------------------------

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

function getFuzzyLineMap(
  lineIndex: number,
  origLineText: string,
  fuzzyLineLength: number,
  lineMaps: Map<number, Int32Array>,
): Int32Array {
  let cached = lineMaps.get(lineIndex)
  if (cached === undefined) {
    cached = buildFuzzyLineBoundaryMap(origLineText, fuzzyLineLength)
    lineMaps.set(lineIndex, cached)
  }
  return cached
}

function mapFuzzySpanToOriginal(
  fStart: number,
  fEnd: number,
  origLines: readonly LineSpan[],
  fuzzyLines: readonly LineSpan[],
  fuzzyLineStarts: readonly number[],
  lineMaps: Map<number, Int32Array>,
): { offset: number; length: number } | undefined {
  const startLine = lineNumberAt(fuzzyLineStarts, fStart) - 1
  const startFuzzySpan = fuzzyLines[startLine]!
  const startOrigSpan = origLines[startLine]!
  const startCol = fStart - startFuzzySpan.start
  let origStart: number
  if (startCol === startFuzzySpan.text.length) {
    // Match begins right at the `\n` ending `startLine` — preserve any trailing whitespace before `\n`.
    origStart = startOrigSpan.start + startOrigSpan.text.length
  } else {
    const startMap = getFuzzyLineMap(startLine, startOrigSpan.text, startFuzzySpan.text.length, lineMaps)
    const mappedStartCol = startMap[startCol]
    if (mappedStartCol === undefined || mappedStartCol < 0) return undefined
    origStart = startOrigSpan.start + mappedStartCol
  }

  const endOffset = fEnd - 1
  const endLine = lineNumberAt(fuzzyLineStarts, endOffset) - 1
  const endFuzzySpan = fuzzyLines[endLine]!
  const endOrigSpan = origLines[endLine]!
  const endCol = fEnd - endFuzzySpan.start
  let origEnd: number
  if (endCol > endFuzzySpan.text.length) {
    // Match crosses the `\n` ending `endLine`.
    origEnd = endOrigSpan.end
  } else {
    const endMap = getFuzzyLineMap(endLine, endOrigSpan.text, endFuzzySpan.text.length, lineMaps)
    const mappedEndCol = endMap[endCol]
    if (mappedEndCol === undefined || mappedEndCol < 0) return undefined
    origEnd = endOrigSpan.start + mappedEndCol
  }

  if (origEnd < origStart) return undefined
  return { offset: origStart, length: origEnd - origStart }
}

function planSingleOperation(
  editIndex: number,
  op: TextEditOperation,
  totalOps: number,
  lfOriginal: string,
  lineStarts: readonly number[],
  displayPath: string,
  redact: (text: string) => string,
  defaultFuzzy: boolean,
  lazyFuzzy: LazyFuzzyState,
): { ok: true; replacements: PlannedReplacement[] } | { ok: false; error: TextEditError } {
  const label = totalOps === 1 ? 'oldText' : `edits[${editIndex}].oldText`
  const replaceAll = op.replaceAll === true
  const allowEmbeddedMatch = op.allowEmbeddedMatch === true
  const allowFuzzy = op.fuzzy ?? defaultFuzzy
  const needle = toLF(op.oldText)
  const newText = toLF(op.newText)

  // Uniqueness checks must step by 1 so overlapping occurrences (e.g. 'aa' in 'aaa') report ambiguity;
  // replaceAll: true keeps non-overlapping replacement stepping by `needle.length`.
  const exactOffsets = findOccurrences(lfOriginal, needle, replaceAll ? needle.length : 1)
  if (exactOffsets.length > 0) {
    const exactSpans = exactOffsets.map((offset) => ({ offset, length: needle.length }))
    if (!replaceAll && exactSpans.length > 1) {
      return {
        ok: false,
        error: buildDuplicateError(
          editIndex,
          lfOriginal,
          lineStarts,
          exactSpans,
          displayPath,
          label,
          redact,
        ),
      }
    }
    if (replaceAll && !allowEmbeddedMatch) {
      const isolationErr = checkMatchIsolation(
        editIndex,
        lfOriginal,
        lineStarts,
        exactSpans,
        needle,
        redact,
      )
      if (isolationErr !== undefined) return { ok: false, error: isolationErr }
    }
    return {
      ok: true,
      replacements: exactSpans.map((span) => ({
        editIndex,
        offset: span.offset,
        length: span.length,
        replacementText: newText,
      })),
    }
  }

  if (!allowFuzzy) {
    return {
      ok: false,
      error: buildNotFoundError(editIndex, lfOriginal, needle, displayPath, label, redact),
    }
  }

  // Exact failed -> fall back to per-item fuzzy normalization without altering other exact items.
  const fuzzyOld = normalizeForFuzzyMatch(needle)
  if (fuzzyOld.length === 0) {
    return {
      ok: false,
      error: buildNotFoundError(editIndex, lfOriginal, needle, displayPath, label, redact),
    }
  }

  if (lazyFuzzy.fuzzyText === undefined) {
    lazyFuzzy.origLines = computeLineSpans(lfOriginal)
    const fuzzyText = lfOriginal
      .split('\n')
      .map(normalizeFuzzyLine)
      .join('\n')
    lazyFuzzy.fuzzyText = fuzzyText
    lazyFuzzy.lines = computeLineSpans(fuzzyText)
    lazyFuzzy.fuzzyLineStarts = scanLineStarts(fuzzyText)
    lazyFuzzy.lineMaps = new Map()
  }

  const origLines = lazyFuzzy.origLines!
  const fuzzyLines = lazyFuzzy.lines!
  const fuzzyText = lazyFuzzy.fuzzyText!
  const fuzzyLineStarts = lazyFuzzy.fuzzyLineStarts!
  const lineMaps = lazyFuzzy.lineMaps!

  if (origLines.length !== fuzzyLines.length) {
    return {
      ok: false,
      error: buildNotFoundError(editIndex, lfOriginal, needle, displayPath, label, redact),
    }
  }

  const mappedMatches: Array<{ offset: number; length: number }> = []
  let searchFrom = 0
  while (searchFrom <= fuzzyText.length - fuzzyOld.length) {
    const pos = fuzzyText.indexOf(fuzzyOld, searchFrom)
    if (pos === -1) break
    const mapped = mapFuzzySpanToOriginal(
      pos,
      pos + fuzzyOld.length,
      origLines,
      fuzzyLines,
      fuzzyLineStarts,
      lineMaps,
    )
    if (mapped !== undefined) {
      mappedMatches.push(mapped)
      searchFrom = pos + (replaceAll ? fuzzyOld.length : 1)
    } else {
      // Skip invalid matches that land strictly inside an expanded NFKC source character.
      searchFrom = pos + 1
    }
  }

  if (mappedMatches.length === 0) {
    return {
      ok: false,
      error: buildNotFoundError(editIndex, lfOriginal, needle, displayPath, label, redact),
    }
  }
  if (!replaceAll && mappedMatches.length > 1) {
    return {
      ok: false,
      error: buildDuplicateError(
        editIndex,
        lfOriginal,
        lineStarts,
        mappedMatches,
        displayPath,
        label,
        redact,
      ),
    }
  }
  if (replaceAll && !allowEmbeddedMatch) {
    const isolationErr = checkMatchIsolation(
      editIndex,
      lfOriginal,
      lineStarts,
      mappedMatches,
      needle,
      redact,
    )
    if (isolationErr !== undefined) return { ok: false, error: isolationErr }
  }

  const replacements: PlannedReplacement[] = mappedMatches.map((match) => ({
    editIndex,
    offset: match.offset,
    length: match.length,
    replacementText: newText,
  }))

  return { ok: true, replacements }
}

/**
 * Match and apply all operations atomically against `rawContent`. Preserves UTF-8 BOM and untouched lines'
 * exact line separators; produces exact LF before/after texts and sorted spans for multi-edit diffing.
 */
export function applyTextEdits(
  rawContent: string,
  operations: readonly TextEditOperation[],
  options: ApplyTextEditsOptions = {},
): ApplyTextEditsResult {
  if (!Array.isArray(operations) || operations.length === 0) {
    return invalidEditArgs('edits must be a non-empty array of replacements')
  }
  for (let i = 0; i < operations.length; i += 1) {
    const op = operations[i]
    const label = operations.length === 1 ? 'edit' : `edits[${i}]`
    if (op === null || typeof op !== 'object' || Array.isArray(op)) {
      return invalidEditArgs(`${label} must be an object`, i)
    }
    if (typeof op.oldText !== 'string' || op.oldText.length === 0) {
      return invalidEditArgs(`${label}.oldText must be a non-empty string`, i)
    }
    if (typeof op.newText !== 'string') {
      return invalidEditArgs(`${label}.newText must be a string`, i)
    }
    if (op.replaceAll !== undefined && typeof op.replaceAll !== 'boolean') {
      return invalidEditArgs(`${label}.replaceAll must be a boolean`, i)
    }
    if (op.allowEmbeddedMatch !== undefined && typeof op.allowEmbeddedMatch !== 'boolean') {
      return invalidEditArgs(`${label}.allowEmbeddedMatch must be a boolean`, i)
    }
    if (op.fuzzy !== undefined && typeof op.fuzzy !== 'boolean') {
      return invalidEditArgs(`${label}.fuzzy must be a boolean`, i)
    }
  }

  const displayPath = options.displayPath ?? '<text>'
  const redact = options.redact ?? ((text: string) => text)
  const defaultFuzzy = options.fuzzy === true

  const { bom, text: rawNoBom } = stripBom(rawContent)
  const dominantEnding = detectDominantEnding(rawNoBom)
  const baseSeparators = splitSeparators(rawNoBom)
  const lfOriginal = toLF(rawNoBom)
  const lineStarts = scanLineStarts(lfOriginal)
  const lazyFuzzy: LazyFuzzyState = {}

  const allReplacements: PlannedReplacement[] = []
  for (let i = 0; i < operations.length; i += 1) {
    const planned = planSingleOperation(
      i,
      operations[i]!,
      operations.length,
      lfOriginal,
      lineStarts,
      displayPath,
      redact,
      defaultFuzzy,
      lazyFuzzy,
    )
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
          message: `edit_failed: ${prevLabel} overlap in ${displayPath} (merge adjacent changes into a single edit)`,
        },
      }
    }
  }

  // Apply replacements literally in reverse offset order in LF space.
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

  const appliedSpans: TextEditReplacedSpan[] = allReplacements.map((r) => ({
    matchOffset: r.offset,
    replacedLength: r.length,
    insertedLength: r.replacementText.length,
  }))

  return {
    ok: true,
    updatedContent: bom + restored,
    lfOriginal,
    lfUpdated,
    appliedSpans,
    totalReplacements: allReplacements.length,
  }
}
