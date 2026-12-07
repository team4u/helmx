/**
 * Pure line-splitting helpers for SyntaxCode line-annotated file preview mode
 * (separate from .tsx to obey Fast Refresh).
 */

export interface CodeLineRange {
  start: number
  end?: number
}

export type DiffLineKind = 'add' | 'del' | 'meta'

/** Alias map for high-frequency fence labels that map cleanly onto registered highlight.js grammars. */
const HIGHLIGHT_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  vue: 'xml',
  svelte: 'xml',
  astro: 'xml',
  docker: 'dockerfile',
  proto: 'protobuf',
  ps1: 'powershell',
  pwsh: 'powershell',
  json5: 'json',
  nginxconf: 'nginx',
  gql: 'graphql',
  make: 'makefile',
  mk: 'makefile',
  gradle: 'groovy',
  ex: 'elixir',
  exs: 'elixir',
}

/** Normalize a fenced code language tag (case/whitespace/aliases) without fabricating unsupported languages. */
export function resolveHighlightLanguage(raw: string): string {
  const normalized = raw.trim().toLowerCase().split(/\s+/)[0] ?? ''
  if (normalized === '') return ''
  return HIGHLIGHT_LANGUAGE_ALIASES[normalized] ?? normalized
}

/** Whether a code block language represents unified diff/patch output. */
export function isDiffLanguage(language: string): boolean {
  const normalized = resolveHighlightLanguage(language)
  return normalized === 'diff' || normalized === 'patch'
}

/** Classify a raw unified-diff line for full-row semantic tinting (preserves +++/--- file headers as neutral). */
export function classifyDiffLine(line: string): DiffLineKind | null {
  if (line.startsWith('@@ ')) return 'meta'
  if (line.startsWith('+') && !line.startsWith('+++')) return 'add'
  if (line.startsWith('-') && !line.startsWith('---')) return 'del'
  return null
}

const SPAN_TAG_RE = /<(\/?)span\b[^>]*>/gi

/** Split source code into display lines (dropping one trailing newline if present). */
export function splitCodeLines(code: string): string[] {
  if (code === '') return ['']
  const trimmed = code.endsWith('\n') ? code.slice(0, -1) : code
  return trimmed.split('\n')
}

/**
 * Split highlight.js HTML into per-line balanced HTML fragments so multi-line
 * spans (comments, template strings) remain valid inside individual line rows.
 */
export function splitHighlightedHtmlLines(html: string, dropTrailingEmpty: boolean): string[] {
  const rawLines = html.split('\n')
  if (dropTrailingEmpty && rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }
  const openTags: string[] = []
  return rawLines.map((segment) => {
    const prefix = openTags.join('')
    SPAN_TAG_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = SPAN_TAG_RE.exec(segment)) !== null) {
      if (match[1] === '/') {
        openTags.pop()
      } else {
        openTags.push(match[0])
      }
    }
    const suffix = openTags.length > 0 ? '</span>'.repeat(openTags.length) : ''
    return `${prefix}${segment}${suffix}`
  })
}
