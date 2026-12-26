/**
 * Pure text primitives shared across `builtin:notes` server modules:
 * Markdown link recognition outside code regions, relative href decoding/resolution,
 * and CommonMark destination/label encoding.
 */
export const NOTES_IGNORED_DIR_NAMES: ReadonlySet<string> = new Set([
  'node_modules', 'dist', 'build', 'target', 'vendor', '__pycache__', '.next', 'coverage',
])
export const NOTES_ASSET_DIR = 'assets'
export const RESERVED_FOLDER_SEGMENTS: ReadonlySet<string> = new Set([...NOTES_IGNORED_DIR_NAMES, NOTES_ASSET_DIR])

export function deriveFilenameTitle(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf('/') + 1).replace(/\.md$/i, '') || relPath
}

export const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/
export const GFM_TABLE_DELIM_RE = /^\s*(?:\|?\s*:?-{1,}:?(?:\s*\|\s*:?-{1,}:?)+\s*\|?|\|\s*:?-{1,}:?\s*\|)\s*$/
export const isGfmTableRow = (line: string): boolean => {
  const t = line.trim()
  return t !== '' && t.includes('|') && t.replace(/\\\|/g, '').includes('|')
}

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
export const MARKDOWN_EXT_RE = /\.md$/i
export const INLINE_LINK_RE = /(!)?\[(?:\\.|[^\]\\])*\]\((<[^>\n]+>|(?:[^()\n\\]|\\.|(?:\([^()\n]*\)))+)\)/g

const UNSAFE_PATH_CHAR_RE = /[\x00-\x20\x7f()#?%<>[\]"`'\\]/g

export interface MarkdownFence { char: string; length: number }

export function advanceCodeFence(line: string, fence: MarkdownFence | null): MarkdownFence | null {
  const trimmed = line.replace(/^[ \t]*(?:>[ \t]?)*/, '')
  // The inline parser consumes one LF-delimited line, possibly still ending in CR.
  if (!fence && /[\r\n\u2028\u2029]/.test(trimmed)) return null
  return advanceLiteralFence(trimmed, fence)
}

// Headings and selection quotes recognize top-level fences only, without stripping blockquotes.
export function advanceLiteralFence(line: string, fence: MarkdownFence | null): MarkdownFence | null {
  const marker = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)
  if (!marker) return fence
  const run = marker[1]!
  const tail = line.slice(marker[0].length)
  if (fence) return run[0] === fence.char && run.length >= fence.length && /^[ \t]*$/.test(tail) ? null : fence
  if (run[0] === '`' && tail.includes('`')) return null
  return { char: run[0]!, length: run.length }
}

export const INLINE_CODE_RE = /(`+)([^\n]*?)\1/g

// Transform only the original source spans. Stripping code first shifts every later offset.
export function mapProse(markdown: string, transform: (text: string) => string, strip = false): string {
  let out = ''
  let start = 0
  let fence: MarkdownFence | null = null
  function code(index: number, text: string) {
    if (index > start) out += transform(markdown.slice(start, index))
    if (!strip) out += text
    start = index + text.length
  }
  for (const line of markdown.matchAll(/[^\r\n]+/g)) {
    const wasFenced = fence !== null
    fence = advanceCodeFence(line[0], fence)
    if (wasFenced || fence) code(line.index, line[0])
    else for (const match of line[0].matchAll(INLINE_CODE_RE)) code(line.index + match.index, match[0])
  }
  return out + transform(markdown.slice(start))
}

export const stripCodeRegions = (markdown: string): string => mapProse(markdown, text => text, true)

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
  if (!decoded || decoded.startsWith('/') || decoded.includes('\\') || /[\x00-\x1f\x7f]/.test(decoded)) return null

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
  return relPath.replace(UNSAFE_PATH_CHAR_RE, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
}

/** Collapse link label to one line and escape `\`, `[`, `]`; blank labels fall back. */
export function escapeMarkdownLinkLabel(label: string, fallback: string): string {
  const collapsed = label.replace(/[\r\n]+/g, ' ').trim()
  return (collapsed || fallback).replace(/([\\[\]])/g, '\\$1')
}

export function splitNoteLines(text: string): string[] {
  if (!text) return []
  const lines = text.split(/\r\n?|\n/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}
