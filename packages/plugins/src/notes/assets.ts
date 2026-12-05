/**
 * Safe binary asset storage, magic-byte MIME sniffing, streaming upload guards,
 * XSS-safe download response construction, and relative Markdown link helpers
 * for `builtin:notes`.
 *
 * Security invariants:
 * - All Vault attachments live strictly under `assets/` (`assets/...`); any path
 *   outside `assets/`, hidden segment (`.` prefix), traversal, backslash, Windows
 *   drive prefix, NUL byte, or `.md` extension is rejected with `400 validation_error`.
 * - Every filesystem read, write, list, and delete goes through the host `ScopedNodeFs`,
 *   whose canonical containment keeps symlinks from escaping the Vault root
 *   (`403 notes_path_escape` after error mapping); symlink leaves are rejected on
 *   stream reads and deletes (`noFollow` / `rejectSymlink`).
 * - MIME classification inspects magic bytes first and never trusts client-supplied
 *   `Content-Type`; SVG, HTML, XML, JS, CSS, `text/*`, and unknown types are
 *   strictly `inlineSafe: false` and forced to `application/octet-stream` +
 *   `Content-Disposition: attachment` (preventing both stored XSS and kernel
 *   `text/*` redaction stream length mismatches on binary/non-UTF-8 downloads).
 * - Notice: all JSON Schema `description` fields remain plain English (no Chinese)
 *   to satisfy `plugin-display-metadata.test.ts` execution-copy invariants.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  HelmxError,
  type EnvScanTreeOptions,
  type EnvScanTreeResult,
  type ScopedFsBinaryStreamResult,
  type ScopedNodeFs,
  type TargetPathRef,
} from '@helmx/protocol'
import { extractNoteAssetReferences } from './asset-refs.js'
import { VAULT_ID_PARAM_SCHEMA } from './contracts.js'
import { parseNoteMarkdown } from './frontmatter.js'
import { hasControlChar } from '../shared-helpers.js'
import { MARKDOWN_EXT_RE, encodeMarkdownLinkPath, escapeMarkdownLinkLabel } from './text-primitives.js'
import {
  normalizeNoteRelPath,
  readVaultNoteWithFs,
  scanVaultAssetReferencesWithFs,
} from './vault.js'

export const NOTES_ASSET_DIR = 'assets' as const
export const NOTES_MAX_ASSET_BYTES = 20 * 1024 * 1024
export const NOTES_MAX_SCAN_ASSETS = 2000

const MAX_REL_PATH_LENGTH = 512
const MAX_SAFE_FILENAME_UTF8_BYTES = 160
const MAX_EXTENSION_UTF8_BYTES = 24
const SNIFF_HEADER_BYTES = 512
const MAX_COLLISION_ATTEMPTS = 10_000

const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const WINDOWS_UNSAFE_CHARS_RE = /[<>:"/\\|?*]/g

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

export interface SniffedAssetMime {
  mime: string
  inlineSafe: boolean
}

export interface NoteAssetSummary {
  path: string
  name: string
  mime: string
  inlineSafe: boolean
  size: number
  modifiedAt: number
  existsOnDisk?: boolean
  referencedBy?: string[]
}

export interface ListVaultAssetsInput {
  vault?: string
  notePath?: string
  includeReferences?: boolean
}

export interface NotesListAssetsResult {
  vaultDir: string
  assets: NoteAssetSummary[]
  referenceScanComplete?: boolean
}

export interface WriteVaultAssetInput {
  filename: string
  bytes: Uint8Array
  notePath?: string
  now?: Date
}

export interface WriteVaultAssetResult extends NoteAssetSummary {
  sha256: string
  relativePath?: string
  markdownLink?: string
}

export interface ReadVaultAssetResult extends NoteAssetSummary {
  bytes: Uint8Array
  sha256: string
}

export interface ImportVaultAssetInput {
  vault?: string
  sourcePath: string
  filename?: string
  notePath?: string
  now?: Date
}

export interface DeleteVaultAssetResult {
  path: string
  deleted: true
}

export interface DeleteVaultAssetInput {
  vault?: string
  path: string
  force?: boolean
}

export const NOTE_ASSET_SUMMARY_SCHEMA = {
  type: 'object',
  required: ['path', 'name', 'mime', 'inlineSafe', 'size', 'modifiedAt'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'POSIX relative path under assets/ inside the Vault' },
    name: { type: 'string', description: 'Stored asset filename basename' },
    mime: { type: 'string', description: 'Sniffed MIME type of the asset' },
    inlineSafe: { type: 'boolean', description: 'Whether the asset is safe for inline browser display' },
    size: { type: 'integer', description: 'Asset file size in bytes' },
    modifiedAt: { type: 'number', description: 'Last modified timestamp in epoch milliseconds' },
    existsOnDisk: {
      type: 'boolean',
      description: 'Whether the referenced asset currently exists inside assets/',
    },
    referencedBy: {
      type: 'array',
      items: { type: 'string' },
      description: 'Note paths referencing this asset when includeReferences is requested',
    },
  },
} as const

export const LIST_ASSETS_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    vault: VAULT_ID_PARAM_SCHEMA,
    notePath: {
      type: 'string',
      minLength: 1,
      description: 'Optional note path to inspect only attachments referenced by that note',
    },
    includeReferences: {
      type: 'boolean',
      description: 'When true, include referencing note paths and full-vault scan completeness',
    },
  },
  additionalProperties: false,
} as const

export const LIST_ASSETS_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['assets'],
  additionalProperties: false,
  properties: {
    vaultDir: { type: 'string', description: 'Effective local Vault root directory path' },
    assets: {
      type: 'array',
      items: NOTE_ASSET_SUMMARY_SCHEMA,
      description: 'Visible binary assets under assets/ ordered newest first (or document order for notePath)',
    },
    referenceScanComplete: {
      type: 'boolean',
      description: 'Whether full-vault note reference scan completed without skipped or limit-capped files',
    },
  },
} as const

export const IMPORT_ASSET_INPUT_SCHEMA = {
  type: 'object',
  required: ['sourcePath'],
  additionalProperties: false,
  properties: {
    vault: VAULT_ID_PARAM_SCHEMA,
    sourcePath: {
      type: 'string',
      minLength: 1,
      description: 'Absolute local filesystem path of the regular file to import into Vault assets/',
    },
    filename: {
      type: 'string',
      minLength: 1,
      description: 'Optional target filename override (defaults to the source file basename)',
    },
    notePath: {
      type: 'string',
      minLength: 1,
      description: 'Optional Vault-relative Markdown note path used to compute a relative Markdown link',
    },
  },
} as const

export const IMPORT_ASSET_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['path', 'name', 'mime', 'inlineSafe', 'size', 'sha256', 'modifiedAt'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'Allocated POSIX relative path under assets/ inside the Vault' },
    name: { type: 'string', description: 'Stored asset filename basename' },
    mime: { type: 'string', description: 'Sniffed MIME type of the stored asset' },
    inlineSafe: { type: 'boolean', description: 'Whether the asset is safe for inline browser display' },
    size: { type: 'integer', description: 'Stored asset file size in bytes' },
    sha256: { type: 'string', description: 'SHA-256 hex digest of the stored asset bytes' },
    modifiedAt: { type: 'number', description: 'Last modified timestamp in epoch milliseconds' },
    relativePath: {
      type: 'string',
      description: 'Encoded POSIX relative path from notePath to the stored asset when notePath is provided',
    },
    markdownLink: {
      type: 'string',
      description: 'Ready-to-insert Markdown image or file link when notePath is provided',
    },
  },
} as const

export const DELETE_ASSET_INPUT_SCHEMA = {
  type: 'object',
  required: ['path'],
  additionalProperties: false,
  properties: {
    vault: VAULT_ID_PARAM_SCHEMA,
    path: {
      type: 'string',
      minLength: 1,
      description: 'Vault-relative POSIX asset path under assets/ to delete',
    },
    force: {
      type: 'boolean',
      description: 'Bypass full-vault reference protection and delete the asset unconditionally',
    },
  },
} as const

export const DELETE_ASSET_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['path', 'deleted'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'Deleted Vault-relative POSIX asset path' },
    deleted: { type: 'boolean', description: 'Always true on successful asset deletion' },
  },
} as const

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code
}

function sha256HexBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function assetEscapeError(relPath: string): HelmxError {
  return new HelmxError(
    'notes_path_escape',
    `Asset path '${relPath}' escapes the Notes Vault assets boundary`,
    403,
    { path: relPath },
  )
}

function assetTooLargeError(maxBytes: number, details?: Record<string, unknown>): HelmxError {
  return new HelmxError(
    'notes_asset_too_large',
    `Asset exceeds the ${maxBytes}-byte limit`,
    413,
    { maxBytes, ...details },
  )
}

/**
 * Validate and normalize a Vault-relative binary asset path.
 * Strictly requires `assets/...` (POSIX relative, no `..`, no leading `/`, no `\`,
 * no NUL or control chars, no Windows drive prefix, no hidden segments, no `.md`).
 */
export function normalizeAssetRelPath(
  rawPath: string,
  options: { allowAnyVaultFolder?: boolean } = {},
): string {
  if (typeof rawPath !== 'string') {
    throw new HelmxError('validation_error', 'Asset path must be a string', 400)
  }
  const trimmed = rawPath.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_REL_PATH_LENGTH ||
    hasControlChar(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new HelmxError(
      'validation_error',
      `Invalid Vault-relative asset path: '${rawPath}'`,
      400,
      { path: rawPath },
    )
  }

  const segments = trimmed.split('/')
  if (options.allowAnyVaultFolder !== true && (segments.length < 2 || segments[0] !== NOTES_ASSET_DIR)) {
    throw new HelmxError(
      'validation_error',
      `Asset path must reside strictly under '${NOTES_ASSET_DIR}/': '${rawPath}'`,
      400,
      { path: rawPath },
    )
  }

  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new HelmxError(
        'validation_error',
        `Illegal or hidden path segment in asset path: '${rawPath}'`,
        400,
        { path: rawPath, segment: seg },
      )
    }
  }

  const normalized = segments.join('/')
  if (MARKDOWN_EXT_RE.test(normalized)) {
    throw new HelmxError(
      'validation_error',
      `Markdown (.md) files are managed as notes, not binary assets: '${normalized}'`,
      400,
      { path: normalized },
    )
  }
  return normalized
}

function truncateUtf8(str: string, maxBytes: number): string {
  if (Buffer.byteLength(str, 'utf-8') <= maxBytes) return str
  let out = ''
  let bytes = 0
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf-8')
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out
}

function splitFilenameStemAndExt(filename: string): { stem: string; ext: string } {
  const lastDot = filename.lastIndexOf('.')
  if (lastDot > 0 && lastDot < filename.length - 1) {
    return {
      stem: filename.slice(0, lastDot),
      ext: filename.slice(lastDot),
    }
  }
  return { stem: filename, ext: '' }
}

/**
 * Sanitize an untrusted upload filename into a cross-platform safe basename.
 * Preserves Unicode letters, spaces (collapsed), and parentheses while stripping
 * directory components, control chars, Windows-unsafe chars, leading dots, and
 * neutralizing Windows reserved basenames. Throws `400 validation_error` for `.md`.
 */
export function sanitizeAssetFilename(rawName: string): string {
  if (typeof rawName !== 'string') {
    return 'attachment.bin'
  }

  const baseSegment = rawName.split(/[\\/]/).pop() ?? ''
  let cleaned = stripControlChars(baseSegment)
    .replace(WINDOWS_UNSAFE_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.\s]+$/g, '')

  if (MARKDOWN_EXT_RE.test(cleaned)) {
    throw new HelmxError(
      'validation_error',
      `Markdown (.md) files cannot be uploaded as binary assets: '${rawName}'`,
      400,
      { filename: rawName },
    )
  }

  // Strip leading dots and surrounding spaces repeatedly until stable (e.g. ". .foo.png" -> "foo.png").
  for (;;) {
    const next = cleaned.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '')
    if (next === cleaned) break
    cleaned = next
  }

  if (cleaned === '') {
    return 'attachment.bin'
  }

  if (MARKDOWN_EXT_RE.test(cleaned)) {
    throw new HelmxError(
      'validation_error',
      `Markdown (.md) files cannot be uploaded as binary assets: '${rawName}'`,
      400,
      { filename: rawName },
    )
  }

  const firstDot = cleaned.indexOf('.')
  const leadingStem = firstDot === -1 ? cleaned : cleaned.slice(0, firstDot)
  if (WINDOWS_RESERVED_BASENAME_RE.test(leadingStem)) {
    cleaned = `file-${cleaned}`
  }

  if (Buffer.byteLength(cleaned, 'utf-8') > MAX_SAFE_FILENAME_UTF8_BYTES) {
    const { stem, ext } = splitFilenameStemAndExt(cleaned)
    const safeExt =
      ext !== '' && Buffer.byteLength(ext, 'utf-8') <= MAX_EXTENSION_UTF8_BYTES ? ext : ''
    const stemBudget = Math.max(1, MAX_SAFE_FILENAME_UTF8_BYTES - Buffer.byteLength(safeExt, 'utf-8'))
    const truncatedStem = truncateUtf8(stem, stemBudget).replace(/[.\s]+$/g, '') || 'attachment'
    cleaned = `${truncatedStem}${safeExt}`
  }

  if (MARKDOWN_EXT_RE.test(cleaned)) {
    throw new HelmxError(
      'validation_error',
      `Markdown (.md) files cannot be uploaded as binary assets: '${rawName}'`,
      400,
      { filename: rawName },
    )
  }

  return cleaned
}

function formatDateParts(date: Date): { monthFolder: string; timestampPrefix: string } {
  const yyyy = String(date.getFullYear()).padStart(4, '0')
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return {
    monthFolder: `${yyyy}-${mm}`,
    timestampPrefix: `${yyyy}${mm}${dd}-${hh}${mi}${ss}`,
  }
}

/**
 * Compute the CommonMark-encoded POSIX relative path from `noteRelPath` to `assetRelPath`.
 * Example: `('inbox/2026-12/note.md', 'assets/2026-12/arch (1).png')` -> `'../../assets/2026-12/arch%20%281%29.png'`.
 */
export function computeRelativeAssetPath(noteRelPath: string, assetRelPath: string): string {
  const normalizedNote = normalizeNoteRelPath(noteRelPath)
  const normalizedAsset = normalizeAssetRelPath(assetRelPath)
  const noteDir = path.posix.dirname(normalizedNote)
  const rawRel = path.posix.relative(noteDir, normalizedAsset)
  return encodeMarkdownLinkPath(rawRel)
}

/**
 * Build a relative CommonMark image or file link from `noteRelPath` to `assetRelPath`.
 * Returns `![safeLabel](encodedRelPath)` when `isImage` is true, or
 * `[safeLabel](encodedRelPath)` for non-image / non-inline-safe files.
 */
export function buildRelativeAssetMarkdownLink(
  noteRelPath: string,
  assetRelPath: string,
  label: string,
  isImage: boolean,
): string {
  const normalizedAsset = normalizeAssetRelPath(assetRelPath)
  const encodedRelPath = computeRelativeAssetPath(noteRelPath, normalizedAsset)
  const safeLabel = escapeMarkdownLinkLabel(label, path.posix.basename(normalizedAsset))
  return isImage ? `![${safeLabel}](${encodedRelPath})` : `[${safeLabel}](${encodedRelPath})`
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

function sniffIsoBmff(bytes: Uint8Array): SniffedAssetMime | null {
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

function sniffActiveMarkup(bytes: Uint8Array): SniffedAssetMime | null {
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

export function isInlineSafeMime(mime: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (INLINE_SAFE_IMAGE_MIMES.has(base)) return true
  if (base === 'application/pdf') return true
  if (base.startsWith('audio/') || base.startsWith('video/')) return true
  return false
}

/**
 * Sniff an asset's MIME type from its raw bytes first (never trusting client
 * `Content-Type` headers). Only verified magic-byte matches on the inline
 * allowlist (`image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`,
 * `audio/*`, `video/*`, `application/pdf`) receive `inlineSafe: true`.
 */
export function sniffAssetMime(bytes: Uint8Array, filename: string): SniffedAssetMime {
  const lowerExt = path.posix.extname(filename).toLowerCase()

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

  // 6. ISOBMFF: AVIF / MP4 / M4A / QuickTime
  const iso = sniffIsoBmff(bytes)
  if (iso !== null) return iso

  // 7. WebM / EBML: 1A 45 DF A3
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
 * fallback `filename` and UTF-8 `filename*` so Unicode/Chinese filenames never
 * crash Node `Headers` ByteString validation.
 */
export function buildAssetContentDisposition(filename: string, inline: boolean): string {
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

function matchesIfNoneMatch(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (typeof ifNoneMatch !== 'string' || ifNoneMatch.trim() === '') return false
  for (const part of ifNoneMatch.split(',')) {
    const token = part.trim()
    if (token === '*') return true
    const normalized = token.startsWith('W/') ? token.slice(2).trim() : token
    if (normalized === etag) return true
  }
  return false
}

/**
 * Construct an HTTP `Response` for serving or downloading a Vault asset.
 * - Supports strong `ETag: "<sha256>"` and `304 Not Modified` on `If-None-Match`;
 * - Always sets `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-cache`;
 * - Forces `Content-Type: application/octet-stream` and `Content-Disposition: attachment`
 *   whenever `options.download === true` OR `!asset.inlineSafe` (preventing XSS and
 *   bypassing Helmx kernel `text/*` response redaction streams for raw downloads).
 */
export function buildAssetDownloadResponse(
  asset: ReadVaultAssetResult,
  options: { download?: boolean; ifNoneMatch?: string | null } = {},
): Response {
  const etag = `"${asset.sha256}"`
  if (matchesIfNoneMatch(options.ifNoneMatch, etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        etag,
        'cache-control': 'private, no-cache',
        'x-content-type-options': 'nosniff',
      },
    })
  }

  const forceDownload = options.download === true || !asset.inlineSafe || !isInlineSafeMime(asset.mime)
  const contentType = forceDownload ? 'application/octet-stream' : asset.mime
  const contentDisposition = buildAssetContentDisposition(asset.name, !forceDownload)

  const body = new Uint8Array(new ArrayBuffer(asset.bytes.byteLength))
  body.set(asset.bytes)

  return new Response(body, {
    status: 200,
    headers: {
      'content-type': contentType,
      'content-length': String(body.byteLength),
      'content-disposition': contentDisposition,
      etag,
      'cache-control': 'private, no-cache',
      'x-content-type-options': 'nosniff',
    },
  })
}

/**
 * Stream-read a raw binary HTTP upload body chunk-by-chunk from `request.body.getReader()`,
 * rejecting upfront on oversized `Content-Length` and aborting immediately with
 * `413 notes_asset_too_large` as soon as cumulative bytes exceed `maxBytes`.
 * Never invokes `request.formData()`.
 */
export async function readAssetUploadStreamWithLimit(
  request: Request,
  maxBytes: number = NOTES_MAX_ASSET_BYTES,
): Promise<Uint8Array> {
  const declaredHeader = request.headers.get('content-length')
  if (declaredHeader !== null && declaredHeader.trim() !== '') {
    const declared = Number(declaredHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel().catch(() => {})
      throw assetTooLargeError(maxBytes, { declaredBytes: declared })
    }
  }

  if (request.body === null) {
    return new Uint8Array(0)
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw assetTooLargeError(maxBytes)
      }
      chunks.push(value)
    }
  } catch (err) {
    if (!(err instanceof HelmxError && err.code === 'notes_asset_too_large')) {
      await reader.cancel(err).catch(() => {})
    }
    throw err
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Reader already released or closed.
    }
  }

  const out = new Uint8Array(new ArrayBuffer(totalBytes))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

const ASSET_SNIFF_CONCURRENCY = 8
export interface VaultAssetFsLockDeps {
  withTargetLock<T>(
    target: TargetPathRef,
    fn: () => Promise<T>,
    opts?: { signal?: AbortSignal },
  ): Promise<T>
  signal?: AbortSignal
}

export type ScanNodeTreeFn = (
  nodeId: string,
  rootPath: string,
  opts?: EnvScanTreeOptions,
  signal?: AbortSignal,
) => Promise<EnvScanTreeResult>

function mapScopedFsAssetError(err: unknown, relPath?: string): never {
  if (err instanceof HelmxError) {
    if (err.code === 'path_escape') {
      throw new HelmxError(
        'notes_path_escape',
        err.message,
        403,
        { ...(err.details ?? {}), ...(relPath !== undefined ? { path: relPath } : {}) },
      )
    }
    if (err.code === 'payload_too_large') {
      throw assetTooLargeError(NOTES_MAX_ASSET_BYTES, {
        ...(err.details ?? {}),
        ...(relPath !== undefined ? { path: relPath } : {}),
      })
    }
    if (err.code === 'is_directory' || err.code === 'not_a_directory') {
      throw new HelmxError(
        'validation_error',
        err.message,
        400,
        { ...(err.details ?? {}), ...(relPath !== undefined ? { path: relPath } : {}) },
      )
    }
    throw err
  }
  throw err
}

/**
 * Open a streaming binary reader for an existing Vault asset via `ScopedNodeFs.openBinaryStream`
 * (`1 MiB` chunks, magic-byte MIME sniffed from headBytes, `noFollow: true` symlink rejection).
 */
export async function openVaultAssetStreamWithFs(
  fs: ScopedNodeFs,
  rawPath: string,
  options: { allowAnyVaultFolder?: boolean; signal?: AbortSignal } = {},
): Promise<{ relPath: string; streamRes: ScopedFsBinaryStreamResult }> {
  const relPath = normalizeAssetRelPath(rawPath, {
    allowAnyVaultFolder: options.allowAnyVaultFolder,
  })
  let streamRes: ScopedFsBinaryStreamResult
  try {
    streamRes = await fs.openBinaryStream(relPath, {
      maxBytes: NOTES_MAX_ASSET_BYTES,
      signal: options.signal,
    })
  } catch (err) {
    mapScopedFsAssetError(err, relPath)
  }
  return { relPath, streamRes }
}

/**
 * Construct a streaming HTTP `Response` from `ScopedFsBinaryStreamResult` with zero
 * full-file heap buffering (uses strong `"<sha256>"` ETag when full file fits in
 * `headBytes`, or streaming weak ETag for larger files; honors `If-None-Match` -> `304`
 * and closes the underlying reader cleanly).
 */
export async function buildAssetStreamDownloadResponse(
  streamRes: ScopedFsBinaryStreamResult,
  relPath: string,
  options: { download?: boolean; ifNoneMatch?: string | null } = {},
): Promise<Response> {
  const name = path.posix.basename(relPath)
  const headHash = sha256HexBytes(streamRes.headBytes)
  const etag =
    streamRes.headBytes.byteLength === streamRes.size
      ? `"${headHash}"`
      : `W/"${streamRes.size}-${Math.round(streamRes.mtimeMs)}-${headHash.slice(0, 16)}"`

  if (matchesIfNoneMatch(options.ifNoneMatch, etag)) {
    await streamRes.close()
    return new Response(null, {
      status: 304,
      headers: {
        etag,
        'cache-control': 'private, no-cache',
        'x-content-type-options': 'nosniff',
      },
    })
  }

  const forceDownload =
    options.download === true || !streamRes.inlineSafe || !isInlineSafeMime(streamRes.mimeType)
  const contentType = forceDownload ? 'application/octet-stream' : streamRes.mimeType
  const contentDisposition = buildAssetContentDisposition(name, !forceDownload)

  return new Response(streamRes.stream, {
    status: 200,
    headers: {
      'content-type': contentType,
      'content-length': String(streamRes.size),
      'content-disposition': contentDisposition,
      etag,
      'cache-control': 'private, no-cache',
      'x-content-type-options': 'nosniff',
    },
  })
}

async function allocateAssetRelPathWithFs(
  fs: ScopedNodeFs,
  safeName: string,
  now: Date,
  signal?: AbortSignal,
): Promise<string> {
  const { stem, ext } = splitFilenameStemAndExt(safeName)
  const { monthFolder, timestampPrefix } = formatDateParts(now)
  const baseDirRel = `${NOTES_ASSET_DIR}/${monthFolder}`

  for (let attempt = 1; attempt <= MAX_COLLISION_ATTEMPTS; attempt += 1) {
    const suffix = attempt === 1 ? '' : `-${attempt}`
    const candidateRel = normalizeAssetRelPath(`${baseDirRel}/${timestampPrefix}-${stem}${suffix}${ext}`)
    try {
      await fs.stat(candidateRel, signal)
      // Slot exists; try next suffix.
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'not_found') {
        return candidateRel
      }
      mapScopedFsAssetError(err, candidateRel)
    }
  }

  const randomSuffix = randomUUID().slice(0, 8)
  const fallbackRel = normalizeAssetRelPath(`${baseDirRel}/${timestampPrefix}-${stem}-${randomSuffix}${ext}`)
  try {
    await fs.stat(fallbackRel, signal)
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') {
      return fallbackRel
    }
    mapScopedFsAssetError(err, fallbackRel)
  }
  throw new HelmxError('conflict', `Unable to allocate a free asset filename for '${safeName}'`, 409, {
    filename: safeName,
  })
}

/**
 * Write a binary asset into `assets/YYYY-MM/YYYYMMDD-HHmmss-<safe-name>` on any local
 * or remote Vault via `ScopedNodeFs.writeBinary` inside `withTargetLock`.
 */
export async function writeVaultAssetWithFs(
  fs: ScopedNodeFs,
  input: WriteVaultAssetInput,
  deps: VaultAssetFsLockDeps,
): Promise<WriteVaultAssetResult> {
  if (!(input.bytes instanceof Uint8Array)) {
    throw new HelmxError('validation_error', 'Asset bytes must be a Uint8Array', 400)
  }
  if (input.bytes.byteLength > NOTES_MAX_ASSET_BYTES) {
    throw assetTooLargeError(NOTES_MAX_ASSET_BYTES, { size: input.bytes.byteLength })
  }

  const safeName = sanitizeAssetFilename(input.filename)
  const normalizedNotePath =
    input.notePath !== undefined ? normalizeNoteRelPath(input.notePath) : undefined
  const now = input.now ?? new Date()
  const { monthFolder } = formatDateParts(now)

  let canonRoot: string
  try {
    canonRoot = await fs.canonicalRoot(deps.signal)
  } catch (err) {
    mapScopedFsAssetError(err)
  }

  const monthLockKey = `${canonRoot}/${NOTES_ASSET_DIR}/${monthFolder}`
  return deps.withTargetLock(
    { nodeId: fs.nodeId, path: monthLockKey },
    async () => {
      const candidateRel = await allocateAssetRelPathWithFs(fs, safeName, now, deps.signal)
      let written
      try {
        written = await fs.writeBinary(candidateRel, input.bytes, {
          maxBytes: NOTES_MAX_ASSET_BYTES,
          mkdirParents: true,
          signal: deps.signal,
        })
      } catch (err) {
        mapScopedFsAssetError(err, candidateRel)
      }

      const storedName = path.posix.basename(candidateRel)
      const sniffed = sniffAssetMime(input.bytes, storedName)

      let relativePath: string | undefined
      let markdownLink: string | undefined
      if (normalizedNotePath !== undefined) {
        relativePath = computeRelativeAssetPath(normalizedNotePath, candidateRel)
        const isSafeInlineImage = sniffed.inlineSafe && sniffed.mime.startsWith('image/')
        markdownLink = buildRelativeAssetMarkdownLink(
          normalizedNotePath,
          candidateRel,
          safeName,
          isSafeInlineImage,
        )
      }

      return {
        path: candidateRel,
        name: storedName,
        mime: sniffed.mime,
        inlineSafe: sniffed.inlineSafe,
        size: written.size,
        sha256: written.sha256,
        modifiedAt: Math.round(written.mtimeMs),
        ...(relativePath !== undefined ? { relativePath } : {}),
        ...(markdownLink !== undefined ? { markdownLink } : {}),
      }
    },
    { signal: deps.signal },
  )
}

/**
 * Import an existing local regular file into `assets/` of any local or remote Vault via `ScopedNodeFs`.
 */
export async function importVaultAssetWithFs(
  fs: ScopedNodeFs,
  input: ImportVaultAssetInput,
  deps: VaultAssetFsLockDeps,
): Promise<WriteVaultAssetResult> {
  if (typeof input.sourcePath !== 'string') {
    throw new HelmxError('validation_error', 'sourcePath must be a string', 400)
  }
  const trimmedSource = input.sourcePath.trim()
  if (trimmedSource === '' || trimmedSource.includes('\0') || !path.isAbsolute(trimmedSource)) {
    throw new HelmxError(
      'validation_error',
      `sourcePath must be an absolute local file path: '${input.sourcePath}'`,
      400,
      { sourcePath: input.sourcePath },
    )
  }

  const sourceAbs = path.resolve(trimmedSource)
  const sourceBase = path.basename(sourceAbs)
  if (MARKDOWN_EXT_RE.test(sourceBase)) {
    throw new HelmxError(
      'validation_error',
      `Markdown (.md) files cannot be imported as binary assets: '${sourceAbs}'`,
      400,
      { sourcePath: sourceAbs },
    )
  }

  const effectiveFilename = input.filename !== undefined ? input.filename : sourceBase
  sanitizeAssetFilename(effectiveFilename)

  // Verify target node is online upfront before reading local disk.
  try {
    await fs.canonicalRoot(deps.signal)
  } catch (err) {
    mapScopedFsAssetError(err)
  }

  let info
  try {
    info = await stat(sourceAbs)
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
      throw new HelmxError('not_found', `Source file not found: '${sourceAbs}'`, 404, {
        sourcePath: sourceAbs,
      })
    }
    throw err
  }

  if (!info.isFile()) {
    throw new HelmxError(
      'validation_error',
      `Source path is not a regular file: '${sourceAbs}'`,
      400,
      { sourcePath: sourceAbs },
    )
  }
  if (info.size > NOTES_MAX_ASSET_BYTES) {
    throw assetTooLargeError(NOTES_MAX_ASSET_BYTES, {
      sourcePath: sourceAbs,
      size: info.size,
    })
  }

  const rawBuf = await readFile(sourceAbs)
  if (rawBuf.byteLength > NOTES_MAX_ASSET_BYTES) {
    throw assetTooLargeError(NOTES_MAX_ASSET_BYTES, {
      sourcePath: sourceAbs,
      size: rawBuf.byteLength,
    })
  }

  const bytes = new Uint8Array(new ArrayBuffer(rawBuf.byteLength))
  bytes.set(rawBuf)

  return writeVaultAssetWithFs(
    fs,
    {
      filename: effectiveFilename,
      bytes,
      ...(input.notePath !== undefined ? { notePath: input.notePath } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    },
    deps,
  )
}

async function sniffAssetSummaryWithFs(
  fs: ScopedNodeFs,
  relPath: string,
  signal?: AbortSignal,
): Promise<NoteAssetSummary | null> {
  const name = path.posix.basename(relPath)
  try {
    const streamRes = await fs.openBinaryStream(relPath, {
      maxBytes: NOTES_MAX_ASSET_BYTES,
      chunkBytes: 4096,
      signal,
    })
    await streamRes.close()
    return {
      path: relPath,
      name,
      mime: streamRes.mimeType,
      inlineSafe: streamRes.inlineSafe,
      size: streamRes.size,
      modifiedAt: Math.round(streamRes.mtimeMs),
    }
  } catch (err) {
    if (err instanceof HelmxError && (err.code === 'node_offline' || err.code === 'aborted')) {
      throw err
    }
    return null
  }
}

/**
 * List visible non-Markdown assets under `assets/` in any local or remote Vault using
 * `scanNodeTree` + head-only `openBinaryStream` MIME sniffing (zero full-file transfers!).
 */
export async function listVaultAssetsWithFs(
  fs: ScopedNodeFs,
  scanNodeTree: ScanNodeTreeFn,
  options: { signal?: AbortSignal } = {},
): Promise<NoteAssetSummary[]> {
  const { signal } = options
  if (signal?.aborted) return []

  let assetsStat
  try {
    assetsStat = await fs.stat(NOTES_ASSET_DIR, signal)
  } catch (err) {
    if (err instanceof HelmxError && (err.code === 'not_found' || err.code === 'path_escape')) {
      return []
    }
    mapScopedFsAssetError(err, NOTES_ASSET_DIR)
  }
  if (assetsStat.kind !== 'directory') return []

  let tree
  try {
    tree = await scanNodeTree(
      fs.nodeId,
      assetsStat.path,
      { ignoreHidden: true, maxEntries: NOTES_MAX_SCAN_ASSETS },
      signal,
    )
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') return []
    mapScopedFsAssetError(err, NOTES_ASSET_DIR)
  }
  if (signal?.aborted) return []

  const candidates = tree.entries
    .map((entry) => ({
      relPath: `${NOTES_ASSET_DIR}/${entry.relPath}`,
      size: entry.size,
    }))
    .filter((entry) => {
      if (entry.size > NOTES_MAX_ASSET_BYTES) return false
      if (MARKDOWN_EXT_RE.test(entry.relPath)) return false
      try {
        normalizeAssetRelPath(entry.relPath)
        return true
      } catch {
        return false
      }
    })

  const results: NoteAssetSummary[] = []
  let nextIdx = 0
  const workerCount = Math.min(ASSET_SNIFF_CONCURRENCY, candidates.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < candidates.length) {
        if (signal?.aborted) return
        const idx = nextIdx
        nextIdx += 1
        const summary = await sniffAssetSummaryWithFs(fs, candidates[idx]!.relPath, signal)
        if (summary !== null) results.push(summary)
      }
    }),
  )
  if (signal?.aborted) return []

  results.sort((a, b) => {
    if (b.modifiedAt !== a.modifiedAt) return b.modifiedAt - a.modifiedAt
    return b.path.localeCompare(a.path)
  })
  return results
}

async function inspectReferencedAssetSummaryWithFs(
  fs: ScopedNodeFs,
  assetPath: string,
  signal?: AbortSignal,
): Promise<NoteAssetSummary> {
  const name = assetPath.split('/').at(-1) ?? assetPath
  try {
    const relPath = normalizeAssetRelPath(assetPath)
    const streamRes = await fs.openBinaryStream(relPath, {
      maxBytes: NOTES_MAX_ASSET_BYTES,
      chunkBytes: 4096,
      signal,
    })
    await streamRes.close()
    return {
      path: relPath,
      name,
      mime: streamRes.mimeType,
      inlineSafe: streamRes.inlineSafe,
      size: streamRes.size,
      modifiedAt: Math.round(streamRes.mtimeMs),
      existsOnDisk: true,
    }
  } catch (err) {
    if (
      err instanceof HelmxError &&
      (err.code === 'not_found' ||
        err.code === 'path_escape' ||
        err.code === 'notes_path_escape' ||
        err.code === 'validation_error' ||
        err.code === 'is_directory')
    ) {
      return {
        path: assetPath,
        name,
        mime: 'application/octet-stream',
        inlineSafe: false,
        size: 0,
        modifiedAt: 0,
        existsOnDisk: false,
      }
    }
    throw err
  }
}

/** Query Vault binary assets on any local or remote Vault via `ScopedNodeFs`. */
export async function queryVaultAssetsWithFs(
  fs: ScopedNodeFs,
  scanNodeTree: ScanNodeTreeFn,
  options: ListVaultAssetsInput & { signal?: AbortSignal } = {},
): Promise<NotesListAssetsResult> {
  const { signal, notePath, includeReferences = false } = options
  let assets: NoteAssetSummary[]

  if (notePath !== undefined) {
    const note = await readVaultNoteWithFs(fs, notePath, { signal })
    const parsed = parseNoteMarkdown(note.content, note.path)
    const combined =
      parsed.rawRecord !== undefined && parsed.rawRecord !== ''
        ? `${parsed.body}\n\n${parsed.rawRecord}`
        : parsed.body
    const refs = extractNoteAssetReferences(note.path, combined)
    assets = await Promise.all(
      refs.map((ref) => inspectReferencedAssetSummaryWithFs(fs, ref.assetPath, signal)),
    )
  } else {
    assets = await listVaultAssetsWithFs(fs, scanNodeTree, { signal })
  }

  if (!includeReferences) {
    return { vaultDir: fs.rootPath, assets }
  }

  const scan = await scanVaultAssetReferencesWithFs(fs, { signal })
  return {
    vaultDir: fs.rootPath,
    assets: assets.map((item) => ({
      ...item,
      referencedBy: scan.referencesByAsset.get(item.path) ?? [],
    })),
    referenceScanComplete: scan.scanComplete,
  }
}

/** Delete a single binary asset under `assets/` via `ScopedNodeFs.removeFile` (caller holds vault lock). */
export async function deleteVaultAssetWithinVaultLockWithFs(
  fs: ScopedNodeFs,
  rawPath: string,
  signal?: AbortSignal,
): Promise<DeleteVaultAssetResult> {
  const relPath = normalizeAssetRelPath(rawPath)
  try {
    await fs.removeFile(relPath, { rejectSymlink: true, signal })
  } catch (err) {
    mapScopedFsAssetError(err, relPath)
  }
  return { path: relPath, deleted: true }
}

/**
 * Safely delete a single binary asset under `assets/` on any local or remote Vault via `ScopedNodeFs`,
 * checking references unless `options.force === true`.
 */
export async function deleteVaultAssetWithFs(
  fs: ScopedNodeFs,
  rawPath: string,
  deps: VaultAssetFsLockDeps,
  options: { force?: boolean } = {},
): Promise<DeleteVaultAssetResult> {
  const relPath = normalizeAssetRelPath(rawPath)
  let canonRoot: string
  try {
    canonRoot = await fs.canonicalRoot(deps.signal)
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') {
      throw new HelmxError('not_found', `Asset '${relPath}' not found`, 404, { path: relPath })
    }
    mapScopedFsAssetError(err, relPath)
  }

  // Verify the asset exists and is not a symlink leaf before scanning references.
  try {
    const st = await fs.stat(relPath, deps.signal)
    if (st.kind === 'symlink') {
      throw assetEscapeError(relPath)
    }
    if (st.kind !== 'file') {
      throw new HelmxError('validation_error', `Asset path '${relPath}' is not a regular file`, 400, {
        path: relPath,
      })
    }
  } catch (err) {
    mapScopedFsAssetError(err, relPath)
  }

  return deps.withTargetLock(
    { nodeId: fs.nodeId, path: canonRoot },
    async () => {
      if (options.force !== true) {
        const scan = await scanVaultAssetReferencesWithFs(fs, { signal: deps.signal })
        if (!scan.scanComplete) {
          throw new HelmxError(
            'notes_asset_in_use',
            `Cannot safely verify references for '${relPath}' because the Vault scan was incomplete`,
            409,
            {
              path: relPath,
              reason: 'reference_scan_incomplete',
              skippedNoteCount: scan.skippedNoteCount,
              hitScanLimit: scan.hitScanLimit,
            },
          )
        }
        const refs = scan.referencesByAsset.get(relPath) ?? []
        if (refs.length > 0) {
          throw new HelmxError(
            'notes_asset_in_use',
            `Asset '${relPath}' is still referenced by ${refs.length} note(s): ${refs.join(', ')}`,
            409,
            {
              path: relPath,
              reason: 'referenced_by_notes',
              referencedBy: refs,
            },
          )
        }
      }

      return deleteVaultAssetWithinVaultLockWithFs(fs, relPath, deps.signal)
    },
    { signal: deps.signal },
  )
}
