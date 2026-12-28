/** Pure turn-level touched-file aggregator (plain .ts, zero React/DOM deps). */
import { omitUndefined, type ToolEditDiff } from '@helmx/protocol/browser'
import { checkEditToolResult } from './edit-diff-model.js'
import { turnTools } from './timeline-tools.js'
import type { AssistantTurn, ToolTrace } from './timeline-model.js'
import { firstChangedDiffLine, inputPathOf, writeBodyData } from './tool-body-model.js'
import { isOutsideCwdPath, resolveWorkspaceFileRef, type WorkspaceConversationNode } from './workspace-file-url.js'

export interface TurnTouchedFileEdit {
  readonly diff: ToolEditDiff
  readonly startLine?: number
  readonly deferredResult?: { readonly entryId: number; readonly callId: string }
}
export interface TurnTouchedFile {
  readonly conversationId: number
  readonly path: string
  readonly displayPath: string
  readonly outsideCwd: boolean
  readonly kind: 'edit' | 'write'
  readonly addedLines?: number
  readonly removedLines?: number
  readonly lineCount?: number
  readonly startLine?: number
  readonly artifactId?: string
  readonly edits?: ReadonlyArray<TurnTouchedFileEdit>
}
export interface ExtractTurnTouchedFilesOptions {
  readonly conversationId: number
  readonly conversationCwd?: string
  readonly treeWorkspaces?: ReadonlyArray<Pick<WorkspaceConversationNode, 'id' | 'cwd'>>
}

export function formatCompactFilePath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length <= 2) return path
  const tail = parts.slice(-2).join('/')
  return normalized.startsWith('~/') ? `~/…/${tail}` : `…/${tail}`
}

export function splitFilePathParts(path: string): { fileName: string; dirPath: string } {
  const normalized = path.replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  if (slash < 0) return { fileName: path, dirPath: '' }
  return { fileName: normalized.slice(slash + 1) || path, dirPath: normalized.slice(0, slash) || '/' }
}

/**
 * Returns basename labels, adding the minimal trailing parent directory segments needed
 * to disambiguate colliding names (bounded by segment count so identical paths terminate).
 */
export function computeCompactFileLabels(paths: ReadonlyArray<string>): string[] {
  const segmentsList = paths.map((raw) => raw.replace(/\\/g, '/').split('/').filter(Boolean))
  const labels = segmentsList.map((parts, i) => parts.at(-1) ?? paths[i]!)
  for (let depth = 2; ; depth++) {
    const duplicates = new Set<string>()
    const seen = new Set<string>()
    for (const label of labels) {
      if (seen.has(label)) duplicates.add(label)
      seen.add(label)
    }
    let changed = false
    for (const [i, parts] of segmentsList.entries()) {
      if (depth > parts.length || !duplicates.has(labels[i]!)) continue
      labels[i] = parts.slice(-depth).join('/')
      changed = true
    }
    if (!changed) return labels
  }
}

export function extractTurnTouchedFiles(turn: AssistantTurn, opts: ExtractTurnTouchedFilesOptions): TurnTouchedFile[] {
  const byKey = new Map<string, {
    conversationId: number; path: string; kind: 'edit' | 'write'
    addedLines?: number; removedLines?: number; lineCount?: number; startLine?: number; artifactId?: string; edits?: TurnTouchedFileEdit[]
  }>()
  for (const tool of turnTools(turn.segments)) {
    if (tool.status !== 'done' || tool.isError || (tool.toolName !== 'edit' && tool.toolName !== 'write')) continue
    const edit = tool.toolName === 'edit' ? checkEditToolResult(tool.presentationMeta) : undefined
    if (edit?.ok && !edit.value.replaced) continue
    const path = edit?.ok ? edit.value.path : inputPathOf(tool.input)
    if (!path?.trim()) continue
    const resolved = resolveWorkspaceFileRef(path, { ...opts, scope: 'node' })
    if (!resolved) continue
    const key = `${resolved.conversationId}:${resolved.path}`
    const previous = byKey.get(key)
    const file: NonNullable<typeof previous> = previous ?? {
      conversationId: resolved.conversationId, path: resolved.path, kind: tool.toolName,
    }
    if (tool.toolName === 'write') {
      file.kind = 'write'
      const { lineCount } = writeBodyData(tool)
      if (lineCount !== undefined) file.lineCount = lineCount
      if (previous) file.addedLines = file.removedLines = file.startLine = file.edits = undefined
    } else if (edit?.ok) {
      const { diff } = edit.value
      file.addedLines = (file.addedLines ?? 0) + diff.addedLines
      file.removedLines = (file.removedLines ?? 0) + diff.removedLines
      const startLine = firstChangedDiffLine(diff)
      if (startLine !== undefined) file.startLine = startLine
      file.edits ??= []
      // Dialogue receipts omit the diff rows but retain the identity of the original result.
      const deferredResult = tool.resultTruncation && diff.truncated && diff.rows.length === 0 && tool.resultEntryId && tool.callId
        ? { entryId: tool.resultEntryId, callId: tool.callId } : undefined
      file.edits.push(omitUndefined({ diff, startLine, deferredResult }))
    }
    if (tool.artifactRef !== undefined) file.artifactId = tool.artifactRef
    byKey.set(key, file)
  }
  return Array.from(byKey.values(), file => ({
    ...file, displayPath: formatCompactFilePath(file.path), outsideCwd: isOutsideCwdPath(file.path), edits: file.edits,
  }))
}

export function appliedDiffTotals(tools: readonly ToolTrace[]) {
  let totals: { diffAddedLines: number; diffRemovedLines: number } | undefined
  for (const tool of tools) {
    if (tool.toolName !== 'edit' || tool.status !== 'done' || tool.isError) continue
    const checked = checkEditToolResult(tool.presentationMeta)
    if (!checked.ok || !checked.value.replaced) continue
    totals ??= { diffAddedLines: 0, diffRemovedLines: 0 }
    totals.diffAddedLines += checked.value.diff.addedLines
    totals.diffRemovedLines += checked.value.diff.removedLines
  }
  return totals
}

export interface TurnTouchedFilesAggregate {
  readonly fileCount: number
  readonly editCount: number
  readonly writeCount: number
  readonly totalAddedLines: number
  readonly totalRemovedLines: number
  readonly hasDiffStats: boolean
}
export function summarizeTurnTouchedFiles(files: ReadonlyArray<TurnTouchedFile>): TurnTouchedFilesAggregate {
  let editCount = 0, writeCount = 0, totalAddedLines = 0, totalRemovedLines = 0, hasDiffStats = false
  for (const f of files) {
    if (f.kind === 'edit') editCount++; else writeCount++
    if (f.addedLines !== undefined || f.removedLines !== undefined) { hasDiffStats = true; totalAddedLines += f.addedLines ?? 0; totalRemovedLines += f.removedLines ?? 0 }
  }
  return { fileCount: files.length, editCount, writeCount, totalAddedLines, totalRemovedLines, hasDiffStats }
}
