/**
 * Pure reading-selection line-range locator and Markdown quote formatter for
 * `builtin:notes` Knowledge Hub widgets.
 *
 * Honesty contract for `locateSelectionLineRange`:
 * - Line numbers are 1-based against `rawContent` so `#L<start>-L<end>` matches
 *   the `.md` file on disk.
 * - Returns `{ kind: 'exact', startLine, endLine }` ONLY when `selectedText`
 *   matches at **exactly one** unique location.
 * - Returns `{ kind: 'excerpt', excerpt }` whenever there are 0 matches or
 *   `>= 2` ambiguous matches (never fabricates a line range).
 *
 * Pure `.ts` module (Fast Refresh friendly).
 */

import { extractMarkdownFrontmatter } from '@helmx/ui'

export type SelectionLineRangeResult =
  | {
      kind: 'exact'
      /** 1-based inclusive start line in `rawContent`. */
      startLine: number
      /** 1-based inclusive end line in `rawContent`. */
      endLine: number
    }
  | {
      kind: 'excerpt'
      /** Trimmed excerpt text used as an honest fallback when range is ambiguous or absent. */
      excerpt: string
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

  const cleaned = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent
  const lines = cleaned.split(/\r?\n/)
  const frontmatter = extractMarkdownFrontmatter(rawContent)
  const startIndex = frontmatter !== null ? frontmatter.closeFenceLine + 1 : 0

  const spans: LineSpan[] = []
  const parts: string[] = []
  let cursor = 0
  let inCodeFenceChar: '`' | '~' | null = null
  let inCodeFenceLen = 0

  for (let i = startIndex; i < lines.length; i += 1) {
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
