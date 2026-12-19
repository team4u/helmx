/** Pure turn-level touched-file aggregator (plain .ts, zero React/DOM deps). */
import type { ToolEditDiff } from '@helmx/protocol/browser'
import { checkEditToolResult } from './edit-diff-model.js'
import type { AssistantTurn, ToolTrace } from './timeline-model.js'
import { firstChangedDiffLine, inputPathOf, writeBodyData } from './tool-body-model.js'
import { isOutsideCwdPath, resolveWorkspaceFileRef, type WorkspaceConversationNode } from './workspace-file-url.js'

export interface TurnTouchedFileEdit { readonly diff: ToolEditDiff; readonly startLine?: number }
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
  const depths = paths.map(() => 1)
  const labelAt = (i: number): string => {
    const segs = segmentsList[i]!
    if (segs.length === 0) return paths[i]!
    return segs.slice(-depths[i]!).join('/')
  }

  for (let changed = true; changed;) {
    changed = false
    const groups = new Map<string, number[]>()
    for (let i = 0; i < paths.length; i++) {
      const label = labelAt(i)
      const list = groups.get(label)
      if (list) list.push(i)
      else groups.set(label, [i])
    }
    for (const indices of groups.values()) {
      if (indices.length < 2) continue
      for (const i of indices) {
        if (depths[i]! < segmentsList[i]!.length) {
          depths[i] = depths[i]! + 1
          changed = true
        }
      }
    }
  }

  return paths.map((_, i) => labelAt(i))
}

export function extractTurnTouchedFiles(turn: AssistantTurn, opts: ExtractTurnTouchedFilesOptions): TurnTouchedFile[] {
  const tools: ToolTrace[] = []
  for (const seg of turn.segments) {
    if (seg.kind === 'tool') tools.push(seg.tool)
    else if (seg.kind === 'step-group') for (const s of seg.steps) if (s.kind === 'tool') tools.push(s.tool)
  }

  const byKey = new Map<string, {
    conversationId: number; path: string; kind: 'edit' | 'write'
    addedLines?: number; removedLines?: number; lineCount?: number; startLine?: number; artifactId?: string; edits?: TurnTouchedFileEdit[]
  }>()

  for (const tool of tools) {
    if (tool.status !== 'done' || tool.isError || (tool.toolName !== 'edit' && tool.toolName !== 'write')) continue
    let rawPath: string | undefined, addedLines: number | undefined, removedLines: number | undefined, lineCount: number | undefined, startLine: number | undefined, editRecord: TurnTouchedFileEdit | undefined
    if (tool.toolName === 'edit') {
      const checked = checkEditToolResult(tool.presentationMeta)
      if (checked.ok && checked.value.replaced === false) continue
      if (checked.ok) {
        rawPath = checked.value.path
        addedLines = checked.value.diff.addedLines
        removedLines = checked.value.diff.removedLines
        startLine = firstChangedDiffLine(checked.value.diff)
        editRecord = { diff: checked.value.diff, ...(startLine !== undefined ? { startLine } : {}) }
      } else rawPath = inputPathOf(tool.input)
    } else {
      const data = writeBodyData(tool)
      rawPath = data.path
      lineCount = data.lineCount
    }
    if (!rawPath?.trim()) continue
    const resolved = resolveWorkspaceFileRef(rawPath, { conversationId: opts.conversationId, conversationCwd: opts.conversationCwd, treeWorkspaces: opts.treeWorkspaces, scope: 'node' })
    if (!resolved) continue
    const key = `${resolved.conversationId}:${resolved.path}`
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, {
        conversationId: resolved.conversationId, path: resolved.path, kind: tool.toolName,
        ...(addedLines !== undefined ? { addedLines } : {}), ...(removedLines !== undefined ? { removedLines } : {}),
        ...(lineCount !== undefined ? { lineCount } : {}), ...(startLine !== undefined ? { startLine } : {}),
        ...(tool.artifactRef !== undefined ? { artifactId: tool.artifactRef } : {}),
        ...(editRecord ? { edits: [editRecord] } : {}),
      })
      continue
    }
    if (tool.toolName === 'edit') {
      if (addedLines !== undefined) existing.addedLines = (existing.addedLines ?? 0) + addedLines
      if (removedLines !== undefined) existing.removedLines = (existing.removedLines ?? 0) + removedLines
      if (startLine !== undefined) existing.startLine = startLine
      if (editRecord) existing.edits = existing.edits ? [...existing.edits, editRecord] : [editRecord]
    } else {
      existing.kind = 'write'
      if (lineCount !== undefined) existing.lineCount = lineCount
      existing.addedLines = existing.removedLines = existing.startLine = existing.edits = undefined
    }
    if (tool.artifactRef !== undefined) existing.artifactId = tool.artifactRef
  }

  return Array.from(byKey.values(), (e) => ({
    ...e,
    displayPath: formatCompactFilePath(e.path),
    outsideCwd: isOutsideCwdPath(e.path),
    ...(e.edits?.length ? { edits: e.edits } : { edits: undefined }),
  }))
}
