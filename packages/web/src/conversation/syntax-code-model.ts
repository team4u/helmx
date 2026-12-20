/** Pure diff/line-splitting helpers for SyntaxCode; highlight aliases & HTML line splitting come from `@helmx/ui`. */
import { resolveHighlightLanguage, splitHighlightedHtmlLines } from '@helmx/ui'

export { resolveHighlightLanguage, splitHighlightedHtmlLines }
export interface CodeLineRange { start: number; end?: number }
export type DiffLineKind = 'add' | 'del' | 'meta'

export const isDiffLanguage = (language: string): boolean => {
  const n = resolveHighlightLanguage(language)
  return n === 'diff' || n === 'patch'
}

export const classifyDiffLine = (line: string): DiffLineKind | null =>
  line.startsWith('@@ ') ? 'meta' : line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : null

export const splitCodeLines = (code: string): string[] =>
  code === '' ? [''] : (code.endsWith('\n') ? code.slice(0, -1) : code).split('\n')
