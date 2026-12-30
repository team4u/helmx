/** Pure turn-level touched-file aggregator (plain .ts, zero React/DOM deps). */
import { computeCrossOsPosixRelative, CONTEXT_REF_MAX_TARGET_CHARS, omitUndefined, parseNavigationTarget, pathRulesForShape, readToolChange, resourceKey, targetPathShape } from '@helmx/protocol/browser'
import type { TurnChangeGroup, TurnTouchedFile, TurnTouchedFileEdit } from '@helmx/plugin-client'
import { conversationScreenRoute } from './context-references.js'
import type { GroupedUiSpecs } from '../lib/types.js'
import { checkEditToolResult } from './edit-diff-model.js'
import { turnTools } from './timeline-tools.js'
import type { AssistantTurn, TimelineItem, ToolTrace } from './timeline-model.js'
import { firstChangedDiffLine, inputPathOf, writeBodyData } from './tool-body-model.js'
import { isOutsideCwdPath, type WorkspaceConversationNode } from './workspace-file-url.js'

export type { TurnTouchedFile, TurnTouchedFileEdit } from '@helmx/plugin-client'

export interface ExtractTurnTouchedFilesOptions {
  readonly conversationId: number
  readonly conversationCwd?: string
  readonly ui?: Pick<GroupedUiSpecs, 'screens'>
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

type FileDraft = { -readonly [K in keyof Omit<TurnTouchedFile, 'edits' | 'displayPath'>]: TurnTouchedFile[K] } & { edits?: TurnTouchedFileEdit[] }

/** Tool receipts contain literal filesystem paths. URL fragments, escapes and line suffixes are filename characters. */
function resolveChangedPath(raw: string, opts: ExtractTurnTouchedFilesOptions) {
  if (!raw.trim() || raw.includes('\0')) return
  const { conversationId, conversationCwd } = opts
  const shape = targetPathShape(raw)
  if (!shape) {
    const platform = targetPathShape(conversationCwd ?? '') ?? 'posix'
    const normalized = pathRulesForShape(platform).normalize(raw)
    const path = platform === 'win32' ? normalized.replaceAll('\\', '/') : normalized
    return { conversationId, path, outsideCwd: isOutsideCwdPath(path) || path.startsWith('../') }
  }
  const relative = (base: string) => targetPathShape(base) === shape && computeCrossOsPosixRelative(base, raw, shape)
  const local = conversationCwd && relative(conversationCwd)
  if (local) return { conversationId, path: local, outsideCwd: false }
  let best: { conversationId: number; path: string } | undefined
  for (const ws of opts.treeWorkspaces ?? []) {
    const path = ws.id !== conversationId && relative(ws.cwd)
    if (path && (!best || path.length < best.path.length || (path.length === best.path.length && ws.id > best.conversationId))) {
      best = { conversationId: ws.id, path }
    }
  }
  return best ? { ...best, outsideCwd: false } : { conversationId, path: raw, outsideCwd: true }
}

function changeOf(tool: ToolTrace) {
  if (tool.status !== 'done' || tool.isError) return
  if (tool.toolName === 'edit') {
    const result = checkEditToolResult(tool.presentationMeta)
    if (result.ok) return result.value
  } else if (tool.toolName !== 'write') return readToolChange(tool.presentationMeta, tool.toolView)
  const path = inputPathOf(tool.presentationMeta) ?? inputPathOf(tool.input)
  return path ? { path } : undefined
}

export function extractTurnTouchedFiles(turn: AssistantTurn, opts: ExtractTurnTouchedFilesOptions): TurnTouchedFile[] {
  const byKey = new Map<string, FileDraft>()
  for (const tool of turnTools(turn.segments)) {
    const change = changeOf(tool)
    if (!change || ('replaced' in change && !change.replaced)) continue
    const reference = 'reference' in change ? change.reference : undefined
    const resolved = reference ? { conversationId: opts.conversationId, path: change.path, outsideCwd: false }
      : resolveChangedPath(change.path, opts)
    if (!resolved) continue
    const { path, conversationId } = resolved
    const key = reference ? `resource:${resourceKey(reference)}`
      : conversationId === opts.conversationId && !/^(resource|workspace):/.test(path) ? path : `workspace:${conversationId}:${path}`
    const kind = 'openInWorkbench' in change ? 'create' : tool.toolName === 'write' ? 'write' : 'edit'
    const previous = kind === 'edit' ? byKey.get(key) : undefined
    const file: FileDraft = previous ?? { key, ...resolved, kind, reference }
    if (kind === 'write') {
      const { lineCount, content } = writeBodyData(tool)
      file.lineCount = lineCount
      file.writeContent = content
    } else if ('diff' in change) {
      const { diff } = change
      file.addedLines = (file.addedLines ?? 0) + diff.addedLines
      file.removedLines = (file.removedLines ?? 0) + diff.removedLines
      const startLine = firstChangedDiffLine(diff)
      if (startLine !== undefined) file.startLine = startLine
      file.edits ??= []
      const deferredResult = tool.resultTruncation && diff.truncated && diff.rows.length === 0 && tool.resultEntryId && tool.callId
        ? { entryId: tool.resultEntryId, callId: tool.callId, toolName: tool.toolName } : undefined
      file.edits.push(omitUndefined({ diff, startLine, deferredResult, hints: 'hints' in change ? change.hints : undefined }))
    }
    if (!reference && tool.artifactRef !== undefined) file.artifactId = tool.artifactRef
    byKey.set(key, file)
  }
  const files = [...byKey.values()]
  const labels = computeCompactFileLabels(files.map(file => file.path))
  const names = new Set<string>(), duplicates = new Set<string>()
  for (const label of labels) {
    if (names.has(label)) duplicates.add(label)
    names.add(label)
  }
  return files.map((file, i) => {
    const label = labels[i]!
    const qualifier = duplicates.has(label) && file.reference ? file.reference.hint || file.reference.provider : undefined
    const target = file.reference?.target
    const screen = parseNavigationTarget(target)
    const workbenchTarget = target && screen?.kind === 'screen' && opts.ui?.screens.some(({ pluginId, spec }) => pluginId === screen.pluginId && spec.id === screen.screenId)
      ? conversationScreenRoute(target, opts.conversationId, opts.ui) : undefined
    if (file.reference?.target && file.reference.target.length > CONTEXT_REF_MAX_TARGET_CHARS) {
      const { target: _target, ...address } = file.reference
      file.reference = address
    }
    const compactLabel = qualifier ? `${qualifier} · ${label}` : label
    return { ...file, compactLabel, workbenchTarget, displayPath: qualifier ? compactLabel : formatCompactFilePath(file.path) }
  })
}

export function collectTurnChanges(items: readonly TimelineItem[], opts: ExtractTurnTouchedFilesOptions): TurnChangeGroup[] {
  const groups: TurnChangeGroup[] = []
  let turnNumber = 0, inputId: number | undefined, promptPreview: string | undefined
  for (const item of items) {
    if (item.kind === 'human') {
      turnNumber++
      inputId = item.entryId
      promptPreview = item.text.trim().split('\n', 1)[0]?.slice(0, 72)
    }
    if (item.kind !== 'assistant' || !item.entryIds.length) continue
    const files = extractTurnTouchedFiles(item, opts)
    if (!files.length) continue
    const totals = summarizeTurnTouchedFiles(files)
    groups.push({ turnNumber: turnNumber || 1, turnEntryId: item.steerEntryId ?? item.entryIds[0]!, promptPreview,
      entryIds: inputId ? [inputId, ...item.entryIds] : item.entryIds, files,
      additions: totals.totalAddedLines, deletions: totals.totalRemovedLines })
  }
  return groups
}

export function appliedDiffTotals(tools: readonly ToolTrace[]) {
  let totals: { diffAddedLines: number; diffRemovedLines: number } | undefined
  for (const tool of tools) {
    const change = changeOf(tool)
    if (!change || !('diff' in change) || !change.replaced) continue
    totals ??= { diffAddedLines: 0, diffRemovedLines: 0 }
    totals.diffAddedLines += change.diff.addedLines
    totals.diffRemovedLines += change.diff.removedLines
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
