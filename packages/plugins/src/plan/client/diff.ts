/**
 * Pure line-based LCS diff computation for comparing plan draft revisions (`vN` vs baseline).
 * Zero React, DOM, or external dependencies (Fast Refresh & clientRoot safe).
 */
import type { PlanDraftSummary } from './types.ts'

export const MAX_PLAN_DIFF_LINES = 1500
export const MAX_PLAN_DIFF_DP_CELLS = 2_500_000
export const PLAN_DIFF_CONTEXT_LINES = 3

export interface PlanDiffRow { kind: 'context' | 'add' | 'remove'; oldLine?: number; newLine?: number; text: string }
export interface PlanDiffHunk { skippedBefore: number; rows: PlanDiffRow[] }

export type PlanDraftDiffResult =
  | {
      kind: 'diff'; titleChanged: boolean; prevTitle: string; nextTitle: string
      addedLines: number; removedLines: number; hasChanges: boolean; hunks: PlanDiffHunk[]; trailingSkipped: number
    }
  | { kind: 'too_large'; prevLineCount: number; nextLineCount: number }

const splitNormalizedLines = (markdown: string) => markdown.split(/\r?\n/)

export function computePlanDraftDiff(
  prev: Pick<PlanDraftSummary, 'title' | 'markdown'>,
  next: Pick<PlanDraftSummary, 'title' | 'markdown'>,
): PlanDraftDiffResult {
  const titleChanged = prev.title !== next.title
  const prevLines = splitNormalizedLines(prev.markdown)
  const nextLines = splitNormalizedLines(next.markdown)

  const minLen = Math.min(prevLines.length, nextLines.length)
  let prefixLen = 0
  while (prefixLen < minLen && prevLines[prefixLen] === nextLines[prefixLen]) prefixLen += 1
  let suffixLen = 0
  while (suffixLen < minLen - prefixLen && prevLines[prevLines.length - 1 - suffixLen] === nextLines[nextLines.length - 1 - suffixLen]) {
    suffixLen += 1
  }

  const m = prevLines.length - prefixLen - suffixLen
  const n = nextLines.length - prefixLen - suffixLen

  if (m + n > MAX_PLAN_DIFF_LINES || m * n > MAX_PLAN_DIFF_DP_CELLS) {
    return { kind: 'too_large', prevLineCount: prevLines.length, nextLineCount: nextLines.length }
  }
  const cols = n + 1
  const dp = new Int32Array((m + 1) * cols)
  for (let i = m - 1; i >= 0; i--) {
    const row = i * cols
    for (let j = n - 1; j >= 0; j--) {
      dp[row + j] = prevLines[prefixLen + i] === nextLines[prefixLen + j]
        ? dp[row + cols + j + 1]! + 1 : Math.max(dp[row + cols + j]!, dp[row + j + 1]!)
    }
  }

  // Number the changed rows directly. Emit at most three unchanged lines on either side
  // of a gap, even when a draft has thousands of unchanged leading or trailing lines.
  const hunks: PlanDiffHunk[] = []
  const context = PLAN_DIFF_CONTEXT_LINES
  let old = 0, nextLine = 0
  function appendContext(rows: PlanDiffRow[], count: number) {
    for (let k = 0; k < count; k++) {
      const text = prevLines[old]!
      rows.push({ kind: 'context', oldLine: ++old, newLine: ++nextLine, text })
    }
  }
  let i = 0, j = 0
  while (i < m || j < n) {
    if (i < m && j < n && prevLines[prefixLen + i] === nextLines[prefixLen + j]) {
      i++
      j++
      continue
    }
    let hunk = hunks.at(-1)
    const gap = prefixLen + i - old
    if (!hunk || gap > 2 * context) {
      if (hunk) appendContext(hunk.rows, context)
      const skippedBefore = Math.max(0, prefixLen + i - old - context)
      old += skippedBefore
      nextLine += skippedBefore
      hunk = { skippedBefore, rows: [] }
      hunks.push(hunk)
    }
    appendContext(hunk.rows, prefixLen + i - old)
    if (i < m && (j === n || dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!)) {
      hunk.rows.push({ kind: 'remove', oldLine: ++old, text: prevLines[prefixLen + i++]! })
    } else {
      hunk.rows.push({ kind: 'add', newLine: ++nextLine, text: nextLines[prefixLen + j++]! })
    }
  }
  const last = hunks.at(-1)
  if (last) appendContext(last.rows, Math.min(context, prevLines.length - old))
  return {
    kind: 'diff', titleChanged, prevTitle: prev.title, nextTitle: next.title,
    addedLines: n - dp[0]!, removedLines: m - dp[0]!, hasChanges: titleChanged || !!last,
    hunks, trailingSkipped: last ? prevLines.length - old : 0,
  }
}
