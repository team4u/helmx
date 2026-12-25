/**
 * Line-aware standard Markdown note-link occurrences for the derived `note_links` index of `builtin:notes`.
 *
 * Classification is delegated to `extractStandardMarkdownNoteLinks` (same-vault relative `.md` links and
 * Helmx cross-vault deep links only); this module only adds, per occurrence, the raw Markdown source line
 * range, the actual reference excerpt around the link and the owning ATX heading. `stripCodeRegions` keeps the
 * line structure of the source, so masked offsets map 1:1 to raw file lines.
 */
import { INLINE_LINK_RE, countLineBreaks, stripCodeRegions, stripMarkdownDestinationTitle } from './text-primitives.js'
import { extractStandardMarkdownNoteLinks } from './markdown-links.js'
import { extractRawMarkdownHeadings } from './markdown-headings.js'
import { NOTES_BACKLINK_EXCERPT_MAX_CHARS, NOTES_MAX_LINK_OCCURRENCES_PER_NOTE } from './contracts.js'

export interface NoteLinkOccurrence {
  toVault: string
  toPath: string
  rawTarget: string
  /** 1-based raw file line where the link Markdown starts. */
  line: number
  /** Inclusive 1-based raw file line where the link Markdown ends (equal to `line` unless a label spans lines). */
  endLine: number
  /** Markdown source around the link (the whole line when short, otherwise a window centered on the link). */
  excerpt: string
  /** Text of the nearest ATX heading above or on the link line; absent for notes without headings. */
  heading?: string
}

const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff
const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff

/** Whole text when it fits; otherwise a window centered on the link, cut on code-point boundaries and marked with `…`. */
function excerptAround(text: string, linkOffset: number, linkLength: number, maxChars: number): string {
  if (text.length <= maxChars) return text.trim()
  const half = Math.floor((maxChars - linkLength) / 2)
  let start = Math.max(0, Math.min(linkOffset - Math.max(0, half), text.length - maxChars))
  let end = start + maxChars
  if (start > 0 && isLowSurrogate(text.charCodeAt(start))) start += 1
  if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`
}

export function extractNoteLinkOccurrences(source: string, fromVaultId: string, fromRelPath: string): NoteLinkOccurrence[] {
  if (!source || !fromRelPath) return []
  const masked = stripCodeRegions(source)
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const headings = extractRawMarkdownHeadings(source, { maxLevel: 6 })
  let nextHeading = 0
  let heading: string | undefined
  let cursor = 0
  let line = 1
  const out: NoteLinkOccurrence[] = []
  for (const match of masked.matchAll(INLINE_LINK_RE)) {
    if (out.length >= NOTES_MAX_LINK_OCCURRENCES_PER_NOTE) break
    if (match[1] === '!') continue
    const rawTarget = stripMarkdownDestinationTitle(match[2] ?? '')
    if (!rawTarget) continue
    const link = extractStandardMarkdownNoteLinks(match[0], fromVaultId, fromRelPath)[0]
    if (!link) continue
    const start = match.index
    // Matches are ordered. Consume each line break and heading at most once.
    line += countLineBreaks(masked, cursor, start)
    cursor = start
    const endLine = line + countLineBreaks(masked, start, start + match[0].length)
    const lineText = lines.slice(line - 1, endLine).join('\n')
    const firstLine = lines[line - 1] ?? ''
    const linkColumn = firstLine.indexOf(rawTarget) >= 0 ? firstLine.indexOf(rawTarget) : Math.max(0, firstLine.indexOf('['))
    while (nextHeading < headings.length && headings[nextHeading]!.line <= line) heading = headings[nextHeading++]!.text
    out.push({
      toVault: link.toVault, toPath: link.toPath, rawTarget, line, endLine,
      excerpt: excerptAround(lineText, linkColumn, rawTarget.length, NOTES_BACKLINK_EXCERPT_MAX_CHARS),
      ...(heading !== undefined ? { heading } : {}),
    })
  }
  return out
}
