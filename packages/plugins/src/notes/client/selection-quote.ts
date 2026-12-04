/**
 * Pure reading-selection line-range locator, Markdown quote formatter, and
 * lightweight deterministic line diff for `builtin:notes` Knowledge Hub widgets.
 *
 * Honesty contract for `locateSelectionLineRange`:
 * - Line numbers are 1-based against `rawContent` (including YAML frontmatter
 *   lines, so `#L<start>-L<end>` matches the raw `.md` file on disk).
 * - Returns `{ kind: 'exact', startLine, endLine }` ONLY when `selectedText`
 *   matches at **exactly one** unique location.
 * - Returns `{ kind: 'excerpt', excerpt }` whenever there are 0 matches or
 *   `>= 2` ambiguous matches (never fabricates a line range).
 *
 * Pure `.ts` module (Fast Refresh friendly).
 */

export type SelectionLineRangeResult =
  | {
      kind: 'exact'
      /** 1-based inclusive start line in `rawContent` (including frontmatter). */
      startLine: number
      /** 1-based inclusive end line in `rawContent` (including frontmatter). */
      endLine: number
    }
  | {
      kind: 'excerpt'
      /** Trimmed excerpt text used as an honest fallback when range is ambiguous or absent. */
      excerpt: string
    }

export interface TextDiffLine {
  kind: 'context' | 'add' | 'remove'
  text: string
}

/**
 * Strip simple block prefixes and inline Markdown markers from a single line
 * while keeping snake_case identifiers (`foo_bar_baz`) intact.
 */
export function stripSimpleInlineMarkdown(line: string): string {
  let out = line
  // Leading blockquote / heading / list / task markers
  out = out.replace(/^[ \t]*(?:>[ \t]*)+/, '')
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]+/, '')
  out = out.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, '')
  // Images and links
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // Inline code
  out = out.replace(/`([^`]+)`/g, '$1')
  // Bold / strikethrough
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1')
  out = out.replace(/__([^_]+)__/g, '$1')
  out = out.replace(/~~([^~]+)~~/g, '$1')
  // Emphasis (guard underscores at word boundaries so snake_case survives)
  out = out.replace(/\*([^*]+)\*/g, '$1')
  out = out.replace(/(^|[^\p{L}\p{N}])_([^_]+)_(?=$|[^\p{L}\p{N}])/gu, '$1$2')
  // Simple escaped punctuation
  out = out.replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
  return out.replace(/\s+/g, ' ').trim()
}

function findFrontmatterLineCount(lines: readonly string[]): number {
  if (lines.length < 2) return 0
  if (!/^---[ \t]*$/.test(lines[0] ?? '')) return 0
  for (let i = 1; i < lines.length; i += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i] ?? '')) {
      return i + 1
    }
  }
  return 0
}

function normalizeSelectedQuery(selectedText: string): string {
  const segments = selectedText
    .split(/\r?\n/)
    .map((line) => stripSimpleInlineMarkdown(line))
    .filter((segment) => segment !== '')
  return segments.join(' ').replace(/\s+/g, ' ').trim()
}

interface LineSpan {
  /** 1-based line number in rawContent. */
  lineNumber: number
  /** Inclusive start character offset in the joined normalized body string. */
  start: number
  /** Exclusive end character offset in the joined normalized body string. */
  end: number
}

function findLineForOffset(spans: readonly LineSpan[], offset: number): number | null {
  let lo = 0
  let hi = spans.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const span = spans[mid]!
    if (offset < span.start) {
      hi = mid - 1
    } else if (offset >= span.end) {
      lo = mid + 1
    } else {
      return span.lineNumber
    }
  }
  return null
}

/**
 * Locate where `selectedText` appears in `rawContent` and return an exact
 * 1-based line range ONLY if the match is strictly unique.
 */
export function locateSelectionLineRange(
  rawContent: string,
  selectedText: string,
): SelectionLineRangeResult {
  const excerpt = selectedText.trim()
  if (rawContent === '' || excerpt === '') {
    return { kind: 'excerpt', excerpt }
  }

  const normalizedQuery = normalizeSelectedQuery(selectedText)
  if (normalizedQuery === '') {
    return { kind: 'excerpt', excerpt }
  }

  const lines = rawContent.split(/\r?\n/)
  const bodyStartIdx = findFrontmatterLineCount(lines)

  const spans: LineSpan[] = []
  const parts: string[] = []
  let cursor = 0
  let inCodeFenceChar: '`' | '~' | null = null
  let inCodeFenceLen = 0

  for (let i = bodyStartIdx; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? ''

    if (inCodeFenceChar !== null) {
      const closeMatch = rawLine.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/)
      if (
        closeMatch !== null &&
        closeMatch[1] !== undefined &&
        closeMatch[1][0] === inCodeFenceChar &&
        closeMatch[1].length >= inCodeFenceLen
      ) {
        inCodeFenceChar = null
        inCodeFenceLen = 0
        continue
      }
      const codeNorm = rawLine.replace(/\s+/g, ' ').trim()
      if (codeNorm === '') continue
      if (parts.length > 0) {
        parts.push(' ')
        cursor += 1
      }
      const start = cursor
      parts.push(codeNorm)
      cursor += codeNorm.length
      spans.push({ lineNumber: i + 1, start, end: cursor })
      continue
    }

    const openMatch = rawLine.match(/^[ \t]{0,3}(`{3,}|~{3,})/)
    if (openMatch !== null && openMatch[1] !== undefined) {
      const fence = openMatch[1]
      const fenceChar = fence[0] as '`' | '~'
      const rest = rawLine.slice(openMatch[0].length)
      if (fenceChar === '~' || !rest.includes('`')) {
        inCodeFenceChar = fenceChar
        inCodeFenceLen = fence.length
        continue
      }
    }

    const normalizedLine = stripSimpleInlineMarkdown(rawLine)
    if (normalizedLine === '') continue

    if (parts.length > 0) {
      parts.push(' ')
      cursor += 1
    }
    const start = cursor
    parts.push(normalizedLine)
    cursor += normalizedLine.length
    spans.push({ lineNumber: i + 1, start, end: cursor })
  }

  if (spans.length === 0) {
    return { kind: 'excerpt', excerpt }
  }

  const haystack = parts.join('')
  const matches: Array<{ startLine: number; endLine: number }> = []
  let searchFrom = 0

  while (searchFrom <= haystack.length - normalizedQuery.length) {
    const idx = haystack.indexOf(normalizedQuery, searchFrom)
    if (idx === -1) break

    const matchEndInclusive = idx + normalizedQuery.length - 1
    const startLine = findLineForOffset(spans, idx)
    const endLine = findLineForOffset(spans, matchEndInclusive)
    if (startLine !== null && endLine !== null) {
      matches.push({ startLine, endLine })
      if (matches.length >= 2) {
        // Ambiguous: >= 2 occurrences -> honest excerpt fallback.
        return { kind: 'excerpt', excerpt }
      }
    }
    searchFrom = idx + 1
  }

  if (matches.length === 1) {
    return {
      kind: 'exact',
      startLine: matches[0]!.startLine,
      endLine: matches[0]!.endLine,
    }
  }

  return { kind: 'excerpt', excerpt }
}

/**
 * Format selected prose as a clean Markdown blockquote for clipboard copy.
 */
export function formatSelectionQuote(selectedText: string, sourceLabel?: string): string {
  const trimmed = selectedText.trim()
  if (trimmed === '') return ''
  const quoted = trimmed
    .split(/\r?\n/)
    .map((line) => (line.trim() === '' ? '>' : `> ${line}`))
    .join('\n')
  if (sourceLabel !== undefined && sourceLabel.trim() !== '') {
    return `${quoted}\n\n— ${sourceLabel.trim()}`
  }
  return quoted
}

const MAX_LCS_CELLS = 160_000

/**
 * Lightweight, deterministic line-by-line diff (prefix/suffix trim + LCS DP)
 * shared by `SelectionRewriteCard`, `NoteHistoryDrawer`, and
 * `InboxOrganizerDrawer`.
 */
export function computeTextLineDiff(before: string, after: string): TextDiffLine[] {
  if (before === after) {
    if (before === '') return []
    return before.split(/\r?\n/).map((text) => ({ kind: 'context', text }))
  }

  const a = before === '' ? [] : before.split(/\r?\n/)
  const b = after === '' ? [] : after.split(/\r?\n/)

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
  const result: TextDiffLine[] = []

  for (let i = 0; i < prefix; i += 1) {
    result.push({ kind: 'context', text: a[i]! })
  }

  const m = midA.length
  const n = midB.length

  if (m === 0) {
    for (const line of midB) result.push({ kind: 'add', text: line })
  } else if (n === 0) {
    for (const line of midA) result.push({ kind: 'remove', text: line })
  } else if (m * n > MAX_LCS_CELLS) {
    // Bounded fallback for very large middle regions so UI never stalls.
    for (const line of midA) result.push({ kind: 'remove', text: line })
    for (const line of midB) result.push({ kind: 'add', text: line })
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
        result.push({ kind: 'context', text: midA[i]! })
        i += 1
        j += 1
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        result.push({ kind: 'remove', text: midA[i]! })
        i += 1
      } else {
        result.push({ kind: 'add', text: midB[j]! })
        j += 1
      }
    }
    while (i < m) {
      result.push({ kind: 'remove', text: midA[i]! })
      i += 1
    }
    while (j < n) {
      result.push({ kind: 'add', text: midB[j]! })
      j += 1
    }
  }

  for (let i = a.length - suffix; i < a.length; i += 1) {
    result.push({ kind: 'context', text: a[i]! })
  }

  return result
}
