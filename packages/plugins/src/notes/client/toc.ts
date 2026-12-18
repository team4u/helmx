import { extractMarkdownFrontmatter } from '@helmx/ui'
import { readMarkdownDocumentHeadings, slugifyMarkdownHeading, type MarkdownDocumentHeading } from '@helmx/plugin-client'

export type MarkdownHeadingItem = MarkdownDocumentHeading
export const slugifyHeadingText = slugifyMarkdownHeading

export function extractMarkdownHeadings(markdown: string): MarkdownHeadingItem[] {
  if (markdown === '') return []
  const frontmatter = extractMarkdownFrontmatter(markdown)
  return readMarkdownDocumentHeadings(frontmatter?.body ?? markdown, frontmatter?.bodyLineOffset ?? 0)
}
