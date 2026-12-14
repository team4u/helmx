/**
 * Honest ACP file-edit diff computation and multi-format patch extraction.
 *
 * Key guarantees:
 * - Whole-file ACP `content[type='diff']` payloads use `±3` line context windows with real
 *   1-based file line numbers (`structuredPatch` for files <= 256 KiB; chunked prefix/suffix trim
 *   with `linesBefore` offset compensation for larger files) instead of flooding `TOOL_DIFF_MAX_ROWS`
 *   with unchanged leading lines.
 * - Multi-file patches (`diff --git`, `Index:`, `---`/`+++`, `*** Begin Patch`, Codex `changes[]`)
 *   split cleanly per file path (bounded by `MAX_SPLIT_EDIT_FILES`).
 * - Snippet-only edits (`old_string` / `new_string` without resolved file coordinates) set
 *   `lineNumbersKnown: false` and omit `firstChangedLine` rather than fabricating line `1`.
 */
import { diffArrays, structuredPatch } from 'diff'
import {
  TOOL_DIFF_MAX_ROW_CHARS,
  TOOL_DIFF_MAX_ROWS,
  TOOL_DIFF_MAX_TEXT_CHARS,
  isJsonObject,
  type ToolDiffRow,
  type ToolEditDiff,
} from '@helmx/protocol'
import { parseUnifiedDiffHunks } from '../git-diff/git-diff-parser.js'

export const MAX_SPLIT_EDIT_FILES = 16

const EDIT_CONTEXT_LINES = 3
const LARGE_FILE_PADDING_LINES = 8
const FULL_DIFF_TEXT_LIMIT = 256 * 1024
const FULL_DIFF_EDIT_LIMIT = 1_024
const SPAN_TEXT_LIMIT = 64 * 1024
const SPAN_EDIT_LIMIT = 256
const SCAN_CHUNK = 4_096

// Deterministic cross-pair cell & Myers budgets for snippet-only replacements.
const MAX_PAIR_DIFF_CELLS = 120_000
const MAX_PAIR_DIFF_EDIT_LENGTH = TOOL_DIFF_MAX_ROWS * 2
const MAX_PAIR_DIFF_TIMEOUT_MS = 250

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const GIT_DIFF_HEADER_RE = /^diff --git a\/(.+?) b\/(.+)$/
const INDEX_HEADER_RE = /^Index:\s+(.+)$/
const BEGIN_PATCH_MARKER = '*** Begin Patch'
const END_PATCH_MARKER = '*** End Patch'

export interface EditPair {
  readonly oldText: string
  readonly newText: string
  readonly startLine?: number
}

export interface ResolvedFileEditDiff {
  readonly path?: string
  readonly diff: ToolEditDiff
  readonly changeKind?: 'added' | 'deleted' | 'edited' | 'renamed'
}

function clampString(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`
}

function normalizeNewlines(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : text
}

function splitContentLines(text: string): string[] {
  if (text === '') return []
  const normalized = normalizeNewlines(text)
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function createToolDiffBuilder(redact: (s: string) => string, lineNumbersKnown: boolean) {
  const rows: ToolDiffRow[] = []
  let addedLines = 0
  let removedLines = 0
  let firstChangedLine: number | undefined
  let truncated = false
  let budgetExhausted = false
  let textChars = 0
  let oldLine = 1
  let newLine = 1

  return {
    seek(oldStart: number, newStart: number): void {
      oldLine = Math.max(1, oldStart)
      newLine = Math.max(1, newStart)
    },
    advance(delta: number): void {
      if (delta > 0) {
        oldLine += delta
        newLine += delta
      }
    },
    push(kind: 'add' | 'remove' | 'context', rawText: string): void {
      if (kind === 'add') addedLines += 1
      else if (kind === 'remove') removedLines += 1
      if (lineNumbersKnown && kind !== 'context') {
        firstChangedLine ??= newLine
      }

      if (budgetExhausted || rows.length >= TOOL_DIFF_MAX_ROWS) {
        budgetExhausted = true
        truncated = true
      } else {
        let text = redact(rawText)
        if (text.length > TOOL_DIFF_MAX_ROW_CHARS) {
          truncated = true
          text = clampString(text, TOOL_DIFF_MAX_ROW_CHARS)
        }
        if (textChars + text.length > TOOL_DIFF_MAX_TEXT_CHARS) {
          budgetExhausted = true
          truncated = true
        } else {
          rows.push(
            kind === 'add'
              ? { kind: 'add', newLine, text }
              : kind === 'remove'
                ? { kind: 'remove', oldLine, text }
                : { kind: 'context', oldLine, newLine, text },
          )
          textChars += text.length
        }
      }

      if (kind !== 'add') oldLine += 1
      if (kind !== 'remove') newLine += 1
    },
    markTruncated(): void {
      truncated = true
    },
    finish(): ToolEditDiff | undefined {
      if (addedLines === 0 && removedLines === 0) return undefined
      if (rows.length === 0) return undefined
      return {
        rows,
        addedLines,
        removedLines,
        ...(lineNumbersKnown && firstChangedLine !== undefined ? { firstChangedLine } : {}),
        truncated,
        ...(lineNumbersKnown ? {} : { lineNumbersKnown: false }),
      }
    },
  }
}

/** Chunked equality scan: avoids O(N) char-by-char JS loops on multi-MB whole files. */
function sharedEdgeLength(limit: number, equal: (from: number, to: number) => boolean): number {
  let len = 0
  let chunk = SCAN_CHUNK
  while (len < limit) {
    const to = Math.min(len + chunk, limit)
    if (equal(len, to)) {
      len = to
    } else if (chunk === 1) {
      break
    } else {
      chunk = Math.max(1, chunk >> 3)
    }
  }
  return len
}

function lineStartOf(text: string, index: number): number {
  return index <= 0 ? 0 : text.lastIndexOf('\n', index - 1) + 1
}

function lineEndOf(text: string, index: number): number {
  const nl = text.indexOf('\n', index)
  return nl === -1 ? text.length : nl + 1
}

function countLinesBefore(text: string, index: number): number {
  let count = 0
  for (let at = text.indexOf('\n'); at !== -1 && at < index; at = text.indexOf('\n', at + 1)) {
    count += 1
  }
  return count
}

function pushStructuredHunks(
  builder: ReturnType<typeof createToolDiffBuilder>,
  hunks: ReadonlyArray<{ oldStart: number; newStart: number; lines: readonly string[] }>,
  lineOffset = 0,
): void {
  for (const hunk of hunks) {
    builder.seek(hunk.oldStart + lineOffset, hunk.newStart + lineOffset)
    for (const raw of hunk.lines) {
      if (raw.startsWith('\\')) continue
      if (raw.startsWith('+')) {
        builder.push('add', raw.slice(1))
      } else if (raw.startsWith('-')) {
        builder.push('remove', raw.slice(1))
      } else {
        builder.push('context', raw.startsWith(' ') ? raw.slice(1) : raw)
      }
    }
  }
}

/**
 * Compute an honest `±3` context diff with real 1-based file line numbers from whole-file texts
 * (such as ACP `content[type='diff']` or added/deleted file snapshots).
 */
export function buildWholeFileEditDiff(
  rawOldText: string,
  rawNewText: string,
  redact: (s: string) => string,
): ToolEditDiff | undefined {
  const oldText = normalizeNewlines(rawOldText)
  const newText = normalizeNewlines(rawNewText)
  if (oldText === newText) return undefined

  const diff = createToolDiffBuilder(redact, true)

  if (oldText === '') {
    diff.seek(1, 1)
    for (const line of splitContentLines(newText)) diff.push('add', line)
    return diff.finish()
  }
  if (newText === '') {
    diff.seek(1, 1)
    for (const line of splitContentLines(oldText)) diff.push('remove', line)
    return diff.finish()
  }

  if (oldText.length + newText.length <= FULL_DIFF_TEXT_LIMIT) {
    const patch = structuredPatch('', '', oldText, newText, undefined, undefined, {
      context: EDIT_CONTEXT_LINES,
      maxEditLength: FULL_DIFF_EDIT_LIMIT,
    })
    if (patch !== undefined && patch.hunks.length > 0) {
      pushStructuredHunks(diff, patch.hunks, 0)
      return diff.finish()
    }
  }

  // Large file or edit-budget overflow: isolate changed span with chunked prefix/suffix scan.
  const shortest = Math.min(oldText.length, newText.length)
  const head = sharedEdgeLength(shortest, (from, to) => oldText.slice(from, to) === newText.slice(from, to))
  const changedStart = lineStartOf(oldText, head)
  const tail = sharedEdgeLength(
    shortest - changedStart,
    (from, to) =>
      oldText.slice(oldText.length - to, oldText.length - from) ===
      newText.slice(newText.length - to, newText.length - from),
  )
  const mapOldToNew = (oldIdx: number): number => newText.length - (oldText.length - oldIdx)
  const tailStart = oldText.length - tail
  const changedEnd =
    lineStartOf(oldText, tailStart) === tailStart &&
    lineStartOf(newText, mapOldToNew(tailStart)) === mapOldToNew(tailStart)
      ? tailStart
      : lineEndOf(oldText, tailStart)

  let windowStart = changedStart
  let windowEnd = changedEnd
  for (let i = 0; i < EDIT_CONTEXT_LINES + LARGE_FILE_PADDING_LINES; i += 1) {
    windowStart = lineStartOf(oldText, windowStart - 1)
    windowEnd = lineEndOf(oldText, windowEnd)
  }
  const windowNewEnd = mapOldToNew(windowEnd)
  const oldWindow = oldText.slice(windowStart, windowEnd)
  const newWindow = newText.slice(windowStart, windowNewEnd)

  if (oldWindow.length + newWindow.length <= SPAN_TEXT_LIMIT) {
    const patch = structuredPatch('', '', oldWindow, newWindow, undefined, undefined, {
      context: EDIT_CONTEXT_LINES,
      maxEditLength: SPAN_EDIT_LIMIT,
    })
    if (patch !== undefined && patch.hunks.length > 0) {
      const skippedLines = countLinesBefore(oldText, windowStart)
      pushStructuredHunks(diff, patch.hunks, skippedLines)
      return diff.finish()
    }
  }

  // Final O(N) fallback on the isolated changed span only, preserving real start line offset.
  const skippedChanged = countLinesBefore(oldText, changedStart)
  const startLine = skippedChanged + 1
  diff.seek(startLine, startLine)
  diff.markTruncated()
  for (const line of splitContentLines(oldText.slice(changedStart, changedEnd))) {
    diff.push('remove', line)
  }
  for (const line of splitContentLines(newText.slice(changedStart, mapOldToNew(changedEnd)))) {
    diff.push('add', line)
  }
  return diff.finish()
}

/**
 * Compute a diff for snippet-only replacement pairs (`old_string` / `new_string` / `edits[]`).
 * Trims leading/trailing unchanged context to `±3` lines and sets `lineNumbersKnown: false`
 * whenever real file coordinates are unavailable.
 */
export function buildSnippetEditDiffFromPairs(
  pairs: readonly EditPair[],
  fallbackStartLine: number | undefined,
  redact: (s: string) => string,
): ToolEditDiff | undefined {
  if (pairs.length === 0) return undefined

  const allPairsExplicit = pairs.every((p) => p.startLine !== undefined && p.startLine > 0)
  const singleFallbackLine =
    pairs.length === 1 && fallbackStartLine !== undefined && fallbackStartLine > 0
      ? fallbackStartLine
      : undefined
  const lineNumbersKnown = allPairsExplicit || singleFallbackLine !== undefined
  const diff = createToolDiffBuilder(redact, lineNumbersKnown)
  let remainingDiffCells = MAX_PAIR_DIFF_CELLS
  let nextSyntheticLine = 1

  for (const pair of pairs) {
    if (pair.oldText === pair.newText) continue
    const oldLines = splitContentLines(pair.oldText)
    const newLines = splitContentLines(pair.newText)

    let prefix = 0
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
      prefix += 1
    }
    let suffix = 0
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix += 1
    }

    const keptPrefixStart = Math.max(0, prefix - EDIT_CONTEXT_LINES)
    const midOldEnd = oldLines.length - suffix
    const midNewEnd = newLines.length - suffix
    const keptSuffixEnd = Math.min(oldLines.length, midOldEnd + EDIT_CONTEXT_LINES)

    if (lineNumbersKnown) {
      const pairStart = pair.startLine ?? singleFallbackLine!
      const start = pairStart + keptPrefixStart
      diff.seek(start, start)
    } else {
      // Advance by a gap between disjoint snippet pairs so the UI renders a separator row.
      diff.seek(nextSyntheticLine, nextSyntheticLine)
    }

    for (let i = keptPrefixStart; i < prefix; i += 1) diff.push('context', oldLines[i]!)

    const midOldLen = midOldEnd - prefix
    const midNewLen = midNewEnd - prefix
    let usedDiff = false
    if (midOldLen > 0 && midNewLen > 0) {
      const cells = midOldLen * midNewLen
      if (cells <= remainingDiffCells) {
        remainingDiffCells -= cells
        const changes = diffArrays(oldLines.slice(prefix, midOldEnd), newLines.slice(prefix, midNewEnd), {
          maxEditLength: MAX_PAIR_DIFF_EDIT_LENGTH,
          timeout: MAX_PAIR_DIFF_TIMEOUT_MS,
        })
        if (changes !== undefined) {
          usedDiff = true
          // Trim long internal unchanged spans inside a single snippet to ±3 context lines.
          for (let idx = 0; idx < changes.length; idx += 1) {
            const change = changes[idx]!
            if (change.added) {
              for (const line of change.value) diff.push('add', line)
            } else if (change.removed) {
              for (const line of change.value) diff.push('remove', line)
            } else {
              const vals = change.value
              if (vals.length <= EDIT_CONTEXT_LINES * 2) {
                for (const line of vals) diff.push('context', line)
              } else {
                const hasPrev = idx > 0
                const hasNext = idx < changes.length - 1
                if (hasPrev) {
                  for (let k = 0; k < EDIT_CONTEXT_LINES; k += 1) diff.push('context', vals[k]!)
                }
                if (hasNext) {
                  const skipCount = vals.length - (hasPrev ? EDIT_CONTEXT_LINES * 2 : EDIT_CONTEXT_LINES)
                  if (skipCount > 0) {
                    diff.advance(skipCount)
                  }
                  for (let k = vals.length - EDIT_CONTEXT_LINES; k < vals.length; k += 1) {
                    diff.push('context', vals[k]!)
                  }
                }
              }
            }
          }
        }
      }
      if (!usedDiff) diff.markTruncated()
    }
    if (!usedDiff) {
      for (let i = prefix; i < midOldEnd; i += 1) diff.push('remove', oldLines[i]!)
      for (let i = prefix; i < midNewEnd; i += 1) diff.push('add', newLines[i]!)
    }

    for (let i = midOldEnd; i < keptSuffixEnd; i += 1) diff.push('context', oldLines[i]!)
    nextSyntheticLine += Math.max(oldLines.length, newLines.length) + 10
  }

  return diff.finish()
}

function cleanPatchHeaderPath(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\t.*$/, '')
  if (trimmed === '' || trimmed === '/dev/null') return undefined
  if (trimmed.startsWith('a/') || trimmed.startsWith('b/')) return trimmed.slice(2)
  return trimmed
}

/** Parse a single-file unified diff string into `ToolEditDiff` (preserving exact `@@` line numbers). */
export function parseSingleUnifiedDiff(
  diffText: string,
  redact: (s: string) => string,
): ToolEditDiff | undefined {
  const hunks = parseUnifiedDiffHunks(diffText)
  if (hunks.length === 0) return undefined
  const diff = createToolDiffBuilder(redact, true)
  for (const hunk of hunks) {
    if (!Number.isSafeInteger(hunk.oldStart) || !Number.isSafeInteger(hunk.newStart)) return undefined
    diff.seek(Math.max(1, hunk.oldStart), Math.max(1, hunk.newStart))
    for (const row of hunk.rows) {
      diff.push(row.kind, row.text)
    }
  }
  return diff.finish()
}

interface RawPatchSection {
  path?: string
  oldPath?: string
  lines: string[]
}

/**
 * Split and parse a single- or multi-file unified diff (`diff --git`, `Index:`, `---`/`+++`)
 * into per-file `ResolvedFileEditDiff` entries.
 */
export function parseUnifiedDiffByFile(
  patchText: string,
  fallbackPath: string | undefined,
  redact: (s: string) => string,
): ResolvedFileEditDiff[] {
  if (!patchText.includes('@@')) return []
  const normalized = normalizeNewlines(patchText)
  const lines = normalized.split('\n')

  const sections: RawPatchSection[] = []
  let current: RawPatchSection | undefined
  let inHunk = false
  let hasHeaderPair = false

  const openSection = (path?: string, oldPath?: string): RawPatchSection => {
    const sec: RawPatchSection = {
      ...(path !== undefined ? { path } : {}),
      ...(oldPath !== undefined ? { oldPath } : {}),
      lines: [],
    }
    sections.push(sec)
    inHunk = false
    hasHeaderPair = false
    return sec
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const gitMatch = GIT_DIFF_HEADER_RE.exec(line)
    if (gitMatch) {
      current = openSection(gitMatch[2]!, gitMatch[1]!)
      current.lines.push(line)
      continue
    }
    const indexMatch = !inHunk ? INDEX_HEADER_RE.exec(line) : null
    if (indexMatch) {
      current = openSection(indexMatch[1]!.trim())
      current.lines.push(line)
      continue
    }
    if (
      line.startsWith('--- ') &&
      (lines[i + 1]?.startsWith('+++ ') ?? false) &&
      (!inHunk || HUNK_HEADER_RE.test(lines[i + 2] ?? ''))
    ) {
      const oldP = cleanPatchHeaderPath(line.slice(4))
      const newP = cleanPatchHeaderPath(lines[i + 1]!.slice(4))
      if (!current || hasHeaderPair || inHunk) {
        current = openSection(newP ?? oldP, oldP)
      } else {
        if (newP !== undefined) current.path = newP
        else if (oldP !== undefined && current.path === undefined) current.path = oldP
        if (oldP !== undefined && current.oldPath === undefined) current.oldPath = oldP
      }
      hasHeaderPair = true
      inHunk = false
      current.lines.push(line, lines[i + 1]!)
      i += 1
      continue
    }
    current ??= openSection(fallbackPath)
    if (HUNK_HEADER_RE.test(line)) {
      inHunk = true
    }
    current.lines.push(line)
  }

  const results: ResolvedFileEditDiff[] = []
  for (const sec of sections) {
    if (results.length >= MAX_SPLIT_EDIT_FILES) break
    const diff = parseSingleUnifiedDiff(sec.lines.join('\n'), redact)
    if (diff === undefined) continue
    const path = sec.path ?? fallbackPath
    results.push({
      ...(path !== undefined ? { path } : {}),
      diff,
    })
  }
  return results
}

/**
 * Extract and parse `*** Begin Patch` envelopes (Codex / `apply_patch` format) into per-file diffs.
 */
export function parseBeginPatchFiles(
  rawText: string,
  redact: (s: string) => string,
): ResolvedFileEditDiff[] {
  const startIdx = rawText.indexOf(BEGIN_PATCH_MARKER)
  if (startIdx === -1) return []
  const endIdx = rawText.indexOf(END_PATCH_MARKER, startIdx + BEGIN_PATCH_MARKER.length)
  const body = normalizeNewlines(
    endIdx === -1
      ? rawText.slice(startIdx + BEGIN_PATCH_MARKER.length)
      : rawText.slice(startIdx + BEGIN_PATCH_MARKER.length, endIdx),
  )
  const lines = body.split('\n')

  interface BeginPatchFileEntry {
    path: string
    changeKind: 'added' | 'deleted' | 'edited' | 'renamed'
    rawLines: string[]
  }

  const entries: BeginPatchFileEntry[] = []
  let current: BeginPatchFileEntry | undefined

  for (const line of lines) {
    if (line.startsWith('*** Update File: ')) {
      current = { path: line.slice('*** Update File: '.length).trim(), changeKind: 'edited', rawLines: [] }
      entries.push(current)
      continue
    }
    if (line.startsWith('*** Add File: ')) {
      current = { path: line.slice('*** Add File: '.length).trim(), changeKind: 'added', rawLines: [] }
      entries.push(current)
      continue
    }
    if (line.startsWith('*** Delete File: ')) {
      current = { path: line.slice('*** Delete File: '.length).trim(), changeKind: 'deleted', rawLines: [] }
      entries.push(current)
      continue
    }
    if (line.startsWith('*** Move to: ') && current !== undefined) {
      const moved = line.slice('*** Move to: '.length).trim()
      if (moved !== '') {
        current.path = moved
        current.changeKind = 'renamed'
      }
      continue
    }
    if (line.startsWith('*** End of File')) continue
    if (current !== undefined) {
      current.rawLines.push(line)
    }
  }

  const results: ResolvedFileEditDiff[] = []
  for (const entry of entries) {
    if (results.length >= MAX_SPLIT_EDIT_FILES) break
    if (entry.path === '') continue

    if (entry.changeKind === 'added') {
      const diff = createToolDiffBuilder(redact, true)
      diff.seek(1, 1)
      for (const l of entry.rawLines) {
        if (l.startsWith('+')) diff.push('add', l.slice(1))
      }
      const built = diff.finish()
      if (built) results.push({ path: entry.path, diff: built, changeKind: 'added' })
      continue
    }

    if (entry.changeKind === 'deleted') {
      const diff = createToolDiffBuilder(redact, true)
      diff.seek(1, 1)
      for (const l of entry.rawLines) {
        if (l.startsWith('-')) diff.push('remove', l.slice(1))
      }
      const built = diff.finish()
      if (built) results.push({ path: entry.path, diff: built, changeKind: 'deleted' })
      continue
    }

    // Update / rename: `*** Begin Patch` uses bare `@@` context anchors without line numbers.
    const diff = createToolDiffBuilder(redact, false)
    let hunkIndex = 0
    for (const l of entry.rawLines) {
      if (l.startsWith('@@')) {
        hunkIndex += 1
        if (hunkIndex > 1) {
          // Bump line counters across hunks so the UI renders a separator between non-adjacent anchors.
          diff.seek(hunkIndex * 1000, hunkIndex * 1000)
        }
        continue
      }
      if (l.startsWith('+')) diff.push('add', l.slice(1))
      else if (l.startsWith('-')) diff.push('remove', l.slice(1))
      else if (l.startsWith(' ')) diff.push('context', l.slice(1))
    }
    const built = diff.finish()
    if (built) results.push({ path: entry.path, diff: built, changeKind: entry.changeKind })
  }

  return results
}

/**
 * Parse Codex-style `input.changes[]` structured multi-file diff arrays.
 */
export function parseCodexChangesFiles(
  changes: unknown,
  redact: (s: string) => string,
): ResolvedFileEditDiff[] {
  if (!Array.isArray(changes)) return []
  const results: ResolvedFileEditDiff[] = []

  for (const item of changes) {
    if (results.length >= MAX_SPLIT_EDIT_FILES) break
    if (!isJsonObject(item)) continue
    const rawPath = typeof item['path'] === 'string' && item['path'].trim() !== '' ? item['path'].trim() : undefined
    const diffText = typeof item['diff'] === 'string' ? item['diff'] : undefined
    if (rawPath === undefined || diffText === undefined) continue

    const kindObj = isJsonObject(item['kind']) ? item['kind'] : undefined
    const kindType =
      (kindObj && typeof kindObj['type'] === 'string' ? kindObj['type'] : undefined) ??
      (typeof item['kind'] === 'string' ? item['kind'] : 'update')
    const movePath =
      (kindObj && typeof kindObj['move_path'] === 'string' ? kindObj['move_path'].trim() : undefined) ??
      (typeof item['movePath'] === 'string' ? item['movePath'].trim() : undefined)
    const targetPath = movePath && movePath !== '' ? movePath : rawPath

    if (kindType === 'add') {
      const built = buildWholeFileEditDiff('', diffText, redact)
      if (built) results.push({ path: targetPath, diff: built, changeKind: 'added' })
      continue
    }
    if (kindType === 'delete') {
      const built = buildWholeFileEditDiff(diffText, '', redact)
      if (built) results.push({ path: targetPath, diff: built, changeKind: 'deleted' })
      continue
    }

    const parsed = parseSingleUnifiedDiff(diffText, redact)
    if (parsed) {
      results.push({
        path: targetPath,
        diff: parsed,
        changeKind: movePath ? 'renamed' : 'edited',
      })
    }
  }

  return results
}

/**
 * Extract candidate unified diff strings embedded inside structured ACP `rawInput` or `rawOutput`
 * envelopes (including nested `metadata.diff`, `metadata.patch`, `metadata.filediff.patch`).
 */
export function extractUnifiedDiffTextsFromObject(obj: Record<string, unknown> | undefined): string[] {
  if (!obj) return []
  const out: string[] = []
  const pushIfPatch = (val: unknown): void => {
    if (typeof val === 'string' && (val.includes('@@') || val.includes(BEGIN_PATCH_MARKER))) {
      out.push(val)
    }
  }

  pushIfPatch(obj['diff'])
  pushIfPatch(obj['patch'])
  pushIfPatch(obj['unifiedDiff'])
  pushIfPatch(obj['unified_diff'])

  const meta = isJsonObject(obj['metadata']) ? obj['metadata'] : undefined
  if (meta) {
    pushIfPatch(meta['diff'])
    pushIfPatch(meta['patch'])
    const filediff = isJsonObject(meta['filediff']) ? meta['filediff'] : undefined
    if (filediff) {
      pushIfPatch(filediff['patch'])
      pushIfPatch(filediff['diff'])
    }
  }

  return out
}
