/** Pure data extraction & aggregation for built-in tool expanded bodies and step groups. */
import { isRecord, type ToolEditDiff } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { languageFromFilename } from './code-language.js'
import { buildPendingEditDiff, checkEditToolResult } from './edit-diff-model.js'
import { isSensitiveToolInputKey, unionDurationMs, type FoldableStep, type ToolResultTruncation, type ToolTrace } from './timeline-model.js'

export const asRecord = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined)
const strField = (rec: Record<string, unknown> | undefined, key: string): string | undefined => (typeof rec?.[key] === 'string' ? (rec[key] as string) : undefined)
export const inputPathOf = (input: unknown): string | undefined => strField(asRecord(input), 'path')
export function prettyJson(value: unknown): string {
  try { return JSON.stringify(value, null, 2) ?? String(value) } catch { return String(value) }
}

function splitForLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  return lines
}

export interface LineSlice { visible: string; totalLines: number; hiddenLines: number }
export function headLines(text: string, maxLines: number): LineSlice {
  const lines = splitForLines(text)
  const keep = Math.min(lines.length, maxLines)
  return { visible: lines.slice(0, keep).join('\n'), totalLines: lines.length, hiddenLines: lines.length - keep }
}
export function tailLines(text: string, maxLines: number): LineSlice {
  const lines = splitForLines(text)
  const keep = Math.min(lines.length, maxLines)
  return { visible: lines.slice(lines.length - keep).join('\n'), totalLines: lines.length, hiddenLines: lines.length - keep }
}

export interface KvEntry { key: string; value: string; block: boolean }
const KV_INLINE_MAX_CHARS = 160
export function inputKvEntries(input: unknown): KvEntry[] {
  const rec = asRecord(input)
  if (!rec) return typeof input === 'string' ? [{ key: 'input', value: input, block: input.includes('\n') || input.length > KV_INLINE_MAX_CHARS }] : []
  return Object.entries(rec).map(([key, value]) => {
    if (isSensitiveToolInputKey(key)) return { key, value: '[REDACTED]', block: false }
    const text = typeof value === 'string' ? value : prettyJson(value)
    return { key, value: text, block: text.includes('\n') || text.length > KV_INLINE_MAX_CHARS }
  })
}

export function truncationPreviewNote(truncation: ToolResultTruncation, t: WebMessageTranslator): string {
  const total =
    truncation.totalLines !== undefined ? t('conv.trunc.linesTotal', { count: truncation.totalLines })
      : truncation.totalChars !== undefined ? t('conv.trunc.charsTotal', { count: truncation.totalChars })
      : ''
  return total === '' ? t('conv.trunc.previewOnly') : t('conv.trunc.previewOnlyWithTotal', { total })
}

export interface WriteBodyData { path?: string; content?: string; language: string; lineCount?: number; bytesWritten?: number }
export function writeBodyData(tool: ToolTrace): WriteBodyData {
  const input = asRecord(tool.input)
  const path = strField(input, 'path')
  const content = strField(input, 'content')
  const bytes = asRecord(tool.presentationMeta)?.bytesWritten
  return {
    path,
    content,
    language: languageFromFilename(path),
    lineCount: content !== undefined ? splitForLines(content).length : undefined,
    bytesWritten: tool.status === 'done' && !tool.isError && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined,
  }
}

export interface ReadBodyData { path?: string; content?: string; language: string; isSpill: boolean; mimeType?: string; imageUnsupportedByModel?: string }
export function readBodyData(tool: ToolTrace): ReadBodyData {
  const meta = asRecord(tool.presentationMeta)
  const path = strField(meta, 'path') ?? strField(asRecord(tool.input), 'path')
  const mimeType = strField(meta, 'mimeType')
  const imageUnsupportedByModel = strField(meta, 'imageUnsupportedByModel')
  return {
    path,
    content: tool.resultText,
    language: languageFromFilename(path),
    isSpill: tool.artifactRef !== undefined,
    ...(mimeType ? { mimeType } : {}),
    ...(imageUnsupportedByModel ? { imageUnsupportedByModel } : {}),
  }
}

export function readOffsetLineOf(input: unknown): number | undefined {
  const offset = asRecord(input)?.offset
  return typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0 ? offset : undefined
}

export function firstChangedDiffLine(diff: ToolEditDiff): number | undefined {
  if (diff.lineNumbersKnown === false) return undefined
  if (typeof diff.firstChangedLine === 'number' && Number.isSafeInteger(diff.firstChangedLine) && diff.firstChangedLine > 0) return diff.firstChangedLine
  for (const r of diff.rows) {
    if (r.kind === 'add' && r.newLine > 0) return r.newLine
    if (r.kind === 'remove' && r.oldLine > 0) return r.oldLine
  }
  return undefined
}

export interface BashBodyData { command?: string; output?: string; exitCode: number | null | undefined; timedOut: boolean; cwd?: string; nodeId?: string }
export const isSyntheticBashEmptyExitText = (resultText: string | undefined, exitCode: number | null | undefined): boolean =>
  exitCode !== undefined && exitCode !== null && exitCode !== 0 && resultText === `[exit code ${exitCode} (no output)]`

export function bashBodyData(tool: ToolTrace): BashBodyData {
  const meta = asRecord(tool.presentationMeta)
  const exit = meta?.exitCode
  const exitCode = typeof exit === 'number' && Number.isSafeInteger(exit) ? exit : exit === null ? null : undefined
  return {
    command: strField(asRecord(tool.input), 'command'),
    output: isSyntheticBashEmptyExitText(tool.resultText, exitCode) ? undefined : tool.resultText,
    exitCode,
    timedOut: meta?.timedOut === true,
    cwd: strField(meta, 'cwd')?.trim() || undefined,
    nodeId: strField(meta, 'nodeId')?.trim() || undefined,
  }
}

export interface ToolRowStats { addCount?: number; removeCount?: number; text?: string; title: string }
export function toolRowStats(tool: ToolTrace, t: WebMessageTranslator): ToolRowStats | undefined {
  if (tool.toolView !== undefined) return undefined
  if (tool.toolName === 'edit') {
    if (tool.status === 'done' && !tool.isError) {
      const check = checkEditToolResult(tool.presentationMeta)
      return check.ok && check.value.replaced ? { addCount: check.value.diff.addedLines, removeCount: check.value.diff.removedLines, title: t('conv.stats.appliedDiff') } : undefined
    }
    if (tool.status === 'running') {
      const pending = buildPendingEditDiff(tool.input)
      return pending?.kind === 'computed' ? { addCount: pending.addedLines, removeCount: pending.removedLines, title: t('conv.stats.pendingHunks') } : undefined
    }
    return undefined
  }
  if (tool.toolName === 'write') {
    const content = strField(asRecord(tool.input), 'content')
    return content !== undefined ? { text: t('conv.stats.linesCount', { count: splitForLines(content).length }), title: t('conv.stats.writtenLines') } : undefined
  }
  return undefined
}

export type AskUserToolOutcome = 'answered' | 'cancelled' | 'superseded' | 'error'
export interface AskUserToolMetaItem { id: string; question: string; answer: string }
export interface AskUserToolMeta { title: string; questionCount: number; outcome: AskUserToolOutcome; items?: AskUserToolMetaItem[] }
const VALID_ASK_OUTCOMES = new Set<string>(['answered', 'cancelled', 'superseded', 'error'])

export function parseAskUserToolMeta(meta: unknown): AskUserToolMeta | undefined {
  const rec = asRecord(meta)
  const title = strField(rec, 'title')?.trim() ?? ''
  const questionCount = rec?.['questionCount']
  const outcome = rec?.['outcome']
  if (!title || typeof questionCount !== 'number' || !Number.isSafeInteger(questionCount) || questionCount < 1 || typeof outcome !== 'string' || !VALID_ASK_OUTCOMES.has(outcome)) {
    return undefined
  }
  const items = Array.isArray(rec?.['items'])
    ? rec!['items'].reduce<AskUserToolMetaItem[]>((acc, raw) => {
        const r = asRecord(raw)
        const id = strField(r, 'id'), question = strField(r, 'question'), answer = strField(r, 'answer')
        if (id !== undefined && question !== undefined && answer !== undefined) acc.push({ id, question, answer })
        return acc
      }, [])
    : []
  return { title, questionCount, outcome: outcome as AskUserToolOutcome, ...(items.length > 0 ? { items } : {}) }
}

export function formatAskUserInlineSummary(meta: AskUserToolMeta | undefined, fallback: string): string {
  if (meta?.outcome === 'answered' && meta.items?.length) return meta.items.map((i) => `${i.question} → ${i.answer}`).join(' · ')
  if (meta && meta.title !== 'Clarifying Questions' && meta.title !== '问题确认') return meta.title
  return fallback
}

export interface StepGroupSummary {
  stepCount: number
  thinkingCount: number
  toolCount: number
  errorCount: number
  runningCount: number
  modelDurationMs?: number
  toolDurationMs?: number
  toolWallDurationMs?: number
}

export function summarizeStepGroup(steps: ReadonlyArray<FoldableStep>): StepGroupSummary {
  let thinkingCount = 0, toolCount = 0, errorCount = 0, runningCount = 0, modelSum = 0, toolSum = 0, hasUnanchored = false
  const intervals: Array<readonly [number, number]> = []
  for (const step of steps) {
    if (step.kind === 'thinking') {
      thinkingCount += 1
      const m = step.thinking.responseDurationMs
      if (typeof m === 'number' && Number.isFinite(m) && m > 0) modelSum += m
      continue
    }
    toolCount += 1
    if (step.tool.isError || step.tool.status === 'error') errorCount += 1
    if (step.tool.status === 'running') runningCount += 1
    const d = step.tool.durationMs
    if (typeof d === 'number' && Number.isFinite(d) && d > 0) {
      toolSum += d
      if (typeof step.tool.endedAt === 'number' && Number.isFinite(step.tool.endedAt) && step.tool.endedAt > 0) intervals.push([step.tool.endedAt - d, step.tool.endedAt])
      else hasUnanchored = true
    }
  }
  const toolWallDurationMs = !hasUnanchored ? unionDurationMs(intervals) : undefined
  return {
    stepCount: steps.length,
    thinkingCount,
    toolCount,
    errorCount,
    runningCount,
    ...(modelSum > 0 ? { modelDurationMs: modelSum } : {}),
    ...(toolSum > 0 ? { toolDurationMs: toolSum } : {}),
    ...(toolWallDurationMs !== undefined ? { toolWallDurationMs } : {}),
  }
}
