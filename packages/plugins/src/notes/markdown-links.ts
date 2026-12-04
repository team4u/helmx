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
