/**
 * Pure text-editing engine (zero IO; shared by `@helmx/kernel` `edit` tool and `@helmx/envfabric` `ScopedNodeFs.editText`).
 * Preserves BOM + per-line mixed endings, enforces atomic batch disjointness, optional per-item fuzzy fallback,
 * and Unicode identifier boundary guards on `replaceAll`.
 */
import { compileValidator, formatValidationIssues, s } from '@helmx/protocol'

type LineEnding = '\r\n' | '\n' | '\r'

export interface TextEditOperation {
  readonly oldText: string
  readonly newText: string
  readonly replaceAll?: boolean
  readonly allowEmbeddedMatch?: boolean
  readonly fuzzy?: boolean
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

export interface TextEditNotFoundDiagnostic {
  readonly line: number
  readonly column: number
  readonly fileSnippet: string
  readonly expectedSnippet: string
  readonly unicodeClues: readonly string[]
}

export interface TextEditError {
  readonly code: TextEditErrorCode
  readonly message: string
  readonly editIndex?: number
  readonly matchCount?: number
  readonly matchLines?: readonly number[]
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
  | { readonly ok: false; readonly error: TextEditError }

const IDENTIFIER_CHAR_RE = /^[\p{ID_Continue}$]$/u
const FUZZY_CLUSTER_CONT_RE = /\p{M}|[\u1160-\u11FF\uD7B0-\uD7FF]/u
const MAX_DUPLICATE_MATCHES_SHOWN = 5
const MAX_DIFF_CANDIDATE_LINES = 4_000
const MAX_CANDIDATE_LINE_CHARS = 500
const DUPLICATE_LINE_CLIP_CHARS = 160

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
    message: `edit_failed: invalid_edit_args: ${detail}`,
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

const normalizeFuzzyLine = (line: string): string =>
  line
    .normalize('NFKC')
    .trimEnd()
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ')

function buildFuzzyLineBoundaryMap(origLine: string, fuzzyLineLength: number): Int32Array {
  const map = new Int32Array(fuzzyLineLength + 1).fill(-1)
  map[0] = 0
  if (fuzzyLineLength === 0) return map
  const fullNfkc = origLine.normalize('NFKC')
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
    let clusterNorm = origLine.slice(origPos, clusterEnd).normalize('NFKC')
    while (clusterEnd < origLine.length) {
      const nextStr = origLine.slice(clusterEnd, clusterEnd + (origLine.codePointAt(clusterEnd)! > 0xffff ? 2 : 1))
      const nextNorm = nextStr.normalize('NFKC')
      if (
        !FUZZY_CLUSTER_CONT_RE.test(nextStr) &&
        !FUZZY_CLUSTER_CONT_RE.test(nextNorm) &&
        fullNfkc.startsWith(clusterNorm, nfkcPos) &&
        origLine.slice(origPos, clusterEnd + nextStr.length).normalize('NFKC') === clusterNorm + nextNorm
      ) {
        break
      }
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
          `edit_failed: replaceAll match for "${singleLinePreview}" at line ${line} is embedded inside ` +
          `identifier "${token}". Include surrounding context or pass allowEmbeddedMatch: true if substring replacement is intended.`,
      }
    }
  }
  return undefined
}

const clipLine = (text: string, max = DUPLICATE_LINE_CLIP_CHARS): string => {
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
    const endLine = lineNumberAt(lineStarts, Math.max(match.offset, match.offset + match.length - 1))
    const snippetRows: string[] = []
    for (let ln = Math.max(1, startLine - 1); ln <= Math.min(lines.length, endLine + 1); ln += 1) {
      snippetRows.push(`  ${ln} | ${redact(clipLine(lines[ln - 1] ?? ''))}`)
    }
    const rangeLabel = startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`
    return `- Match ${idx + 1} (${rangeLabel}):\n${snippetRows.join('\n')}`
  })
  const omitted = matches.length > shown.length ? `\n... and ${matches.length - shown.length} more occurrences.` : ''
  return {
    code: 'ambiguous',
    editIndex,
    matchCount: matches.length,
    matchLines,
    message:
      `edit_failed: ${label} appeared ${matches.length} times in ${displayPath} ` +
      `(must match uniquely; include more surrounding context or pass replaceAll: true):\n${items.join('\n')}${omitted}`,
  }
}

const UNICODE_CLUE_CHECKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[\u200B-\u200D\uFEFF]/, 'zero-width character (U+200B..U+200D/U+FEFF) difference'],
  [/\u00A0/, 'non-breaking space (U+00A0) difference'],
  [/^\t+/m, 'tab vs space indentation difference'],
  [/[\u2018\u2019\u201C\u201D\uFF01-\uFF5E]/, 'smart-quote or fullwidth Unicode punctuation difference'],
]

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

const formatSnippetAround = (text: string, index: number, radius = 24): string =>
  JSON.stringify(text.slice(Math.max(0, index - 8), Math.min(text.length, index + radius)))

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
    if (compareLines > 0 && scoreSum / compareLines > bestScore) {
      bestScore = scoreSum / compareLines
      bestStart = start
    }
  }
  if (bestStart === -1 || bestScore < 0.55) return { code: 'not_found', editIndex, message: baseMsg }
  const candidate = fileLines.slice(bestStart, bestStart + needleLines.length).join('\n')
  let mismatchIdx = 0
  const maxCheck = Math.min(candidate.length, oldText.length)
  while (mismatchIdx < maxCheck && candidate[mismatchIdx] === oldText[mismatchIdx]) mismatchIdx += 1
  const candSubStarts = scanLineStarts(candidate)
  const relLine = lineNumberAt(candSubStarts, mismatchIdx)
  const fileLine = bestStart + relLine
  const col = mismatchIdx - candSubStarts[relLine - 1]! + 1
  const fileGot = redact(formatSnippetAround(candidate, mismatchIdx))
  const expectedGot = redact(formatSnippetAround(oldText, mismatchIdx))
  const clues = UNICODE_CLUE_CHECKS.filter(([re]) => re.test(oldText) !== re.test(candidate)).map(([, msg]) => msg)
  const clueText = clues.length > 0 ? ` [${clues.join('; ')}]` : ''
  return {
    code: 'not_found',
    editIndex,
    closestMatch: { line: fileLine, column: col, fileSnippet: fileGot, expectedSnippet: expectedGot, unicodeClues: clues },
    message: `${baseMsg}. Closest match near line ${fileLine}, col ${col}: file has ${fileGot} where oldText has ${expectedGot}${clueText}`,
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

function findFuzzySpans(
  lfOriginal: string,
  needle: string,
  replaceAll: boolean,
  lazyFuzzy: LazyFuzzyState,
): Array<{ offset: number; length: number }> {
  const fuzzyOld = needle.split('\n').map(normalizeFuzzyLine).join('\n')
  if (fuzzyOld.length === 0) return []
  if (lazyFuzzy.fuzzyText === undefined) {
    lazyFuzzy.origLines = computeLineSpans(lfOriginal)
    const fuzzyText = lfOriginal.split('\n').map(normalizeFuzzyLine).join('\n')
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
  defaultFuzzy: boolean,
  lazyFuzzy: LazyFuzzyState,
): { ok: true; replacements: PlannedReplacement[] } | { ok: false; error: TextEditError } {
  const label = totalOps === 1 ? 'oldText' : `edits[${editIndex}].oldText`
  const replaceAll = op.replaceAll === true
  const allowEmbeddedMatch = op.allowEmbeddedMatch === true
  const allowFuzzy = op.fuzzy ?? defaultFuzzy
  const needle = toLF(op.oldText)
  const newText = toLF(op.newText)

  let spans = findOccurrences(lfOriginal, needle, replaceAll ? needle.length : 1).map((offset) => ({
    offset,
    length: needle.length,
  }))
  if (spans.length === 0 && allowFuzzy) {
    spans = findFuzzySpans(lfOriginal, needle, replaceAll, lazyFuzzy)
  }
  if (spans.length === 0) {
    return { ok: false, error: buildNotFoundError(editIndex, lfOriginal, needle, displayPath, label, redact) }
  }
  if (!replaceAll && spans.length > 1) {
    return { ok: false, error: buildDuplicateError(editIndex, lfOriginal, lineStarts, spans, displayPath, label, redact) }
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

/** Match and apply all operations atomically against `rawContent`, preserving BOM and per-line separators. */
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
    if (!isPlainRecord(op)) return invalidEditArgs(`${label} must be an object`, i)
    if (typeof op.oldText !== 'string' || op.oldText.length === 0) return invalidEditArgs(`${label}.oldText must be a non-empty string`, i)
    if (typeof op.newText !== 'string') return invalidEditArgs(`${label}.newText must be a string`, i)
    for (const flag of ['replaceAll', 'allowEmbeddedMatch', 'fuzzy'] as const) {
      if (op[flag] !== undefined && typeof op[flag] !== 'boolean') return invalidEditArgs(`${label}.${flag} must be a boolean`, i)
    }
  }

  const displayPath = options.displayPath ?? '<text>'
  const redact = options.redact ?? ((text: string) => text)
  const defaultFuzzy = options.fuzzy === true
  const bom = rawContent.startsWith('\uFEFF') ? '\uFEFF' : ''
  const rawNoBom = bom ? rawContent.slice(1) : rawContent
  const baseSeparators = splitSeparators(rawNoBom)
  const dominantEnding: LineEnding = baseSeparators[0] ?? '\n'
  const lfOriginal = toLF(rawNoBom)
  const lineStarts = scanLineStarts(lfOriginal)
  const lazyFuzzy: LazyFuzzyState = {}

  const allReplacements: PlannedReplacement[] = []
  for (let i = 0; i < operations.length; i += 1) {
    const planned = planSingleOperation(i, operations[i]!, operations.length, lfOriginal, lineStarts, displayPath, redact, defaultFuzzy, lazyFuzzy)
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

  return {
    ok: true,
    updatedContent: bom + restored,
    lfOriginal,
    lfUpdated,
    appliedSpans: allReplacements.map((r) => ({
      matchOffset: r.offset,
      replacedLength: r.length,
      insertedLength: r.replacementText.length,
    })),
    totalReplacements: allReplacements.length,
  }
}
