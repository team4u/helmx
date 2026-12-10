/**
 * Pure turn-level touched-file aggregator (plain .ts, zero React/DOM deps).
 *
 * Extracts settled, successful `edit` / `write` tool mutations from an `AssistantTurn`
 * (including folded `step-group` traces) into a deduplicated, compact chip list so users
 * can open modified files in one click without expanding process traces or waiting for
 * the model to manually format a link.
 */
import type { ToolEditDiff } from '@helmx/protocol/browser'
import { checkEditToolResult } from './edit-diff-model.js'
import { firstChangedDiffLine, inputPathOf, writeBodyData } from './tool-body-model.js'
import type { AssistantTurn, ToolTrace } from './timeline-model.js'
import {
  isOutsideCwdPath,
  resolveWorkspaceFileRef,
  type WorkspaceConversationNode,
} from './workspace-file-url.js'

export interface TurnTouchedFileEdit {
  readonly diff: ToolEditDiff
  readonly startLine?: number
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
  /** Chronological validated edit diffs from this turn (never synthetically merged). */
  readonly edits?: ReadonlyArray<TurnTouchedFileEdit>
}

export interface ExtractTurnTouchedFilesOptions {
  readonly conversationId: number
  readonly conversationCwd?: string
  readonly treeWorkspaces?: ReadonlyArray<Pick<WorkspaceConversationNode, 'id' | 'cwd'>>
}

/** Compact display label: basename + parent folder for deep paths; full path stays in tooltip. */
export function formatCompactFilePath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const parts = normalized.split('/').filter((seg) => seg !== '')
  if (parts.length <= 2) return path
  const tail = parts.slice(-2).join('/')
  return normalized.startsWith('~/') ? `~/…/${tail}` : `…/${tail}`
}

function collectTurnTools(turn: AssistantTurn): ToolTrace[] {
  const tools: ToolTrace[] = []
  for (const seg of turn.segments) {
    if (seg.kind === 'tool') {
      tools.push(seg.tool)
    } else if (seg.kind === 'step-group') {
      for (const step of seg.steps) {
        if (step.kind === 'tool') tools.push(step.tool)
      }
    }
  }
  return tools
}

export function extractTurnTouchedFiles(
  turn: AssistantTurn,
  opts: ExtractTurnTouchedFilesOptions,
): TurnTouchedFile[] {
  const byKey = new Map<
    string,
    {
      conversationId: number
      path: string
      kind: 'edit' | 'write'
      addedLines?: number
      removedLines?: number
      lineCount?: number
      startLine?: number
      artifactId?: string
      edits?: TurnTouchedFileEdit[]
    }
  >()

  for (const tool of collectTurnTools(turn)) {
    // Report facts only: ignore running, failed, or non-mutating tools.
    if (tool.status !== 'done' || tool.isError) continue
    if (tool.toolName !== 'edit' && tool.toolName !== 'write') continue

    let rawPath: string | undefined
    let addedLines: number | undefined
    let removedLines: number | undefined
    let lineCount: number | undefined
    let startLine: number | undefined
    let editRecord: TurnTouchedFileEdit | undefined

    if (tool.toolName === 'edit') {
      const checked = checkEditToolResult(tool.presentationMeta)
      if (checked?.ok) {
        rawPath = checked.value.path
        addedLines = checked.value.diff.addedLines
        removedLines = checked.value.diff.removedLines
        startLine = firstChangedDiffLine(checked.value.diff)
        editRecord = {
          diff: checked.value.diff,
          ...(startLine !== undefined ? { startLine } : {}),
        }
      } else {
        rawPath = inputPathOf(tool.input)
      }
    } else {
      const data = writeBodyData(tool)
      rawPath = data.path
      lineCount = data.lineCount
    }

    if (rawPath === undefined || rawPath.trim() === '') continue
    const resolved = resolveWorkspaceFileRef(rawPath, {
      conversationId: opts.conversationId,
      conversationCwd: opts.conversationCwd,
      treeWorkspaces: opts.treeWorkspaces,
      scope: 'node',
    })
    if (resolved === null) continue

    const key = `${resolved.conversationId}:${resolved.path}`
    const existing = byKey.get(key)
    const artifactId = tool.artifactRef
    if (existing === undefined) {
      byKey.set(key, {
        conversationId: resolved.conversationId,
        path: resolved.path,
        kind: tool.toolName,
        ...(addedLines !== undefined ? { addedLines } : {}),
        ...(removedLines !== undefined ? { removedLines } : {}),
        ...(lineCount !== undefined ? { lineCount } : {}),
        ...(startLine !== undefined ? { startLine } : {}),
        ...(artifactId !== undefined ? { artifactId } : {}),
        ...(editRecord !== undefined ? { edits: [editRecord] } : {}),
      })
      continue
    }

    // Merge repeated mutations to the same file within one turn.
    if (tool.toolName === 'edit') {
      if (addedLines !== undefined) existing.addedLines = (existing.addedLines ?? 0) + addedLines
      if (removedLines !== undefined) existing.removedLines = (existing.removedLines ?? 0) + removedLines
      if (startLine !== undefined) existing.startLine = startLine
      if (editRecord !== undefined) {
        if (existing.edits === undefined) existing.edits = [editRecord]
        else existing.edits.push(editRecord)
      }
    } else {
      existing.kind = 'write'
      if (lineCount !== undefined) existing.lineCount = lineCount
      existing.addedLines = undefined
      existing.removedLines = undefined
      existing.startLine = undefined
      existing.edits = undefined
    }
    if (artifactId !== undefined) existing.artifactId = artifactId
  }

  return Array.from(byKey.values(), (entry) => ({
    conversationId: entry.conversationId,
    path: entry.path,
    displayPath: formatCompactFilePath(entry.path),
    outsideCwd: isOutsideCwdPath(entry.path),
    kind: entry.kind,
    ...(entry.addedLines !== undefined ? { addedLines: entry.addedLines } : {}),
    ...(entry.removedLines !== undefined ? { removedLines: entry.removedLines } : {}),
    ...(entry.lineCount !== undefined ? { lineCount: entry.lineCount } : {}),
    ...(entry.startLine !== undefined ? { startLine: entry.startLine } : {}),
    ...(entry.artifactId !== undefined ? { artifactId: entry.artifactId } : {}),
    ...(entry.edits !== undefined && entry.edits.length > 0 ? { edits: entry.edits } : {}),
  }))
}
