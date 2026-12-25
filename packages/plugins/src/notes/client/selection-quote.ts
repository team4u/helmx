/**
 * Reading-selection line-range locator and Markdown quote formatter for `builtin:notes`.
 */
import { advanceLiteralFence, type MarkdownFence } from '../text-primitives.js'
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

export function locateSelectionLineRange(rawContent: string, selectedText: string): SelectionLineRangeResult {
  const excerpt = selectedText.trim()
  if (!rawContent || !excerpt) return { kind: 'excerpt', excerpt }
  const normalizedQuery = selectedText.split(/\r?\n/).map(stripSimpleInlineMarkdown).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
  if (!normalizedQuery) return { kind: 'excerpt', excerpt }

  const lines = (rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent).split(/\r?\n/)
  const fm = extractMarkdownFrontmatter(rawContent)
  const spans: { line: number; end: number }[] = []
  const parts: string[] = []
  let cursor = 0
  let fence: MarkdownFence | null = null
  for (let i = fm ? fm.closeFenceLine + 1 : 0; i < lines.length; i++) {
    const line = lines[i]!
    const previous: MarkdownFence | null = fence
    fence = advanceLiteralFence(line, fence)
    if (previous !== fence) continue
    const text = fence ? line.replace(/\s+/g, ' ').trim() : stripSimpleInlineMarkdown(line)
    if (!text) continue
    parts.push(text)
    cursor += text.length
    spans.push({ line: i + 1, end: cursor })
    cursor++ // Space between nonempty lines.
  }

  const haystack = parts.join(' ')
  const start = haystack.indexOf(normalizedQuery)
  if (start < 0 || haystack.indexOf(normalizedQuery, start + 1) >= 0) return { kind: 'excerpt', excerpt }
  // A trimmed query cannot start or end on a separator.
  const startLine = spans.find(span => span.end > start)!.line
  const endLine = spans.find(span => span.end >= start + normalizedQuery.length)!.line
  return { kind: 'exact', startLine, endLine }
}

export function formatSelectionQuote(selectedText: string, sourceLabel?: string): string {
  const trimmed = selectedText.trim()
  if (!trimmed) return ''
  const quoted = trimmed.split(/\r?\n/).map((l) => (l.trim() ? `> ${l}` : '>')).join('\n')
  return sourceLabel?.trim() ? `${quoted}\n\n— ${sourceLabel.trim()}` : quoted
}
