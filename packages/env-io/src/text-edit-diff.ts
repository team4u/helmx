/**
 * Bounded, redacted line-level diff computation for `edit` (shared by local and remote paths).
 */
import { diffLines, type Change } from 'diff'
import type { TextEditReplacedSpan } from './text-edit.js'
import {
  TOOL_DIFF_MAX_ROW_CHARS,
  TOOL_DIFF_MAX_ROWS,
  TOOL_DIFF_MAX_TEXT_CHARS,
  TOOL_PRESENTATION_META_MAX_BYTES,
  type ToolDiffRow,
  type ToolEditDiff,
} from '@helmx/protocol'

export * from './edit-result-text.js'

export interface EditDiffDetailsEnvelope {
  path: string
  nodeId: string
  artifactId?: string
  reserveArtifactIdBytes?: number
}

export interface ComputeEditDiffOptions {
  maxDetailsBytes?: number
  detailsEnvelope?: EditDiffDetailsEnvelope
}

export const SCOPED_EDIT_DIFF_MAX_BYTES = 8 * 1024

const EDIT_CONTEXT_LINES = 3
const EDIT_DIFF_MAX_EDIT_LENGTH = 2_000
const LF = 10
const CR = 13

/** Line count under the edit engine's line model: an empty text is one empty line. */
function countLines(text: string): number {
  if (!text) return 1
  let n = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === LF) n += 1
  return text.charCodeAt(text.length - 1) === LF ? n : n + 1
}

function splitLineTexts(text: string): string[] {
  if (!text) return []
  const lines: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === LF) {
      lines.push(text.slice(start, i > start && text.charCodeAt(i - 1) === CR ? i - 1 : i))
      start = i + 1
    }
  }
  if (start < text.length) lines.push(text.slice(start))
  return lines
}

function scanLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === LF && i + 1 < text.length) starts.push(i + 1)
  return starts
}

function lineAt(lineStarts: readonly number[], offset: number): number {
  let lo = 0, hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid]! <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

type SkeletonRow =
  | { kind: 'context'; oldLine: number; newLine: number }
  | { kind: 'remove'; oldLine: number }
  | { kind: 'add'; newLine: number }

interface RawDiffSkeleton {
  rows: SkeletonRow[]
  addedLines: number
  removedLines: number
  firstChanged: number
  budgetExceeded: boolean
}

function buildSkeleton(
  oldStart: number,
  newStart: number,
  emit: (ops: { add(n: number): void; remove(n: number): void; context(n: number): void }) => void,
  budgetExceeded: boolean,
  firstChangedOverride?: number,
): RawDiffSkeleton {
  const rows: SkeletonRow[] = []
  let addedLines = 0, removedLines = 0, firstChanged = 0, oldLine = oldStart, newLine = newStart
  const note = () => { if (firstChanged === 0) firstChanged = newLine }
  emit({
    add(n) { for (let i = 0; i < n; i++) { note(); rows.push({ kind: 'add', newLine: newLine++ }); addedLines += 1 } },
    remove(n) { for (let i = 0; i < n; i++) { note(); rows.push({ kind: 'remove', oldLine: oldLine++ }); removedLines += 1 } },
    context(n) { for (let i = 0; i < n; i++) rows.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++ }) },
  })
  return { rows, addedLines, removedLines, firstChanged: firstChangedOverride ?? firstChanged, budgetExceeded }
}

function buildRawDiffSkeleton(rawOld: string, rawNew: string, oldStart: number, newStart: number): RawDiffSkeleton {
  const changes: Change[] | undefined = diffLines(rawOld, rawNew, { maxEditLength: EDIT_DIFF_MAX_EDIT_LENGTH, timeout: 250 })
  if (changes) {
    return buildSkeleton(oldStart, newStart, (ops) => {
      for (const c of changes) {
        const n = splitLineTexts(c.value).length
        if (c.added) ops.add(n)
        else if (c.removed) ops.remove(n)
        else ops.context(n)
      }
    }, false)
  }
  const oldLines = splitLineTexts(rawOld)
  const newLines = splitLineTexts(rawNew)
  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1
  let suffix = 0
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix += 1
  return buildSkeleton(oldStart, newStart, (ops) => {
    ops.context(prefix)
    ops.remove(oldLines.length - prefix - suffix)
    ops.add(newLines.length - prefix - suffix)
    ops.context(suffix)
  }, true, newStart + prefix)
}

function trimUnchangedContext(skeleton: readonly SkeletonRow[]): SkeletonRow[] {
  const rows: SkeletonRow[] = []
  for (let start = 0; start < skeleton.length;) {
    if (skeleton[start]!.kind !== 'context') { rows.push(skeleton[start++]!); continue }
    let end = start + 1
    while (end < skeleton.length && skeleton[end]!.kind === 'context') end++
    for (let i = start; i < end; i++) {
      if ((start > 0 && i < start + EDIT_CONTEXT_LINES) || (end < skeleton.length && i >= end - EDIT_CONTEXT_LINES)) rows.push(skeleton[i]!)
    }
    start = end
  }
  return rows
}

const toToolDiffRow = (e: SkeletonRow, text: string): ToolDiffRow =>
  e.kind === 'context' ? { kind: 'context', oldLine: e.oldLine, newLine: e.newLine, text }
    : e.kind === 'remove' ? { kind: 'remove', oldLine: e.oldLine, text }
      : { kind: 'add', newLine: e.newLine, text }

const utf8JsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8')
const backOffHighSurrogate = (text: string, cut: number): number =>
  cut > 0 && cut < text.length && text.charCodeAt(cut - 1) >= 0xd800 && text.charCodeAt(cut - 1) <= 0xdbff ? cut - 1 : cut

function truncateRowToJsonBytes(entry: SkeletonRow, text: string, maxRowBytes: number): { text: string; truncated: boolean } | undefined {
  if (utf8JsonBytes(toToolDiffRow(entry, '')) > maxRowBytes) return undefined
  let lo = 0, hi = text.length
  while (lo < hi) {
    let cut = backOffHighSurrogate(text, Math.ceil((lo + hi) / 2))
    if (cut <= lo) { if (lo + 2 <= hi) cut = lo + 2; else break }
    if (utf8JsonBytes(toToolDiffRow(entry, text.slice(0, cut))) <= maxRowBytes) lo = cut
    else hi = cut - 1
  }
  const finalCut = backOffHighSurrogate(text, lo)
  return { text: text.slice(0, finalCut), truncated: finalCut < text.length }
}

export function computeMultiEditDiff(
  original: string,
  updated: string,
  spans: readonly TextEditReplacedSpan[],
  redact: (text: string) => string,
  options?: ComputeEditDiffOptions,
): ToolEditDiff {
  return buildEditDiff(original, updated, spans, redact, options)
}

function buildEditDiff(
  original: string,
  updated: string,
  spans: readonly TextEditReplacedSpan[],
  redact: (text: string) => string,
  options?: ComputeEditDiffOptions,
  safeText?: { original: string; updated: string },
): ToolEditDiff {
  if (spans.length === 0) throw new Error('Edit diff precondition failed: spans must not be empty')
  let expectedDelta = 0
  for (let i = 0; i < spans.length; i += 1) {
    const s = spans[i]!
    // `replacedLength === 0` is a pure insertion (zero-width span; `matchOffset` may equal the file length).
    if (!Number.isInteger(s.matchOffset) || s.matchOffset < 0 || !Number.isInteger(s.replacedLength) || s.replacedLength < 0 || s.matchOffset + s.replacedLength > original.length) {
      throw new Error(`Edit diff precondition failed: replaced range [${s.matchOffset}, ${s.matchOffset + s.replacedLength}) is out of bounds (file has ${original.length} chars)`)
    }
    if (!Number.isInteger(s.insertedLength) || s.insertedLength < 0) {
      throw new Error(`Edit diff precondition failed: invalid insertedLength ${s.insertedLength}`)
    }
    if (i > 0 && (spans[i - 1]!.matchOffset > s.matchOffset || spans[i - 1]!.matchOffset + spans[i - 1]!.replacedLength > s.matchOffset)) {
      throw new Error('Edit diff precondition failed: spans must be sorted and non-overlapping')
    }
    expectedDelta += s.insertedLength - s.replacedLength
  }
  if (updated.length - original.length !== expectedDelta) {
    throw new Error(`Edit diff precondition failed: updated length delta (${updated.length - original.length}) disagrees with spans (${expectedDelta})`)
  }

  const lineStarts = scanLineStarts(original)
  const totalLines = lineStarts.length
  const firstLine = lineAt(lineStarts, spans[0]!.matchOffset)
  if (updated === original) return { rows: [], addedLines: 0, removedLines: 0, firstChangedLine: firstLine, truncated: false }

  const groups: Array<{ oldStartLine: number; oldEndLine: number; spans: TextEditReplacedSpan[] }> = []
  for (const span of spans) {
    const oldStartLine = Math.max(1, lineAt(lineStarts, span.matchOffset) - EDIT_CONTEXT_LINES)
    // A zero-width span belongs to the line that contains its insertion point (start of that line for `before`).
    const oldEndLine = Math.min(lineAt(lineStarts, span.matchOffset + Math.max(0, span.replacedLength - 1)) + EDIT_CONTEXT_LINES, totalLines)
    const prev = groups[groups.length - 1]
    if (prev && oldStartLine <= prev.oldEndLine + 1) { prev.oldEndLine = Math.max(prev.oldEndLine, oldEndLine); prev.spans.push(span) }
    else groups.push({ oldStartLine, oldEndLine, spans: [span] })
  }

  let cumCharDelta = 0, cumLineDelta = 0, addedLines = 0, removedLines = 0, rawFirstChanged = 0
  const windows = groups.map((g) => {
    const before = cumCharDelta
    for (const s of g.spans) cumCharDelta += s.insertedLength - s.replacedLength
    const oldStartOff = lineStarts[g.oldStartLine - 1]!
    const oldEndOff = g.oldEndLine < totalLines ? lineStarts[g.oldEndLine]! : original.length
    const rawOld = original.slice(oldStartOff, oldEndOff)
    const rawNew = updated.slice(oldStartOff + before, oldEndOff + cumCharDelta)
    const newStartLine = Math.max(1, g.oldStartLine + cumLineDelta)
    const skeleton = buildRawDiffSkeleton(rawOld, rawNew, g.oldStartLine, newStartLine)
    cumLineDelta += skeleton.addedLines - skeleton.removedLines
    addedLines += skeleton.addedLines
    removedLines += skeleton.removedLines
    if (rawFirstChanged === 0 && skeleton.firstChanged > 0) rawFirstChanged = skeleton.firstChanged
    return { oldStartLine: g.oldStartLine, oldEndLine: g.oldEndLine, newStartLine, newLineCount: countLines(rawNew), skeleton }
  })

  const firstChangedLine = rawFirstChanged === 0 ? firstLine : Math.min(rawFirstChanged, Math.max(1, countLines(updated)))
  const counts = { addedLines, removedLines, firstChangedLine }
  const redOriginal = safeText?.original ?? redact(original)
  const redUpdated = safeText?.updated ?? redact(updated)
  if (countLines(redOriginal) !== totalLines || countLines(redUpdated) !== countLines(updated)) {
    return { rows: [], ...counts, truncated: true }
  }

  const envelope = options?.detailsEnvelope
  const baseDetails = {
    path: envelope ? redact(envelope.path) : '',
    nodeId: envelope ? redact(envelope.nodeId) : '',
    replaced: true as const,
    diff: { rows: [] as ToolDiffRow[], ...counts, truncated: false },
    ...(envelope?.artifactId !== undefined ? { artifactId: redact(envelope.artifactId) } : {}),
  }
  const maxRowsBytes = (options?.maxDetailsBytes ?? TOOL_PRESENTATION_META_MAX_BYTES) - (utf8JsonBytes(baseDetails) + (envelope?.reserveArtifactIdBytes ?? 0))
  const redOldLines = splitLineTexts(redOriginal)
  const redNewLines = splitLineTexts(redUpdated)

  const rows: ToolDiffRow[] = []
  let usedChars = 0, usedRowJsonBytes = 0, truncated = false
  if (maxRowsBytes < 0) {
    return { rows, ...counts, truncated: windows.some((w) => w.skeleton.budgetExceeded || trimUnchangedContext(w.skeleton.rows).length > 0) }
  }
  for (const w of windows) {
    if (w.skeleton.budgetExceeded) truncated = true
    const oldSlice = redOldLines.slice(w.oldStartLine - 1, w.oldEndLine)
    const newSlice = redNewLines.slice(w.newStartLine - 1, w.newStartLine - 1 + w.newLineCount)
    for (const entry of trimUnchangedContext(w.skeleton.rows)) {
      if (rows.length >= TOOL_DIFF_MAX_ROWS) return { rows, ...counts, truncated: true }
      const rawText = entry.kind === 'add' ? newSlice[entry.newLine - w.newStartLine]! : oldSlice[entry.oldLine - w.oldStartLine]!
      const rowTruncated = rawText.length > TOOL_DIFF_MAX_ROW_CHARS
      const displayText = rowTruncated ? rawText.slice(0, backOffHighSurrogate(rawText, TOOL_DIFF_MAX_ROW_CHARS)) : rawText
      if (usedChars + displayText.length > TOOL_DIFF_MAX_TEXT_CHARS) return { rows, ...counts, truncated: true }
      const toolRow = toToolDiffRow(entry, displayText)
      const sepBytes = rows.length === 0 ? 0 : 1
      const rowBytes = utf8JsonBytes(toolRow)
      if (usedRowJsonBytes + sepBytes + rowBytes > maxRowsBytes) {
        if (rows.length === 0) {
          const fitted = truncateRowToJsonBytes(entry, displayText, maxRowsBytes)
          if (fitted && fitted.text.length > 0) rows.push(toToolDiffRow(entry, fitted.text))
        }
        return { rows, ...counts, truncated: true }
      }
      usedRowJsonBytes += sepBytes + rowBytes
      usedChars += displayText.length
      truncated = truncated || rowTruncated
      rows.push(toolRow)
    }
  }
  return { rows, ...counts, truncated }
}

const normalizeDiffText = (raw: string): string => raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')

/** Diff the persisted text, including any text transform the caller applies before writing. */
export function computeTextEditDiff(
  rawOriginal: string, rawUpdated: string, redact: (text: string) => string,
  options?: ComputeEditDiffOptions, appliedSpans?: readonly TextEditReplacedSpan[],
): ToolEditDiff {
  const original = normalizeDiffText(rawOriginal)
  const updated = normalizeDiffText(rawUpdated)
  let spans = appliedSpans
  if (spans === undefined) {
    let start = 0
    const sharedLength = Math.min(original.length, updated.length)
    while (start < sharedLength && original.charCodeAt(start) === updated.charCodeAt(start)) start++
    let end = 0
    while (end < sharedLength - start && original.charCodeAt(original.length - end - 1) === updated.charCodeAt(updated.length - end - 1)) end++
    spans = [{ matchOffset: start, replacedLength: original.length - start - end, insertedLength: updated.length - start - end }]
  }
  const safeOriginal = redact(normalizeDiffText(redact(rawOriginal)))
  const safeUpdated = redact(normalizeDiffText(redact(rawUpdated)))
  return buildEditDiff(original, updated, spans, redact, options, { original: safeOriginal, updated: safeUpdated })
}
