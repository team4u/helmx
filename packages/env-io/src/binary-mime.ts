/**
 * Shared magic-byte binary MIME sniffer and RFC 5987 safe `Content-Disposition` builder.
 *
 * Security invariants:
 * - Magic bytes are inspected first (never trusting caller-supplied `Content-Type` headers);
 * - Only verified magic-byte matches on the inline allowlist (`image/png`, `image/jpeg`, `image/gif`,
 *   `image/webp`, `image/avif`, `audio/*`, `video/*`, `application/pdf`) receive `inlineSafe: true`;
 * - Active markup (SVG, HTML, XML) is actively detected even behind spoofed extensions and is ALWAYS
 *   `inlineSafe: false` to prevent stored XSS;
 * - Informational extension fallbacks ALWAYS return `inlineSafe: false`.
 */

const SNIFF_HEADER_BYTES = 512

const INLINE_SAFE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
])

const NON_INLINE_EXT_MIME_MAP: Readonly<Record<string, string>> = {
  '.svg': 'image/svg+xml',
  '.svgz': 'image/svg+xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xhtml': 'application/xhtml+xml',
  '.xml': 'application/xml',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/plain',
  '.css': 'text/css',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export interface SniffedBinaryMime {
  mime: string
  inlineSafe: boolean
}

function stripControlChars(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code > 0x1f && code !== 0x7f) {
      out += value[i]!
    }
  }
  return out
}

function lowerExtensionOf(filename: string | undefined): string {
  if (!filename) return ''
  const slashIdx = Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\'))
  const base = slashIdx >= 0 ? filename.slice(slashIdx + 1) : filename
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx <= 0) return ''
  return base.slice(dotIdx).toLowerCase()
}

function matchesBytesAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (bytes.byteLength < offset + expected.length) return false
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[offset + i] !== expected[i]) return false
  }
  return true
}

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  const clampedEnd = Math.min(bytes.byteLength, end)
  let out = ''
  for (let i = start; i < clampedEnd; i += 1) {
    out += String.fromCharCode(bytes[i]!)
  }
  return out
}

function sniffIsoBmff(bytes: Uint8Array): SniffedBinaryMime | null {
  if (bytes.byteLength < 12) return null
  if (asciiSlice(bytes, 4, 8) !== 'ftyp') return null

  const boxSize =
    ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
  const scanLimit = Math.min(bytes.byteLength, boxSize >= 12 ? boxSize : 64, 64)
  const brands: string[] = [asciiSlice(bytes, 8, 12)]
  for (let offset = 16; offset + 4 <= scanLimit; offset += 4) {
    brands.push(asciiSlice(bytes, offset, offset + 4))
  }

  if (brands.some((brand) => brand === 'avif' || brand === 'avis')) {
    return { mime: 'image/avif', inlineSafe: true }
  }
  const major = brands[0]!
  if (major === 'M4A ' || major === 'M4B ') {
    return { mime: 'audio/mp4', inlineSafe: true }
  }
  if (major === 'qt  ') {
    return { mime: 'video/quicktime', inlineSafe: true }
  }
  const mp4Brands = new Set([
    'isom',
    'iso2',
    'iso5',
    'iso6',
    'mp41',
    'mp42',
    'M4V ',
    'avc1',
    'dash',
    'msnv',
    '3gp4',
    '3gp5',
  ])
  if (brands.some((brand) => mp4Brands.has(brand))) {
    return { mime: 'video/mp4', inlineSafe: true }
  }
  if (brands.some((brand) => brand === 'heic' || brand === 'heix' || brand === 'mif1')) {
    return { mime: 'image/heic', inlineSafe: false }
  }
  return null
}

function sniffActiveMarkup(bytes: Uint8Array): SniffedBinaryMime | null {
  if (bytes.byteLength === 0) return null
  let offset = 0
  // Skip optional UTF-8 BOM.
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    offset = 3
  }
  const head = asciiSlice(bytes, offset, offset + SNIFF_HEADER_BYTES).trimStart().toLowerCase()
  if (head === '') return null

  if (
    head.startsWith('<svg') ||
    ((head.startsWith('<?xml') || head.startsWith('<!doctype')) && head.includes('<svg'))
  ) {
    return { mime: 'image/svg+xml', inlineSafe: false }
  }
  if (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<script') ||
    head.startsWith('<head') ||
    head.startsWith('<body')
  ) {
    return { mime: 'text/html', inlineSafe: false }
  }
  if (head.startsWith('<?xml')) {
    return { mime: 'application/xml', inlineSafe: false }
  }
  return null
}

/** Whether a MIME type belongs to the strict inline-safe allowlist (excludes SVG/HTML/XML/text). */
export function isInlineSafeMime(mime: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (INLINE_SAFE_IMAGE_MIMES.has(base)) return true
  if (base === 'application/pdf') return true
  if (base.startsWith('audio/') || base.startsWith('video/')) return true
  return false
}

/**
 * Sniff a binary payload's MIME type from magic bytes first, falling back to non-inline extension hints.
 */
export function sniffBinaryMime(bytes: Uint8Array, filename?: string): SniffedBinaryMime {
  const lowerExt = lowerExtensionOf(filename)

  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A
  if (matchesBytesAt(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mime: 'image/png', inlineSafe: true }
  }

  // 2. JPEG: FF D8 FF
  if (matchesBytesAt(bytes, 0, [0xff, 0xd8, 0xff])) {
    return { mime: 'image/jpeg', inlineSafe: true }
  }

  // 3. GIF: GIF87a / GIF89a
  if (
    matchesBytesAt(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    matchesBytesAt(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return { mime: 'image/gif', inlineSafe: true }
  }

  // 4. RIFF containers: WebP / WAV / AVI
  if (bytes.byteLength >= 12 && asciiSlice(bytes, 0, 4) === 'RIFF') {
    const fourcc = asciiSlice(bytes, 8, 12)
    if (fourcc === 'WEBP') return { mime: 'image/webp', inlineSafe: true }
    if (fourcc === 'WAVE') return { mime: 'audio/wav', inlineSafe: true }
    if (fourcc === 'AVI ') return { mime: 'video/x-msvideo', inlineSafe: true }
  }

  // 5. PDF: %PDF-
  if (matchesBytesAt(bytes, 0, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return { mime: 'application/pdf', inlineSafe: true }
  }

  // 6. ISOBMFF: AVIF / MP4 / M4A / QuickTime / HEIC
  const iso = sniffIsoBmff(bytes)
  if (iso !== null) return iso

  // 7. WebM / Matroska EBML: 1A 45 DF A3
  if (matchesBytesAt(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    const headerAscii = asciiSlice(bytes, 0, 64).toLowerCase()
    if (headerAscii.includes('webm')) {
      return {
        mime: lowerExt === '.weba' ? 'audio/webm' : 'video/webm',
        inlineSafe: true,
      }
    }
    if (headerAscii.includes('matroska')) {
      return { mime: 'video/x-matroska', inlineSafe: true }
    }
  }

  // 8. OGG: OggS
  if (bytes.byteLength >= 4 && asciiSlice(bytes, 0, 4) === 'OggS') {
    return {
      mime: lowerExt === '.ogv' ? 'video/ogg' : 'audio/ogg',
      inlineSafe: true,
    }
  }

  // 9. FLAC: fLaC
  if (bytes.byteLength >= 4 && asciiSlice(bytes, 0, 4) === 'fLaC') {
    return { mime: 'audio/flac', inlineSafe: true }
  }

  // 10. MP3: ID3 tag or valid MPEG Layer III frame sync
  if (bytes.byteLength >= 3 && asciiSlice(bytes, 0, 3) === 'ID3') {
    return { mime: 'audio/mpeg', inlineSafe: true }
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0xff &&
    (bytes[1]! & 0xe0) === 0xe0 &&
    (bytes[1]! & 0x18) !== 0x08 &&
    (bytes[1]! & 0x06) === 0x02 &&
    (bytes[2]! & 0xf0) !== 0xf0 &&
    (bytes[2]! & 0x0c) !== 0x0c
  ) {
    return { mime: 'audio/mpeg', inlineSafe: true }
  }

  // 11. Active markup defense-in-depth (blocks SVG/HTML/XML masquerading as other extensions).
  const activeMarkup = sniffActiveMarkup(bytes)
  if (activeMarkup !== null) return activeMarkup

  // 12. Informational extension fallback — strictly `inlineSafe: false` without verified magic bytes.
  const extMime = NON_INLINE_EXT_MIME_MAP[lowerExt]
  if (extMime !== undefined) {
    return { mime: extMime, inlineSafe: false }
  }

  return { mime: 'application/octet-stream', inlineSafe: false }
}

/**
 * Build an RFC 5987 safe `Content-Disposition` header value with a pure-ASCII
 * fallback `filename` and UTF-8 `filename*` so Unicode filenames never fail
 * Fetch/Node `Headers` ByteString validation.
 */
export function buildSafeContentDisposition(filename: string, inline: boolean): string {
  const disposition = inline ? 'inline' : 'attachment'
  const cleaned = stripControlChars(filename).trim() || 'attachment.bin'
  let asciiFallback = ''
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i)
    const ch = cleaned[i]!
    if (code < 0x20 || code > 0x7e || ch === '"' || ch === '\\' || ch === ';') {
      asciiFallback += '_'
    } else {
      asciiFallback += ch
    }
  }
  const safeFallback = asciiFallback || 'attachment.bin'
  const encodedName = encodeURIComponent(cleaned).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `${disposition}; filename="${safeFallback}"; filename*=UTF-8''${encodedName}`
}
