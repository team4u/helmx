/**
 * Pure Markdown ATX heading extractor, UTF-8 line-aligned truncation helper,
 * and bounded remaining-sections outline formatter for `builtin:notes`.
 */
import { normalizeNoteSourceText } from './note-markdown.js'

export type MarkdownHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6
export interface RawMarkdownHeading { level: MarkdownHeadingLevel; text: string; line: number }
export interface MarkdownSection { level: MarkdownHeadingLevel; text: string; line: number; endLine: number }
export interface ExtractHeadingsOptions { minLevel?: MarkdownHeadingLevel; maxLevel?: MarkdownHeadingLevel }
export interface TruncatedLinesResult {
  content: string
  endLine: number
  partialFirstLine: boolean
  nextOffset: number
  fittedAll: boolean
}
export interface RemainingOutlineOptions { maxItems?: number; maxBytes?: number }

const DEFAULT_OUTLINE_MAX_ITEMS = 12
const DEFAULT_OUTLINE_MAX_BYTES = 512

export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    i += cp > 0xffff ? 2 : 1
  }
  return bytes
}

export function truncateUtf8CodepointSafe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return ''
  let bytes = 0
  let cutIndex = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    const utf8Len = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + utf8Len > maxBytes) break
    bytes += utf8Len
    i += cp > 0xffff ? 2 : 1
    cutIndex = i
  }
  return text.slice(0, cutIndex)
}

export function cleanHeadingDisplayText(raw: string): string {
  return raw
    .trim()
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/``(.+?)``|`([^`]+)`/g, (_m, dbl?: string, sgl?: string) => dbl ?? sgl ?? '')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/(^|[^\p{L}\p{N}])___([^_]+)___(?=$|[^\p{L}\p{N}])/gu, '$1$2')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[^\p{L}\p{N}])__([^_]+)__(?=$|[^\p{L}\p{N}])/gu, '$1$2')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/(^|[^\p{L}\p{N}])_([^_]+)_(?=$|[^\p{L}\p{N}])/gu, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

const FRONTMATTER_TOP_KEY_LINE_RE = /^[A-Za-z_][A-Za-z0-9_.-]*\s*:/

/** Number of leading YAML frontmatter lines (both fences included): a `#` comment inside it is not a heading. */
function leadingFrontmatterLineCount(lines: readonly string[]): number {
  if (lines[0]?.trim() !== '---') return 0
  const closeIdx = lines.findIndex((l, idx) => idx > 0 && (l.trim() === '---' || l.trim() === '...'))
  if (closeIdx <= 1) return 0
  return lines.slice(1, closeIdx).some((l) => FRONTMATTER_TOP_KEY_LINE_RE.test(l)) ? closeIdx + 1 : 0
}

export function extractRawMarkdownHeadings(markdown: string, options: ExtractHeadingsOptions = {}): RawMarkdownHeading[] {
  if (!markdown) return []
  const minLevel = options.minLevel ?? 1
  const maxLevel = options.maxLevel ?? 3
  const lines = normalizeNoteSourceText(markdown).split('\n')

  const headings: RawMarkdownHeading[] = []
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0

  for (let i = leadingFrontmatterLineCount(lines); i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (fenceChar !== null) {
      const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) { fenceChar = null; fenceLen = 0 }
      continue
    }
    const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)
    if (open && (open[1]![0] === '~' || !line.slice(open[0].length).includes('`'))) {
      fenceChar = open[1]![0] as '`' | '~'
      fenceLen = open[1]!.length
      continue
    }
    const hm = /^[ \t]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line)
    if (!hm) continue
    const level = hm[1]!.length as MarkdownHeadingLevel
    if (level < minLevel || level > maxLevel) continue
    const text = cleanHeadingDisplayText(hm[2]!)
    if (text) headings.push({ level, text, line: i + 1 })
  }
  return headings
}

/**
 * Section of every ATX heading (raw file lines): from the heading line up to the line before the next
 * same-or-higher level heading, trailing blank lines dropped; a heading followed directly by the next one
 * yields a single-line section.
 */
export function buildMarkdownSections(markdown: string): MarkdownSection[] {
  const headings = extractRawMarkdownHeadings(markdown, { minLevel: 1, maxLevel: 6 })
  if (headings.length === 0) return []
  const lines = normalizeNoteSourceText(markdown).split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const sections: MarkdownSection[] = []
  for (let i = 0; i < headings.length; i += 1) {
    const heading = headings[i]!
    let next = i + 1
    while (next < headings.length && headings[next]!.level > heading.level) next += 1
    let endLine = (next < headings.length ? headings[next]!.line : lines.length + 1) - 1
    while (endLine > heading.line && (lines[endLine - 1] ?? '').trim() === '') endLine -= 1
    sections.push({ level: heading.level, text: heading.text, line: heading.line, endLine })
  }
  return sections
}

export function truncateLinesToUtf8Budget(lines: readonly string[], maxBytes: number, startLine: number): TruncatedLinesResult {
  if (lines.length === 0 || maxBytes <= 0) {
    return { content: '', endLine: startLine - 1, partialFirstLine: false, nextOffset: startLine, fittedAll: lines.length === 0 }
  }
  const firstBytes = utf8ByteLength(lines[0]!)
  if (firstBytes > maxBytes) {
    return { content: truncateUtf8CodepointSafe(lines[0]!, maxBytes), endLine: startLine, partialFirstLine: true, nextOffset: startLine, fittedAll: false }
  }
  let usedBytes = firstBytes
  let count = 1
  for (let i = 1; i < lines.length; i += 1) {
    const lineBytes = utf8ByteLength(lines[i]!)
    if (usedBytes + 1 + lineBytes > maxBytes) break
    usedBytes += 1 + lineBytes
    count = i + 1
  }
  const endLine = startLine + count - 1
  return { content: lines.slice(0, count).join('\n'), endLine, partialFirstLine: false, nextOffset: endLine + 1, fittedAll: count === lines.length }
}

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

  for (let i = 0; i < Math.min(remaining.length, maxItems); i += 1) {
    const h = remaining[i]!
    const safeTitle = h.text.replace(/--/g, '- -').replace(/[\r\n]+/g, ' ').trim()
    const token = `L${h.line} ${'#'.repeat(h.level)} ${safeTitle}`
    const suffixBytes = utf8ByteLength(remaining.length - (i + 1) > 0 ? ` (+${remaining.length - (i + 1)} more)` : '')
    const extraSep = included.length > 0 ? sepBytes : 0
    if (currentBytes + extraSep + utf8ByteLength(token) + suffixBytes <= maxBytes) {
      included.push(token)
      currentBytes += extraSep + utf8ByteLength(token)
      continue
    }
    if (included.length === 0) {
      const marker = `L${h.line} ${'#'.repeat(h.level)} `
      const avail = maxBytes - prefixBytes - utf8ByteLength(marker) - utf8ByteLength('…') - suffixBytes
      if (avail > 0) included.push(`${marker}${truncateUtf8CodepointSafe(safeTitle, avail).trimEnd()}…`)
    }
    break
  }

  const omitted = remaining.length - included.length
  if (included.length === 0) return `${prefix}(+${remaining.length} more)`
  const body = `${prefix}${included.join(separator)}`
  return omitted > 0 ? `${body} (+${omitted} more)` : body
}
