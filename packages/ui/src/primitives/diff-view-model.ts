export interface DiffWordSegment {
  text: string
  changed: boolean
}

export interface DiffHunkRow {
  kind: 'add' | 'remove' | 'context'
  oldLine?: number
  newLine?: number
  text: string
}

export interface DiffHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  header: string
  rows: DiffHunkRow[]
}

export interface DecoratedDiffHunkRow extends DiffHunkRow {
  word?: DiffWordSegment[]
}

export interface DecoratedDiffHunk extends Omit<DiffHunk, 'rows'> {
  rows: DecoratedDiffHunkRow[]
}

export interface BuildTextDiffHunksOptions {
  contextLines?: number
}

export interface TextDiffHunksResult {
  hunks: DiffHunk[]
  additions: number
  deletions: number
  changed: boolean
}

const MAX_LINE_LCS_CELLS = 160_000
const WORD_DIFF_MAX_LINE_CHARS = 2_048
const WORD_DIFF_MAX_CELLS = 12_000

function buildLcsTable(a: readonly string[], b: readonly string[]): Uint32Array {
  const m = a.length
  const n = b.length
  const cols = n + 1
  const dp = new Uint32Array((m + 1) * cols)
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = i * cols
    const next = row + cols
    const ai = a[i]!
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[row + j] = ai === b[j]! ? dp[next + j + 1]! + 1 : Math.max(dp[next + j]!, dp[row + j + 1]!)
    }
  }
  return dp
}

function mergeWordSegments(segments: DiffWordSegment[]): DiffWordSegment[] {
  const merged: DiffWordSegment[] = []
  for (const seg of segments) {
    if (seg.text === '') continue
    const last = merged.at(-1)
    if (last && last.changed === seg.changed) last.text += seg.text
    else merged.push({ ...seg })
  }
  return merged
}

export function computeWordDiffSegments(
  oldLine: string,
  newLine: string,
): { oldSegments: DiffWordSegment[]; newSegments: DiffWordSegment[] } | undefined {
  if (oldLine.length > WORD_DIFF_MAX_LINE_CHARS || newLine.length > WORD_DIFF_MAX_LINE_CHARS) return undefined
  const a = oldLine.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/g) ?? []
  const b = newLine.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/g) ?? []
  if (a.length === 0 || b.length === 0 || a.length * b.length > WORD_DIFF_MAX_CELLS) return undefined

  const cols = b.length + 1
  const dp = buildLcsTable(a, b)
  const oldSegs: DiffWordSegment[] = []
  const newSegs: DiffWordSegment[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i]! === b[j]!) {
      oldSegs.push({ text: a[i++]!, changed: false })
      newSegs.push({ text: b[j++]!, changed: false })
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      oldSegs.push({ text: a[i++]!, changed: true })
    } else {
      newSegs.push({ text: b[j++]!, changed: true })
    }
  }
  while (i < a.length) oldSegs.push({ text: a[i++]!, changed: true })
  while (j < b.length) newSegs.push({ text: b[j++]!, changed: true })
  return { oldSegments: mergeWordSegments(oldSegs), newSegments: mergeWordSegments(newSegs) }
}

export function decorateDiffHunks(hunks: readonly DiffHunk[]): DecoratedDiffHunk[] {
  return hunks.map((hunk) => {
    const rows: DecoratedDiffHunkRow[] = hunk.rows.map((r) => ({ ...r }))
    for (let i = 0; i < rows.length - 1; i += 1) {
      const cur = rows[i]!
      const nxt = rows[i + 1]!
      if (cur.kind !== 'remove' || nxt.kind !== 'add' || rows[i - 1]?.kind === 'remove' || rows[i + 2]?.kind === 'add') continue
      const word = computeWordDiffSegments(cur.text, nxt.text)
      if (word) {
        cur.word = word.oldSegments
        nxt.word = word.newSegments
      }
    }
    return { ...hunk, rows }
  })
}

function computeNumberedRows(a: readonly string[], b: readonly string[]): DiffHunkRow[] {
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1
  let suffix = 0
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  const rows: DiffHunkRow[] = []
  let oldLine = 1
  let newLine = 1
  for (let i = 0; i < prefix; i += 1) rows.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text: a[i]! })

  if (midA.length === 0 || midB.length === 0 || midA.length * midB.length > MAX_LINE_LCS_CELLS) {
    for (const line of midA) rows.push({ kind: 'remove', oldLine: oldLine++, text: line })
    for (const line of midB) rows.push({ kind: 'add', newLine: newLine++, text: line })
  } else {
    const cols = midB.length + 1
    const dp = buildLcsTable(midA, midB)
    let i = 0
    let j = 0
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        rows.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text: midA[i]! })
        i += 1
        j += 1
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        rows.push({ kind: 'remove', oldLine: oldLine++, text: midA[i++]! })
      } else {
        rows.push({ kind: 'add', newLine: newLine++, text: midB[j++]! })
      }
    }
    while (i < midA.length) rows.push({ kind: 'remove', oldLine: oldLine++, text: midA[i++]! })
    while (j < midB.length) rows.push({ kind: 'add', newLine: newLine++, text: midB[j++]! })
  }

  for (let i = a.length - suffix; i < a.length; i += 1) rows.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text: a[i]! })
  return rows
}

export function buildTextDiffHunks(before: string, after: string, options?: BuildTextDiffHunksOptions): TextDiffHunksResult {
  if (before === after) return { hunks: [], additions: 0, deletions: 0, changed: false }
  const rawCtx = options?.contextLines ?? 3
  const contextLines = Number.isFinite(rawCtx) && rawCtx >= 0 ? Math.floor(rawCtx) : 3
  const allRows = computeNumberedRows(before === '' ? [] : before.split(/\r?\n/), after === '' ? [] : after.split(/\r?\n/))

  let additions = 0
  let deletions = 0
  const ranges: Array<{ start: number; end: number }> = []
  for (let idx = 0; idx < allRows.length; idx += 1) {
    const kind = allRows[idx]!.kind
    if (kind === 'context') continue
    if (kind === 'add') additions += 1
    else deletions += 1
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(allRows.length - 1, idx + contextLines)
    const prev = ranges.at(-1)
    if (prev && start <= prev.end + 1) prev.end = Math.max(prev.end, end)
    else ranges.push({ start, end })
  }
  if (ranges.length === 0) return { hunks: [], additions: 0, deletions: 0, changed: false }

  const hunks: DiffHunk[] = ranges.map(({ start, end }) => {
    const slice = allRows.slice(start, end + 1)
    let oldStart = 0
    let newStart = 0
    let oldLines = 0
    let newLines = 0
    for (const row of slice) {
      if (row.kind !== 'add') {
        if (oldStart === 0 && row.oldLine !== undefined) oldStart = row.oldLine
        oldLines += 1
      }
      if (row.kind !== 'remove') {
        if (newStart === 0 && row.newLine !== undefined) newStart = row.newLine
        newLines += 1
      }
    }
    return { oldStart, oldLines, newStart, newLines, header: `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`, rows: slice }
  })
  return { hunks, additions, deletions, changed: true }
}
