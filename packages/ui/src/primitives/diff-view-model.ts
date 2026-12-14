/**
 * Pure unified diff hunk builder and bounded word-diff highlighter for `@helmx/ui`
 * (`<DiffView>`). Zero React/DOM dependencies (Fast Refresh & SSR safe).
 */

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
  /** Number of unchanged context lines around each change group (defaults to 3). */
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

/**
 * Compute bounded word-level diff segments for an isolated remove+add line pair.
 * Guarantees exact text reconstruction and skips huge/complex lines cleanly.
 */
export function computeWordDiffSegments(
  oldLine: string,
  newLine: string,
): { oldSegments: DiffWordSegment[]; newSegments: DiffWordSegment[] } | undefined {
  if (oldLine.length > WORD_DIFF_MAX_LINE_CHARS || newLine.length > WORD_DIFF_MAX_LINE_CHARS) return undefined
  const a = oldLine.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/g) ?? []
  const b = newLine.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/g) ?? []
  const m = a.length
  const n = b.length
  if (m === 0 || n === 0 || m * n > WORD_DIFF_MAX_CELLS) return undefined

  const width = n + 1
  const dp = new Uint16Array((m + 1) * width)
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = i * width
    const next = row + width
    const ai = a[i]!
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[row + j] = ai === b[j]! ? dp[next + j + 1]! + 1 : Math.max(dp[next + j]!, dp[row + j + 1]!)
    }
  }

  const oldSegs: DiffWordSegment[] = []
  const newSegs: DiffWordSegment[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i]! === b[j]!) {
      oldSegs.push({ text: a[i]!, changed: false })
      newSegs.push({ text: b[j]!, changed: false })
      i += 1
      j += 1
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      oldSegs.push({ text: a[i++]!, changed: true })
    } else {
      newSegs.push({ text: b[j++]!, changed: true })
    }
  }
  while (i < m) oldSegs.push({ text: a[i++]!, changed: true })
  while (j < n) newSegs.push({ text: b[j++]!, changed: true })
  return { oldSegments: mergeWordSegments(oldSegs), newSegments: mergeWordSegments(newSegs) }
}

/**
 * Decorate isolated remove+add line pairs inside structured hunks with word-level
 * diff highlights while preserving exact line text and line numbers.
 */
export function decorateDiffHunks(hunks: readonly DiffHunk[]): DecoratedDiffHunk[] {
  return hunks.map((hunk) => {
    const rows: DecoratedDiffHunkRow[] = hunk.rows.map((r) => ({ ...r }))
    for (let i = 0; i < rows.length - 1; i += 1) {
      const cur = rows[i]!
      const nxt = rows[i + 1]!
      if (cur.kind !== 'remove' || nxt.kind !== 'add') continue
      if (rows[i - 1]?.kind === 'remove' || rows[i + 2]?.kind === 'add') continue
      const word = computeWordDiffSegments(cur.text, nxt.text)
      if (word) {
        cur.word = word.oldSegments
        nxt.word = word.newSegments
      }
    }
    return { ...hunk, rows }
  })
}

function computeNumberedRows(beforeLines: readonly string[], afterLines: readonly string[]): DiffHunkRow[] {
  const a = beforeLines
  const b = afterLines

  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1
  }

  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  const rows: DiffHunkRow[] = []
  let oldLine = 1
  let newLine = 1

  for (let i = 0; i < prefix; i += 1) {
    rows.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text: a[i]! })
  }

  const m = midA.length
  const n = midB.length

  if (m === 0) {
    for (const line of midB) rows.push({ kind: 'add', newLine: newLine++, text: line })
  } else if (n === 0) {
    for (const line of midA) rows.push({ kind: 'remove', oldLine: oldLine++, text: line })
  } else if (m * n > MAX_LINE_LCS_CELLS) {
    // Bounded fallback for very large middle regions so UI never stalls.
    for (const line of midA) rows.push({ kind: 'remove', oldLine: oldLine++, text: line })
    for (const line of midB) rows.push({ kind: 'add', newLine: newLine++, text: line })
  } else {
    const cols = n + 1
    const dp = new Uint32Array((m + 1) * cols)
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * cols
      const nextRowOffset = (i + 1) * cols
      const lineA = midA[i]!
      for (let j = n - 1; j >= 0; j -= 1) {
        if (lineA === midB[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1
        } else {
          const down = dp[nextRowOffset + j]!
          const right = dp[rowOffset + j + 1]!
          dp[rowOffset + j] = down >= right ? down : right
        }
      }
    }

    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        rows.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text: midA[i]! })
        i += 1
        j += 1
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        rows.push({ kind: 'remove', oldLine: oldLine++, text: midA[i]! })
        i += 1
      } else {
        rows.push({ kind: 'add', newLine: newLine++, text: midB[j]! })
        j += 1
      }
    }
    while (i < m) {
      rows.push({ kind: 'remove', oldLine: oldLine++, text: midA[i]! })
      i += 1
    }
    while (j < n) {
      rows.push({ kind: 'add', newLine: newLine++, text: midB[j]! })
      j += 1
    }
  }

  for (let i = a.length - suffix; i < a.length; i += 1) {
    rows.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text: a[i]! })
  }

  return rows
}

/**
 * Compute deterministic unified diff hunks between two text strings with bounded
 * context collapsing around changed regions (default 3 context lines).
 */
export function buildTextDiffHunks(
  before: string,
  after: string,
  options?: BuildTextDiffHunksOptions,
): TextDiffHunksResult {
  if (before === after) {
    return { hunks: [], additions: 0, deletions: 0, changed: false }
  }

  const rawContext = options?.contextLines ?? 3
  const contextLines = Number.isFinite(rawContext) && rawContext >= 0 ? Math.floor(rawContext) : 3
  const beforeLines = before === '' ? [] : before.split(/\r?\n/)
  const afterLines = after === '' ? [] : after.split(/\r?\n/)
  const allRows = computeNumberedRows(beforeLines, afterLines)

  let additions = 0
  let deletions = 0
  const changeIndices: number[] = []
  for (let idx = 0; idx < allRows.length; idx += 1) {
    const row = allRows[idx]!
    if (row.kind === 'add') {
      additions += 1
      changeIndices.push(idx)
    } else if (row.kind === 'remove') {
      deletions += 1
      changeIndices.push(idx)
    }
  }

  if (changeIndices.length === 0) {
    return { hunks: [], additions: 0, deletions: 0, changed: false }
  }

  const ranges: Array<{ start: number; end: number }> = []
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(allRows.length - 1, idx + contextLines)
    const prev = ranges.at(-1)
    if (prev !== undefined && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end)
    } else {
      ranges.push({ start, end })
    }
  }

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
    return {
      oldStart,
      oldLines,
      newStart,
      newLines,
      header: `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`,
      rows: slice,
    }
  })

  return { hunks, additions, deletions, changed: true }
}
