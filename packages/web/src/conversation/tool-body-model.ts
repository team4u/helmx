/**
 * Tool expanded-body pure data layer (plain .ts, zero React/DOM deps, unit-testable directly).
 *
 * Responsibilities:
 * - write / read / bash display-data extraction (input and presentationMeta fields are only
 *   type-narrowed; missing stays undefined — never fabricate fields or fake file state);
 * - line slicing (head/tail for source previews and output-tail folding — both operate on
 *   locally complete text, recoverable by expanding, unrelated to server truncation);
 * - key-value normalization of generic tool inputs (multiline strings/nested values as blocks, raw-data entry as fallback);
 * - minimal stats for the 26px single-row summary (edit +N −N / write line counts; running state reports facts, never success);
 * - folded step-group stats (StepGroupSummary: thinking/tool/failure/running counts and the two
 *   separately labeled cumulative durations — eligible model-response time and tool execution time).
 */

import { isRecord, type ToolEditDiff } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { FoldableStep, ToolResultTruncation, ToolTrace } from './timeline-model.js'
import { isSensitiveToolInputKey, unionDurationMs } from './timeline-helpers.js'
import { languageFromFilename } from './code-language.js'
import { buildPendingEditDiff, checkEditToolResult } from './edit-diff-model.js'

// ---------------------------------------------------------------------------
// Generic tools
// ---------------------------------------------------------------------------

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key]
  return typeof value === 'string' ? value : undefined
}

export function inputPathOf(input: unknown): string | undefined {
  return stringField(asRecord(input), 'path')
}

/** Pretty-print JSON; fall back to String() on cyclic references etc. — never throw mid-render. */
export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function countLines(text: string): number {
  return splitForLines(text).length
}

/** Line splitting: a single trailing newline does not count as a real line (matches editor line numbers). */
function splitForLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

export interface LineSlice {
  /** Displayed text (the original head or tail slice). */
  visible: string
  /** Total lines of the full text. */
  totalLines: number
  /** Folded line count (head: remainder after the kept prefix; tail: folded leading lines). */
  hiddenLines: number
}

/** Head slice: keep the first maxLines lines; hiddenLines = total - kept. */
export function headLines(text: string, maxLines: number): LineSlice {
  const lines = splitForLines(text)
  const keep = Math.min(lines.length, maxLines)
  return {
    visible: lines.slice(0, keep).join('\n'),
    totalLines: lines.length,
    hiddenLines: lines.length - keep,
  }
}

/** Tail slice: keep the last maxLines lines; hiddenLines = folded leading lines. */
export function tailLines(text: string, maxLines: number): LineSlice {
  const lines = splitForLines(text)
  const keep = Math.min(lines.length, maxLines)
  return {
    visible: lines.slice(lines.length - keep).join('\n'),
    totalLines: lines.length,
    hiddenLines: lines.length - keep,
  }
}

/** Key-value normalization: short single-line values inline; multiline/long strings and nested values marked as blocks (raw JSON fallback). */
export interface KvEntry {
  key: string
  value: string
  /** true = block display (monospace block), false = single-line inline. */
  block: boolean
}

const KV_INLINE_MAX_CHARS = 160

export function inputKvEntries(input: unknown): KvEntry[] {
  const record = asRecord(input)
  if (record === undefined) {
    if (typeof input === 'string') return [{ key: 'input', value: input, block: input.includes('\n') || input.length > KV_INLINE_MAX_CHARS }]
    return []
  }
  const entries: KvEntry[] = []
  for (const [key, value] of Object.entries(record)) {
    if (isSensitiveToolInputKey(key)) {
      entries.push({ key, value: '[REDACTED]', block: false })
      continue
    }
    if (typeof value === 'string') {
      entries.push({
        key,
        value,
        block: value.includes('\n') || value.length > KV_INLINE_MAX_CHARS,
      })
    } else {
      const json = prettyJson(value)
      entries.push({ key, value: json, block: json.includes('\n') || json.length > KV_INLINE_MAX_CHARS })
    }
  }
  return entries
}

// ---------------------------------------------------------------------------
// Server truncation preview copy (pure function: never present preview line counts as the full total; never fabricate unknown totals)
// ---------------------------------------------------------------------------

/**
 * Server-truncation preview note (pure function): never present preview line
 * counts as the full total; never fabricate totals the server did not report.
 */
export function truncationPreviewNote(truncation: ToolResultTruncation, t: WebMessageTranslator): string {
  const total =
    truncation.totalLines !== undefined
      ? t('conv.trunc.linesTotal', { count: truncation.totalLines })
      : truncation.totalChars !== undefined
        ? t('conv.trunc.charsTotal', { count: truncation.totalChars })
        : ''
  return total === '' ? t('conv.trunc.previewOnly') : t('conv.trunc.previewOnlyWithTotal', { total })
}

// ---------------------------------------------------------------------------
// write / read / bash display data
// ---------------------------------------------------------------------------

export interface WriteBodyData {
  path: string | undefined
  content: string | undefined
  language: string
  lineCount: number | undefined
  /** Bytes reported by a successful result (presentationMeta.bytesWritten, type-narrowed only). */
  bytesWritten: number | undefined
}

export function writeBodyData(tool: ToolTrace): WriteBodyData {
  const input = asRecord(tool.input)
  const path = stringField(input, 'path')
  const content = stringField(input, 'content')
  const meta = asRecord(tool.presentationMeta)
  const bytes = meta?.bytesWritten
  return {
    path,
    content,
    language: languageFromFilename(path),
    lineCount: content !== undefined ? countLines(content) : undefined,
    bytesWritten:
      tool.status === 'done' && !tool.isError && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0
        ? bytes
        : undefined,
  }
}

export interface ReadBodyData {
  path: string | undefined
  /** Content to display (always comes from the raw tool resultText channel; presentationMeta intentionally omits file content). */
  content: string | undefined
  language: string
  /** Output contains a kernel over-length Spill marker: preview-grade text, no source syntax highlighting. */
  isSpill: boolean
  /** Image MIME type emitted in presentationMeta when `read` loads an image block. */
  mimeType?: string
  /** Model id reported when an image was read on a model lacking image input capability. */
  imageUnsupportedByModel?: string
}

export function readBodyData(tool: ToolTrace): ReadBodyData {
  const meta = asRecord(tool.presentationMeta)
  const input = asRecord(tool.input)
  const path = stringField(meta, 'path') ?? stringField(input, 'path')
  const mimeType = stringField(meta, 'mimeType')
  const imageUnsupportedByModel = stringField(meta, 'imageUnsupportedByModel')
  return {
    path,
    content: tool.resultText,
    language: languageFromFilename(path),
    isSpill: tool.artifactRef !== undefined,
    ...(mimeType !== undefined && mimeType !== '' ? { mimeType } : {}),
    ...(imageUnsupportedByModel !== undefined && imageUnsupportedByModel !== '' ? { imageUnsupportedByModel } : {}),
  }
}

export function readOffsetLineOf(input: unknown): number | undefined {
  const offset = asRecord(input)?.offset
  return typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0 ? offset : undefined
}

export function firstChangedDiffLine(diff: ToolEditDiff): number | undefined {
  if (diff.lineNumbersKnown === false) return undefined
  if (typeof diff.firstChangedLine === 'number' && Number.isSafeInteger(diff.firstChangedLine) && diff.firstChangedLine > 0) {
    return diff.firstChangedLine
  }
  for (const row of diff.rows) {
    if (row.kind === 'add' && row.newLine > 0) return row.newLine
    if (row.kind === 'remove' && row.oldLine > 0) return row.oldLine
  }
  return undefined
}

export interface BashBodyData {
  command: string | undefined
  output: string | undefined
  /** presentationMeta.exitCode: a number is the real value; null means no exit code (e.g. spawn failure). */
  exitCode: number | null | undefined
  timedOut: boolean
  cwd: string | undefined
  nodeId: string | undefined
}

/**
 * Matches the synthetic model-channel marker emitted by kernel `createBashTool` when a command
 * exits non-zero with empty output; the UI already surfaces `exitCode` in the header.
 */
export function isSyntheticBashEmptyExitText(
  resultText: string | undefined,
  exitCode: number | null | undefined,
): boolean {
  return (
    exitCode !== undefined &&
    exitCode !== null &&
    exitCode !== 0 &&
    resultText === `[exit code ${exitCode} (no output)]`
  )
}

export function bashBodyData(tool: ToolTrace): BashBodyData {
  const input = asRecord(tool.input)
  const meta = asRecord(tool.presentationMeta)
  const exit = meta?.exitCode
  const exitCode = typeof exit === 'number' && Number.isSafeInteger(exit) ? exit : exit === null ? null : undefined
  const cwd = stringField(meta, 'cwd')?.trim() || undefined
  const nodeId = stringField(meta, 'nodeId')?.trim() || undefined
  return {
    command: stringField(input, 'command'),
    output: isSyntheticBashEmptyExitText(tool.resultText, exitCode) ? undefined : tool.resultText,
    exitCode,
    timedOut: meta?.timedOut === true,
    cwd,
    nodeId,
  }
}

// ---------------------------------------------------------------------------
// Minimal 26px single-row stats (facts only: diff line counts / content line counts; running state never claims success)
// ---------------------------------------------------------------------------

export interface ToolRowStats {
  addCount?: number
  removeCount?: number
  /** Plain-text stat (e.g. "12 lines" for write). */
  text?: string
  /** Hover explanation: where the numbers come from (applied diff / pending hunks). */
  title: string
}

export function toolRowStats(tool: ToolTrace, t: WebMessageTranslator): ToolRowStats | undefined {
  // Rows taken over by a plugin tool.view are drawn by the plugin; the host adds no stats.
  if (tool.toolView !== undefined) return undefined
  if (tool.toolName === 'edit') {
    if (tool.status === 'done' && !tool.isError) {
      const check = checkEditToolResult(tool.presentationMeta)
      if (check.ok) {
        return {
          addCount: check.value.diff.addedLines,
          removeCount: check.value.diff.removedLines,
          title: t('conv.stats.appliedDiff'),
        }
      }
      return undefined
    }
    if (tool.status === 'running') {
      const pending = buildPendingEditDiff(tool.input)
      if (pending?.kind === 'computed') {
        return {
          addCount: pending.addedLines,
          removeCount: pending.removedLines,
          title: t('conv.stats.pendingHunks'),
        }
      }
    }
    return undefined
  }
  if (tool.toolName === 'write') {
    const content = stringField(asRecord(tool.input), 'content')
    if (content === undefined) return undefined
    return { text: t('conv.stats.linesCount', { count: countLines(content) }), title: t('conv.stats.writtenLines') }
  }
  return undefined
}

export type AskUserToolOutcome = 'answered' | 'cancelled' | 'superseded' | 'error'

export interface AskUserToolMetaItem {
  id: string
  question: string
  answer: string
}

export interface AskUserToolMeta {
  title: string
  questionCount: number
  outcome: AskUserToolOutcome
  items?: AskUserToolMetaItem[]
}

const VALID_ASK_USER_OUTCOMES: ReadonlySet<string> = new Set<AskUserToolOutcome>([
  'answered',
  'cancelled',
  'superseded',
  'error',
])

export function parseAskUserToolMeta(meta: unknown): AskUserToolMeta | undefined {
  const rec = asRecord(meta)
  if (rec === undefined) return undefined
  const title = stringField(rec, 'title')?.trim() ?? ''
  const questionCount = rec['questionCount']
  const outcome = rec['outcome']
  if (
    title === '' ||
    typeof questionCount !== 'number' ||
    !Number.isSafeInteger(questionCount) ||
    questionCount < 1 ||
    typeof outcome !== 'string' ||
    !VALID_ASK_USER_OUTCOMES.has(outcome)
  ) {
    return undefined
  }
  let items: AskUserToolMetaItem[] | undefined
  if (Array.isArray(rec['items'])) {
    const parsedItems: AskUserToolMetaItem[] = []
    for (const rawItem of rec['items']) {
      const itemRec = asRecord(rawItem)
      if (itemRec === undefined) continue
      const id = stringField(itemRec, 'id')
      const question = stringField(itemRec, 'question')
      const answer = stringField(itemRec, 'answer')
      if (id !== undefined && question !== undefined && answer !== undefined) {
        parsedItems.push({ id, question, answer })
      }
    }
    if (parsedItems.length > 0) items = parsedItems
  }
  return {
    title,
    questionCount,
    outcome: outcome as AskUserToolOutcome,
    ...(items !== undefined ? { items } : {}),
  }
}

export function formatAskUserInlineSummary(
  meta: AskUserToolMeta | undefined,
  fallbackSummary: string,
): string {
  if (meta?.outcome === 'answered' && meta.items !== undefined && meta.items.length > 0) {
    return meta.items.map((item) => `${item.question} → ${item.answer}`).join(' · ')
  }
  if (meta !== undefined && meta.title !== 'Clarifying Questions' && meta.title !== '问题确认') {
    return meta.title
  }
  return fallbackSummary
}

// ---------------------------------------------------------------------------
// Folded step-group summary (pure aggregate stats for StepGroup / MultiStepGroup)
// ---------------------------------------------------------------------------

export interface StepGroupSummary {
  stepCount: number
  thinkingCount: number
  toolCount: number
  errorCount: number
  runningCount: number
  /**
   * Cumulative model-response time (ms) of the eligible responses folded into this group
   * (thinking + toolCall, no non-empty visible text; one contribution per assistant message via
   * structural first-thinking-block attachment). Omitted when nothing attributable is known —
   * never fabricated. This is a cumulative total, not wall-clock elapsed time.
   */
  modelDurationMs?: number
  /**
   * Cumulative tool execution time (ms) within this group: concurrently running tools each count
   * their own execution, so the sum can exceed wall-clock elapsed time — the UI must label it as
   * cumulative. Omitted when no valid positive duration is known.
   */
  toolDurationMs?: number
  /**
   * Exact wall-clock tool execution time (ms) derived via interval union over `[endedAt - durationMs, endedAt]`
   * when every positive-duration tool step carries a valid settlement timestamp `endedAt`; omitted when any
   * positive tool lacks `endedAt`.
   */
  toolWallDurationMs?: number
}

/**
 * Aggregate thinking/tool counts, failure/running counts, model-response duration, cumulative tool
 * duration, and exact wall-clock tool interval union within a folded step group:
 * - `modelDurationMs` sums eligible model-response durations attached to thinking blocks
 *   (structural once-per-message allocation in timeline-model; invalid values are dropped here too);
 * - `toolDurationMs` sums valid positive tool execution durations;
 * - `toolWallDurationMs` takes the union of `[endedAt - durationMs, endedAt]` across all positive tool
 *   steps when every positive tool carries a valid `endedAt` settlement timestamp (avoiding parallel
 *   double-counting while refusing to fabricate wall intervals for unanchored legacy entries).
 * Zeros, negatives, non-finite and missing durations are excluded from all aggregates.
 */
export function summarizeStepGroup(steps: ReadonlyArray<FoldableStep>): StepGroupSummary {
  let thinkingCount = 0
  let toolCount = 0
  let errorCount = 0
  let runningCount = 0
  let modelDurationSum = 0
  let toolDurationSum = 0
  const toolIntervals: Array<readonly [number, number]> = []
  let hasUnanchoredToolDuration = false

  for (const step of steps) {
    if (step.kind === 'thinking') {
      thinkingCount += 1
      const m = step.thinking.responseDurationMs
      if (typeof m === 'number' && Number.isFinite(m) && m > 0) {
        modelDurationSum += m
      }
      continue
    }
    toolCount += 1
    if (step.tool.isError || step.tool.status === 'error') {
      errorCount += 1
    }
    if (step.tool.status === 'running') {
      runningCount += 1
    }
    const d = step.tool.durationMs
    if (typeof d === 'number' && Number.isFinite(d) && d > 0) {
      toolDurationSum += d
      const endedAt = step.tool.endedAt
      if (typeof endedAt === 'number' && Number.isFinite(endedAt) && endedAt > 0) {
        toolIntervals.push([endedAt - d, endedAt])
      } else {
        hasUnanchoredToolDuration = true
      }
    }
  }

  const toolWallDurationMs = !hasUnanchoredToolDuration ? unionDurationMs(toolIntervals) : undefined

  return {
    stepCount: steps.length,
    thinkingCount,
    toolCount,
    errorCount,
    runningCount,
    ...(modelDurationSum > 0 ? { modelDurationMs: modelDurationSum } : {}),
    ...(toolDurationSum > 0 ? { toolDurationMs: toolDurationSum } : {}),
    ...(toolWallDurationMs !== undefined ? { toolWallDurationMs } : {}),
  }
}
