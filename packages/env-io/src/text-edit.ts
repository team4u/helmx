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
import { diagnoseAmbiguousText, diagnoseMissingText } from './text-edit-diagnostics.js'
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

function planSingleOperation(
  editIndex: number,
  op: TextEditOperation,
  totalOps: number,
  lfOriginal: string,
  lineStarts: readonly number[],
  displayPath: string,
  redact: (text: string) => string,
  safeSource: () => string,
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
  if (!spans.length || (!replaceAll && spans.length > 1)) {
    const safe = safeSource()
    const expected = redact(toLF(redact(op.oldText)))
    const redacted = safe !== lfOriginal || expected !== needle
    if (!spans.length) {
      return { ok: false, error: diagnoseMissingText(editIndex, safe, expected, label, displayPath, 1, redacted) }
    }
    const locations = spans.slice(0, 4).map(({ offset, length }) => ({
      line: lineNumberAt(lineStarts, offset), endLine: lineNumberAt(lineStarts, offset + length - 1),
    }))
    return { ok: false, error: diagnoseAmbiguousText(editIndex, safe, expected, label, displayPath, 1, locations, spans.length, redacted) }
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
  const safeSource = () => redact(toLF(redact(rawNoBom)))

  const allReplacements: PlannedReplacement[] = []
  for (let i = 0; i < operations.length; i += 1) {
    const planned = planSingleOperation(i, operations[i]!, operations.length, lfOriginal, lineStarts, displayPath, redact, safeSource)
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
