import { parseNavigationTarget, type TurnChangeGroup, type TurnTouchedFile } from '@helmx/plugin-client'
import type { ContextReference, ToolDiffRow, UsePluginsResult } from '@helmx/protocol/browser'
import type { DiffHunk } from '@helmx/ui'
import type { ChangesFileEntry } from './diff-model.ts'

export function findTurnChangeGroup(groups: readonly TurnChangeGroup[], turnEntryId?: string) {
  const id = Number(turnEntryId)
  return groups.find(group => group.turnEntryId === id || group.entryIds.includes(id))
    ?? groups.find(group => group.turnNumber === id) ?? groups.at(-1)
}

export function turnFileEntries(files: readonly TurnTouchedFile[]): ChangesFileEntry[] {
  return files.map(file => {
    const hint = file.reference?.hint || file.reference?.provider
    const suffix = ` · ${file.path}`
    return {
      path: file.path, turnFile: file, hint: hint?.endsWith(suffix) ? hint.slice(0, -suffix.length) : hint,
      status: file.kind === 'edit' ? 'M' : 'A', binary: false, untracked: false,
      additions: file.addedLines ?? 0, deletions: file.removedLines ?? 0,
    }
  })
}

export function turnReferenceTarget(reference: ContextReference, conversationId: number, screens: UsePluginsResult['screens']) {
  const target = parseNavigationTarget(reference.target)
  if (target?.kind !== 'screen' || target.pluginId !== reference.provider) return
  const screen = screens.find(({ pluginId, spec }) => pluginId === target.pluginId && spec.id === target.screenId)
  if (!screen) return
  if (!screen.spec.includeSourceConversationId) return reference.target
  const params = { ...target.params, sourceConversationId: String(conversationId) }
  return `screen:${target.pluginId}/${target.screenId}?${Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&')}`
}

export function editHunks(rows: readonly ToolDiffRow[]): DiffHunk[] {
  const hunks: DiffHunk[] = []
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

const MAX_WRITE_PREVIEW_LINES = 400

export function writePreview(content: string) {
  const lines = content.split('\n', MAX_WRITE_PREVIEW_LINES + 2)
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  const truncated = lines.length > MAX_WRITE_PREVIEW_LINES
  const rows = lines.slice(0, MAX_WRITE_PREVIEW_LINES).map((text, idx) => ({ kind: 'add' as const, newLine: idx + 1, text }))
  const hunks: DiffHunk[] = [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: rows.length, header: `@@ -0,0 +1,${rows.length} @@`, rows }]
  return { hunks, truncated }
}
