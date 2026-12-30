import { parseMarkdownAst, type MarkdownAstNode } from '@helmx/plugin-client'
import { extractMarkdownFrontmatter } from '@helmx/ui'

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
  if (repeated) return index + prefix.length
  // Unique words can migrate to a different paragraph after a deletion. Require
  // the immediate word boundaries, while allowing surrounding blocks to move.
  const left = prefix.match(/[\p{L}\p{N}]{1,8}$/u)?.[0]
  const right = suffix.match(/^[\p{L}\p{N}]{1,8}/u)?.[0]
  if (left && !text.slice(0, index).endsWith(left)) return null
  if (right && !text.startsWith(right, index + quote.length)) return null
  return index
}

/** Ignore definitions and link destinations. The same GFM parser as the reader
 * decodes entities, escaped punctuation and nested inline formatting. */
export function indexCommentSource(content: string) {
  const frontmatter = extractMarkdownFrontmatter(content)
  const source = frontmatter?.body ?? content.replace(/^\uFEFF/, '')
  const raw = source.split(/\r?\n/)
  const spans: { line: number; end: number }[] = []
  let text = '', space = false
  function visit(node: MarkdownAstNode) {
    if (node.type === 'break' || (node.type === 'html' && /^<br\s*\/?\s*>$/i.test(node.value ?? ''))) space = true
    if (node.type === 'definition' || node.type === 'footnoteDefinition') return
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code') {
      let line = node.position?.start?.line ?? 1
      if (node.type === 'code' && /^\s*(?:>\s*)*(?:`{3,}|~{3,})/.test(raw[line - 1] ?? '')) line++
      for (const value of (node.value ?? '').split(/\r?\n/)) {
        const physical = line++ + (frontmatter?.bodyLineOffset ?? 0)
        const part = value.replace(/\s+/g, ' ').trim()
        if (!part) { space = true; continue }
        const last = spans.at(-1)
        if (text && (space || /^\s/.test(value) || last?.line !== physical)) text += ' '
        text += part
        if (last?.line === physical) last.end = text.length
        else spans.push({ line: physical, end: text.length })
        space = /\s$/.test(value)
      }
    }
    for (const child of node.children ?? []) visit(child)
    if (node.type === 'tableCell') space = true
  }
  visit(parseMarkdownAst(source))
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
