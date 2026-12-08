/**
 * Safe binary asset storage, magic-byte MIME sniffing, streaming upload guards,
 * XSS-safe download response construction, and relative Markdown link helpers
 * for `builtin:notes`.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  HelmxError,
  s,
  type EnvScanTreeOptions,
  type EnvScanTreeResult,
  type Infer,
  type ScopedFsBinaryStreamResult,
  type ScopedNodeFs,
  type TargetPathRef,
} from '@helmx/protocol'
import { hasControlChar } from '../shared-helpers.js'
import { extractNoteAssetReferences } from './asset-refs.js'
import { VAULT_ID_PARAM_SCHEMA } from './contracts.js'
import { parseNoteMarkdown } from './frontmatter.js'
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
const ASSET_SNIFF_CONCURRENCY = 8

const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const WINDOWS_UNSAFE_CHARS_RE = /[<>:"/\\|?*]/g

const INLINE_SAFE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
])

const MP4_BRANDS = new Set([
  'isom', 'iso2', 'iso5', 'iso6', 'mp41', 'mp42',
  'M4V ', 'avc1', 'dash', 'msnv', '3gp4', '3gp5',
])

const MAGIC_MIME_TABLE: ReadonlyArray<{ bytes: readonly number[]; mime: string }> = [
  { bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], mime: 'image/png' },
  { bytes: [0xff, 0xd8, 0xff], mime: 'image/jpeg' },
  { bytes: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61], mime: 'image/gif' },
  { bytes: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], mime: 'image/gif' },
  { bytes: [0x25, 0x50, 0x44, 0x46, 0x2d], mime: 'application/pdf' },
  { bytes: [0x66, 0x4c, 0x61, 0x43], mime: 'audio/flac' },
  { bytes: [0x49, 0x44, 0x33], mime: 'audio/mpeg' },
]

const RIFF_FOURCC_MIME_MAP: Readonly<Record<string, string>> = {
  WEBP: 'image/webp',
  WAVE: 'audio/wav',
  'AVI ': 'video/x-msvideo',
}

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

export const NOTE_ASSET_SUMMARY_SCHEMA = s.object({
  path: s.string({ description: 'POSIX relative path under assets/ inside the Vault' }),
  name: s.string({ description: 'Stored asset filename basename' }),
  mime: s.string({ description: 'Sniffed MIME type of the asset' }),
  inlineSafe: s.boolean({ description: 'Whether the asset is safe for inline browser display' }),
  size: s.integer({ description: 'Asset file size in bytes' }),
  modifiedAt: s.number({ description: 'Last modified timestamp in epoch milliseconds' }),
  existsOnDisk: s.optional(
    s.boolean({ description: 'Whether the referenced asset currently exists inside assets/' }),
  ),
  referencedBy: s.optional(
    s.array(s.string(), {
      description: 'Note paths referencing this asset when includeReferences is requested',
    }),
  ),
})

export const LIST_ASSETS_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  notePath: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional note path to inspect only attachments referenced by that note',
    }),
  ),
  includeReferences: s.optional(
    s.boolean({
      description: 'When true, include referencing note paths and full-vault scan completeness',
    }),
  ),
})

export const LIST_ASSETS_OUTPUT_SCHEMA = s.object({
  vaultDir: s.optional(s.string({ description: 'Effective local Vault root directory path' })),
  assets: s.array(NOTE_ASSET_SUMMARY_SCHEMA, {
    description: 'Visible binary assets under assets/ ordered newest first (or document order for notePath)',
  }),
  referenceScanComplete: s.optional(
    s.boolean({
      description: 'Whether full-vault note reference scan completed without skipped or limit-capped files',
    }),
  ),
})

export const IMPORT_ASSET_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  sourcePath: s.string({
    minLength: 1,
    description: 'Absolute local filesystem path of the regular file to import into Vault assets/',
  }),
  filename: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional target filename override (defaults to the source file basename)',
    }),
  ),
  notePath: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional Vault-relative Markdown note path used to compute a relative Markdown link',
    }),
  ),
})

export const IMPORT_ASSET_OUTPUT_SCHEMA = s.object({
  path: s.string({ description: 'Allocated POSIX relative path under assets/ inside the Vault' }),
  name: s.string({ description: 'Stored asset filename basename' }),
  mime: s.string({ description: 'Sniffed MIME type of the stored asset' }),
  inlineSafe: s.boolean({ description: 'Whether the asset is safe for inline browser display' }),
  size: s.integer({ description: 'Stored asset file size in bytes' }),
  sha256: s.string({ description: 'SHA-256 hex digest of the stored asset bytes' }),
  modifiedAt: s.number({ description: 'Last modified timestamp in epoch milliseconds' }),
  relativePath: s.optional(
    s.string({
      description: 'Encoded POSIX relative path from notePath to the stored asset when notePath is provided',
    }),
  ),
  markdownLink: s.optional(
    s.string({
      description: 'Ready-to-insert Markdown image or file link when notePath is provided',
    }),
  ),
})

export const DELETE_ASSET_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  path: s.string({
    minLength: 1,
    description: 'Vault-relative POSIX asset path under assets/ to delete',
  }),
  force: s.optional(
    s.boolean({
      description: 'Bypass full-vault reference protection and delete the asset unconditionally',
    }),
  ),
})

export const DELETE_ASSET_OUTPUT_SCHEMA = s.object({
  path: s.string({ description: 'Deleted Vault-relative POSIX asset path' }),
  deleted: s.literal(true, { description: 'Always true on successful asset deletion' }),
})

export interface SniffedAssetMime {
  mime: string
  inlineSafe: boolean
}

export type NoteAssetSummary = Infer<typeof NOTE_ASSET_SUMMARY_SCHEMA>
export type ListVaultAssetsInput = Infer<typeof LIST_ASSETS_INPUT_SCHEMA>

export interface NotesListAssetsResult extends Omit<Infer<typeof LIST_ASSETS_OUTPUT_SCHEMA>, 'vaultDir'> {
  vaultDir: string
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

export interface ImportVaultAssetInput extends Infer<typeof IMPORT_ASSET_INPUT_SCHEMA> {
  now?: Date
}

export type DeleteVaultAssetResult = Infer<typeof DELETE_ASSET_OUTPUT_SCHEMA>
export type DeleteVaultAssetInput = Infer<typeof DELETE_ASSET_INPUT_SCHEMA>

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

const isErrnoCode = (err: unknown, code: string): boolean =>
  typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code

const sha256HexBytes = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

const assetEscapeError = (relPath: string): HelmxError =>
  new HelmxError('notes_path_escape', `Asset path '${relPath}' escapes the Notes Vault assets boundary`, 403, {
    path: relPath,
  })

const assetTooLargeError = (maxBytes: number, details?: Record<string, unknown>): HelmxError =>
  new HelmxError('notes_asset_too_large', `Asset exceeds the ${maxBytes}-byte limit`, 413, {
    maxBytes,
    ...details,
  })

function stripControlChars(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code > 0x1f && code !== 0x7f) out += value[i]!
  }
  return out
}

function assertNotMarkdownFilename(candidate: string, rawName: string): void {
  if (MARKDOWN_EXT_RE.test(candidate)) {
    throw new HelmxError(
      'validation_error',
      `Markdown (.md) files cannot be uploaded as binary assets: '${rawName}'`,
      400,
      { filename: rawName },
    )
  }
}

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
    throw new HelmxError('validation_error', `Invalid Vault-relative asset path: '${rawPath}'`, 400, {
      path: rawPath,
    })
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
  return lastDot > 0 && lastDot < filename.length - 1
    ? { stem: filename.slice(0, lastDot), ext: filename.slice(lastDot) }
    : { stem: filename, ext: '' }
}

export function sanitizeAssetFilename(rawName: string): string {
  if (typeof rawName !== 'string') return 'attachment.bin'
  const baseSegment = rawName.split(/[\\/]/).pop() ?? ''
  let cleaned = stripControlChars(baseSegment)
    .replace(WINDOWS_UNSAFE_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.\s]+$/g, '')

  assertNotMarkdownFilename(cleaned, rawName)
  cleaned = cleaned.replace(/^[.\s]+|[.\s]+$/g, '')
  if (cleaned === '') return 'attachment.bin'
  assertNotMarkdownFilename(cleaned, rawName)

  const firstDot = cleaned.indexOf('.')
  const leadingStem = firstDot === -1 ? cleaned : cleaned.slice(0, firstDot)
  if (WINDOWS_RESERVED_BASENAME_RE.test(leadingStem)) cleaned = `file-${cleaned}`

  if (Buffer.byteLength(cleaned, 'utf-8') > MAX_SAFE_FILENAME_UTF8_BYTES) {
    const { stem, ext } = splitFilenameStemAndExt(cleaned)
    const safeExt = ext !== '' && Buffer.byteLength(ext, 'utf-8') <= MAX_EXTENSION_UTF8_BYTES ? ext : ''
    const stemBudget = Math.max(1, MAX_SAFE_FILENAME_UTF8_BYTES - Buffer.byteLength(safeExt, 'utf-8'))
    const truncatedStem = truncateUtf8(stem, stemBudget).replace(/[.\s]+$/g, '') || 'attachment'
    cleaned = `${truncatedStem}${safeExt}`
  }

  assertNotMarkdownFilename(cleaned, rawName)
  return cleaned
}

function formatDateParts(date: Date): { monthFolder: string; timestampPrefix: string } {
  const p2 = (n: number): string => String(n).padStart(2, '0')
  const yyyy = String(date.getFullYear()).padStart(4, '0')
  const mm = p2(date.getMonth() + 1)
  return {
    monthFolder: `${yyyy}-${mm}`,
    timestampPrefix: `${yyyy}${mm}${p2(date.getDate())}-${p2(date.getHours())}${p2(date.getMinutes())}${p2(date.getSeconds())}`,
  }
}

export function computeRelativeAssetPath(noteRelPath: string, assetRelPath: string): string {
  const normalizedNote = normalizeNoteRelPath(noteRelPath)
  const normalizedAsset = normalizeAssetRelPath(assetRelPath)
  return encodeMarkdownLinkPath(path.posix.relative(path.posix.dirname(normalizedNote), normalizedAsset))
}

export function buildRelativeAssetMarkdownLink(
  noteRelPath: string,
  assetRelPath: string,
  label: string,
  isImage: boolean,
): string {
  const normalizedAsset = normalizeAssetRelPath(assetRelPath)
  const encodedRelPath = computeRelativeAssetPath(noteRelPath, normalizedAsset)
  const safeLabel = escapeMarkdownLinkLabel(label, path.posix.basename(normalizedAsset))
  return `${isImage ? '!' : ''}[${safeLabel}](${encodedRelPath})`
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
  for (let i = start; i < clampedEnd; i += 1) out += String.fromCharCode(bytes[i]!)
  return out
}

function sniffIsoBmff(bytes: Uint8Array): SniffedAssetMime | null {
  if (bytes.byteLength < 12 || asciiSlice(bytes, 4, 8) !== 'ftyp') return null
  const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
  const scanLimit = Math.min(bytes.byteLength, boxSize >= 12 ? boxSize : 64, 64)
  const brands: string[] = [asciiSlice(bytes, 8, 12)]
  for (let offset = 16; offset + 4 <= scanLimit; offset += 4) brands.push(asciiSlice(bytes, offset, offset + 4))

  if (brands.some((b) => b === 'avif' || b === 'avis')) return { mime: 'image/avif', inlineSafe: true }
  const major = brands[0]!
  if (major === 'M4A ' || major === 'M4B ') return { mime: 'audio/mp4', inlineSafe: true }
  if (major === 'qt  ') return { mime: 'video/quicktime', inlineSafe: true }
  if (brands.some((b) => MP4_BRANDS.has(b))) return { mime: 'video/mp4', inlineSafe: true }
  if (brands.some((b) => b === 'heic' || b === 'heix' || b === 'mif1')) {
    return { mime: 'image/heic', inlineSafe: false }
  }
  return null
}

function sniffActiveMarkup(bytes: Uint8Array): SniffedAssetMime | null {
  if (bytes.byteLength === 0) return null
  const offset = matchesBytesAt(bytes, 0, [0xef, 0xbb, 0xbf]) ? 3 : 0
  const head = asciiSlice(bytes, offset, offset + SNIFF_HEADER_BYTES).trimStart().toLowerCase()
  if (head === '') return null
  if (head.startsWith('<svg') || ((head.startsWith('<?xml') || head.startsWith('<!doctype')) && head.includes('<svg'))) {
    return { mime: 'image/svg+xml', inlineSafe: false }
  }
  if (/^(?:<!doctype html|<html|<script|<head|<body)/.test(head)) {
    return { mime: 'text/html', inlineSafe: false }
  }
  if (head.startsWith('<?xml')) return { mime: 'application/xml', inlineSafe: false }
  return null
}

export function isInlineSafeMime(mime: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  return (
    INLINE_SAFE_IMAGE_MIMES.has(base) ||
    base === 'application/pdf' ||
    base.startsWith('audio/') ||
    base.startsWith('video/')
  )
}

export function sniffAssetMime(bytes: Uint8Array, filename: string): SniffedAssetMime {
  const lowerExt = path.posix.extname(filename).toLowerCase()

  for (const sig of MAGIC_MIME_TABLE) {
    if (matchesBytesAt(bytes, 0, sig.bytes)) return { mime: sig.mime, inlineSafe: true }
  }
  if (bytes.byteLength >= 12 && asciiSlice(bytes, 0, 4) === 'RIFF') {
    const riffMime = RIFF_FOURCC_MIME_MAP[asciiSlice(bytes, 8, 12)]
    if (riffMime !== undefined) return { mime: riffMime, inlineSafe: true }
  }
  const iso = sniffIsoBmff(bytes)
  if (iso !== null) return iso

  if (matchesBytesAt(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    const headerAscii = asciiSlice(bytes, 0, 64).toLowerCase()
    if (headerAscii.includes('webm')) {
      return { mime: lowerExt === '.weba' ? 'audio/webm' : 'video/webm', inlineSafe: true }
    }
    if (headerAscii.includes('matroska')) return { mime: 'video/x-matroska', inlineSafe: true }
  }
  if (bytes.byteLength >= 4 && asciiSlice(bytes, 0, 4) === 'OggS') {
    return { mime: lowerExt === '.ogv' ? 'video/ogg' : 'audio/ogg', inlineSafe: true }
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

  const activeMarkup = sniffActiveMarkup(bytes)
  if (activeMarkup !== null) return activeMarkup

  const extMime = NON_INLINE_EXT_MIME_MAP[lowerExt]
  return { mime: extMime ?? 'application/octet-stream', inlineSafe: false }
}

export function buildAssetContentDisposition(filename: string, inline: boolean): string {
  const cleaned = stripControlChars(filename).trim() || 'attachment.bin'
  let asciiFallback = ''
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i)
    const ch = cleaned[i]!
    asciiFallback += code < 0x20 || code > 0x7e || ch === '"' || ch === '\\' || ch === ';' ? '_' : ch
  }
  const encodedName = encodeURIComponent(cleaned).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `${inline ? 'inline' : 'attachment'}; filename="${asciiFallback || 'attachment.bin'}"; filename*=UTF-8''${encodedName}`
}

function matchesIfNoneMatch(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (typeof ifNoneMatch !== 'string' || ifNoneMatch.trim() === '') return false
  for (const part of ifNoneMatch.split(',')) {
    const token = part.trim()
    if (token === '*') return true
    if ((token.startsWith('W/') ? token.slice(2).trim() : token) === etag) return true
  }
  return false
}

const buildNotModifiedResponse = (etag: string): Response =>
  new Response(null, {
    status: 304,
    headers: { etag, 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff' },
  })

function buildBinaryResponse(
  body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>,
  meta: { name: string; mime: string; inlineSafe: boolean; size: number; etag: string; download?: boolean },
): Response {
  const forceDownload = meta.download === true || !meta.inlineSafe || !isInlineSafeMime(meta.mime)
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': forceDownload ? 'application/octet-stream' : meta.mime,
      'content-length': String(meta.size),
      'content-disposition': buildAssetContentDisposition(meta.name, !forceDownload),
      etag: meta.etag,
      'cache-control': 'private, no-cache',
      'x-content-type-options': 'nosniff',
    },
  })
}

export function buildAssetDownloadResponse(
  asset: ReadVaultAssetResult,
  options: { download?: boolean; ifNoneMatch?: string | null } = {},
): Response {
  const etag = `"${asset.sha256}"`
  if (matchesIfNoneMatch(options.ifNoneMatch, etag)) return buildNotModifiedResponse(etag)
  const body = new Uint8Array(new ArrayBuffer(asset.bytes.byteLength))
  body.set(asset.bytes)
  return buildBinaryResponse(body, {
    name: asset.name,
    mime: asset.mime,
    inlineSafe: asset.inlineSafe,
    size: body.byteLength,
    etag,
    download: options.download,
  })
}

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
  if (request.body === null) return new Uint8Array(0)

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

function mapScopedFsAssetError(err: unknown, relPath?: string): never {
  if (err instanceof HelmxError) {
    const details = { ...(err.details ?? {}), ...(relPath !== undefined ? { path: relPath } : {}) }
    if (err.code === 'path_escape') throw new HelmxError('notes_path_escape', err.message, 403, details)
    if (err.code === 'payload_too_large') throw assetTooLargeError(NOTES_MAX_ASSET_BYTES, details)
    if (err.code === 'is_directory' || err.code === 'not_a_directory') {
      throw new HelmxError('validation_error', err.message, 400, details)
    }
  }
  throw err
}

export async function openVaultAssetStreamWithFs(
  fs: ScopedNodeFs,
  rawPath: string,
  options: { allowAnyVaultFolder?: boolean; signal?: AbortSignal } = {},
): Promise<{ relPath: string; streamRes: ScopedFsBinaryStreamResult }> {
  const relPath = normalizeAssetRelPath(rawPath, { allowAnyVaultFolder: options.allowAnyVaultFolder })
  try {
    const streamRes = await fs.openBinaryStream(relPath, {
      maxBytes: NOTES_MAX_ASSET_BYTES,
      signal: options.signal,
    })
    return { relPath, streamRes }
  } catch (err) {
    mapScopedFsAssetError(err, relPath)
  }
}

export async function buildAssetStreamDownloadResponse(
  streamRes: ScopedFsBinaryStreamResult,
  relPath: string,
  options: { download?: boolean; ifNoneMatch?: string | null } = {},
): Promise<Response> {
  const headHash = sha256HexBytes(streamRes.headBytes)
  const etag =
    streamRes.headBytes.byteLength === streamRes.size
      ? `"${headHash}"`
      : `W/"${streamRes.size}-${Math.round(streamRes.mtimeMs)}-${headHash.slice(0, 16)}"`

  if (matchesIfNoneMatch(options.ifNoneMatch, etag)) {
    await streamRes.close()
    return buildNotModifiedResponse(etag)
  }
  return buildBinaryResponse(streamRes.stream, {
    name: path.posix.basename(relPath),
    mime: streamRes.mimeType,
    inlineSafe: streamRes.inlineSafe,
    size: streamRes.size,
    etag,
    download: options.download,
  })
}

async function isFreeAssetSlot(fs: ScopedNodeFs, candidateRel: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await fs.stat(candidateRel, signal)
    return false
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') return true
    mapScopedFsAssetError(err, candidateRel)
  }
}

async function allocateAssetRelPathWithFs(
  fs: ScopedNodeFs,
  safeName: string,
  now: Date,
  signal?: AbortSignal,
): Promise<string> {
  const { stem, ext } = splitFilenameStemAndExt(safeName)
  const { monthFolder, timestampPrefix } = formatDateParts(now)
  const basePrefix = `${NOTES_ASSET_DIR}/${monthFolder}/${timestampPrefix}-${stem}`

  for (let attempt = 1; attempt <= MAX_COLLISION_ATTEMPTS; attempt += 1) {
    const candidateRel = normalizeAssetRelPath(`${basePrefix}${attempt === 1 ? '' : `-${attempt}`}${ext}`)
    if (await isFreeAssetSlot(fs, candidateRel, signal)) return candidateRel
  }
  const fallbackRel = normalizeAssetRelPath(`${basePrefix}-${randomUUID().slice(0, 8)}${ext}`)
  if (await isFreeAssetSlot(fs, fallbackRel, signal)) return fallbackRel
  throw new HelmxError('conflict', `Unable to allocate a free asset filename for '${safeName}'`, 409, {
    filename: safeName,
  })
}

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
  const normalizedNotePath = input.notePath !== undefined ? normalizeNoteRelPath(input.notePath) : undefined
  const now = input.now ?? new Date()
  const { monthFolder } = formatDateParts(now)

  let canonRoot: string
  try {
    canonRoot = await fs.canonicalRoot(deps.signal)
  } catch (err) {
    mapScopedFsAssetError(err)
  }

  return deps.withTargetLock(
    { nodeId: fs.nodeId, path: `${canonRoot}/${NOTES_ASSET_DIR}/${monthFolder}` },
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
      const linkFields =
        normalizedNotePath !== undefined
          ? {
              relativePath: computeRelativeAssetPath(normalizedNotePath, candidateRel),
              markdownLink: buildRelativeAssetMarkdownLink(
                normalizedNotePath,
                candidateRel,
                safeName,
                sniffed.inlineSafe && sniffed.mime.startsWith('image/'),
              ),
            }
          : {}

      return {
        path: candidateRel,
        name: storedName,
        mime: sniffed.mime,
        inlineSafe: sniffed.inlineSafe,
        size: written.size,
        sha256: written.sha256,
        modifiedAt: Math.round(written.mtimeMs),
        ...linkFields,
      }
    },
    { signal: deps.signal },
  )
}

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
    throw new HelmxError('validation_error', `sourcePath must be an absolute local file path: '${input.sourcePath}'`, 400, {
      sourcePath: input.sourcePath,
    })
  }

  const sourceAbs = path.resolve(trimmedSource)
  const sourceBase = path.basename(sourceAbs)
  if (MARKDOWN_EXT_RE.test(sourceBase)) {
    throw new HelmxError('validation_error', `Markdown (.md) files cannot be imported as binary assets: '${sourceAbs}'`, 400, {
      sourcePath: sourceAbs,
    })
  }

  const effectiveFilename = input.filename ?? sourceBase
  sanitizeAssetFilename(effectiveFilename)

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
      throw new HelmxError('not_found', `Source file not found: '${sourceAbs}'`, 404, { sourcePath: sourceAbs })
    }
    throw err
  }
  if (!info.isFile()) {
    throw new HelmxError('validation_error', `Source path is not a regular file: '${sourceAbs}'`, 400, {
      sourcePath: sourceAbs,
    })
  }
  if (info.size > NOTES_MAX_ASSET_BYTES) {
    throw assetTooLargeError(NOTES_MAX_ASSET_BYTES, { sourcePath: sourceAbs, size: info.size })
  }

  const rawBuf = await readFile(sourceAbs)
  if (rawBuf.byteLength > NOTES_MAX_ASSET_BYTES) {
    throw assetTooLargeError(NOTES_MAX_ASSET_BYTES, { sourcePath: sourceAbs, size: rawBuf.byteLength })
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

async function readHeadSummaryWithFs(
  fs: ScopedNodeFs,
  relPath: string,
  signal?: AbortSignal,
): Promise<NoteAssetSummary> {
  const streamRes = await fs.openBinaryStream(relPath, {
    maxBytes: NOTES_MAX_ASSET_BYTES,
    chunkBytes: 4096,
    signal,
  })
  await streamRes.close()
  return {
    path: relPath,
    name: path.posix.basename(relPath),
    mime: streamRes.mimeType,
    inlineSafe: streamRes.inlineSafe,
    size: streamRes.size,
    modifiedAt: Math.round(streamRes.mtimeMs),
  }
}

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
    if (err instanceof HelmxError && (err.code === 'not_found' || err.code === 'path_escape')) return []
    mapScopedFsAssetError(err, NOTES_ASSET_DIR)
  }
  if (assetsStat.kind !== 'directory') return []

  let tree
  try {
    tree = await scanNodeTree(fs.nodeId, assetsStat.path, { ignoreHidden: true, maxEntries: NOTES_MAX_SCAN_ASSETS }, signal)
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') return []
    mapScopedFsAssetError(err, NOTES_ASSET_DIR)
  }
  if (signal?.aborted) return []

  const candidates = tree.entries
    .map((e) => ({ relPath: `${NOTES_ASSET_DIR}/${e.relPath}`, size: e.size }))
    .filter((e) => {
      if (e.size > NOTES_MAX_ASSET_BYTES || MARKDOWN_EXT_RE.test(e.relPath)) return false
      try {
        normalizeAssetRelPath(e.relPath)
        return true
      } catch {
        return false
      }
    })

  const results: NoteAssetSummary[] = []
  let nextIdx = 0
  await Promise.all(
    Array.from({ length: Math.min(ASSET_SNIFF_CONCURRENCY, candidates.length) }, async () => {
      while (nextIdx < candidates.length) {
        if (signal?.aborted) return
        const idx = nextIdx
        nextIdx += 1
        try {
          results.push(await readHeadSummaryWithFs(fs, candidates[idx]!.relPath, signal))
        } catch (err) {
          if (err instanceof HelmxError && (err.code === 'node_offline' || err.code === 'aborted')) throw err
        }
      }
    }),
  )
  if (signal?.aborted) return []

  return results.sort((a, b) => b.modifiedAt - a.modifiedAt || b.path.localeCompare(a.path))
}

const MISSING_ASSET_ERROR_CODES = new Set([
  'not_found',
  'path_escape',
  'notes_path_escape',
  'validation_error',
  'is_directory',
])

async function inspectReferencedAssetSummaryWithFs(
  fs: ScopedNodeFs,
  assetPath: string,
  signal?: AbortSignal,
): Promise<NoteAssetSummary> {
  try {
    const summary = await readHeadSummaryWithFs(fs, normalizeAssetRelPath(assetPath), signal)
    return { ...summary, existsOnDisk: true }
  } catch (err) {
    if (err instanceof HelmxError && MISSING_ASSET_ERROR_CODES.has(err.code)) {
      return {
        path: assetPath,
        name: assetPath.split('/').at(-1) ?? assetPath,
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
    const combined = parsed.rawRecord ? `${parsed.body}\n\n${parsed.rawRecord}` : parsed.body
    const refs = extractNoteAssetReferences(note.path, combined)
    assets = await Promise.all(refs.map((ref) => inspectReferencedAssetSummaryWithFs(fs, ref.assetPath, signal)))
  } else {
    assets = await listVaultAssetsWithFs(fs, scanNodeTree, { signal })
  }

  if (!includeReferences) return { vaultDir: fs.rootPath, assets }

  const scan = await scanVaultAssetReferencesWithFs(fs, { signal })
  return {
    vaultDir: fs.rootPath,
    assets: assets.map((item) => ({ ...item, referencedBy: scan.referencesByAsset.get(item.path) ?? [] })),
    referenceScanComplete: scan.scanComplete,
  }
}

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

  try {
    const st = await fs.stat(relPath, deps.signal)
    if (st.kind === 'symlink') throw assetEscapeError(relPath)
    if (st.kind !== 'file') {
      throw new HelmxError('validation_error', `Asset path '${relPath}' is not a regular file`, 400, { path: relPath })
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
            { path: relPath, reason: 'referenced_by_notes', referencedBy: refs },
          )
        }
      }
      return deleteVaultAssetWithinVaultLockWithFs(fs, relPath, deps.signal)
    },
    { signal: deps.signal },
  )
}
