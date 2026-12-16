/** Only project already redacted rows. Web keeps its own larger, three-line context budget. */
import type { ToolDiffRow, ToolEditDiff } from '@helmx/protocol'

export const EDIT_MODEL_DIFF_MAX_BYTES = 2_048
export const EDIT_MODEL_DIFF_MAX_ROWS = 30
const ROW_CHARS = 160

function formatRow(row: ToolDiffRow): string {
  const mark = row.kind === 'remove' ? `-${row.oldLine}` : `${row.kind === 'add' ? '+' : ' '}${row.newLine}`
  const text = row.text.length <= ROW_CHARS ? row.text : `${row.text.slice(0, ROW_CHARS - 1).replace(/[\uD800-\uDBFF]$/, '')}…`
  return `${mark} | ${text}`
}

export function formatCompactEditDiff(diff: ToolEditDiff): string | undefined {
  const rows = diff.rows.filter((row, i, all) => row.kind !== 'context' ||
    (i > 0 && all[i - 1]!.kind !== 'context') || (i + 1 < all.length && all[i + 1]!.kind !== 'context'))
  if (!rows.length && !diff.truncated) return undefined
  const lines: string[] = []
  const omitted = '… Diff truncated. Read the affected lines before editing them again.'
  let bytes = Buffer.byteLength(omitted)
  for (const row of rows) {
    const line = formatRow(row)
    bytes += Buffer.byteLength(line) + 1
    if (lines.length >= EDIT_MODEL_DIFF_MAX_ROWS - 1 || bytes > EDIT_MODEL_DIFF_MAX_BYTES) break
    lines.push(line)
  }
  if (lines.length < rows.length || diff.truncated) lines.push(omitted)
  return lines.join('\n')
}

const sensitive = /[\p{Default_Ignorable_Code_Point}\u00a0\u1680\u2000-\u200a\u2010-\u2015\u2018-\u201f\u202f\u205f\u2212\u3000\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff5e]/gu
const code = (c: string) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`

function describeTail(text: string): string {
  const whitespace = text.slice(text.trimEnd().length)
  if (!whitespace) return 'none'
  return `${whitespace.length} chars (${[...new Set([...whitespace].map(code))].slice(0, 3).join(', ')})`
}

/** Compare only paired, complete replacement lines. Pure additions/deletions have no reliable counterpart. */
export function editFidelityHints(diff: ToolEditDiff): string[] {
  if (diff.truncated) return []
  const hints: string[] = []
  const rows = diff.rows
  for (let i = 0; i < rows.length && hints.length < 3;) {
    if (rows[i]!.kind !== 'remove') { i++; continue }
    const start = i
    while (rows[i]?.kind === 'remove') i++
    const middle = i
    while (rows[i]?.kind === 'add') i++
    if (middle - start !== i - middle) continue
    for (let j = middle; j < i && hints.length < 3; j++) {
      const old = rows[start + j - middle]!.text
      const row = rows[j]!
      if (row.kind !== 'add' || old === row.text) continue
      const next = row.text
      const note = (message: string) => hints.push(`Hint: line ${row.newLine} ${message}.`)
      if (old.trimEnd() === next.trimEnd()) {
        note(`changed trailing whitespace (${describeTail(old)} → ${describeTail(next)})`)
        continue
      }
      // Avoid warning on unrelated rewrites and deliberate block deletions.
      const before = old.match(sensitive) ?? []
      if (!before.length) continue
      const sameWords = (s: string) => s.replace(sensitive, '').replace(/[\s\p{P}]/gu, '')
      if (old.slice(0, 5) !== next.slice(0, 5) && old.slice(-5) !== next.slice(-5) && sameWords(old) !== sameWords(next)) continue
      const after: string[] = next.match(sensitive) ?? []
      const lost = before.find((c) => !after.includes(c))
      if (lost) note(`lost ${code(lost)} during replacement`)
    }
  }
  return hints
}
