/**
 * Pure text primitives shared across `builtin:notes` server modules
 * (`asset-refs`, `markdown-links`, `assets`, `sources`): control-char rejection for
 * identifiers and decoded hrefs, Markdown link recognition outside code regions,
 * relative href decoding + segment resolution, and CommonMark destination / label
 * encoding. Single source for the server side; plugin client bundles keep their own
 * contained copy (`client/`) because client roots cannot import from here.
 */

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const MARKDOWN_EXT_RE = /\.md$/i
const INLINE_LINK_RE =
  /(!)?\[(?:\\.|[^\]\\])*\]\((<[^>\n]+>|(?:[^()\n\\]|\\.|(?:\([^()\n]*\)))+)\)/g

export { URI_SCHEME_RE, MARKDOWN_EXT_RE, INLINE_LINK_RE }

/** True when the value contains any C0 control character or DEL. */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Strip fenced code blocks and inline code spans before scanning Markdown links
 * so code examples never count as live links / attachment references.
 */
export function stripCodeRegions(markdown: string): string {
  const lines = markdown.split('\n')
  const kept: string[] = []
  let activeFenceChar: '`' | '~' | null = null
  let activeFenceLen = 0

  for (const line of lines) {
    const trimmed = line.replace(/^[ \t]*(?:>[ \t]?)*/, '')
    if (activeFenceChar !== null) {
      const closeRe =
        activeFenceChar === '`'
          ? new RegExp(`^[ \\t]{0,3}\`{${activeFenceLen},}[ \\t]*$`)
          : new RegExp(`^[ \\t]{0,3}~{${activeFenceLen},}[ \\t]*$`)
      if (closeRe.test(trimmed)) {
        activeFenceChar = null
        activeFenceLen = 0
      }
      kept.push('')
      continue
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(trimmed)
    if (openMatch !== null) {
      const marker = openMatch[1]!
      const rest = openMatch[2] ?? ''
      const char = marker[0] as '`' | '~'
      if (char === '~' || !rest.includes('`')) {
        activeFenceChar = char
        activeFenceLen = marker.length
        kept.push('')
        continue
      }
    }
    kept.push(line.replace(/(`+)([^\n]*?)\1/g, ''))
  }
  return kept.join('\n')
}

/** Strip the optional CommonMark link destination title (`<target> "title"` / `target "title"`) down to the bare target. */
export function stripMarkdownDestinationTitle(rawTarget: string): string {
  const trimmed = rawTarget.trim()
  if (trimmed === '') return ''
  if (trimmed.startsWith('<')) {
    const closeIdx = trimmed.indexOf('>')
    if (closeIdx > 1) return trimmed.slice(1, closeIdx).trim()
  }
  const spaceIdx = trimmed.search(/\s/)
  return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
}

/**
 * Resolve a Markdown link `href` relative to `fromNotePath` (a normalized
 * Vault-relative POSIX note path) into a Vault-relative POSIX path, or `null` when
 * the href is external (URI scheme / root-absolute / pure anchor), malformed
 * (bad percent-encoding, backslash, control characters), hidden (any `.`-prefixed
 * segment), or escapes above the Vault root. Callers apply their own policy on the
 * returned path (`.md` note vs `assets/` attachment).
 */
export function resolveRelativeHrefPath(fromNotePath: string, rawHref: string): string | null {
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

  const resolved: string[] = fromNotePath.split('/').slice(0, -1)
  for (const seg of decoded.split('/')) {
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
  return resolved.join('/')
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

/**
 * Percent-encode characters that break CommonMark link destinations (` `, `(`, `)`,
 * `#`, `?`, `%`, brackets, quotes, control chars) per POSIX segment while keeping
 * readable Unicode characters intact. `.` / `..` segments pass through unchanged.
 */
export function encodeMarkdownLinkPath(relPath: string): string {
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

/** Collapse a link label to one line and escape the CommonMark-significant characters `\`, `[`, `]`; blank labels fall back. */
export function escapeMarkdownLinkLabel(label: string, fallback: string): string {
  const collapsed = label.replace(/[\r\n]+/g, ' ').trim()
  const effective = collapsed !== '' ? collapsed : fallback
  return effective.replace(/([\\[\]])/g, '\\$1')
}
