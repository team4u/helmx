/**
 * Pure standard Markdown note-link parser and builder for `builtin:notes`.
 *
 * Design invariants:
 * - Pure standard Markdown links `[label](href)` ONLY — strictly no `[[WikiLink]]`
 *   syntax parsing or emission.
 * - Ignores fenced code blocks, inline code spans, Markdown images `![...](...)`,
 *   external URI schemes (`http:`, `https:`, `mailto:`, etc.), pure `#anchor`
 *   links, root-absolute paths, non-`.md` assets, hidden segments (`.` prefix),
 *   and any relative traversal escaping above the Vault root.
 * - Supports both same-vault relative `.md` links and Helmx cross-vault deep
 *   links (`screen:builtin:notes/library?path=...` with optional `vault=...`).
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

export interface ExtractedMarkdownNoteLink {
  toVault: string
  toPath: string
  rawTarget: string
}

const NOTE_DEEP_LINK_PREFIX = `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?`

function parseNoteDeepLinkTarget(
  rawTarget: string,
): { toVault: string; toPath: string } | null {
  if (!rawTarget.startsWith(NOTE_DEEP_LINK_PREFIX)) return null
  const queryAndFrag = rawTarget.slice(NOTE_DEEP_LINK_PREFIX.length)
  const hashIdx = queryAndFrag.indexOf('#')
  const queryPart = hashIdx === -1 ? queryAndFrag : queryAndFrag.slice(0, hashIdx)
  if (queryPart === '') return null

  const params = new URLSearchParams(queryPart)
  const rawPath = params.get('path')
  if (rawPath === null || rawPath.trim() === '') return null
  const rawVault = params.get('vault')

  try {
    const toVault = normalizeVaultIdParam(rawVault === null ? undefined : rawVault)
    const toPath = normalizeNoteRelPath(rawPath)
    return { toVault, toPath }
  } catch {
    return null
  }
}

function resolveRelativeMarkdownNotePath(
  fromRelPath: string,
  rawHref: string,
): string | null {
  const resolved = resolveRelativeHrefPath(fromRelPath, rawHref)
  if (resolved === null || !MARKDOWN_EXT_RE.test(resolved)) return null

  try {
    return normalizeNoteRelPath(resolved)
  } catch {
    return null
  }
}

/**
 * Extract deduplicated standard Markdown note links `[label](href)` outside
 * fenced code blocks and inline code spans, resolving both same-vault relative
 * `.md` links and Helmx cross-vault deep links (`screen:builtin:notes/library?...`).
 *
 * Never parses `[[WikiLink]]` syntax.
 */
export function extractStandardMarkdownNoteLinks(
  markdown: string,
  fromVaultId: string,
  fromRelPath: string,
): ExtractedMarkdownNoteLink[] {
  if (markdown === '' || fromRelPath === '') return []

  let normalizedVault: string
  let normalizedFromPath: string
  try {
    normalizedVault = normalizeVaultIdParam(fromVaultId)
    normalizedFromPath = normalizeNoteRelPath(fromRelPath)
  } catch {
    return []
  }

  const cleaned = stripCodeRegions(markdown)
  const seen = new Set<string>()
  const out: ExtractedMarkdownNoteLink[] = []

  INLINE_LINK_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_LINK_RE.exec(cleaned)) !== null) {
    // Skip Markdown image syntax `![alt](...)`.
    if (match[1] === '!') continue
    const rawTarget = stripMarkdownDestinationTitle(match[2] ?? '')
    if (rawTarget === '') continue

    let target: { toVault: string; toPath: string } | null = null
    if (rawTarget.startsWith(NOTE_DEEP_LINK_PREFIX)) {
      target = parseNoteDeepLinkTarget(rawTarget)
    } else {
      const resolvedPath = resolveRelativeMarkdownNotePath(normalizedFromPath, rawTarget)
      if (resolvedPath !== null) {
        target = { toVault: normalizedVault, toPath: resolvedPath }
      }
    }

    if (target === null) continue
    const dedupeKey = `${target.toVault}\0${target.toPath}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    out.push({
      toVault: target.toVault,
      toPath: target.toPath,
      rawTarget,
    })
  }

  return out
}

/**
 * Build a pure standard Markdown link from `(fromVaultId, fromRelPath)` to
 * `(toVaultId, toRelPath)`:
 * - Same vault: POSIX relative Markdown link `[escapedLabel](encodedRelPath.md)`;
 * - Cross vault: Helmx deep link `[escapedLabel](screen:builtin:notes/library?...)`
 *   (omitting `vault` when targeting `'default'`).
 */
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

  const fallbackLabel = path.posix.basename(normToPath).replace(/\.md$/i, '') || normToPath
  const safeLabel = escapeMarkdownLinkLabel(label, fallbackLabel)

  if (normFromVault === normToVault) {
    const fromDir = path.posix.dirname(normFromPath)
    const rawRel = path.posix.relative(fromDir, normToPath)
    const encodedRel = encodeMarkdownLinkPath(rawRel)
    return `[${safeLabel}](${encodedRel})`
  }

  const deepLink = buildNoteDeepLinkTarget(normToPath, normToVault)
  return `[${safeLabel}](${deepLink})`
}

function splitCodeMaskSegments(markdown: string): Array<{ text: string; isCode: boolean }> {
  const masked = stripCodeRegions(markdown)
  const out: Array<{ text: string; isCode: boolean }> = []
  let i = 0
  while (i < markdown.length) {
    const start = i
    const isCode = masked[i] !== markdown[i]
    while (i < markdown.length && (masked[i] !== markdown[i]) === isCode) {
      i += 1
    }
    out.push({ text: markdown.slice(start, i), isCode })
  }
  return out
}

const REF_DEF_LINK_LINE_RE =
  /^([ \t]{0,3}\[(?:\\.|[^\]\\\n])+\]:[ \t]*)(<[^>\n]+>|[^\s]+)/gm
const HTML_LINK_ATTR_RE =
  /(<(?:img|a|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi

function splitTargetAndSuffix(rawInner: string): {
  leadingPrefix: string
  rawTarget: string
  hashPart: string
  trailingSuffix: string
} | null {
  const trimmedInner = rawInner.trim()
  const rawTarget = stripMarkdownDestinationTitle(trimmedInner)
  if (rawTarget === '') return null
  const rawTargetStart = rawInner.indexOf(rawTarget)
  const trailingSuffix = rawTargetStart === -1 ? '' : rawInner.slice(rawTargetStart + rawTarget.length)
  const leadingPrefix = rawTargetStart <= 0 ? '' : rawInner.slice(0, rawTargetStart)
  const hashIdx = rawTarget.indexOf('#')
  const hashPart = hashIdx === -1 ? '' : rawTarget.slice(hashIdx)
  return { leadingPrefix, rawTarget, hashPart, trailingSuffix }
}

/**
 * Rewrites standard Markdown note links inside `markdown` (owned by an unmoved note
 * `ownerRelPath` in `ownerVaultId`) whose target appears in `pathMap` (`oldRelPath -> newRelPath`),
 * preserving link labels, `#anchor` fragments, optional titles, and code regions.
 */
export function rewriteRelativeNoteLinksByMap(
  markdown: string,
  ownerVaultId: string,
  ownerRelPath: string,
  pathMap: ReadonlyMap<string, string>,
): { markdown: string; updatedCount: number } {
  if (markdown === '' || pathMap.size === 0) {
    return { markdown, updatedCount: 0 }
  }
  const normVault = normalizeVaultIdParam(ownerVaultId)
  const normOwner = normalizeNoteRelPath(ownerRelPath)
  const ownerDir = path.posix.dirname(normOwner)

  let updatedCount = 0
  const segments = splitCodeMaskSegments(markdown)
  const rebuilt = segments
    .map((seg) => {
      if (seg.isCode) return seg.text
      return seg.text.replace(/(!?)\[([^\]]*)\]\(([^)\r\n]+)\)/g, (full, bang: string, label: string, rawInner: string) => {
        if (bang === '!') return full
        const parts = splitTargetAndSuffix(rawInner)
        if (parts === null) return full
        const { leadingPrefix, rawTarget, hashPart, trailingSuffix } = parts

        if (rawTarget.startsWith(NOTE_DEEP_LINK_PREFIX)) {
          const parsed = parseNoteDeepLinkTarget(rawTarget)
          if (parsed !== null && parsed.toVault === normVault) {
            const mapped = pathMap.get(parsed.toPath)
            if (mapped !== undefined && mapped !== parsed.toPath) {
              const newDeepHref = buildNoteDeepLinkTarget(mapped, normVault)
              updatedCount += 1
              return `[${label}](${leadingPrefix}${newDeepHref}${hashPart}${trailingSuffix})`
            }
          }
          return full
        }

        const resolved = resolveRelativeMarkdownNotePath(normOwner, rawTarget)
        if (resolved !== null) {
          const mapped = pathMap.get(resolved)
          if (mapped !== undefined && mapped !== resolved) {
            const newRelHref = encodeMarkdownLinkPath(path.posix.relative(ownerDir, mapped))
            updatedCount += 1
            return `[${label}](${leadingPrefix}${newRelHref}${hashPart}${trailingSuffix})`
          }
        }
        return full
      })
    })
    .join('')

  return { markdown: rebuilt, updatedCount }
}

/**
 * Rewrites standard Markdown note links inside `markdown` (owned by `ownerRelPath` in
 * `ownerVaultId`) that resolve to `(ownerVaultId, oldTargetRelPath)` so they point to
 * `newTargetRelPath`, preserving link labels, `#anchor` fragments, optional titles,
 * and leaving fenced/inline code regions completely untouched.
 */
export function rewriteRelativeNoteLinksInMarkdown(
  markdown: string,
  ownerVaultId: string,
  ownerRelPath: string,
  oldTargetRelPath: string,
  newTargetRelPath: string,
): { markdown: string; updatedCount: number } {
  if (markdown === '' || oldTargetRelPath === newTargetRelPath) {
    return { markdown, updatedCount: 0 }
  }
  const normOld = normalizeNoteRelPath(oldTargetRelPath)
  const normNew = normalizeNoteRelPath(newTargetRelPath)
  return rewriteRelativeNoteLinksByMap(markdown, ownerVaultId, ownerRelPath, new Map([[normOld, normNew]]))
}

/**
 * Rewrites outgoing relative `.md` links and `assets/...` attachment links inside a note
 * whose own path changed from `oldOwnerRelPath` to `newOwnerRelPath` (including same-vault
 * targets that also moved in `movedPathMap`, e.g. during a folder rename/move).
 */
export function rewriteMovedNoteOutgoingLinks(
  markdown: string,
  ownerVaultId: string,
  oldOwnerRelPath: string,
  newOwnerRelPath: string,
  movedPathMap?: ReadonlyMap<string, string>,
): { markdown: string; updatedCount: number } {
  if (markdown === '') return { markdown, updatedCount: 0 }
  const normVault = normalizeVaultIdParam(ownerVaultId)
  const normOldOwner = normalizeNoteRelPath(oldOwnerRelPath)
  const normNewOwner = normalizeNoteRelPath(newOwnerRelPath)
  const oldDir = path.posix.dirname(normOldOwner)
  const newDir = path.posix.dirname(normNewOwner)
  const dirChanged = oldDir !== newDir
  if (!dirChanged && (movedPathMap === undefined || movedPathMap.size === 0)) {
    return { markdown, updatedCount: 0 }
  }

  let updatedCount = 0
  const segments = splitCodeMaskSegments(markdown)
  const rebuilt = segments
    .map((seg) => {
      if (seg.isCode) return seg.text

      // 1. Inline Markdown links `[label](href)` and images `![alt](href)`
      let text = seg.text.replace(
        /(!?)\[([^\]]*)\]\(([^)\r\n]+)\)/g,
        (full, bang: string, label: string, rawInner: string) => {
          const parts = splitTargetAndSuffix(rawInner)
          if (parts === null) return full
          const { leadingPrefix, rawTarget, hashPart, trailingSuffix } = parts
          const rawWithoutHash = hashPart === '' ? rawTarget : rawTarget.slice(0, rawTarget.length - hashPart.length)

          if (bang !== '!' && rawTarget.startsWith(NOTE_DEEP_LINK_PREFIX)) {
            const parsed = parseNoteDeepLinkTarget(rawTarget)
            if (parsed !== null && parsed.toVault === normVault && movedPathMap !== undefined) {
              const mapped = movedPathMap.get(parsed.toPath)
              if (mapped !== undefined && mapped !== parsed.toPath) {
                const newDeepHref = buildNoteDeepLinkTarget(mapped, normVault)
                updatedCount += 1
                return `[${label}](${leadingPrefix}${newDeepHref}${hashPart}${trailingSuffix})`
              }
            }
            return full
          }

          // Check Vault asset link/image (`assets/...`) when directory depth/location changed.
          if (dirChanged) {
            const assetPath = resolveRelativeAssetPath(normOldOwner, rawTarget)
            if (assetPath !== null) {
              const newAssetHref = encodeMarkdownLinkPath(path.posix.relative(newDir, assetPath))
              if (newAssetHref !== rawWithoutHash) {
                updatedCount += 1
                return `${bang}[${label}](${leadingPrefix}${newAssetHref}${hashPart}${trailingSuffix})`
              }
              return full
            }
          }

          if (bang === '!') return full

          // Check same-vault relative `.md` link
          const resolvedNote = resolveRelativeMarkdownNotePath(normOldOwner, rawTarget)
          if (resolvedNote !== null) {
            const finalTarget = movedPathMap?.get(resolvedNote) ?? resolvedNote
            if (dirChanged || finalTarget !== resolvedNote) {
              const newRelHref = encodeMarkdownLinkPath(path.posix.relative(newDir, finalTarget))
              if (newRelHref !== rawWithoutHash) {
                updatedCount += 1
                return `[${label}](${leadingPrefix}${newRelHref}${hashPart}${trailingSuffix})`
              }
            }
          }
          return full
        },
      )

      if (dirChanged) {
        // 2. Markdown reference definitions `[id]: ../assets/...`
        text = text.replace(REF_DEF_LINK_LINE_RE, (full, prefix: string, rawToken: string) => {
          const isAngle = rawToken.startsWith('<') && rawToken.endsWith('>')
          const inner = isAngle ? rawToken.slice(1, -1) : rawToken
          const assetPath = resolveRelativeAssetPath(normOldOwner, inner)
          if (assetPath === null) return full
          const hashIdx = inner.indexOf('#')
          const hashPart = hashIdx === -1 ? '' : inner.slice(hashIdx)
          const rawWithoutHash = hashIdx === -1 ? inner : inner.slice(0, hashIdx)
          const newHref = encodeMarkdownLinkPath(path.posix.relative(newDir, assetPath))
          if (newHref === rawWithoutHash) return full
          updatedCount += 1
          const nextToken = isAngle ? `<${newHref}${hashPart}>` : `${newHref}${hashPart}`
          return `${prefix}${nextToken}`
        })

        // 3. HTML `<img/a/source/video/audio src|href="../assets/...">`
        text = text.replace(
          HTML_LINK_ATTR_RE,
          (full, prefix: string, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
            const rawTarget = dq ?? sq ?? bare ?? ''
            const assetPath = resolveRelativeAssetPath(normOldOwner, rawTarget)
            if (assetPath === null) return full
            const hashIdx = rawTarget.indexOf('#')
            const hashPart = hashIdx === -1 ? '' : rawTarget.slice(hashIdx)
            const rawWithoutHash = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx)
            const newHref = encodeMarkdownLinkPath(path.posix.relative(newDir, assetPath))
            if (newHref === rawWithoutHash) return full
            updatedCount += 1
            if (dq !== undefined) return `${prefix}"${newHref}${hashPart}"`
            if (sq !== undefined) return `${prefix}'${newHref}${hashPart}'`
            return `${prefix}${newHref}${hashPart}`
          },
        )
      }

      return text
    })
    .join('')

  return { markdown: rebuilt, updatedCount }
}
