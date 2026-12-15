/**
 * Pure Markdown heading extractor for `NoteOutlinePopover` (H2–H4).
 */
import { extractMarkdownFrontmatter } from '@helmx/ui'

export interface MarkdownHeadingItem { id: string; level: 2 | 3 | 4; text: string; line: number }

const cleanHeadingText = (raw: string): string =>
  raw
    .trim()
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/``(.+?)``|`([^`]+)`/g, (_m, d?: string, s?: string) => d ?? s ?? '')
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

export const slugifyHeadingText = (text: string): string =>
  text.normalize('NFKC').toLowerCase().trim().replace(/[^\p{L}\p{N}\s-]+/gu, ' ').replace(/[\s_-]+/g, '-').replace(/^-+|-+$/g, '') || 'section'

export function extractMarkdownHeadings(markdown: string): MarkdownHeadingItem[] {
  if (!markdown) return []
  const lines = (markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown).split(/\r?\n/)
  const fm = extractMarkdownFrontmatter(markdown)
  const headings: MarkdownHeadingItem[] = []
  const usedIds = new Set<string>()
  const baseCounts = new Map<string, number>()
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0

  for (let i = fm ? fm.closeFenceLine + 1 : 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (fenceChar !== null) {
      const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) { fenceChar = null; fenceLen = 0 }
      continue
    }
    const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)
    if (open && (open[1]![0] === '~' || !line.slice(open[0].length).includes('`'))) {
      fenceChar = open[1]![0] as '`' | '~'; fenceLen = open[1]!.length; continue
    }
    const hm = /^[ \t]{0,3}(#{2,4})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line)
    if (!hm) continue
    const text = cleanHeadingText(hm[2]!)
    if (!text) continue
    const base = slugifyHeadingText(text)
    let n = baseCounts.get(base) ?? 0
    let id: string
    do { n += 1; id = n === 1 ? base : `${base}-${n}` } while (usedIds.has(id))
    baseCounts.set(base, n)
    usedIds.add(id)
    headings.push({ id, level: hm[1]!.length as 2 | 3 | 4, text, line: i + 1 })
  }
  return headings
}
