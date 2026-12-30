import { validateEditToolResult } from '@helmx/plugin-client'
import type { ToolDetailProps, ToolDiffRow } from '@helmx/protocol/browser'
import type { DiffHunk } from '@helmx/ui'
import { buildNoteTarget, NOTES_VAULT_ID_RE, withNoteSource } from '../navigation.js'
import { MARKDOWN_EXT_RE } from '../text-primitives.js'

// Output truncation is independent of the bounded receipt and its own diff budget.
export function noteToolResult({ presentationMeta: data, isError, status, conversationId }: Pick<ToolDetailProps, 'presentationMeta' | 'isError' | 'conversationId' | 'status'>) {
  if (status !== 'done' || isError || !data) return
  const { path, vault, nodeId, replaced, diff, hints } = data
  if (typeof vault !== 'string' || !NOTES_VAULT_ID_RE.test(vault) || typeof path !== 'string' || !MARKDOWN_EXT_RE.test(path) ||
    /[\\\x00-\x1f\x7f]/.test(path) || path.split('/').some(segment => !segment || segment.startsWith('.'))) return
  const target = withNoteSource(buildNoteTarget(path, vault), conversationId)
  const edit = diff === undefined ? undefined : validateEditToolResult({ path, nodeId, replaced, diff })
  return { path, target, openInWorkbench: data.openInWorkbench === true,
    replaced: edit?.ok ? edit.value.replaced : undefined, diff: edit?.ok ? edit.value.diff : undefined,
    hints: Array.isArray(hints) ? hints.filter((hint): hint is string => typeof hint === 'string') : [] }
}

// Distant edits in a batch have gaps in the line numbers. Keep each window separate for word highlighting.
export function noteDiffHunks(rows: ToolDiffRow[]): DiffHunk[] {
  const hunks: DiffHunk[] = []
  let hunk: DiffHunk | undefined
  for (const row of rows) {
    const old = row.kind === 'add' ? undefined : row.oldLine
    const next = row.kind === 'remove' ? undefined : row.newLine
    if (!hunk || (old && hunk.oldLines && old !== hunk.oldStart + hunk.oldLines) ||
      (next && hunk.newLines && next !== hunk.newStart + hunk.newLines)) {
      hunk = { oldStart: 0, newStart: 0, oldLines: 0, newLines: 0, header: '', rows: [] }
      hunks.push(hunk)
    }
    if (old) { hunk.oldStart ||= old; hunk.oldLines++ }
    if (next) { hunk.newStart ||= next; hunk.newLines++ }
    hunk.rows.push(row)
  }
  for (const h of hunks) h.header = `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`
  return hunks
}
