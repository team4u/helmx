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
  | { kind: 'operations'; items: PendingOperation[]; total: number }
interface PendingOperation { kind: 'insertBefore' | 'insertAfter' | 'replaceRange' | 'deleteRange' | 'findInRange' | 'findText'; lines: string; text: string }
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

function editOperations(input: unknown): Record<string, unknown>[] {
  if (!input || typeof input !== 'object') return []
  const rec = input as Record<string, unknown>
  let edits = rec.edits
  if (typeof edits === 'string') { try { edits = JSON.parse(edits) } catch { return [] } }
  const items = edits === undefined ? [rec] : Array.isArray(edits) ? edits : [edits]
  return items.every((item) => item && typeof item === 'object') ? items as Record<string, unknown>[] : []
}

// Whole-line requests contain no previous file text. Never infer a diff or partial batch totals from them.
function pendingOperation(op: Record<string, unknown>): PendingOperation | undefined {
  const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
  const preview = (text: string) => text.length <= 240 ? text : `${text.slice(0, 239)}…`
  if (typeof op.text === 'string') {
    if (valid(op.before)) return { kind: 'insertBefore', lines: String(op.before), text: preview(op.text) }
    if (valid(op.after)) return { kind: 'insertAfter', lines: String(op.after), text: preview(op.text) }
  }
  if (typeof op.newText !== 'string') return undefined
  const lines = valid(op.start) && valid(op.end) ? `${op.start}–${op.end}` : ''
  if (typeof op.oldText === 'string') return { kind: lines ? 'findInRange' : 'findText', lines, text: `${preview(op.oldText)} → ${preview(op.newText)}` }
  return lines ? { kind: op.newText ? 'replaceRange' : 'deleteRange', lines, text: preview(op.newText) } : undefined
}

function changeLines(v: string): string[] {
  if (!v) return []
  const lines = v.split('\n').map((l, i, arr) => (i < arr.length - 1 && l.endsWith('\r') ? l.slice(0, -1) : l))
  if (lines.at(-1) === '') lines.pop()
  return lines
}

export function buildPendingEditDiff(input: unknown): PendingEditDiff | undefined {
  const ops = editOperations(input)
  if (!ops.length) return undefined
  if (ops.some((op) => 'start' in op || 'end' in op || 'before' in op || 'after' in op)) {
    const items = ops.slice(0, 10).map(pendingOperation)
    return items.every((item) => item !== undefined) ? { kind: 'operations', items, total: ops.length } : undefined
  }
  const pairs = ops.filter((op): op is Record<string, unknown> & EditTextPair => typeof op.oldText === 'string' && typeof op.newText === 'string')
  if (pairs.length !== ops.length) return undefined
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
