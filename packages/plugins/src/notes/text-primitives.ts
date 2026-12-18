/**
 * Pure text primitives shared across `builtin:notes` server modules:
 * Markdown link recognition outside code regions, relative href decoding/resolution,
 * and CommonMark destination/label encoding.
 */
import { hasControlChar } from '../shared-helpers.js'

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
export const MARKDOWN_EXT_RE = /\.md$/i
export const INLINE_LINK_RE = /(!)?\[(?:\\.|[^\]\\])*\]\((<[^>\n]+>|(?:[^()\n\\]|\\.|(?:\([^()\n]*\)))+)\)/g

const UNSAFE_PATH_CHAR_RE = /[\x00-\x20\x7f()#?%<>[\]"`'\\]/

/** Strip fenced code blocks and inline code spans before scanning Markdown links. */
export function stripCodeRegions(markdown: string): string {
  const kept: string[] = []
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  for (const line of markdown.split('\n')) {
    const trimmed = line.replace(/^[ \t]*(?:>[ \t]?)*/, '')
    if (fenceChar !== null) {
      const m = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(trimmed)
      if (m && m[1]![0] === fenceChar && m[1]!.length >= fenceLen) {
        fenceChar = null
        fenceLen = 0
      }
      kept.push('')
      continue
    }
    const open = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(trimmed)
    if (open && (open[1]![0] === '~' || !(open[2] ?? '').includes('`'))) {
      fenceChar = open[1]![0] as '`' | '~'
      fenceLen = open[1]!.length
      kept.push('')
      continue
    }
    kept.push(line.replace(/(`+)([^\n]*?)\1/g, ''))
  }
  return kept.join('\n')
}

/** Number of `\n` code units inside `text[from, to)`; with LF-normalized sources this counts raw file line breaks. */
export function countLineBreaks(text: string, from: number, to: number): number {
  let count = 0
  for (let i = from; i < to; i += 1) if (text.charCodeAt(i) === 10) count += 1
  return count
}

/** Strip optional CommonMark destination title (`<target> "title"` / `target "title"`). */
export function stripMarkdownDestinationTitle(rawTarget: string): string {
  const trimmed = rawTarget.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('<')) {
    const closeIdx = trimmed.indexOf('>')
    if (closeIdx > 1) return trimmed.slice(1, closeIdx).trim()
  }
  const spaceIdx = trimmed.search(/\s/)
  return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
}

/** Resolve a relative Markdown href against `fromNotePath` into a Vault-relative POSIX path, or `null`. */
export function resolveRelativeHrefPath(fromNotePath: string, rawHref: string): string | null {
  const trimmed = rawHref.trim()
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('/') || URI_SCHEME_RE.test(trimmed)) return null
  const cleanHref = trimmed.split('#')[0]!.split('?')[0]!
  if (!cleanHref) return null

  let decoded: string
  try {
    decoded = decodeURIComponent(cleanHref)
  } catch {
    return null
  }
  if (!decoded || decoded.startsWith('/') || decoded.includes('\\') || hasControlChar(decoded)) return null

  const resolved = fromNotePath.split('/').slice(0, -1)
  for (const seg of decoded.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (resolved.length === 0) return null
      resolved.pop()
      continue
    }
    if (seg.startsWith('.')) return null
    resolved.push(seg)
  }
  return resolved.length > 0 ? resolved.join('/') : null
}

/** Percent-encode CommonMark-unsafe path characters per segment while keeping Unicode readable. */
export function encodeMarkdownLinkPath(relPath: string): string {
  return relPath
    .split('/')
    .map((segment) => {
      if (segment === '.' || segment === '..') return segment
      let out = ''
      for (const ch of segment) {
        if (!UNSAFE_PATH_CHAR_RE.test(ch)) {
          out += ch
          continue
        }
        for (const byte of Buffer.from(ch, 'utf-8')) {
          out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
        }
      }
      return out
    })
    .join('/')
}

/** Collapse link label to one line and escape `\`, `[`, `]`; blank labels fall back. */
export function escapeMarkdownLinkLabel(label: string, fallback: string): string {
  const collapsed = label.replace(/[\r\n]+/g, ' ').trim()
  return (collapsed || fallback).replace(/([\\[\]])/g, '\\$1')
}
