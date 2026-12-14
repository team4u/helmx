/**
 * Pure per-turn file-change extractor for `builtin:changes` (`scope: 'turn'`):
 * parses active (non-rewound) `ConversationEntry[]` (`edit` / `write` tool executions)
 * into chronological turn change groups with normalized file lists and synthetic
 * `GitDiffHunk`s so users can inspect per-turn diffs even outside Git repositories
 * and jump directly between conversation turns and `DiffViewer`.
 * Zero React/DOM dependencies (Fast Refresh safe).
 */
import type {
  ConversationEntry,
  ToolDiffRow,
  ToolEditDiff,
} from '@helmx/protocol/browser'
import type {
  GitDiffFileEntry,
  GitDiffFileResult,
  GitDiffHunk,
  GitDiffHunkRow,
} from '../../contracts-types.js'

export interface ConversationTurnChangeGroup {
  readonly turnNumber: number
  readonly turnEntryId: string
  readonly entryIds: ReadonlyArray<string>
  readonly promptPreview?: string
  readonly files: GitDiffFileEntry[]
  readonly fileResults: ReadonlyMap<string, GitDiffFileResult>
  readonly fileOutsideCwd: ReadonlySet<string>
  readonly additions: number
  readonly deletions: number
}

const MAX_WRITE_PREVIEW_LINES = 400

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function normalizePosixSlashes(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '')
}

function isSafePositiveInt(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0
}

function filterActiveEntries(entries: ReadonlyArray<ConversationEntry>): ConversationEntry[] {
  const rewindIds = new Set<string>()
  const ranges: Array<readonly [number, number]> = []
  for (const entry of entries) {
    if (entry.kind !== 'helmx.rewind') continue
    rewindIds.add(entry.id)
    const data = isRecord(entry.data) ? entry.data : undefined
    const markerId = Number(entry.id)
    const fromId = Number(data?.['fromEntryId'])
    const throughId = Number(data?.['throughEntryId'])
    if (
      isSafePositiveInt(fromId) &&
      isSafePositiveInt(throughId) &&
      throughId >= fromId &&
      isSafePositiveInt(markerId) &&
      markerId > throughId
    ) {
      ranges.push([fromId, throughId])
    }
  }
  if (rewindIds.size === 0) return [...entries]
  return entries.filter((entry) => {
    if (rewindIds.has(entry.id)) return false
    if (ranges.length === 0) return true
    const id = Number(entry.id)
    return !Number.isFinite(id) || !ranges.some(([from, through]) => id >= from && id <= through)
  })
}

export function normalizeTurnFilePath(
  rawPath: string,
  workspaceCwd?: string,
): { path: string; outsideCwd: boolean } {
  const trimmed = rawPath.trim()
  const normRaw = normalizePosixSlashes(trimmed)
  const normCwd = workspaceCwd !== undefined && workspaceCwd.trim() !== '' ? normalizePosixSlashes(workspaceCwd) : undefined

  if (normCwd !== undefined) {
    if (normRaw === normCwd) return { path: '.', outsideCwd: false }
    if (normRaw.startsWith(`${normCwd}/`)) {
      return { path: normRaw.slice(normCwd.length + 1), outsideCwd: false }
    }
  }

  const isAbsoluteOrHome = normRaw.startsWith('/') || normRaw.startsWith('~/') || /^[A-Za-z]:\//.test(normRaw)
  const escapesRelative = normRaw === '..' || normRaw.startsWith('../') || normRaw.includes('/../')
  if (isAbsoluteOrHome || escapesRelative) {
    return { path: trimmed, outsideCwd: true }
  }
  return { path: normRaw.replace(/^\.\//, ''), outsideCwd: false }
}

function summarizePromptText(entry: ConversationEntry): string | undefined {
  if (isRecord(entry.data)) {
    const text = nonEmptyStr(entry.data['text'])
    if (text !== undefined) return text.split('\n')[0]!.trim().slice(0, 72)
  }
  if (Array.isArray(entry.model)) {
    for (const msg of entry.model) {
      if (!isRecord(msg)) continue
      if (typeof msg['content'] === 'string' && msg['content'].trim() !== '') {
        return msg['content'].trim().split('\n')[0]!.slice(0, 72)
      }
      if (Array.isArray(msg['content'])) {
        for (const blk of msg['content']) {
          if (isRecord(blk) && blk['type'] === 'text' && typeof blk['text'] === 'string' && blk['text'].trim() !== '') {
            return blk['text'].trim().split('\n')[0]!.slice(0, 72)
          }
        }
      }
    }
  }
  return undefined
}

function buildHunkFromRows(rows: ReadonlyArray<ToolDiffRow>): GitDiffHunk[] {
  if (rows.length === 0) return []
  const chunks: ToolDiffRow[][] = []
  let current: ToolDiffRow[] = []
  let prevOld: number | undefined
  let prevNew: number | undefined

  for (const row of rows) {
    const rowOldLine = row.kind !== 'add' ? row.oldLine : undefined
    const rowNewLine = row.kind !== 'remove' ? row.newLine : undefined
    const contiguous =
      current.length === 0 ||
      ((rowOldLine === undefined || prevOld === undefined || rowOldLine <= prevOld + 1) &&
        (rowNewLine === undefined || prevNew === undefined || rowNewLine <= prevNew + 1))
    if (!contiguous && current.length > 0) {
      chunks.push(current)
      current = []
    }
    current.push(row)
    if (rowOldLine !== undefined) prevOld = rowOldLine
    if (rowNewLine !== undefined) prevNew = rowNewLine
  }
  if (current.length > 0) chunks.push(current)

  return chunks.map((chunk): GitDiffHunk => {
    let oldStart: number | undefined
    let newStart: number | undefined
    let oldLines = 0
    let newLines = 0
    const mappedRows: GitDiffHunkRow[] = chunk.map((r) => {
      if (r.kind === 'add') {
        if (newStart === undefined) newStart = r.newLine
        newLines += 1
        return { kind: 'add', newLine: r.newLine, text: r.text }
      }
      if (r.kind === 'remove') {
        if (oldStart === undefined) oldStart = r.oldLine
        oldLines += 1
        return { kind: 'remove', oldLine: r.oldLine, text: r.text }
      }
      if (oldStart === undefined) oldStart = r.oldLine
      if (newStart === undefined) newStart = r.newLine
      oldLines += 1
      newLines += 1
      return { kind: 'context', oldLine: r.oldLine, newLine: r.newLine, text: r.text }
    })
    const effectiveOldStart = oldStart ?? 1
    const effectiveNewStart = newStart ?? 1
    return {
      oldStart: effectiveOldStart,
      oldLines,
      newStart: effectiveNewStart,
      newLines,
      header: `@@ -${effectiveOldStart},${oldLines} +${effectiveNewStart},${newLines} @@`,
      rows: mappedRows,
    }
  })
}

export function convertEditDiffToHunks(diff: ToolEditDiff): GitDiffHunk[] {
  return buildHunkFromRows(diff.rows)
}

function buildWriteResult(filePath: string, content: string): GitDiffFileResult {
  const lines = content === '' ? [] : content.split('\n')
  const previewLines = lines.slice(0, MAX_WRITE_PREVIEW_LINES)
  const rows: GitDiffHunkRow[] = previewLines.map((line, index) => ({
    kind: 'add',
    newLine: index + 1,
    text: line,
  }))
  const hunks: GitDiffHunk[] =
    rows.length > 0
      ? [
          {
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: previewLines.length,
            header: `@@ -0,0 +1,${previewLines.length} @@`,
            rows,
          },
        ]
      : []
  return {
    kind: 'diff',
    filePath,
    status: 'A',
    additions: lines.length,
    deletions: 0,
    hunks,
  }
}

interface MutableTurnBucket {
  readonly turnNumber: number
  firstEntryId: string
  firstAssistantEntryId?: string
  readonly entryIds: string[]
  promptPreview?: string
  readonly filesByPath: Map<string, {
    entry: GitDiffFileEntry
    outsideCwd: boolean
    hunks: GitDiffHunk[]
    additions: number
    deletions: number
  }>
}

function parseEditDetails(details: unknown): { path: string; diff: ToolEditDiff } | undefined {
  if (!isRecord(details)) return undefined
  const path = nonEmptyStr(details['path'])
  const diffRaw = details['diff']
  if (path === undefined || !isRecord(diffRaw) || !Array.isArray(diffRaw['rows'])) return undefined
  const addedLines = typeof diffRaw['addedLines'] === 'number' && Number.isFinite(diffRaw['addedLines']) ? diffRaw['addedLines'] : 0
  const removedLines = typeof diffRaw['removedLines'] === 'number' && Number.isFinite(diffRaw['removedLines']) ? diffRaw['removedLines'] : 0
  const lineNumbersKnown = diffRaw['lineNumbersKnown'] === false ? false : undefined
  const firstChangedLine =
    lineNumbersKnown === false
      ? undefined
      : typeof diffRaw['firstChangedLine'] === 'number' && Number.isFinite(diffRaw['firstChangedLine']) && diffRaw['firstChangedLine'] > 0
        ? diffRaw['firstChangedLine']
        : undefined
  const rows: ToolDiffRow[] = []
  for (const row of diffRaw['rows']) {
    if (!isRecord(row) || typeof row['text'] !== 'string') return undefined
    const kind = row['kind']
    const oldLine = typeof row['oldLine'] === 'number' && Number.isSafeInteger(row['oldLine']) && row['oldLine'] > 0 ? row['oldLine'] : undefined
    const newLine = typeof row['newLine'] === 'number' && Number.isSafeInteger(row['newLine']) && row['newLine'] > 0 ? row['newLine'] : undefined
    if (kind === 'add' && newLine !== undefined) {
      rows.push({ kind: 'add', newLine, text: row['text'] })
    } else if (kind === 'remove' && oldLine !== undefined) {
      rows.push({ kind: 'remove', oldLine, text: row['text'] })
    } else if (kind === 'context' && oldLine !== undefined && newLine !== undefined) {
      rows.push({ kind: 'context', oldLine, newLine, text: row['text'] })
    } else {
      return undefined
    }
  }
  return {
    path,
    diff: {
      addedLines,
      removedLines,
      ...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
      truncated: diffRaw['truncated'] === true,
      ...(lineNumbersKnown === false ? { lineNumbersKnown: false } : {}),
      rows,
    },
  }
}

function getToolInputPath(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined
  return nonEmptyStr(input['file_path']) ?? nonEmptyStr(input['path'])
}

export function extractConversationTurnChanges(
  entries: ReadonlyArray<ConversationEntry> | undefined,
  workspaceCwd?: string,
): ConversationTurnChangeGroup[] {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const activeEntries = filterActiveEntries(entries)
  const buckets: MutableTurnBucket[] = []
  const toolCalls = new Map<string, { name: string; input: unknown }>()
  let current: MutableTurnBucket | null = null
  let nextTurnNumber = 1

  const ensureTurn = (entry: ConversationEntry, isInput: boolean): MutableTurnBucket => {
    if (isInput || current === null) {
      current = {
        turnNumber: nextTurnNumber++,
        firstEntryId: entry.id,
        entryIds: [entry.id],
        promptPreview: isInput ? summarizePromptText(entry) : undefined,
        filesByPath: new Map(),
      }
      buckets.push(current)
      return current
    }
    current.entryIds.push(entry.id)
    if (current.firstAssistantEntryId === undefined && entry.kind === 'pi.assistant') {
      current.firstAssistantEntryId = entry.id
    }
    return current
  }

  for (const entry of activeEntries) {
    if (entry.kind === 'helmx.input' || entry.kind === 'pi.user') {
      ensureTurn(entry, true)
      continue
    }

    if (entry.kind === 'pi.assistant') {
      const turn = ensureTurn(entry, false)
      if (turn.firstAssistantEntryId === undefined) turn.firstAssistantEntryId = entry.id
      if (Array.isArray(entry.model)) {
        for (const msg of entry.model) {
          if (!isRecord(msg) || !Array.isArray(msg['content'])) continue
          for (const block of msg['content']) {
            if (!isRecord(block)) continue
            if (block['type'] !== 'toolCall' && block['type'] !== 'tool_use') continue
            const callId = nonEmptyStr(block['id']) ?? nonEmptyStr(block['callId'])
            const name = nonEmptyStr(block['name'])
            if (callId !== undefined && name !== undefined) {
              toolCalls.set(callId, {
                name,
                input: 'arguments' in block ? block['arguments'] : block['input'],
              })
            }
          }
        }
      }
      continue
    }

    if (entry.kind === 'pi.tool-result') {
      const turn = ensureTurn(entry, false)
      if (!Array.isArray(entry.model)) continue
      for (const msg of entry.model) {
        if (!isRecord(msg) || (msg['role'] !== 'toolResult' && msg['role'] !== 'tool')) continue
        if (msg['isError'] === true) continue
        const toolName = nonEmptyStr(msg['toolName'])
        if (toolName !== 'edit' && toolName !== 'write') continue
        const callId = nonEmptyStr(msg['toolCallId'])
        const paired = callId !== undefined ? toolCalls.get(callId) : undefined

        let rawPath: string | undefined
        let additions = 0
        let deletions = 0
        let hunks: GitDiffHunk[] = []
        let status: 'A' | 'M' = toolName === 'write' ? 'A' : 'M'

        if (toolName === 'edit') {
          const parsed = parseEditDetails(msg['details'])
          if (parsed !== undefined) {
            rawPath = parsed.path
            additions = parsed.diff.addedLines
            deletions = parsed.diff.removedLines
            hunks = convertEditDiffToHunks(parsed.diff)
          } else {
            rawPath = getToolInputPath(paired?.input)
          }
        } else {
          rawPath = getToolInputPath(paired?.input)
          const content = isRecord(paired?.input) && typeof paired.input['content'] === 'string'
            ? paired.input['content']
            : ''
          if (rawPath !== undefined) {
            const writeRes = buildWriteResult(rawPath, content)
            if (writeRes.kind === 'diff') {
              additions = writeRes.additions
              hunks = writeRes.hunks
            }
          }
        }

        if (rawPath === undefined) continue
        const norm = normalizeTurnFilePath(rawPath, workspaceCwd)
        const existing = turn.filesByPath.get(norm.path)
        if (existing === undefined) {
          turn.filesByPath.set(norm.path, {
            entry: {
              path: norm.path,
              status,
              additions,
              deletions,
              binary: false,
              untracked: status === 'A',
            },
            outsideCwd: norm.outsideCwd,
            hunks,
            additions,
            deletions,
          })
        } else {
          if (status === 'M') existing.entry.status = 'M'
          existing.entry.untracked = existing.entry.status === 'A'
          existing.additions += additions
          existing.deletions += deletions
          existing.entry.additions = existing.additions
          existing.entry.deletions = existing.deletions
          existing.hunks = [...existing.hunks, ...hunks]
        }
      }
    }
  }

  const groups: ConversationTurnChangeGroup[] = []
  for (const bucket of buckets) {
    if (bucket.filesByPath.size === 0) continue
    const files: GitDiffFileEntry[] = []
    const fileResults = new Map<string, GitDiffFileResult>()
    const fileOutsideCwd = new Set<string>()
    let additions = 0
    let deletions = 0

    for (const item of bucket.filesByPath.values()) {
      files.push(item.entry)
      additions += item.additions
      deletions += item.deletions
      if (item.outsideCwd) fileOutsideCwd.add(item.entry.path)
      fileResults.set(
        item.entry.path,
        item.hunks.length > 0
          ? {
              kind: 'diff',
              filePath: item.entry.path,
              status: item.entry.status,
              additions: item.additions,
              deletions: item.deletions,
              hunks: item.hunks,
            }
          : {
              kind: 'unchanged',
              filePath: item.entry.path,
            },
      )
    }

    groups.push({
      turnNumber: bucket.turnNumber,
      turnEntryId: bucket.firstAssistantEntryId ?? bucket.firstEntryId,
      entryIds: bucket.entryIds,
      ...(bucket.promptPreview !== undefined ? { promptPreview: bucket.promptPreview } : {}),
      files,
      fileResults,
      fileOutsideCwd,
      additions,
      deletions,
    })
  }
  return groups
}

export function findTurnChangeGroup(
  groups: ReadonlyArray<ConversationTurnChangeGroup>,
  turnKey: string | undefined,
): ConversationTurnChangeGroup | undefined {
  if (groups.length === 0) return undefined
  if (turnKey === undefined || turnKey.trim() === '') return groups[groups.length - 1]
  const trimmed = turnKey.trim()
  return (
    groups.find(
      (g) => g.turnEntryId === trimmed || g.entryIds.includes(trimmed) || String(g.turnNumber) === trimmed,
    ) ?? groups[groups.length - 1]
  )
}
