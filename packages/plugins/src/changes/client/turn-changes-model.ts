/**
 * Pure per-turn file-change extractor for `builtin:changes` (`scope: 'turn'`).
 * Zero React/DOM dependencies (Fast Refresh safe).
 */
import { isPosInt } from '@helmx/plugin-client'
import type { ConversationEntry, ToolDiffRow, ToolEditDiff } from '@helmx/protocol/browser'
import type { GitDiffFileEntry, GitDiffHunk, GitDiffHunkRow } from '../../contracts-types.js'
import { asObj, type ChangesFileResult } from './diff-model.ts'

export interface ConversationTurnChangeGroup {
  readonly turnNumber: number
  readonly turnEntryId: number
  readonly entryIds: ReadonlyArray<number>
  readonly promptPreview?: string
  readonly files: GitDiffFileEntry[]
  readonly fileResults: ReadonlyMap<string, ChangesFileResult>
  readonly fileOutsideCwd: ReadonlySet<string>
  readonly additions: number
  readonly deletions: number
}

const MAX_WRITE_PREVIEW_LINES = 400
const trimmedStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
const normSlashes = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')
const finiteOrZero = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

function filterActiveEntries(entries: ReadonlyArray<ConversationEntry>): ConversationEntry[] {
  const rewindIds = new Set<number>()
  const ranges: Array<readonly [number, number]> = []
  for (const entry of entries) {
    if (entry.kind !== 'helmx.rewind') continue
    rewindIds.add(entry.id)
    const data = asObj(entry.data)
    const markerId = entry.id, fromId = Number(data?.['fromEntryId']), throughId = Number(data?.['throughEntryId'])
    if (isPosInt(fromId) && isPosInt(throughId) && throughId >= fromId && isPosInt(markerId) && markerId > throughId) {
      ranges.push([fromId, throughId])
    }
  }
  if (rewindIds.size === 0) return [...entries]
  return entries.filter((e) => !rewindIds.has(e.id) && (ranges.length === 0 || !ranges.some(([a, b]) => e.id >= a && e.id <= b)))
}

export function normalizeTurnFilePath(rawPath: string, workspaceCwd?: string): { path: string; outsideCwd: boolean } {
  const trimmed = rawPath.trim()
  const normRaw = normSlashes(trimmed)
  const normCwd = workspaceCwd?.trim() ? normSlashes(workspaceCwd) : undefined
  if (normCwd !== undefined) {
    if (normRaw === normCwd) return { path: '.', outsideCwd: false }
    if (normRaw.startsWith(`${normCwd}/`)) return { path: normRaw.slice(normCwd.length + 1), outsideCwd: false }
  }
  if (/^(\/|~\/|[A-Za-z]:\/|\.\.(\/|$))/.test(normRaw) || normRaw.includes('/../')) return { path: trimmed, outsideCwd: true }
  return { path: normRaw.replace(/^\.\//, ''), outsideCwd: false }
}

function summarizePromptText(entry: ConversationEntry): string | undefined {
  const firstLine = (s: string) => s.split('\n')[0]!.trim().slice(0, 72)
  const direct = trimmedStr(asObj(entry.data)?.['text'])
  if (direct !== undefined) return firstLine(direct)
  if (!Array.isArray(entry.model)) return undefined
  for (const msg of entry.model) {
    const content = asObj(msg)?.['content']
    const s = trimmedStr(content)
    if (s !== undefined) return firstLine(s)
    if (Array.isArray(content)) {
      for (const blk of content) {
        const b = asObj(blk)
        const text = b?.['type'] === 'text' ? trimmedStr(b['text']) : undefined
        if (text !== undefined) return firstLine(text)
      }
    }
  }
  return undefined
}

export function convertEditDiffToHunks(diff: ToolEditDiff): GitDiffHunk[] {
  if (diff.rows.length === 0) return []
  const chunks: ToolDiffRow[][] = []
  let current: ToolDiffRow[] = []
  let prevOld: number | undefined
  let prevNew: number | undefined
  for (const row of diff.rows) {
    const rOld = row.kind !== 'add' ? row.oldLine : undefined
    const rNew = row.kind !== 'remove' ? row.newLine : undefined
    const contiguous = current.length === 0 || ((rOld === undefined || prevOld === undefined || rOld <= prevOld + 1) && (rNew === undefined || prevNew === undefined || rNew <= prevNew + 1))
    if (!contiguous) { chunks.push(current); current = [] }
    current.push(row)
    if (rOld !== undefined) prevOld = rOld
    if (rNew !== undefined) prevNew = rNew
  }
  if (current.length > 0) chunks.push(current)

  return chunks.map((chunk): GitDiffHunk => {
    let oldStart: number | undefined, newStart: number | undefined, oldLines = 0, newLines = 0
    const rows: GitDiffHunkRow[] = chunk.map((r) => {
      if (r.kind === 'add') { newStart ??= r.newLine; newLines += 1; return { kind: 'add', newLine: r.newLine, text: r.text } }
      if (r.kind === 'remove') { oldStart ??= r.oldLine; oldLines += 1; return { kind: 'remove', oldLine: r.oldLine, text: r.text } }
      oldStart ??= r.oldLine; newStart ??= r.newLine; oldLines += 1; newLines += 1
      return { kind: 'context', oldLine: r.oldLine, newLine: r.newLine, text: r.text }
    })
    const oStart = oldStart ?? 1, nStart = newStart ?? 1
    return { oldStart: oStart, oldLines, newStart: nStart, newLines, header: `@@ -${oStart},${oldLines} +${nStart},${newLines} @@`, rows }
  })
}

function buildWriteHunks(content: string): { additions: number; hunks: GitDiffHunk[] } {
  const lines = content === '' ? [] : content.split('\n')
  const preview = lines.slice(0, MAX_WRITE_PREVIEW_LINES)
  return {
    additions: lines.length,
    hunks: preview.length > 0
      ? [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: preview.length, header: `@@ -0,0 +1,${preview.length} @@`, rows: preview.map((text, idx) => ({ kind: 'add' as const, newLine: idx + 1, text })) }]
      : [],
  }
}

function parseEditDetails(details: unknown): { path: string; diff: ToolEditDiff } | undefined {
  const d = asObj(details)
  const path = trimmedStr(d?.['path'])
  const diffRaw = asObj(d?.['diff'])
  if (path === undefined || !diffRaw || !Array.isArray(diffRaw['rows'])) return undefined
  const rows: ToolDiffRow[] = []
  for (const rawRow of diffRaw['rows']) {
    const r = asObj(rawRow)
    if (!r || typeof r['text'] !== 'string') return undefined
    const oldLine = isPosInt(r['oldLine']) ? r['oldLine'] : undefined
    const newLine = isPosInt(r['newLine']) ? r['newLine'] : undefined
    if (r['kind'] === 'add' && newLine !== undefined) rows.push({ kind: 'add', newLine, text: r['text'] })
    else if (r['kind'] === 'remove' && oldLine !== undefined) rows.push({ kind: 'remove', oldLine, text: r['text'] })
    else if (r['kind'] === 'context' && oldLine !== undefined && newLine !== undefined) rows.push({ kind: 'context', oldLine, newLine, text: r['text'] })
    else return undefined
  }
  const lineNumbersKnown = diffRaw['lineNumbersKnown'] === false ? false : undefined
  const firstChangedLine = lineNumbersKnown === false ? undefined : finiteOrZero(diffRaw['firstChangedLine']) || undefined
  return {
    path,
    diff: {
      addedLines: finiteOrZero(diffRaw['addedLines']),
      removedLines: finiteOrZero(diffRaw['removedLines']),
      ...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
      truncated: diffRaw['truncated'] === true,
      ...(lineNumbersKnown === false ? { lineNumbersKnown: false } : {}),
      rows,
    },
  }
}

const getToolInputPath = (input: unknown): string | undefined => trimmedStr(asObj(input)?.['file_path']) ?? trimmedStr(asObj(input)?.['path'])

function extractToolFileChange(msg: Record<string, unknown>, toolCalls: ReadonlyMap<string, { name: string; input: unknown }>) {
  if ((msg['role'] !== 'toolResult' && msg['role'] !== 'tool') || msg['isError'] === true) return undefined
  const toolName = trimmedStr(msg['toolName'])
  if (toolName !== 'edit' && toolName !== 'write') return undefined
  const callId = trimmedStr(msg['toolCallId'])
  const paired = callId !== undefined ? toolCalls.get(callId) : undefined
  if (toolName === 'edit') {
    const parsed = parseEditDetails(msg['details'])
    if (parsed !== undefined) {
      return {
        rawPath: parsed.path, status: 'M' as const, additions: parsed.diff.addedLines, deletions: parsed.diff.removedLines,
        hunks: convertEditDiffToHunks(parsed.diff), truncated: parsed.diff.truncated,
      }
    }
    const rawPath = getToolInputPath(paired?.input)
    return rawPath !== undefined ? { rawPath, status: 'M' as const, additions: 0, deletions: 0, hunks: [] as GitDiffHunk[], truncated: false } : undefined
  }
  const rawPath = getToolInputPath(paired?.input)
  if (rawPath === undefined) return undefined
  const content = typeof asObj(paired?.input)?.['content'] === 'string' ? (asObj(paired?.input)!['content'] as string) : ''
  const { additions, hunks } = buildWriteHunks(content)
  return { rawPath, status: 'A' as const, additions, deletions: 0, hunks, truncated: false }
}

interface MutableTurnBucket {
  readonly turnNumber: number
  firstEntryId: number
  firstAssistantEntryId?: number
  readonly entryIds: number[]
  promptPreview?: string
  readonly filesByPath: Map<string, { entry: GitDiffFileEntry; outsideCwd: boolean; hunks: GitDiffHunk[]; additions: number; deletions: number; truncated: boolean }>
}

export function extractConversationTurnChanges(entries: ReadonlyArray<ConversationEntry> | undefined, workspaceCwd?: string): ConversationTurnChangeGroup[] {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const buckets: MutableTurnBucket[] = []
  const toolCalls = new Map<string, { name: string; input: unknown }>()
  let current: MutableTurnBucket | null = null
  let nextTurnNumber = 1

  const ensureTurn = (entry: ConversationEntry, isInput: boolean): MutableTurnBucket => {
    if (isInput || current === null) {
      current = { turnNumber: nextTurnNumber++, firstEntryId: entry.id, entryIds: [entry.id], promptPreview: isInput ? summarizePromptText(entry) : undefined, filesByPath: new Map() }
      buckets.push(current)
      return current
    }
    current.entryIds.push(entry.id)
    if (current.firstAssistantEntryId === undefined && entry.kind === 'pi.assistant') current.firstAssistantEntryId = entry.id
    return current
  }

  for (const entry of filterActiveEntries(entries)) {
    if (entry.kind === 'helmx.input' || entry.kind === 'pi.user') { ensureTurn(entry, true); continue }
    if (entry.kind === 'pi.assistant') {
      const turn = ensureTurn(entry, false)
      turn.firstAssistantEntryId ??= entry.id
      if (!Array.isArray(entry.model)) continue
      for (const msg of entry.model) {
        const content = asObj(msg)?.['content']
        if (!Array.isArray(content)) continue
        for (const rawBlock of content) {
          const b = asObj(rawBlock)
          if (!b || (b['type'] !== 'toolCall' && b['type'] !== 'tool_use')) continue
          const callId = trimmedStr(b['id']) ?? trimmedStr(b['callId'])
          const name = trimmedStr(b['name'])
          if (callId !== undefined && name !== undefined) toolCalls.set(callId, { name, input: 'arguments' in b ? b['arguments'] : b['input'] })
        }
      }
      continue
    }
    if (entry.kind !== 'pi.tool-result' || !Array.isArray(entry.model)) continue
    const turn = ensureTurn(entry, false)
    for (const rawMsg of entry.model) {
      const msg = asObj(rawMsg)
      const change = msg ? extractToolFileChange(msg, toolCalls) : undefined
      if (!change) continue
      const norm = normalizeTurnFilePath(change.rawPath, workspaceCwd)
      const existing = turn.filesByPath.get(norm.path)
      if (existing === undefined) {
        turn.filesByPath.set(norm.path, {
          entry: { path: norm.path, status: change.status, additions: change.additions, deletions: change.deletions, binary: false, untracked: change.status === 'A' },
          outsideCwd: norm.outsideCwd, hunks: change.hunks, additions: change.additions, deletions: change.deletions, truncated: change.truncated,
        })
      } else {
        if (change.status === 'M') existing.entry.status = 'M'
        existing.entry.untracked = existing.entry.status === 'A'
        existing.additions += change.additions
        existing.deletions += change.deletions
        existing.entry.additions = existing.additions
        existing.entry.deletions = existing.deletions
        existing.hunks = [...existing.hunks, ...change.hunks]
        existing.truncated ||= change.truncated
      }
    }
  }

  return buckets
    .filter((b) => b.filesByPath.size > 0)
    .map((bucket): ConversationTurnChangeGroup => {
      const files: GitDiffFileEntry[] = []
      const fileResults = new Map<string, ChangesFileResult>()
      const fileOutsideCwd = new Set<string>()
      let additions = 0, deletions = 0
      for (const item of bucket.filesByPath.values()) {
        files.push(item.entry)
        additions += item.additions
        deletions += item.deletions
        if (item.outsideCwd) fileOutsideCwd.add(item.entry.path)
        fileResults.set(
          item.entry.path,
          item.hunks.length > 0 || item.truncated
            ? {
                kind: 'diff', filePath: item.entry.path, status: item.entry.status, additions: item.additions, deletions: item.deletions, hunks: item.hunks,
                ...(item.truncated ? { truncated: true as const } : {}),
              }
            : { kind: 'unchanged', filePath: item.entry.path },
        )
      }
      return {
        turnNumber: bucket.turnNumber,
        turnEntryId: bucket.firstAssistantEntryId ?? bucket.firstEntryId,
        entryIds: bucket.entryIds,
        ...(bucket.promptPreview !== undefined ? { promptPreview: bucket.promptPreview } : {}),
        files, fileResults, fileOutsideCwd, additions, deletions,
      }
    })
}

export function findTurnChangeGroup(groups: ReadonlyArray<ConversationTurnChangeGroup>, turnKey: string | undefined): ConversationTurnChangeGroup | undefined {
  if (groups.length === 0) return undefined
  const trimmed = turnKey?.trim()
  if (!trimmed) return groups.at(-1)
  return groups.find((g) => g.turnEntryId === Number(trimmed) || g.entryIds.includes(Number(trimmed)) || String(g.turnNumber) === trimmed) ?? groups.at(-1)
}
