/**
 * Pure standard Markdown note-link parser, builder, and rewriter for `builtin:notes`.
 * Supports same-vault relative `.md` links and Helmx cross-vault deep links only (no `[[WikiLink]]`).
 */
import path from 'node:path'
import { resolveRelativeAssetPath } from './asset-refs.js'
import { NOTES_DOCUMENT_PREFIX, readNoteTargetParams } from './navigation.js'
import { buildNoteDeepLinkTarget, normalizeVaultIdParam } from './sources.js'
import {
  INLINE_LINK_RE,
  MARKDOWN_EXT_RE,
  mapProse,
  encodeMarkdownLinkPath,
  resolveRelativeHrefPath,
  stripCodeRegions,
  stripMarkdownDestinationTitle,
} from './text-primitives.js'
import { normalizeNoteRelPath } from './vault-path.js'

export interface ExtractedMarkdownNoteLink { toVault: string; toPath: string; rawTarget: string }

const REF_DEF_LINK_LINE_RE = /^([ \t]{0,3}\[(?:\\.|[^\]\\\n])+\]:[ \t]*)(<[^>\n]+>|[^\s]+)/gm
const HTML_LINK_ATTR_RE = /(<(?:img|a|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi

function parseNoteDeepLinkTarget(rawTarget: string): { toVault: string; toPath: string } | null {
  const params = readNoteTargetParams(rawTarget)
  const rawPath = params?.get('path')
  if (!rawPath?.trim()) return null
  try {
    return { toVault: normalizeVaultIdParam(params?.get('vault') ?? undefined), toPath: normalizeNoteRelPath(rawPath) }
  } catch {
    return null
  }
}

function resolveRelativeMarkdownNotePath(fromRelPath: string, rawHref: string): string | null {
  const resolved = resolveRelativeHrefPath(fromRelPath, rawHref)
  if (!resolved || !MARKDOWN_EXT_RE.test(resolved)) return null
  try { return normalizeNoteRelPath(resolved) } catch { return null }
}

export function* standardNoteLinks(masked: string, vault: string, path: string) {
  if (!masked || !path) return
  try {
    vault = normalizeVaultIdParam(vault)
    path = normalizeNoteRelPath(path)
  } catch { return }
  for (const match of masked.matchAll(INLINE_LINK_RE)) {
    if (match[1]) continue
    const rawTarget = stripMarkdownDestinationTitle(match[2]!)
    const target = rawTarget.startsWith(NOTES_DOCUMENT_PREFIX)
      ? parseNoteDeepLinkTarget(rawTarget)
      : { toVault: vault, toPath: resolveRelativeMarkdownNotePath(path, rawTarget) }
    if (target?.toPath) yield {
      link: { toVault: target.toVault, toPath: target.toPath, rawTarget }, start: match.index, length: match[0].length,
    }
  }
}

export function extractStandardMarkdownNoteLinks(markdown: string, fromVaultId: string, fromRelPath: string): ExtractedMarkdownNoteLink[] {
  const links = new Map<string, ExtractedMarkdownNoteLink>()
  for (const { link } of standardNoteLinks(stripCodeRegions(markdown), fromVaultId, fromRelPath)) {
    const key = `${link.toVault}\0${link.toPath}`
    if (!links.has(key)) links.set(key, link)
  }
  return [...links.values()]
}

function rewriteDeepLinkIfMapped(rawTarget: string, normVault: string, pathMap?: ReadonlyMap<string, string>): string | null {
  if (!pathMap || !rawTarget.startsWith(NOTES_DOCUMENT_PREFIX)) return null
  const parsed = parseNoteDeepLinkTarget(rawTarget)
  if (!parsed || parsed.toVault !== normVault) return null
  const mapped = pathMap.get(parsed.toPath)
  if (!mapped || mapped === parsed.toPath) return null
  // A rename keeps the content, so the location params of a deep link stay valid and are carried verbatim.
  const params = new URLSearchParams(rawTarget.slice(NOTES_DOCUMENT_PREFIX.length).split('#')[0]!)
  const kept = ['anchor', 'revision'].filter((key) => params.has(key)).map((key) => `${key}=${params.get(key)}`)
  const next = buildNoteDeepLinkTarget(mapped, normVault)
  return kept.length === 0 ? next : `${next}&${kept.join('&')}`
}

export function rewriteRelativeNoteLinksByMap(
  markdown: string,
  ownerVaultId: string,
  ownerRelPath: string,
  pathMap: ReadonlyMap<string, string>,
): { markdown: string; updatedCount: number } {
  if (!markdown || pathMap.size === 0) return { markdown, updatedCount: 0 }
  const normVault = normalizeVaultIdParam(ownerVaultId)
  const normOwner = normalizeNoteRelPath(ownerRelPath)
  return rewriteLinks(markdown, normVault, normOwner, undefined, pathMap)
}

export function rewriteMovedNoteOutgoingLinks(
  markdown: string,
  ownerVaultId: string,
  oldOwnerRelPath: string,
  newOwnerRelPath: string,
  movedPathMap?: ReadonlyMap<string, string>,
): { markdown: string; updatedCount: number } {
  if (!markdown) return { markdown, updatedCount: 0 }
  const normVault = normalizeVaultIdParam(ownerVaultId)
  const normOldOwner = normalizeNoteRelPath(oldOwnerRelPath)
  const normNewOwner = normalizeNoteRelPath(newOwnerRelPath)
  return rewriteLinks(markdown, normVault, normOldOwner, normNewOwner, movedPathMap)
}

function rewriteLinks(
  markdown: string, vault: string, owner: string, destination: string | undefined, moves?: ReadonlyMap<string, string>,
) {
  const newDir = path.posix.dirname(destination ?? owner)
  const dirChanged = path.posix.dirname(owner) !== newDir
  if (!dirChanged && !moves?.size) return { markdown, updatedCount: 0 }

  let updatedCount = 0
  function rewrite(full: string, token: string, kind: 'asset' | 'image' | 'link') {
    const raw = kind === 'asset' ? token : stripMarkdownDestinationTitle(token)
    if (!raw) return full
    const pathEnd = raw.indexOf('#')
    const href = pathEnd < 0 ? raw : raw.slice(0, pathEnd)
    const asset = dirChanged && resolveRelativeAssetPath(owner, raw)
    let next = asset ? encodeMarkdownLinkPath(path.posix.relative(newDir, asset)) : null
    if (!next && kind === 'link') {
      next = rewriteDeepLinkIfMapped(raw, vault, moves)
      if (!next) {
        const resolved = resolveRelativeMarkdownNotePath(owner, raw)
        if (!resolved) return full
        const mapped = moves?.get(resolved) ?? resolved
        if (!dirChanged && mapped === resolved) return full
        next = encodeMarkdownLinkPath(path.posix.relative(newDir, mapped))
      }
    }
    // Incoming links count each mapped occurrence. Outgoing links count changed hrefs only.
    if (!next || (destination !== undefined && next === href)) return full
    updatedCount++
    const start = full.lastIndexOf(token) + token.indexOf(raw)
    return full.slice(0, start) + next + full.slice(start + href.length)
  }

  const rebuilt = mapProse(markdown, prose => {
    const text = prose.replace(INLINE_LINK_RE, (full, image, token) => rewrite(full, token, image ? 'image' : 'link'))
    if (!dirChanged) return text
    return text.replace(REF_DEF_LINK_LINE_RE, (full, _, token) => rewrite(full, token, 'image'))
      .replace(HTML_LINK_ATTR_RE, (full, _, dq, sq, bare) => rewrite(full, dq ?? sq ?? bare, 'asset'))
  })
  return { markdown: rebuilt, updatedCount }
}
