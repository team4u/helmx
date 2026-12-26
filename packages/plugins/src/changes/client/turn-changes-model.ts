/**
 * Pure per-turn file-change extractor for `builtin:changes` (`scope: 'turn'`).
 * Zero React/DOM dependencies (Fast Refresh safe).
 */
import { isPosInt } from '@helmx/plugin-client'
import type { ConversationEntry, ToolDiffRow } from '@helmx/protocol/browser'
import type { GitDiffFileEntry, GitDiffHunk } from '../../contracts-types.js'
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

function editHunks(rows: ToolDiffRow[]): GitDiffHunk[] {
  const hunks: GitDiffHunk[] = []
  let chunk: ToolDiffRow[] = []
  let prevOld: number | undefined
  let prevNew: number | undefined
  function flush() {
    if (!chunk.length) return
    const old = chunk.filter(row => row.kind !== 'add')
    const next = chunk.filter(row => row.kind !== 'remove')
    const oldStart = old[0]?.oldLine ?? 1
    const newStart = next[0]?.newLine ?? 1
    hunks.push({
      oldStart, newStart, oldLines: old.length, newLines: next.length, rows: chunk,
      header: `@@ -${oldStart},${old.length} +${newStart},${next.length} @@`,
    })
    chunk = []
  }
  for (const row of rows) {
    if (('oldLine' in row && prevOld !== undefined && row.oldLine > prevOld + 1) ||
        ('newLine' in row && prevNew !== undefined && row.newLine > prevNew + 1)) flush()
    if ('oldLine' in row) prevOld = row.oldLine
    if ('newLine' in row) prevNew = row.newLine
    chunk.push(row)
  }
  flush()
  return hunks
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

function parseEditDetails(details: unknown) {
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
  return {
    rawPath: path, status: 'M' as const, hunks: editHunks(rows), truncated: diffRaw.truncated === true,
    additions: finiteOrZero(diffRaw.addedLines), deletions: finiteOrZero(diffRaw.removedLines),
  }
}

function extractToolFileChange(msg: Record<string, unknown>, toolCalls: ReadonlyMap<string, unknown>) {
  if ((msg.role !== 'toolResult' && msg.role !== 'tool') || msg.isError === true) return undefined
  const toolName = trimmedStr(msg.toolName)
  if (toolName !== 'edit' && toolName !== 'write') return undefined
  if (toolName === 'edit') {
    const edit = parseEditDetails(msg.details)
    if (edit) return edit
  }
  const callId = trimmedStr(msg.toolCallId)
  const input = callId && asObj(toolCalls.get(callId))
  if (!input) return undefined
  const rawPath = trimmedStr(input.file_path) ?? trimmedStr(input.path)
  if (rawPath === undefined) return undefined
  const write = toolName === 'write'
  const content = write && typeof input.content === 'string' ? input.content : ''
  return { rawPath, status: write ? 'A' as const : 'M' as const, deletions: 0, truncated: false, ...buildWriteHunks(content) }
}

type TurnFile = Omit<NonNullable<ReturnType<typeof extractToolFileChange>>, 'rawPath'>

export function extractConversationTurnChanges(entries: ReadonlyArray<ConversationEntry> | undefined, workspaceCwd?: string): ConversationTurnChangeGroup[] {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const groups: ConversationTurnChangeGroup[] = []
  const toolCalls = new Map<string, unknown>()
  let turnNumber = 0
  let entryIds: number[] = []
  let promptPreview: string | undefined
  let firstAssistantEntryId: number | undefined
  const filesByPath = new Map<string, TurnFile>()
  let fileOutsideCwd = new Set<string>()

  function finishTurn() {
    if (!filesByPath.size) return
    const files: GitDiffFileEntry[] = []
    const fileResults = new Map<string, ChangesFileResult>()
    let additions = 0, deletions = 0
    for (const [path, file] of filesByPath) {
      const { hunks, truncated, ...stats } = file
      additions += stats.additions
      deletions += stats.deletions
      files.push({ ...stats, path, binary: false, untracked: stats.status === 'A' })
      fileResults.set(path, hunks.length || truncated
        ? { kind: 'diff', filePath: path, ...stats, hunks, ...(truncated ? { truncated: true } : {}) }
        : { kind: 'unchanged', filePath: path })
    }
    groups.push({
      turnNumber, turnEntryId: firstAssistantEntryId ?? entryIds[0]!, entryIds,
      ...(promptPreview !== undefined ? { promptPreview } : {}), files, fileResults, fileOutsideCwd, additions, deletions,
    })
    filesByPath.clear()
    fileOutsideCwd = new Set()
  }

  for (const entry of filterActiveEntries(entries)) {
    const input = entry.kind === 'helmx.input' || entry.kind === 'pi.user'
    if (!input && entry.kind !== 'pi.assistant' && !(entry.kind === 'pi.tool-result' && Array.isArray(entry.model))) continue
    if (input || !turnNumber) {
      finishTurn()
      turnNumber++
      entryIds = []
      firstAssistantEntryId = undefined
      promptPreview = input ? summarizePromptText(entry) : undefined
    }
    entryIds.push(entry.id)
    if (input) continue
    if (entry.kind === 'pi.assistant') {
      firstAssistantEntryId ??= entry.id
      if (!Array.isArray(entry.model)) continue
      for (const msg of entry.model) {
        const content = asObj(msg)?.['content']
        if (!Array.isArray(content)) continue
        for (const rawBlock of content) {
          const b = asObj(rawBlock)
          if (!b || (b['type'] !== 'toolCall' && b['type'] !== 'tool_use')) continue
          const callId = trimmedStr(b['id']) ?? trimmedStr(b['callId'])
          const name = trimmedStr(b['name'])
          if (callId !== undefined && name !== undefined) toolCalls.set(callId, 'arguments' in b ? b.arguments : b.input)
        }
      }
      continue
    }
    if (entry.kind !== 'pi.tool-result' || !Array.isArray(entry.model)) continue
    for (const rawMsg of entry.model) {
      const msg = asObj(rawMsg)
      const change = msg ? extractToolFileChange(msg, toolCalls) : undefined
      if (!change) continue
      const { rawPath, ...file } = change
      const { path, outsideCwd } = normalizeTurnFilePath(rawPath, workspaceCwd)
      const existing = filesByPath.get(path)
      if (!existing) {
        filesByPath.set(path, file)
        if (outsideCwd) fileOutsideCwd.add(path)
      } else {
        if (file.status === 'M') existing.status = 'M'
        existing.additions += file.additions
        existing.deletions += file.deletions
        existing.hunks = existing.hunks.concat(file.hunks)
        existing.truncated ||= file.truncated
      }
    }
  }
  finishTurn()
  return groups
}

export function findTurnChangeGroup(groups: ReadonlyArray<ConversationTurnChangeGroup>, turnKey: string | undefined): ConversationTurnChangeGroup | undefined {
  if (groups.length === 0) return undefined
  const trimmed = turnKey?.trim()
  if (!trimmed) return groups.at(-1)
  return groups.find((g) => g.turnEntryId === Number(trimmed) || g.entryIds.includes(Number(trimmed)) || String(g.turnNumber) === trimmed) ?? groups.at(-1)
}
