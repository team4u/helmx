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
import { stripCodeRegions } from './asset-refs.js'
import { NOTES_PLUGIN_ID, NOTES_SCREEN_ID } from './contracts.js'
import { buildNoteDeepLinkTarget, normalizeVaultIdParam } from './sources.js'
import { normalizeNoteRelPath } from './vault.js'

export interface ExtractedMarkdownNoteLink {
  toVault: string
  toPath: string
  rawTarget: string
}

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const MARKDOWN_EXT_RE = /\.md$/i
const NOTE_DEEP_LINK_PREFIX = `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?`
const INLINE_LINK_RE =
  /(!)?\[(?:\\.|[^\]\\])*\]\((<[^>\n]+>|(?:[^()\n\\]|\\.|(?:\([^()\n]*\)))+)\)/g

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function isMarkdownUnsafePathChar(ch: string): boolean {
  const code = ch.charCodeAt(0)
  if (code <= 0x20 || code === 0x7f) return true
  return (
    ch === '(' ||
    ch === ')' ||
    ch === '#' ||
    ch === '?' ||
    ch === '%' ||
    ch === '<' ||
    ch === '>' ||
    ch === '[' ||
    ch === ']' ||
    ch === '"' ||
    ch === '`' ||
    ch === "'" ||
    ch === '\\'
  )
}

function percentEncodeCharUtf8(ch: string): string {
  let encoded = ''
  for (const byte of Buffer.from(ch, 'utf-8')) {
    encoded += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return encoded
}

function encodeMarkdownNoteRelPath(relPath: string): string {
  return relPath
    .split('/')
    .map((segment) => {
      if (segment === '.' || segment === '..') return segment
      let out = ''
      for (const ch of segment) {
        out += isMarkdownUnsafePathChar(ch) ? percentEncodeCharUtf8(ch) : ch
      }
      return out
    })
    .join('/')
}

function escapeMarkdownLinkLabel(label: string, fallback: string): string {
  const collapsed = label.replace(/[\r\n]+/g, ' ').trim()
  const effective = collapsed !== '' ? collapsed : fallback
  return effective.replace(/([\\[\]])/g, '\\$1')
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

  const fromDir = path.posix.dirname(fromRelPath)
  const baseSegments = fromDir === '.' ? [] : fromDir.split('/')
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

  if (resolved.length === 0) return null
  const candidate = resolved.join('/')
  if (!MARKDOWN_EXT_RE.test(candidate)) return null

  try {
    return normalizeNoteRelPath(candidate)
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
    const encodedRel = encodeMarkdownNoteRelPath(rawRel)
    return `[${safeLabel}](${encodedRel})`
  }

  const deepLink = buildNoteDeepLinkTarget(normToPath, normToVault)
  return `[${safeLabel}](${deepLink})`
}
