/**
 * Pure standard Markdown note-link parser, builder, and rewriter for `builtin:notes`.
 * Supports same-vault relative `.md` links and Helmx cross-vault deep links only (no `[[WikiLink]]`).
 */
import path from 'node:path'
import { resolveRelativeAssetPath } from './asset-refs.js'
import { NOTES_PLUGIN_ID, NOTES_SCREEN_ID } from './contracts.js'
import { buildNoteDeepLinkTarget, normalizeVaultIdParam } from './sources.js'
import {
  INLINE_LINK_RE,
  MARKDOWN_EXT_RE,
  encodeMarkdownLinkPath,
  escapeMarkdownLinkLabel,
  resolveRelativeHrefPath,
  stripCodeRegions,
  stripMarkdownDestinationTitle,
} from './text-primitives.js'
import { normalizeNoteRelPath } from './vault.js'

export interface ExtractedMarkdownNoteLink { toVault: string; toPath: string; rawTarget: string }

const NOTE_DEEP_LINK_PREFIX = `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?`
const REF_DEF_LINK_LINE_RE = /^([ \t]{0,3}\[(?:\\.|[^\]\\\n])+\]:[ \t]*)(<[^>\n]+>|[^\s]+)/gm
const HTML_LINK_ATTR_RE = /(<(?:img|a|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
const INLINE_REWRITE_RE = /(!?)\[([^\]]*)\]\(([^)\r\n]+)\)/g

function parseNoteDeepLinkTarget(rawTarget: string): { toVault: string; toPath: string } | null {
  if (!rawTarget.startsWith(NOTE_DEEP_LINK_PREFIX)) return null
  const queryAndFrag = rawTarget.slice(NOTE_DEEP_LINK_PREFIX.length)
  const hashIdx = queryAndFrag.indexOf('#')
  const queryPart = hashIdx === -1 ? queryAndFrag : queryAndFrag.slice(0, hashIdx)
  if (!queryPart) return null
  const params = new URLSearchParams(queryPart)
  const rawPath = params.get('path')
  if (!rawPath?.trim()) return null
  try {
    return { toVault: normalizeVaultIdParam(params.get('vault') ?? undefined), toPath: normalizeNoteRelPath(rawPath) }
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
    const target = rawTarget.startsWith(NOTE_DEEP_LINK_PREFIX)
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

export function buildRelativeNoteMarkdownLink(
  fromVaultId: string,
  fromRelPath: string,
  toVaultId: string,
  toRelPath: string,
  label: string,
): string {
  const normFromVault = normalizeVaultIdParam(fromVaultId)
  const normToVault = normalizeVaultIdParam(toVaultId)
  const normFromPath = normalizeNoteRelPath(fromRelPath)
  const normToPath = normalizeNoteRelPath(toRelPath)
  const safeLabel = escapeMarkdownLinkLabel(label, path.posix.basename(normToPath).replace(/\.md$/i, '') || normToPath)
  if (normFromVault === normToVault) {
    return `[${safeLabel}](${encodeMarkdownLinkPath(path.posix.relative(path.posix.dirname(normFromPath), normToPath))})`
  }
  return `[${safeLabel}](${buildNoteDeepLinkTarget(normToPath, normToVault)})`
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
  if (!pathMap || !rawTarget.startsWith(NOTE_DEEP_LINK_PREFIX)) return null
  const parsed = parseNoteDeepLinkTarget(rawTarget)
  if (!parsed || parsed.toVault !== normVault) return null
  const mapped = pathMap.get(parsed.toPath)
  if (!mapped || mapped === parsed.toPath) return null
  // A rename keeps the content, so the location params of a deep link stay valid and are carried verbatim.
  const params = new URLSearchParams(rawTarget.slice(NOTE_DEEP_LINK_PREFIX.length).split('#')[0]!)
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
  const ownerDir = path.posix.dirname(normOwner)
  let updatedCount = 0

  const rebuilt = mapNonCodeSegments(markdown, (seg) =>
    seg.replace(INLINE_REWRITE_RE, (full, bang: string, label: string, rawInner: string) => {
      if (bang === '!') return full
      const parts = splitTargetAndSuffix(rawInner)
      if (!parts) return full
      const nextDeep = rewriteDeepLinkIfMapped(parts.rawTarget, normVault, pathMap)
      if (nextDeep) {
        updatedCount += 1
        return `[${label}](${parts.leadingPrefix}${nextDeep}${parts.hashPart}${parts.trailingSuffix})`
      }
      const resolved = resolveRelativeMarkdownNotePath(normOwner, parts.rawTarget)
      const mapped = resolved ? pathMap.get(resolved) : undefined
      if (mapped && mapped !== resolved) {
        const nextHref = encodeMarkdownLinkPath(path.posix.relative(ownerDir, mapped))
        updatedCount += 1
        return `[${label}](${parts.leadingPrefix}${nextHref}${parts.hashPart}${parts.trailingSuffix})`
      }
      return full
    }),
  )
  return { markdown: rebuilt, updatedCount }
}

export function rewriteRelativeNoteLinksInMarkdown(
  markdown: string,
  ownerVaultId: string,
  ownerRelPath: string,
  oldTargetRelPath: string,
  newTargetRelPath: string,
): { markdown: string; updatedCount: number } {
  if (!markdown || oldTargetRelPath === newTargetRelPath) return { markdown, updatedCount: 0 }
  return rewriteRelativeNoteLinksByMap(
    markdown,
    ownerVaultId,
    ownerRelPath,
    new Map([[normalizeNoteRelPath(oldTargetRelPath), normalizeNoteRelPath(newTargetRelPath)]]),
  )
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
  const newDir = path.posix.dirname(normNewOwner)
  const dirChanged = path.posix.dirname(normOldOwner) !== newDir
  if (!dirChanged && (!movedPathMap || movedPathMap.size === 0)) return { markdown, updatedCount: 0 }

  let updatedCount = 0
  const rebuilt = mapNonCodeSegments(markdown, (seg) => {
    let text = seg.replace(INLINE_REWRITE_RE, (full, bang: string, label: string, rawInner: string) => {
      const parts = splitTargetAndSuffix(rawInner)
      if (!parts) return full
      if (bang !== '!') {
        const nextDeep = rewriteDeepLinkIfMapped(parts.rawTarget, normVault, movedPathMap)
        if (nextDeep) {
          updatedCount += 1
          return `[${label}](${parts.leadingPrefix}${nextDeep}${parts.hashPart}${parts.trailingSuffix})`
        }
      }
      if (dirChanged) {
        const asset = rewriteAssetHref(normOldOwner, newDir, parts.rawTarget)
        if (asset) {
          updatedCount += 1
          return `${bang}[${label}](${parts.leadingPrefix}${asset.nextHref}${asset.hashPart}${parts.trailingSuffix})`
        }
      }
      if (bang === '!') return full
      const resolvedNote = resolveRelativeMarkdownNotePath(normOldOwner, parts.rawTarget)
      if (resolvedNote) {
        const finalTarget = movedPathMap?.get(resolvedNote) ?? resolvedNote
        if (dirChanged || finalTarget !== resolvedNote) {
          const nextHref = encodeMarkdownLinkPath(path.posix.relative(newDir, finalTarget))
          if (nextHref !== parts.rawWithoutHash) {
            updatedCount += 1
            return `[${label}](${parts.leadingPrefix}${nextHref}${parts.hashPart}${parts.trailingSuffix})`
          }
        }
      }
      return full
    })

    if (dirChanged) {
      text = text.replace(REF_DEF_LINK_LINE_RE, (full, prefix: string, rawToken: string) => {
        const isAngle = rawToken.startsWith('<') && rawToken.endsWith('>')
        const asset = rewriteAssetHref(normOldOwner, newDir, isAngle ? rawToken.slice(1, -1) : rawToken)
        if (!asset) return full
        updatedCount += 1
        return `${prefix}${isAngle ? `<${asset.nextHref}${asset.hashPart}>` : `${asset.nextHref}${asset.hashPart}`}`
      })
      text = text.replace(HTML_LINK_ATTR_RE, (full, prefix: string, dq?: string, sq?: string, bare?: string) => {
        const asset = rewriteAssetHref(normOldOwner, newDir, dq ?? sq ?? bare ?? '')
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
