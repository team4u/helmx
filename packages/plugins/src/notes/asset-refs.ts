/**
 * Pure Vault Markdown attachment reference parser for `builtin:notes` (`assets/`-only boundary).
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
  assetPath: string
  name: string
  rawHref: string
  kind: NoteAssetRefKind
}

const REF_DEF_LINE_RE = /^[ \t]{0,3}\[(?:\\.|[^\]\\\n])+\]:[ \t]*(<[^>\n]+>|[^\s]+)/gm
const HTML_ATTR_RE =
  /<(?:img|a|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>/gi

export function resolveRelativeAssetPath(currentNotePath: string, rawHref: string, options?: { allowAnyVaultFolder?: boolean }): string | null {
  const resolved = resolveRelativeHrefPath(currentNotePath, rawHref)
  if (!resolved || MARKDOWN_EXT_RE.test(resolved)) return null
  return options?.allowAnyVaultFolder || resolved.startsWith('assets/') ? resolved : null
}

export function extractNoteAssetReferences(currentNotePath: string, markdown: string): NoteAssetRef[] {
  if (!currentNotePath || !markdown) return []
  const cleaned = stripCodeRegions(markdown)
  const hits: Array<{ index: number; rawTarget: string; assetPath: string; kind: NoteAssetRefKind }> = []

  const pushHit = (index: number, rawTarget: string, kind: NoteAssetRefKind): void => {
    if (!rawTarget) return
    const assetPath = resolveRelativeAssetPath(currentNotePath, rawTarget)
    if (assetPath !== null) hits.push({ index, rawTarget, assetPath, kind })
  }

  for (const m of cleaned.matchAll(INLINE_LINK_RE)) {
    pushHit(m.index, stripMarkdownDestinationTitle(m[2] ?? ''), m[1] === '!' ? 'image' : 'inline')
  }
  for (const m of cleaned.matchAll(REF_DEF_LINE_RE)) {
    pushHit(m.index, stripMarkdownDestinationTitle(m[1] ?? ''), 'reference-def')
  }
  for (const m of cleaned.matchAll(HTML_ATTR_RE)) {
    pushHit(m.index, (m[1] ?? m[2] ?? m[3] ?? '').trim(), 'html')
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

export const extractAllNoteAssetPaths = (path: string, markdown: string): string[] =>
  extractNoteAssetReferences(path, markdown).map((item) => item.assetPath)
