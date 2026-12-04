/**
 * Pure, zero-dependency Vault Markdown attachment reference parser for `builtin:notes`.
 *
 * Security invariants:
 * - Strict `assets/`-only boundary: paths outside `assets/`, hidden segments,
 *   traversals, backslashes, NUL/control characters, URI schemes, and `.md`
 *   files always resolve to `null`.
 * - Recognizes inline links/images (`[...](...)`, `![...](...)`), Markdown
 *   reference definitions (`[id]: target`), and HTML media/link elements
 *   (`<img src=...>`, `<a href=...>`, `<source src=...>`, `<video src=...>`,
 *   `<audio src=...>`) outside fenced code blocks and inline code spans.
 */

export type NoteAssetRefKind = 'image' | 'inline' | 'reference-def' | 'html'

export interface NoteAssetRef {
  /** Normalized Vault-relative POSIX path strictly under `assets/`. */
  assetPath: string
  /** Display filename basename. */
  name: string
  /** Original link target as written in the note. */
  rawHref: string
  /** Reference syntactic kind. */
  kind: NoteAssetRefKind
}

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const MARKDOWN_EXT_RE = /\.md$/i
const INLINE_LINK_RE =
  /(!)?\[(?:\\.|[^\]\\])*\]\((<[^>\n]+>|(?:[^()\n\\]|\\.|(?:\([^()\n]*\)))+)\)/g
const REF_DEF_LINE_RE =
  /^[ \t]{0,3}\[(?:\\.|[^\]\\\n])+\]:[ \t]*(<[^>\n]+>|[^\s]+)/gm
const HTML_ATTR_RE =
  /<(?:img|a|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>/gi

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Resolve a Markdown/HTML link `href`/`src` relative to `currentNotePath` into a
 * normalized Vault-relative POSIX path strictly under `assets/` (non-`.md`),
 * or return `null` for external, escaping, hidden, `.md`, or non-`assets/` paths.
 */
export function resolveRelativeAssetPath(currentNotePath: string, rawHref: string): string | null {
  const trimmed = rawHref.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('/')) return null
  if (URI_SCHEME_RE.test(trimmed)) return null

  const cleanHref = trimmed.split('#')[0]!.split('?')[0]!
  if (cleanHref === '') return null

  let decoded: string
  try {
    decoded = decodeURIComponent(cleanHref)
  } catch {
    return null
  }

  if (
    decoded === '' ||
    decoded.startsWith('/') ||
    decoded.includes('\\') ||
    hasControlChar(decoded)
  ) {
    return null
  }

  const baseSegments = currentNotePath.split('/').slice(0, -1)
  const relSegments = decoded.split('/')
  const resolved: string[] = [...baseSegments]

  for (const seg of relSegments) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (resolved.length === 0) return null
      resolved.pop()
      continue
    }
    if (seg.startsWith('.')) return null
    resolved.push(seg)
  }

  if (resolved.length < 2) return null
  if (resolved[0] !== 'assets') return null

  const finalPath = resolved.join('/')
  if (MARKDOWN_EXT_RE.test(finalPath)) return null
  return finalPath
}

function stripMarkdownDestinationTitle(rawTarget: string): string {
  const trimmed = rawTarget.trim()
  if (trimmed === '') return ''
  if (trimmed.startsWith('<')) {
    const closeIdx = trimmed.indexOf('>')
    if (closeIdx > 1) return trimmed.slice(1, closeIdx).trim()
  }
  const spaceIdx = trimmed.search(/\s/)
  return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
}

/**
 * Strip fenced code blocks and inline code spans before scanning Markdown links
 * so code examples never count as live attachment references.
 */
export function stripCodeRegions(markdown: string): string {
  const lines = markdown.split('\n')
  const kept: string[] = []
  let activeFenceChar: '`' | '~' | null = null
  let activeFenceLen = 0

  for (const line of lines) {
    const trimmed = line.replace(/^[ \t]*(?:>[ \t]?)*/, '')
    if (activeFenceChar !== null) {
      const closeRe =
        activeFenceChar === '`'
          ? new RegExp(`^[ \\t]{0,3}\`{${activeFenceLen},}[ \\t]*$`)
          : new RegExp(`^[ \\t]{0,3}~{${activeFenceLen},}[ \\t]*$`)
      if (closeRe.test(trimmed)) {
        activeFenceChar = null
        activeFenceLen = 0
      }
      kept.push('')
      continue
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(trimmed)
    if (openMatch !== null) {
      const marker = openMatch[1]!
      const rest = openMatch[2] ?? ''
      const char = marker[0] as '`' | '~'
      if (char === '~' || !rest.includes('`')) {
        activeFenceChar = char
        activeFenceLen = marker.length
        kept.push('')
        continue
      }
    }
    kept.push(line.replace(/(`+)([^\n]*?)\1/g, ''))
  }
  return kept.join('\n')
}

/**
 * Extract unique Vault `assets/...` references from a Markdown note (including
 * inline links/images, Markdown reference definitions, and HTML tags), preserving
 * first-seen document order.
 */
export function extractNoteAssetReferences(
  currentNotePath: string,
  markdown: string,
): NoteAssetRef[] {
  if (currentNotePath === '' || markdown === '') return []
  const cleaned = stripCodeRegions(markdown)
  const hits: Array<{ index: number; rawTarget: string; assetPath: string; kind: NoteAssetRefKind }> = []

  INLINE_LINK_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_LINK_RE.exec(cleaned)) !== null) {
    const isImage = match[1] === '!'
    const rawTarget = stripMarkdownDestinationTitle(match[2] ?? '')
    if (rawTarget === '') continue
    const assetPath = resolveRelativeAssetPath(currentNotePath, rawTarget)
    if (assetPath === null) continue
    hits.push({
      index: match.index,
      rawTarget,
      assetPath,
      kind: isImage ? 'image' : 'inline',
    })
  }

  REF_DEF_LINE_RE.lastIndex = 0
  while ((match = REF_DEF_LINE_RE.exec(cleaned)) !== null) {
    const rawToken = match[1] ?? ''
    const rawTarget = stripMarkdownDestinationTitle(rawToken)
    if (rawTarget === '') continue
    const assetPath = resolveRelativeAssetPath(currentNotePath, rawTarget)
    if (assetPath === null) continue
    hits.push({
      index: match.index,
      rawTarget,
      assetPath,
      kind: 'reference-def',
    })
  }

  HTML_ATTR_RE.lastIndex = 0
  while ((match = HTML_ATTR_RE.exec(cleaned)) !== null) {
    const rawTarget = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (rawTarget === '') continue
    const assetPath = resolveRelativeAssetPath(currentNotePath, rawTarget)
    if (assetPath === null) continue
    hits.push({
      index: match.index,
      rawTarget,
      assetPath,
      kind: 'html',
    })
  }

  hits.sort((a, b) => a.index - b.index)

  const seen = new Set<string>()
  const refs: NoteAssetRef[] = []
  for (const hit of hits) {
    if (seen.has(hit.assetPath)) continue
    seen.add(hit.assetPath)
    refs.push({
      assetPath: hit.assetPath,
      name: hit.assetPath.split('/').at(-1) ?? hit.assetPath,
      rawHref: hit.rawTarget,
      kind: hit.kind,
    })
  }
  return refs
}
