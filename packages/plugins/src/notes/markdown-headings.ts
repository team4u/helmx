/**
 * Pure, browser-safe (zero `node:*` dependencies) Markdown ATX heading extractor,
 * line-aligned UTF-8 truncation helper, and bounded remaining-sections outline formatter
 * for `builtin:notes`.
 *
 * Mirrors the YAML frontmatter and CommonMark fenced code block (` ``` ` / `~~~`)
 * state machine of `client/toc.ts` (`client/` keeps a contained copy because
 * `@helmx/plugin-build` enforces `clientRoot` containment).
 *
 * Line numbers returned by `extractRawMarkdownHeadings` are strictly 1-based line
 * numbers in the raw Markdown file (including YAML frontmatter lines), matching
 * `builtin:notes.read` (`offset`/`limit`), `builtin:notes.grep`, and `#L<start>-L<end>`.
 */

export type MarkdownHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6

export interface RawMarkdownHeading {
  level: MarkdownHeadingLevel
  text: string
  /** 1-based line number in the raw Markdown string (including YAML frontmatter). */
  line: number
}

export interface ExtractHeadingsOptions {
  minLevel?: MarkdownHeadingLevel
  maxLevel?: MarkdownHeadingLevel
}

export interface TruncatedLinesResult {
  content: string
  endLine: number
  partialFirstLine: boolean
  nextOffset: number
  fittedAll: boolean
}

export interface RemainingOutlineOptions {
  maxItems?: number
  maxBytes?: number
}

const DEFAULT_OUTLINE_MAX_ITEMS = 12
const DEFAULT_OUTLINE_MAX_BYTES = 512

/** Compute exact UTF-8 byte length of `text` without depending on Node `Buffer`. */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    i += cp > 0xffff ? 2 : 1
  }
  return bytes
}

/** Truncate `text` to at most `maxBytes` UTF-8 bytes without splitting any Unicode code point or surrogate pair. */
export function truncateUtf8CodepointSafe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  let bytes = 0
  let cutIndex = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    const charLen = cp > 0xffff ? 2 : 1
    const utf8Len = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + utf8Len > maxBytes) break
    bytes += utf8Len
    i += charLen
    cutIndex = i
  }
  return text.slice(0, cutIndex)
}

/**
 * Strip simple inline Markdown formatting so heading labels read cleanly in outlines
 * while preserving literal code/text tokens.
 */
export function cleanHeadingDisplayText(raw: string): string {
  let text = raw.trim()
  // Images ![alt](url) -> alt, links [label](url) -> label
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // Inline code spans ``code`` / `code` -> code
  text = text.replace(/``(.+?)``|`([^`]+)`/g, (_m, dbl: string | undefined, sgl: string | undefined) => dbl ?? sgl ?? '')
  // Bold + italic, bold, and strikethrough
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
  text = text.replace(/(^|[^\p{L}\p{N}])___([^_]+)___(?=$|[^\p{L}\p{N}])/gu, '$1$2')
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/(^|[^\p{L}\p{N}])__([^_]+)__(?=$|[^\p{L}\p{N}])/gu, '$1$2')
  text = text.replace(/~~([^~]+)~~/g, '$1')
  // Italic emphasis (word-boundary guarded for underscores so snake_case stays intact)
  text = text.replace(/\*([^*]+)\*/g, '$1')
  text = text.replace(/(^|[^\p{L}\p{N}])_([^_]+)_(?=$|[^\p{L}\p{N}])/gu, '$1$2')
  // Unescape simple backslash-escaped punctuation
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Compute the 0-based line index immediately after YAML frontmatter (if present
 * at line 0, tolerating an optional leading UTF-8 BOM). Returns `0` when there
 * is no valid closing frontmatter fence.
 */
export function findFrontmatterEndLineIndex(lines: readonly string[]): number {
  if (lines.length < 2) return 0
  const firstLine = (lines[0] ?? '').replace(/^\uFEFF/, '')
  if (!/^---[ \t]*$/.test(firstLine)) return 0
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
      return i + 1
    }
  }
  return 0
}

/**
 * Extract ATX headings from raw Markdown while ignoring YAML frontmatter and
 * fenced code blocks (` ``` ` / `~~~`). Line numbers are strictly 1-based
 * against the raw input (including frontmatter).
 */
export function extractRawMarkdownHeadings(
  markdown: string,
  options: ExtractHeadingsOptions = {},
): RawMarkdownHeading[] {
  if (markdown === '') return []
  const minLevel = options.minLevel ?? 1
  const maxLevel = options.maxLevel ?? 3
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const startIdx = findFrontmatterEndLineIndex(lines)

  const headings: RawMarkdownHeading[] = []
  let activeFenceChar: '`' | '~' | null = null
  let activeFenceLen = 0

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i] ?? ''

    if (activeFenceChar !== null) {
      const closeMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/)
      if (
        closeMatch !== null &&
        closeMatch[1] !== undefined &&
        closeMatch[1][0] === activeFenceChar &&
        closeMatch[1].length >= activeFenceLen
      ) {
        activeFenceChar = null
        activeFenceLen = 0
      }
      continue
    }

    const openMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/)
    if (openMatch !== null && openMatch[1] !== undefined) {
      const fence = openMatch[1]
      const fenceChar = fence[0] as '`' | '~'
      // Per CommonMark, backtick fence info strings cannot contain backticks.
      const rest = line.slice(openMatch[0].length)
      if (fenceChar === '~' || !rest.includes('`')) {
        activeFenceChar = fenceChar
        activeFenceLen = fence.length
        continue
      }
    }

    const headingMatch = line.match(/^[ \t]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/)
    if (headingMatch === null || headingMatch[1] === undefined || headingMatch[2] === undefined) {
      continue
    }

    const level = headingMatch[1].length as MarkdownHeadingLevel
    if (level < minLevel || level > maxLevel) continue

    const text = cleanHeadingDisplayText(headingMatch[2])
    if (text === '') continue

    headings.push({
      level,
      text,
      line: i + 1,
    })
  }

  return headings
}

/**
 * Fit as many complete lines as possible within `<= maxBytes` UTF-8 bytes starting at
 * 1-based `startLine`. If the very first line alone exceeds `maxBytes`, safely truncates
 * that line on a UTF-8 codepoint boundary and sets `nextOffset = startLine` so resuming
 * never loses the remainder of the line.
 */
export function truncateLinesToUtf8Budget(
  lines: readonly string[],
  maxBytes: number,
  startLine: number,
): TruncatedLinesResult {
  if (lines.length === 0 || maxBytes <= 0) {
    return {
      content: '',
      endLine: startLine - 1,
      partialFirstLine: false,
      nextOffset: startLine,
      fittedAll: lines.length === 0,
    }
  }

  const firstLine = lines[0]!
  const firstBytes = utf8ByteLength(firstLine)
  if (firstBytes > maxBytes) {
    return {
      content: truncateUtf8CodepointSafe(firstLine, maxBytes),
      endLine: startLine,
      partialFirstLine: true,
      nextOffset: startLine,
      fittedAll: false,
    }
  }

  let usedBytes = firstBytes
  let count = 1
  for (let i = 1; i < lines.length; i += 1) {
    const lineBytes = utf8ByteLength(lines[i]!)
    if (usedBytes + 1 + lineBytes > maxBytes) {
      break
    }
    usedBytes += 1 + lineBytes
    count = i + 1
  }

  const endLine = startLine + count - 1
  return {
    content: lines.slice(0, count).join('\n'),
    endLine,
    partialFirstLine: false,
    nextOffset: endLine + 1,
    fittedAll: count === lines.length,
  }
}

/**
 * Format a compact, strictly bounded single-line outline of remaining headings
 * (`line > afterLine`), capped at `maxItems` (default 12) and `maxBytes` (default 512 UTF-8 bytes).
 * Returns `''` when no remaining headings exist.
 */
export function formatRemainingSectionsOutline(
  headings: readonly RawMarkdownHeading[],
  afterLine: number,
  options: RemainingOutlineOptions = {},
): string {
  const maxItems = Math.max(1, options.maxItems ?? DEFAULT_OUTLINE_MAX_ITEMS)
  const maxBytes = Math.max(64, options.maxBytes ?? DEFAULT_OUTLINE_MAX_BYTES)
  const remaining = headings.filter((h) => h.line > afterLine)
  if (remaining.length === 0) return ''

  const prefix = 'Remaining sections: '
  const separator = ' | '
  const prefixBytes = utf8ByteLength(prefix)
  const sepBytes = utf8ByteLength(separator)

  const included: string[] = []
  let currentBytes = prefixBytes

  const limit = Math.min(remaining.length, maxItems)
  for (let i = 0; i < limit; i += 1) {
    const h = remaining[i]!
    const safeTitle = h.text.replace(/--/g, '- -').replace(/[\r\n]+/g, ' ').trim()
    const token = `L${h.line} ${'#'.repeat(h.level)} ${safeTitle}`
    const tokenBytes = utf8ByteLength(token)
    const omittedAfter = remaining.length - (i + 1)
    const suffixIfStopHere = omittedAfter > 0 ? ` (+${omittedAfter} more)` : ''
    const suffixBytes = utf8ByteLength(suffixIfStopHere)
    const extraSep = included.length > 0 ? sepBytes : 0

    if (currentBytes + extraSep + tokenBytes + suffixBytes <= maxBytes) {
      included.push(token)
      currentBytes += extraSep + tokenBytes
      continue
    }

    if (included.length === 0) {
      const marker = `L${h.line} ${'#'.repeat(h.level)} `
      const ellipsis = '…'
      const availableForTitle =
        maxBytes - prefixBytes - utf8ByteLength(marker) - utf8ByteLength(ellipsis) - suffixBytes
      if (availableForTitle > 0) {
        const clipped = truncateUtf8CodepointSafe(safeTitle, availableForTitle).trimEnd()
        included.push(`${marker}${clipped}${ellipsis}`)
      }
    }
    break
  }

  const omitted = remaining.length - included.length
  if (included.length === 0) {
    return `${prefix}(+${remaining.length} more)`
  }
  const body = `${prefix}${included.join(separator)}`
  return omitted > 0 ? `${body} (+${omitted} more)` : body
}
