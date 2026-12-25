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
  encodeMarkdownLinkPath,
  resolveRelativeHrefPath,
  stripCodeRegions,
  stripMarkdownDestinationTitle,
} from './text-primitives.js'
import { normalizeNoteRelPath } from './vault.js'

export interface ExtractedMarkdownNoteLink { toVault: string; toPath: string; rawTarget: string }

const REF_DEF_LINK_LINE_RE = /^([ \t]{0,3}\[(?:\\.|[^\]\\\n])+\]:[ \t]*)(<[^>\n]+>|[^\s]+)/gm
const HTML_LINK_ATTR_RE = /(<(?:img|a|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
const INLINE_REWRITE_RE = /(!?)\[([^\]]*)\]\(([^)\r\n]+)\)/g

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

export function extractStandardMarkdownNoteLinks(
  markdown: string,
  fromVaultId: string,
  fromRelPath: string,
): ExtractedMarkdownNoteLink[] {
  if (!markdown || !fromRelPath) return []
  let normVault: string
  let normFrom: string
  try {
    normVault = normalizeVaultIdParam(fromVaultId)
    normFrom = normalizeNoteRelPath(fromRelPath)
  } catch {
    return []
  }

  const seen = new Set<string>()
  const out: ExtractedMarkdownNoteLink[] = []
  for (const match of stripCodeRegions(markdown).matchAll(INLINE_LINK_RE)) {
    if (match[1] === '!') continue
    const rawTarget = stripMarkdownDestinationTitle(match[2] ?? '')
    if (!rawTarget) continue
    const target = rawTarget.startsWith(NOTES_DOCUMENT_PREFIX)
      ? parseNoteDeepLinkTarget(rawTarget)
      : (() => {
          const resolved = resolveRelativeMarkdownNotePath(normFrom, rawTarget)
          return resolved ? { toVault: normVault, toPath: resolved } : null
        })()
    if (!target) continue
    const key = `${target.toVault}\0${target.toPath}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...target, rawTarget })
  }
  return out
}

function mapNonCodeSegments(markdown: string, transform: (nonCode: string) => string): string {
  const masked = stripCodeRegions(markdown)
  let out = ''
  let i = 0
  while (i < markdown.length) {
    const start = i
    const isCode = masked[i] !== markdown[i]
    while (i < markdown.length && (masked[i] !== markdown[i]) === isCode) i += 1
    const chunk = markdown.slice(start, i)
    out += isCode ? chunk : transform(chunk)
  }
  return out
}

function splitTargetAndSuffix(rawInner: string) {
  const rawTarget = stripMarkdownDestinationTitle(rawInner.trim())
  if (!rawTarget) return null
  const start = rawInner.indexOf(rawTarget)
  const hashIdx = rawTarget.indexOf('#')
  const hashPart = hashIdx === -1 ? '' : rawTarget.slice(hashIdx)
  return {
    leadingPrefix: start <= 0 ? '' : rawInner.slice(0, start),
    rawTarget,
    hashPart,
    rawWithoutHash: hashPart ? rawTarget.slice(0, rawTarget.length - hashPart.length) : rawTarget,
    trailingSuffix: start === -1 ? '' : rawInner.slice(start + rawTarget.length),
  }
}

function rewriteAssetHref(oldOwner: string, newDir: string, rawTarget: string): { nextHref: string; hashPart: string } | null {
  const assetPath = resolveRelativeAssetPath(oldOwner, rawTarget)
  if (!assetPath) return null
  const hashIdx = rawTarget.indexOf('#')
  const hashPart = hashIdx === -1 ? '' : rawTarget.slice(hashIdx)
  const rawWithoutHash = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx)
  const nextHref = encodeMarkdownLinkPath(path.posix.relative(newDir, assetPath))
  return nextHref !== rawWithoutHash ? { nextHref, hashPart } : null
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

  function replacement(parts: NonNullable<ReturnType<typeof splitTargetAndSuffix>>, image: boolean) {
    const { rawTarget, rawWithoutHash } = parts
    const deepLink = !image && rewriteDeepLinkIfMapped(rawTarget, vault, moves)
    if (deepLink) return deepLink
    if (dirChanged) {
      const asset = rewriteAssetHref(owner, newDir, rawTarget)
      if (asset) return asset.nextHref
    }
    if (image) return
    const resolved = resolveRelativeMarkdownNotePath(owner, rawTarget)
    if (!resolved) return
    const mapped = moves?.get(resolved)
    // Incoming links count each mapped occurrence. Outgoing links count changed hrefs only.
    if (destination === undefined && !mapped) return
    const target = mapped ?? resolved
    if (!dirChanged && target === resolved) return
    const href = encodeMarkdownLinkPath(path.posix.relative(newDir, target))
    if (destination === undefined || href !== rawWithoutHash) return href
  }

  let updatedCount = 0
  const rebuilt = mapNonCodeSegments(markdown, (seg) => {
    let text = seg.replace(INLINE_REWRITE_RE, (full, bang: string, label: string, rawInner: string) => {
      const parts = splitTargetAndSuffix(rawInner)
      if (!parts) return full
      const href = replacement(parts, bang === '!')
      if (href === undefined) return full
      updatedCount++
      return `${bang}[${label}](${parts.leadingPrefix}${href}${parts.hashPart}${parts.trailingSuffix})`
    })

    if (dirChanged) {
      text = text.replace(REF_DEF_LINK_LINE_RE, (full, prefix: string, rawToken: string) => {
        const isAngle = rawToken.startsWith('<') && rawToken.endsWith('>')
        const asset = rewriteAssetHref(owner, newDir, isAngle ? rawToken.slice(1, -1) : rawToken)
        if (!asset) return full
        updatedCount += 1
        return `${prefix}${isAngle ? `<${asset.nextHref}${asset.hashPart}>` : `${asset.nextHref}${asset.hashPart}`}`
      })
      text = text.replace(HTML_LINK_ATTR_RE, (full, prefix: string, dq?: string, sq?: string, bare?: string) => {
        const asset = rewriteAssetHref(owner, newDir, dq ?? sq ?? bare ?? '')
        if (!asset) return full
        updatedCount += 1
        const val = `${asset.nextHref}${asset.hashPart}`
        return dq !== undefined ? `${prefix}"${val}"` : sq !== undefined ? `${prefix}'${val}'` : `${prefix}${val}`
      })
    }
    return text
  })
  return { markdown: rebuilt, updatedCount }
}
