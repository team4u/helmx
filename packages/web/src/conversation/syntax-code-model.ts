/** Pure line-splitting & language-alias helpers for SyntaxCode. */
export interface CodeLineRange { start: number; end?: number }
export type DiffLineKind = 'add' | 'del' | 'meta'

const HIGHLIGHT_ALIASES: Readonly<Record<string, string>> = {
  vue: 'xml', svelte: 'xml', astro: 'xml', docker: 'dockerfile', proto: 'protobuf',
  ps1: 'powershell', pwsh: 'powershell', json5: 'json', nginxconf: 'nginx', gql: 'graphql',
  make: 'makefile', mk: 'makefile', gradle: 'groovy', ex: 'elixir', exs: 'elixir',
}

export function resolveHighlightLanguage(raw: string): string {
  const n = raw.trim().toLowerCase().split(/\s+/)[0] ?? ''
  return n === '' ? '' : (HIGHLIGHT_ALIASES[n] ?? n)
}

export const isDiffLanguage = (language: string): boolean => {
  const n = resolveHighlightLanguage(language)
  return n === 'diff' || n === 'patch'
}

export const classifyDiffLine = (line: string): DiffLineKind | null =>
  line.startsWith('@@ ') ? 'meta' : line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : null

export const splitCodeLines = (code: string): string[] =>
  code === '' ? [''] : (code.endsWith('\n') ? code.slice(0, -1) : code).split('\n')

const SPAN_TAG_RE = /<(\/?)span\b[^>]*>/gi

export function splitHighlightedHtmlLines(html: string, dropTrailingEmpty: boolean): string[] {
  const rawLines = html.split('\n')
  if (dropTrailingEmpty && rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop()
  const openTags: string[] = []
  return rawLines.map((segment) => {
    const prefix = openTags.join('')
    SPAN_TAG_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = SPAN_TAG_RE.exec(segment)) !== null) {
      if (match[1] === '/') openTags.pop()
      else openTags.push(match[0])
    }
    return `${prefix}${segment}${openTags.length > 0 ? '</span>'.repeat(openTags.length) : ''}`
  })
}
