/**
 * Reading-selection line-range locator and Markdown quote formatter for `builtin:notes`.
 */
import { extractMarkdownFrontmatter } from '@helmx/ui'

export type SelectionLineRangeResult =
  | { kind: 'exact'; startLine: number; endLine: number }
  | { kind: 'excerpt'; excerpt: string }

export function stripSimpleInlineMarkdown(line: string): string {
  return line
    .replace(/^[ \t]*(?:>[ \t]*)+/, '')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/, '')
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/(^|[^\p{L}\p{N}])_([^_]+)_(?=$|[^\p{L}\p{N}])/gu, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

interface LineSpan { lineNumber: number; start: number; end: number }

function findLineForOffset(spans: readonly LineSpan[], offset: number): number | null {
  let lo = 0
  let hi = spans.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const span = spans[mid]!
    if (offset < span.start) hi = mid - 1
    else if (offset >= span.end) lo = mid + 1
    else return span.lineNumber
  }
  return null
}

export function locateSelectionLineRange(rawContent: string, selectedText: string): SelectionLineRangeResult {
  const excerpt = selectedText.trim()
  if (!rawContent || !excerpt) return { kind: 'excerpt', excerpt }
  const normalizedQuery = selectedText.split(/\r?\n/).map(stripSimpleInlineMarkdown).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
  if (!normalizedQuery) return { kind: 'excerpt', excerpt }

  const lines = (rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent).split(/\r?\n/)
  const fm = extractMarkdownFrontmatter(rawContent)
  const spans: LineSpan[] = []
  const parts: string[] = []
  let cursor = 0
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0

  const appendLine = (lineNumber: number, text: string): void => {
    if (!text) return
    if (parts.length > 0) { parts.push(' '); cursor += 1 }
    const start = cursor
    parts.push(text)
    cursor += text.length
    spans.push({ lineNumber, start, end: cursor })
  }

  for (let i = fm ? fm.closeFenceLine + 1 : 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? ''
    if (fenceChar !== null) {
      const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine)
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) { fenceChar = null; fenceLen = 0; continue }
      appendLine(i + 1, rawLine.replace(/\s+/g, ' ').trim())
      continue
    }
    const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(rawLine)
    if (open && (open[1]![0] === '~' || !rawLine.slice(open[0].length).includes('`'))) {
      fenceChar = open[1]![0] as '`' | '~'; fenceLen = open[1]!.length; continue
    }
    appendLine(i + 1, stripSimpleInlineMarkdown(rawLine))
  }
  if (spans.length === 0) return { kind: 'excerpt', excerpt }

  const haystack = parts.join('')
  let found: { startLine: number; endLine: number } | null = null
  let from = 0
  while (from <= haystack.length - normalizedQuery.length) {
    const idx = haystack.indexOf(normalizedQuery, from)
    if (idx === -1) break
    const startLine = findLineForOffset(spans, idx)
    const endLine = findLineForOffset(spans, idx + normalizedQuery.length - 1)
    if (startLine !== null && endLine !== null) {
      if (found !== null) return { kind: 'excerpt', excerpt }
      found = { startLine, endLine }
    }
    from = idx + 1
  }
  return found ? { kind: 'exact', ...found } : { kind: 'excerpt', excerpt }
}

export function formatSelectionQuote(selectedText: string, sourceLabel?: string): string {
  const trimmed = selectedText.trim()
  if (!trimmed) return ''
  const quoted = trimmed.split(/\r?\n/).map((l) => (l.trim() ? `> ${l}` : '>')).join('\n')
  return sourceLabel?.trim() ? `${quoted}\n\n— ${sourceLabel.trim()}` : quoted
}
