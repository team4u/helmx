import { advanceLiteralFence, GFM_TABLE_DELIM_RE, isGfmTableRow, splitNoteLines, type MarkdownFence } from './text-primitives.js'

/** Coordinates are deliberately absent. The receiver resolves the quote against its own saved Markdown. */
export type NoteCommentAnchor = { quote: string; prefix: string; suffix: string; repeated: boolean }
const CONTEXT = 48

export function isCommentAnchor(value: unknown): value is NoteCommentAnchor {
  if (!value || typeof value !== 'object') return false
  const { quote, prefix, suffix, repeated } = value as Partial<NoteCommentAnchor>
  return typeof quote === 'string' && !!quote && quote === quote.replace(/\s+/g, ' ').trim()
    && typeof prefix === 'string' && prefix.length <= CONTEXT && typeof suffix === 'string' && suffix.length <= CONTEXT
    && typeof repeated === 'boolean' && (!repeated || !!(prefix || suffix))
}

/** Both source and DOM indices separate nonempty blocks with one space. */
export function createCommentAnchor(text: string, start: number, end: number): NoteCommentAnchor | null {
  const quote = text.slice(start, end)
  if (!quote || start < 0 || end > text.length) return null
  const anchor = {
    quote,
    prefix: text.slice(Math.max(0, start - CONTEXT), start).replace(/^[\uDC00-\uDFFF]/, ''),
    suffix: text.slice(end, end + CONTEXT).replace(/[\uD800-\uDBFF]$/, ''),
    repeated: text.indexOf(quote) !== start || text.indexOf(quote, start + 1) !== -1,
  }
  return commentOffset(text, anchor) === start ? anchor : null
}

/** Repeated phrases must retain their context even if only one copy survives. Never choose by proximity. */
export function commentOffset(text: string, anchor: NoteCommentAnchor): number | null {
  if (!isCommentAnchor(anchor)) return null
  const { prefix, quote, suffix, repeated } = anchor
  const needle = repeated ? prefix + quote + suffix : quote
  const index = text.indexOf(needle)
  if (index < 0 || text.indexOf(needle, index + 1) >= 0) return null
  return index + (repeated ? prefix.length : 0)
}

function stripMarks(text: string) {
  return text.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/(^|[^\p{L}\p{N}])_([^_]+)_(?=$|[^\p{L}\p{N}])/gu, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
    .replace(/<br\s*\/?\s*>/gi, ' ')
}

export function stripSimpleInlineMarkdown(line: string): string {
  return line.replace(/^[ \t]*(?:>[ \t]*)+/, '')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/, '')
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, '')
    .split(/`([^`]+)`/g).map((part, i) => i % 2 ? part : stripMarks(part)).join('')
    .replace(/\s+/g, ' ').trim()
}

function bodyStart(lines: string[]) {
  if (lines[0]?.trim() !== '---') return 0
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    if (/^(---|\.\.\.)$/.test(line.trim())) return i + 1
    if (line && !/^(?:\s|#|[A-Za-z_][\w.-]*\s*:)/.test(line)) return 0
  }
  return 0
}

/** Build once per revision when checking a batch. Keep physical source lines through hidden Markdown syntax. */
export function indexCommentSource(content: string) {
  const lines = splitNoteLines(content.replace(/^\uFEFF/, ''))
  const spans: { line: number; end: number }[] = []
  let text = ''
  let fence: MarkdownFence | null = null
  let table = false
  for (let i = bodyStart(lines); i < lines.length; i++) {
    let line = lines[i]!
    const previous: MarkdownFence | null = fence
    fence = advanceLiteralFence(line, fence)
    if (previous !== fence) { table = false; continue }
    if (!fence) {
      table = isGfmTableRow(line) && (table || GFM_TABLE_DELIM_RE.test(lines[i + 1] ?? ''))
      if (table && GFM_TABLE_DELIM_RE.test(line)) continue
      if (table) line = line.replace(/(?<!\\)\|/g, ' ')
      if (/^\s*(?:---+|\*\*\*+|___+|===+)\s*$/.test(line)) continue
    }
    const part = fence ? line.replace(/\s+/g, ' ').trim() : stripSimpleInlineMarkdown(line)
    if (!part) continue
    text += (text ? ' ' : '') + part
    spans.push({ line: i + 1, end: text.length })
  }
  return (anchor: NoteCommentAnchor) => {
    const start = commentOffset(text, anchor)
    if (start === null) return null
    const first = spans.findIndex(span => span.end > start)
    const startLine = spans[first]!.line
    const endLine = spans.find(span => span.end >= start + anchor.quote.length)!.line
    const from = first ? spans[first - 1]!.end + 1 : 0
    // Same-line duplicates need a distinct address even when the quoted text and line number agree.
    const occurrence = anchor.repeated && startLine === endLine ? start - from + 1 : undefined
    return { startLine, endLine, quote: anchor.quote, ...(occurrence && { column: occurrence }) }
  }
}

export function locateCommentAnchor(content: string, anchor: NoteCommentAnchor) {
  return indexCommentSource(content)(anchor)
}
