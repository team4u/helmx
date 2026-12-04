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

import {
  INLINE_LINK_RE,
  MARKDOWN_EXT_RE,
  resolveRelativeHrefPath,
  stripCodeRegions,
  stripMarkdownDestinationTitle,
} from './text-primitives.js'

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

const REF_DEF_LINE_RE =
  /^[ \t]{0,3}\[(?:\\.|[^\]\\\n])+\]:[ \t]*(<[^>\n]+>|[^\s]+)/gm
const HTML_ATTR_RE =
  /<(?:img|a|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>/gi

/**
 * Resolve a Markdown/HTML link `href`/`src` relative to `currentNotePath` into a
 * normalized Vault-relative POSIX path strictly under `assets/` (non-`.md`),
 * or return `null` for external, escaping, hidden, `.md`, or non-`assets/` paths.
 */
export function resolveRelativeAssetPath(currentNotePath: string, rawHref: string): string | null {
  const resolved = resolveRelativeHrefPath(currentNotePath, rawHref)
  if (resolved === null) return null
  const segments = resolved.split('/')
  if (segments.length < 2 || segments[0] !== 'assets') return null
  if (MARKDOWN_EXT_RE.test(resolved)) return null
  return resolved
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
