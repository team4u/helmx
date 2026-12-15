import { diffLines, diffWordsWithSpace } from 'diff'
import { TOOL_DIFF_MAX_TEXT_CHARS, validateEditToolResult, type EditToolResult, type ToolDiffRow } from '@helmx/protocol/browser'

export const PENDING_DIFF_MAX_INPUT_CHARS = 65_536
export const PENDING_DIFF_MAX_EDIT_LENGTH = 2_048
export const PENDING_DIFF_MAX_ROWS = 400
export const WORD_DIFF_MAX_LINE_CHARS = 2_048
export const WORD_DIFF_MAX_EDIT_LENGTH = 1_024

export type EditToolResultCheck = { ok: true; value: EditToolResult } | { ok: false; reason: string }
export interface WordSegment { text: string; changed: boolean }
export interface PendingDiffRow { kind: 'add' | 'remove' | 'context'; text: string; word?: WordSegment[] }
export type PendingEditDiff =
  | { kind: 'computed'; rows: PendingDiffRow[]; addedLines: number; removedLines: number; truncated: boolean }
  | { kind: 'skipped'; reason: string }
export interface EditTextPair { oldText: string; newText: string }
export type AppliedDiffRowView = ToolDiffRow & { word?: WordSegment[] }

export function checkEditToolResult(meta: unknown): EditToolResultCheck {
  if (meta == null) return { ok: false, reason: 'toolResult message missing details (tool declares no schema or legacy data never stored it)' }
  const parsed = validateEditToolResult(meta)
  if (!parsed.ok) return { ok: false, reason: `Invalid edit diff result: ${parsed.error}` }
  if (parsed.value.diff.rows.reduce((sum, r) => sum + r.text.length, 0) > TOOL_DIFF_MAX_TEXT_CHARS) {
    return { ok: false, reason: 'Diff text exceeds the display budget' }
  }
  return { ok: true, value: parsed.value }
}

function decorateAdjacentWordPairs(rows: ReadonlyArray<{ kind: 'add' | 'remove' | 'context'; text: string; word?: WordSegment[] }>): void {
  for (let i = 0; i < rows.length - 1; i++) {
    const cur = rows[i]!, next = rows[i + 1]!
    if (cur.kind !== 'remove' || next.kind !== 'add' || rows[i - 1]?.kind === 'remove' || rows[i + 2]?.kind === 'add') continue
    if (cur.text.length > WORD_DIFF_MAX_LINE_CHARS || next.text.length > WORD_DIFF_MAX_LINE_CHARS) continue
    let indent = 0
    while (indent < cur.text.length && cur.text[indent] === next.text[indent] && /\s/.test(cur.text[indent]!)) indent++
    try {
      const changes = diffWordsWithSpace(cur.text.slice(indent), next.text.slice(indent), { maxEditLength: WORD_DIFF_MAX_EDIT_LENGTH, timeout: 30 })
      if (!changes) continue
      const prefix = cur.text.slice(0, indent)
      const remove: WordSegment[] = indent > 0 ? [{ text: prefix, changed: false }] : []
      const add: WordSegment[] = indent > 0 ? [{ text: prefix, changed: false }] : []
      for (const c of changes) {
        if (!c.value) continue
        if (!c.added) remove.push({ text: c.value, changed: c.removed === true })
        if (!c.removed) add.push({ text: c.value, changed: c.added === true })
      }
      if (remove.length > 0 && remove.map((s) => s.text).join('') === cur.text) cur.word = remove
      if (add.length > 0 && add.map((s) => s.text).join('') === next.text) next.word = add
    } catch { continue }
  }
}

function editInputPairs(input: unknown): EditTextPair[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return []
  const rec = input as Record<string, unknown>
  let rawEdits: unknown = rec.edits
  if (typeof rawEdits === 'string') { try { rawEdits = JSON.parse(rawEdits) } catch { rawEdits = undefined } }
  if (rawEdits && typeof rawEdits === 'object' && !Array.isArray(rawEdits) && typeof (rawEdits as Record<string, unknown>).oldText === 'string' && typeof (rawEdits as Record<string, unknown>).newText === 'string') {
    rawEdits = [rawEdits]
  }
  const hasTop = typeof rec.oldText === 'string' && typeof rec.newText === 'string'
  if (Array.isArray(rawEdits) && rawEdits.length > 0 && !hasTop) {
    return rawEdits
      .filter((i): i is EditTextPair => Boolean(i && typeof i === 'object' && !Array.isArray(i) && typeof (i as Record<string, unknown>).oldText === 'string' && typeof (i as Record<string, unknown>).newText === 'string'))
      .map((i) => ({ oldText: i.oldText, newText: i.newText }))
  }
  return hasTop && rawEdits === undefined ? [{ oldText: rec.oldText as string, newText: rec.newText as string }] : []
}

function changeLines(v: string): string[] {
  if (!v) return []
  const lines = v.split('\n').map((l, i, arr) => (i < arr.length - 1 && l.endsWith('\r') ? l.slice(0, -1) : l))
  if (lines.at(-1) === '') lines.pop()
  return lines
}

export function buildPendingEditDiff(input: unknown): PendingEditDiff | undefined {
  const pairs = editInputPairs(input)
  if (pairs.length === 0) return undefined
  let totalChars = 0
  for (const p of pairs) {
    totalChars += p.oldText.length + p.newText.length
    if (p.oldText.length > PENDING_DIFF_MAX_INPUT_CHARS || p.newText.length > PENDING_DIFF_MAX_INPUT_CHARS || totalChars > PENDING_DIFF_MAX_INPUT_CHARS * 2) {
      return { kind: 'skipped', reason: `oldText/newText exceeds the ${PENDING_DIFF_MAX_INPUT_CHARS} character budget` }
    }
  }
  try {
    const rows: PendingDiffRow[] = []
    let addedLines = 0, removedLines = 0, totalRows = 0
    for (const p of pairs) {
      const changes = diffLines(p.oldText, p.newText, { maxEditLength: PENDING_DIFF_MAX_EDIT_LENGTH, timeout: 100 })
      if (!changes) return { kind: 'skipped', reason: 'Diff computation exceeded the time or edit distance budget' }
      const pairRows: PendingDiffRow[] = []
      for (const c of changes) {
        const kind = c.added ? 'add' : c.removed ? 'remove' : 'context'
        for (const text of changeLines(c.value)) {
          totalRows++
          if (rows.length + pairRows.length < PENDING_DIFF_MAX_ROWS) pairRows.push({ kind, text })
          if (kind === 'add') addedLines++
          else if (kind === 'remove') removedLines++
        }
      }
      decorateAdjacentWordPairs(pairRows)
      rows.push(...pairRows)
    }
    return { kind: 'computed', rows, addedLines, removedLines, truncated: totalRows > rows.length }
  } catch {
    return { kind: 'skipped', reason: 'Diff computation failed' }
  }
}

export function decorateAppliedDiffRows(rows: ReadonlyArray<ToolDiffRow>): AppliedDiffRowView[] {
  const view: AppliedDiffRowView[] = rows.map((r) => ({ ...r }))
  decorateAdjacentWordPairs(view)
  return view
}
