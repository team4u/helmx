import { parseNoteLineAnchor, type NoteReadResult } from './models.ts'
import { slugifyHeadingText } from './toc.ts'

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

export function resolveNoteDocumentTarget(
  root: HTMLElement, note: Pick<NoteReadResult, 'sha256' | 'totalLines'>, anchor: string, revision?: string,
): HTMLElement | undefined {
  if (revision && note.sha256 !== revision) return undefined
  const range = parseNoteLineAnchor(anchor)
  if (range && range.endLine > note.totalLines) return undefined
  return findNoteDocumentTarget(root, anchor)
}
