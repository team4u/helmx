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
  const normVault = normalizeVaultIdParam(ownerVaultId)
  const normOwner = normalizeNoteRelPath(ownerRelPath)
  const normOld = normalizeNoteRelPath(oldTargetRelPath)
  const normNew = normalizeNoteRelPath(newTargetRelPath)
  const ownerDir = path.posix.dirname(normOwner)
  const newRelHref = encodeMarkdownLinkPath(path.posix.relative(ownerDir, normNew))
  const newDeepHref = buildNoteDeepLinkTarget(normNew, normVault)

  let updatedCount = 0
  const segments = splitCodeMaskSegments(markdown)
  const rebuilt = segments
    .map((seg) => {
      if (seg.isCode) return seg.text
      return seg.text.replace(/(!?)\[([^\]]*)\]\(([^)\r\n]+)\)/g, (full, bang: string, label: string, rawInner: string) => {
        if (bang === '!') return full
        const trimmedInner = rawInner.trim()
        const rawTarget = stripMarkdownDestinationTitle(trimmedInner)
        if (rawTarget === '') return full

        // Preserve optional trailing Markdown link title (`href "title"`) and `#anchor` fragment.
        const rawTargetStart = rawInner.indexOf(rawTarget)
        const trailingSuffix = rawTargetStart === -1 ? '' : rawInner.slice(rawTargetStart + rawTarget.length)
        const leadingPrefix = rawTargetStart <= 0 ? '' : rawInner.slice(0, rawTargetStart)
        const hashIdx = rawTarget.indexOf('#')
        const hashPart = hashIdx === -1 ? '' : rawTarget.slice(hashIdx)

        if (rawTarget.startsWith(NOTE_DEEP_LINK_PREFIX)) {
          const parsed = parseNoteDeepLinkTarget(rawTarget)
          if (parsed !== null && parsed.toVault === normVault && parsed.toPath === normOld) {
            updatedCount += 1
            return `[${label}](${leadingPrefix}${newDeepHref}${hashPart}${trailingSuffix})`
          }
          return full
        }

        const resolved = resolveRelativeMarkdownNotePath(normOwner, rawTarget)
        if (resolved === normOld) {
          updatedCount += 1
          return `[${label}](${leadingPrefix}${newRelHref}${hashPart}${trailingSuffix})`
        }
        return full
      })
    })
    .join('')

  return { markdown: rebuilt, updatedCount }
}
