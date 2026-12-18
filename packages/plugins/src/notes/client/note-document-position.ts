import { parseNoteLineAnchor } from './models.ts'
import { extractMarkdownHeadings, slugifyHeadingText } from './toc.ts'

export const SOURCE_BLOCK_SELECTOR = '[data-md-start-line][data-md-end-line]'
export const DOCUMENT_HEADING_SELECTOR = 'h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]'

export function findNoteDocumentTarget(root: HTMLElement, anchor: string): HTMLElement | undefined {
  const headings = Array.from(root.querySelectorAll<HTMLElement>(DOCUMENT_HEADING_SELECTOR))
  const heading = headings.find((element) => element.id === anchor)
  if (heading) return heading
  const lines = parseNoteLineAnchor(anchor)
  if (!lines) return headings.find((element) => element.id === slugifyHeadingText(anchor))
  const blocks = [...root.querySelectorAll<HTMLElement>(SOURCE_BLOCK_SELECTOR)]
  const spanning = blocks.filter((element) => Number(element.dataset['mdStartLine']) <= lines.line && Number(element.dataset['mdEndLine']) >= lines.line)
  return spanning.reduce<HTMLElement | undefined>((nearest, element) => !nearest || nearest.contains(element) ? element : nearest, undefined)
    ?? blocks.find((element) => Number(element.dataset['mdStartLine']) > lines.line && Number(element.dataset['mdStartLine']) <= lines.endLine)
}

export function notePreviewText(markdown: string, anchor: string | undefined): string | null {
  const lines = markdown.split(/\r?\n/)
  if (!anchor) return lines.slice(0, 18).join('\n').slice(0, 1800)
  const range = parseNoteLineAnchor(anchor)
  if (range) {
    if (range.endLine > lines.length) return null
    return lines.slice(range.line - 1, Math.min(range.endLine, range.line + 17)).join('\n').slice(0, 1800)
  }
  const headings = extractMarkdownHeadings(markdown)
  const heading = headings.find((item) => item.id === anchor || item.id === slugifyHeadingText(anchor))
  if (!heading) return null
  const next = headings.find((item) => item.line > heading.line && item.level <= heading.level)
  return lines.slice(heading.line - 1, Math.min(next ? next.line - 1 : lines.length, heading.line + 17)).join('\n').slice(0, 1800)
}

