/** Markdown source positions and heading IDs shared by document readers and tools. */
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'

export type MarkdownAstNode = {
  type?: string; depth?: number; value?: string; url?: string; alt?: string
  children?: MarkdownAstNode[]; position?: { start?: { line?: number } }; data?: { hProperties?: Record<string, unknown> }
}

export function extractMdastHeadingText(node: MarkdownAstNode): string {
  const parts: string[] = []
  const collect = (cur: MarkdownAstNode): void => {
    if (typeof cur.value === 'string' && (cur.type === 'text' || cur.type === 'inlineCode')) { parts.push(cur.value); return }
    if (cur.type === 'image' && typeof cur.alt === 'string') { parts.push(cur.alt); return }
    if (cur.type === 'break') { parts.push(' '); return }
    for (const child of cur.children ?? []) collect(child)
  }
  collect(node)
  return parts.join('').replace(/\s+/g, ' ').trim()
}

export const slugifyMarkdownHeading = (text: string): string =>
  text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]+/gu, '').replace(/\s/g, '-')

export function allocateHeadingSlug(base: string, occurrences: Map<string, number>): string {
  let candidate = base
  if (occurrences.has(base)) {
    let suffix = occurrences.get(base)!
    candidate = `${base}-${suffix}`
    while (occurrences.has(candidate)) candidate = `${base}-${++suffix}`
    occurrences.set(base, suffix + 1)
  } else {
    occurrences.set(base, 1)
  }
  if (!occurrences.has(candidate)) occurrences.set(candidate, 1)
  return candidate
}

const processor = unified().use(remarkParse).use(remarkGfm)

export function parseMarkdownAst(source: string): MarkdownAstNode {
  return processor.runSync(processor.parse(source)) as unknown as MarkdownAstNode
}

export interface MarkdownDocumentHeading {
  id: string
  level: number
  text: string
  line: number
}

export function readMarkdownDocumentHeadings(source: string, lineOffset = 0): MarkdownDocumentHeading[] {
  const headings: MarkdownDocumentHeading[] = []
  const occurrences = new Map<string, number>()
  const visit = (node: MarkdownAstNode): void => {
    if (node.type === 'heading' && node.depth !== undefined) {
      const text = extractMdastHeadingText(node)
      const slug = slugifyMarkdownHeading(text)
      if (slug) headings.push({ id: allocateHeadingSlug(slug, occurrences), level: node.depth, text, line: lineOffset + (node.position?.start?.line ?? 1) })
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(parseMarkdownAst(source))
  return headings
}
