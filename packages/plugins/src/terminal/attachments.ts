/**
 * Cross-node attachment storage, shell-safe UTF-8 filename sanitization, streaming upload limit,
 * `Profile.restrictToCwd` boundary enforcement, and session-scoped cleanup for `builtin:terminal`.
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { HelmxError, type ScopedFsTarget, type ScopedNodeFs } from '@helmx/protocol'
import type { TerminalExecResult, TerminalNodeDescriptor } from './actor.js'
import type { TerminalSession } from './contracts.js'

export const MAX_TERMINAL_ATTACHMENT_BYTES = 50 * 1024 * 1024 // 50 MiB
export const TERMINAL_ATTACHMENT_ROUTE_PATH = '/terminals/:id/attachments' as const
export const TERMINAL_ATTACHMENT_LOCAL_SUBDIR = 'attachments' as const
export const TERMINAL_ATTACHMENT_RESTRICTED_SUBDIR = '.helmx/terminal-attachments' as const
export const MAX_STORED_ATTACHMENT_FILENAME_BYTES = 200

export type SniffedImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
export type SniffedImageExt = 'png' | 'jpg' | 'gif' | 'webp'

export interface SniffedTerminalImageMagic {
  readonly mime: SniffedImageMime
  readonly ext: SniffedImageExt
}

export interface TerminalAttachmentResult {
  readonly path: string
  readonly filename: string
  readonly mime: string
  readonly size: number
  readonly restricted: boolean
}

const SAFE_DIR_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const SAFE_MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/
const UNSAFE_FILENAME_CHAR_RE = /[^\p{L}\p{N}._-]+/gu
const COMPOUND_EXTENSIONS = ['.tar.gz', '.tar.bz2', '.tar.xz', '.tar.zst', '.tar.lz', '.d.ts', '.d.mts', '.d.cts'] as const
const MAX_PRESERVED_EXT_BYTES = 24

/**
 * Sniffs common raster image magic bytes (`PNG`, `JPEG`, `GIF`, `WebP`) as a fallback for
 * unnamed clipboard pastes and generic `application/octet-stream` uploads.
 */
export function sniffTerminalImageMagic(bytes: Uint8Array): SniffedTerminalImageMagic | null {
  if (bytes.byteLength < 3) return null

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' }
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' }
  }

  // GIF87a / GIF89a: 47 49 46 38 (37|39) 61
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return { mime: 'image/gif', ext: 'gif' }
  }

  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' }
  }

  return null
}

/** Normalizes a client-supplied `Content-Type` header with sniffed-magic and octet-stream fallbacks. */
export function normalizeAttachmentMime(
  rawContentType: string | null | undefined,
  sniffedMime?: string,
): string {
  const mediaType = (rawContentType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (mediaType.length > 0 && mediaType !== 'application/octet-stream' && SAFE_MIME_RE.test(mediaType)) {
    return mediaType
  }
  return sniffedMime ?? 'application/octet-stream'
}

function attachmentTooLargeError(maxBytes: number, details?: Record<string, unknown>): HelmxError {
  return new HelmxError(
    'terminal_attachment_too_large',
    `Uploaded attachment exceeds maximum allowed size (${maxBytes} bytes)`,
    413,
    { maxBytes, ...(details ?? {}) },
  )
}

export interface ReadAttachmentUploadOptions {
  readonly allowEmpty?: boolean
}

/**
 * Stream-read a raw binary attachment upload body chunk-by-chunk, rejecting upfront on oversized
 * `Content-Length`, honoring request abort signals, and aborting mid-stream as soon as cumulative
 * bytes exceed `maxBytes`.
 */
export async function readAttachmentUploadStreamWithLimit(
  request: Request,
  maxBytes: number = MAX_TERMINAL_ATTACHMENT_BYTES,
  options?: ReadAttachmentUploadOptions,
): Promise<Uint8Array> {
  const allowEmpty = options?.allowEmpty === true
  if (request.signal?.aborted) {
    throw new HelmxError('aborted', 'Attachment upload aborted', 499)
  }

  const declaredHeader = request.headers.get('content-length')
  if (declaredHeader !== null && declaredHeader.trim() !== '') {
    const declared = Number(declaredHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel().catch(() => undefined)
      throw attachmentTooLargeError(maxBytes, { declaredBytes: declared })
    }
  }

  if (request.body === null) {
    if (allowEmpty) return new Uint8Array(0)
    throw new HelmxError('validation_error', 'Attachment upload body must not be empty', 400)
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  try {
    for (;;) {
      if (request.signal?.aborted) {
        await reader.cancel().catch(() => undefined)
        throw new HelmxError('aborted', 'Attachment upload aborted', 499)
      }
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw attachmentTooLargeError(maxBytes)
      }
      chunks.push(value)
    }
  } catch (err) {
    if (!(err instanceof HelmxError && (err.code === 'terminal_attachment_too_large' || err.code === 'aborted'))) {
      await reader.cancel(err).catch(() => undefined)
    }
    if (request.signal?.aborted && !(err instanceof HelmxError && err.code === 'aborted')) {
      throw new HelmxError('aborted', 'Attachment upload aborted', 499)
    }
    throw err
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Reader already closed or released.
    }
  }

  if (totalBytes === 0) {
    if (allowEmpty) return new Uint8Array(0)
    throw new HelmxError('validation_error', 'Attachment upload body must not be empty', 400)
  }

  const out = new Uint8Array(new ArrayBuffer(totalBytes))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** Validates a terminal ID as a single safe directory segment (zero path traversal). */
export function sanitizeTerminalDirSegment(terminalId: string): string {
  const trimmed = terminalId.trim()
  if (!SAFE_DIR_SEGMENT_RE.test(trimmed)) {
    throw new HelmxError('validation_error', `Invalid terminal ID '${terminalId}'`, 400, {
      id: terminalId,
    })
  }
  return trimmed
}

/**
 * Sanitizes an uploaded filename into a single shell-safe basename while preserving Unicode letters,
 * digits, `.`, `_`, and `-`. Spaces and all POSIX/Windows shell metacharacters are collapsed to `_`
 * so paths never trigger PowerShell/cmd variable expansion or whitespace argument splitting.
 */
export function sanitizeAttachmentBasename(rawName: string | null | undefined): string | null {
  if (typeof rawName !== 'string') return null
  // Strip ASCII control characters and take only the final path segment.
  const withoutControls = rawName.replace(/[\x00-\x1f\x7f]/g, '').trim()
  if (withoutControls.length === 0) return null

  const segments = withoutControls.split(/[\\/]+/).filter((seg) => seg.length > 0)
  const rawBase = segments[segments.length - 1]?.trim() ?? ''
  if (rawBase.length === 0 || rawBase === '.' || rawBase === '..') return null

  const originallyDotfile = rawBase.startsWith('.')
  let cleaned = rawBase
    .replace(UNSAFE_FILENAME_CHAR_RE, '_')
    .replace(/_{2,}/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/_+\./g, '.')
    .replace(/^_+|_+$/g, '')
    .replace(/\.+$/g, '')
    .replace(/_+$/g, '')

  if (cleaned.length === 0 || /^[._-]+$/.test(cleaned)) {
    return null
  }
  if (cleaned.startsWith('.') && !originallyDotfile) {
    cleaned = `attachment${cleaned}`
  }
  return cleaned
}

function splitAttachmentStemAndExt(filename: string): { stem: string; ext: string } {
  const lower = filename.toLowerCase()
  for (const compound of COMPOUND_EXTENSIONS) {
    if (lower.endsWith(compound) && filename.length > compound.length) {
      return {
        stem: filename.slice(0, filename.length - compound.length),
        ext: filename.slice(filename.length - compound.length),
      }
    }
  }
  const lastDot = filename.lastIndexOf('.')
  if (lastDot > 0 && lastDot < filename.length - 1) {
    const ext = filename.slice(lastDot)
    if (Buffer.byteLength(ext, 'utf8') <= MAX_PRESERVED_EXT_BYTES) {
      return { stem: filename.slice(0, lastDot), ext }
    }
  }
  return { stem: filename, ext: '' }
}

function truncateUtf8ByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  let out = ''
  let usedBytes = 0
  for (const ch of text) {
    const charBytes = Buffer.byteLength(ch, 'utf8')
    if (usedBytes + charBytes > maxBytes) break
    out += ch
    usedBytes += charBytes
  }
  return out
}

export interface GenerateAttachmentFilenameOptions {
  readonly rawName?: string | null
  readonly fallbackExt?: string
  readonly nowMs?: number
  readonly randHex?: string
  readonly maxBytes?: number
}

/**
 * Generates a collision-free, shell-safe, UTF-8-byte-bounded filename:
 * - Named uploads: `YYYYMMDD-HHmmss-<8hex>-<sanitizedOriginalName>` (<= 200 UTF-8 bytes, preserving extension).
 * - Unnamed raster pastes: `paste-YYYYMMDD-HHmmss-<8hex>.<ext>`.
 * - Unnamed arbitrary binary uploads: `attachment-YYYYMMDD-HHmmss-<8hex>.bin`.
 */
export function generateAttachmentFilename(options: GenerateAttachmentFilenameOptions = {}): string {
  const nowMs = options.nowMs ?? Date.now()
  const randHex = options.randHex ?? randomBytes(4).toString('hex')
  const maxBytes = options.maxBytes ?? MAX_STORED_ATTACHMENT_FILENAME_BYTES

  const d = new Date(nowMs)
  const pad2 = (n: number) => String(n).padStart(2, '0')
  const stamp = [
    String(d.getUTCFullYear()),
    pad2(d.getUTCMonth() + 1),
    pad2(d.getUTCDate()),
    '-',
    pad2(d.getUTCHours()),
    pad2(d.getUTCMinutes()),
    pad2(d.getUTCSeconds()),
  ].join('')
  const cleanHex = (randHex.replace(/[^a-fA-F0-9]/g, '').slice(0, 16) || '00000000').toLowerCase()

  const safeName = sanitizeAttachmentBasename(options.rawName)
  if (safeName === null) {
    const cleanExt = options.fallbackExt?.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() ?? ''
    if (cleanExt.length > 0) {
      return `paste-${stamp}-${cleanHex}.${cleanExt}`
    }
    return `attachment-${stamp}-${cleanHex}.bin`
  }

  const prefix = `${stamp}-${cleanHex}-`
  const nameBudget = Math.max(16, maxBytes - Buffer.byteLength(prefix, 'utf8'))
  if (Buffer.byteLength(safeName, 'utf8') <= nameBudget) {
    return `${prefix}${safeName}`
  }

  const { stem, ext } = splitAttachmentStemAndExt(safeName)
  const extBytes = Buffer.byteLength(ext, 'utf8')
  const stemBudget = Math.max(1, nameBudget - extBytes)
  const truncatedStem = truncateUtf8ByCodePoints(stem, stemBudget).replace(/[._-]+$/g, '')
  const finalStem = truncatedStem.length > 0 ? truncatedStem : 'file'
  return `${prefix}${finalStem}${ext}`
}

/** Joins a canonical target root and a POSIX-style relative path using target OS separators. */
export function joinTargetAbsolutePath(
  root: string,
  relPosix: string,
  platform: 'posix' | 'win32',
): string {
  const cleanRel = relPosix.replace(/^\/+/, '')
  if (platform === 'win32') {
    const cleanRoot = root.replace(/[\\/]+$/, '')
    const winRel = cleanRel.replace(/\//g, '\\')
    return winRel.length > 0 ? `${cleanRoot}\\${winRel}` : cleanRoot
  }
  const cleanRoot = root === '/' ? '' : root.replace(/\/+$/, '')
  return cleanRel.length > 0 ? `${cleanRoot}/${cleanRel}` : root
}

export interface TerminalAttachmentStoreDeps {
  readonly localDataDir: string
  readonly getNodeInfo: (nodeId: string) => TerminalNodeDescriptor | undefined
  readonly scopedFs: (target: ScopedFsTarget) => ScopedNodeFs
  readonly exec: (
    nodeId: string,
    command: string,
    args: readonly string[],
    options?: { cwd?: string; timeoutMs?: number },
  ) => Promise<TerminalExecResult>
  readonly maxBytes?: number
  readonly now?: () => number
  readonly randomHex?: () => string
}

interface TrackedAttachmentLocation {
  readonly kind: 'restricted' | 'remote-cache'
  readonly nodeId: string
  readonly rootPath: string
  readonly relDir: string
}

export class TerminalAttachmentStore {
  readonly #deps: TerminalAttachmentStoreDeps
  readonly #maxBytes: number
  readonly #remoteCacheRoots = new Map<string, string>()
  readonly #trackedLocations = new Map<string, TrackedAttachmentLocation[]>()
  readonly #sessionLocks = new Map<string, Promise<void>>()

  constructor(deps: TerminalAttachmentStoreDeps) {
    this.#deps = deps
    this.#maxBytes = deps.maxBytes ?? MAX_TERMINAL_ATTACHMENT_BYTES
  }

  get localCacheRoot(): string {
    return join(this.#deps.localDataDir, TERMINAL_ATTACHMENT_LOCAL_SUBDIR)
  }

  onNodeOffline(nodeId: string): void {
    this.#remoteCacheRoots.delete(nodeId)
  }

  async writeAttachment(input: {
    session: TerminalSession
    bytes: Uint8Array
    filename?: string
    contentType?: string
    restricted: boolean
    signal?: AbortSignal
    assertSessionStillOpen?: () => void
  }): Promise<TerminalAttachmentResult> {
    const { session, bytes, filename: rawFilename, contentType, restricted, signal, assertSessionStillOpen } = input
    const hasFilename = typeof rawFilename === 'string' && rawFilename.trim().length > 0
    if (bytes.byteLength === 0 && !hasFilename) {
      throw new HelmxError('validation_error', 'Attachment upload body must not be empty', 400)
    }
    if (bytes.byteLength > this.#maxBytes) {
      throw attachmentTooLargeError(this.#maxBytes, { size: bytes.byteLength })
    }

    return this.#withSessionLock(session.id, async () => {
      if (signal?.aborted) {
        throw new HelmxError('aborted', 'Attachment upload aborted', 499)
      }
      // Re-verify the terminal session is still open after potentially long streaming reads so a
      // concurrent `terminal.close` + `cleanupSessions` can never have its directory resurrected.
      assertSessionStillOpen?.()

      const nodeInfo = this.#deps.getNodeInfo(session.nodeId)
      if (!nodeInfo?.online) {
        throw new HelmxError(
          'node_offline',
          `Compute node '${session.nodeId}' is offline; cannot store attachment`,
          409,
          { nodeId: session.nodeId, id: session.id },
        )
      }

      const sniffed = sniffTerminalImageMagic(bytes)
      const mime = normalizeAttachmentMime(contentType, sniffed?.mime)
      const platform: 'posix' | 'win32' = nodeInfo.platform === 'win32' ? 'win32' : 'posix'
      const safeId = sanitizeTerminalDirSegment(session.id)
      const filename = generateAttachmentFilename({
        rawName: rawFilename,
        fallbackExt: sniffed?.ext,
        nowMs: this.#deps.now?.(),
        randHex: this.#deps.randomHex?.(),
      })

      let rootPath: string
      let relDir: string

      if (restricted) {
        rootPath = session.cwd
        relDir = `${TERMINAL_ATTACHMENT_RESTRICTED_SUBDIR}/${safeId}`
      } else if (session.nodeId === 'local') {
        const localRoot = this.localCacheRoot
        await mkdir(localRoot, { recursive: true, mode: 0o700 })
        await mkdir(join(localRoot, safeId), { recursive: true, mode: 0o700 })
        rootPath = localRoot
        relDir = safeId
      } else {
        rootPath = await this.#resolveRemoteCacheRoot(session.nodeId, platform)
        relDir = safeId
      }

      const relPath = `${relDir}/${filename}`
      const fs = this.#deps.scopedFs({ nodeId: session.nodeId, rootPath })
      await fs.writeBinary(relPath, bytes, {
        mkdirParents: true,
        maxBytes: this.#maxBytes,
        ...(signal !== undefined ? { signal } : {}),
      })
      const canonRoot = await fs.canonicalRoot(signal)
      const absPath = joinTargetAbsolutePath(canonRoot, relPath, platform)

      if (restricted) {
        this.#recordTrackedLocation(session.id, {
          kind: 'restricted',
          nodeId: session.nodeId,
          rootPath: canonRoot,
          relDir,
        })
      } else if (session.nodeId !== 'local') {
        this.#recordTrackedLocation(session.id, {
          kind: 'remote-cache',
          nodeId: session.nodeId,
          rootPath: canonRoot,
          relDir,
        })
      }

      return {
        path: absPath,
        filename,
        mime,
        size: bytes.byteLength,
        restricted,
      }
    })
  }

  /** Best-effort cleanup of attachment directories when terminals are removed (serialized per session). */
  async cleanupSessions(sessions: ReadonlyArray<TerminalSession>): Promise<void> {
    for (const session of sessions) {
      await this.#withSessionLock(session.id, async () => {
        let safeId: string
        try {
          safeId = sanitizeTerminalDirSegment(session.id)
        } catch {
          return
        }

        if (session.nodeId === 'local') {
          await rm(join(this.localCacheRoot, safeId), { recursive: true, force: true }).catch(
            () => undefined,
          )
        }

        const tracked = this.#trackedLocations.get(session.id) ?? []
        this.#trackedLocations.delete(session.id)

        for (const loc of tracked) {
          const node = this.#deps.getNodeInfo(loc.nodeId)
          if (!node?.online) continue
          await this.#cleanupScopedDir(loc.nodeId, loc.rootPath, loc.relDir).catch(() => undefined)
        }
      })
    }
  }

  /** Remove orphan local cache subdirectories that no longer belong to any session. */
  async pruneLocalOrphans(activeSessionIds: ReadonlySet<string>): Promise<void> {
    const localRoot = this.localCacheRoot
    let entries
    try {
      entries = await readdir(localRoot, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!SAFE_DIR_SEGMENT_RE.test(entry.name)) continue
      if (activeSessionIds.has(entry.name)) continue
      await rm(join(localRoot, entry.name), { recursive: true, force: true }).catch(
        () => undefined,
      )
    }
  }

  async #withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#sessionLocks.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => gate)
    this.#sessionLocks.set(sessionId, tail)
    try {
      await prev
      return await fn()
    } finally {
      release()
      if (this.#sessionLocks.get(sessionId) === tail) {
        this.#sessionLocks.delete(sessionId)
      }
    }
  }

  #recordTrackedLocation(sessionId: string, loc: TrackedAttachmentLocation): void {
    const list = this.#trackedLocations.get(sessionId) ?? []
    const exists = list.some(
      (item) =>
        item.kind === loc.kind &&
        item.nodeId === loc.nodeId &&
        item.rootPath === loc.rootPath &&
        item.relDir === loc.relDir,
    )
    if (!exists) {
      list.push(loc)
      this.#trackedLocations.set(sessionId, list)
    }
  }

  async #resolveRemoteCacheRoot(nodeId: string, platform: 'posix' | 'win32'): Promise<string> {
    if (platform === 'win32') {
      throw new HelmxError(
        'not_supported',
        `Remote Windows node '${nodeId}' does not support unrestricted terminal attachment cache`,
        501,
        { nodeId, platform },
      )
    }
    const cached = this.#remoteCacheRoots.get(nodeId)
    if (cached !== undefined) return cached

    const res = await this.#deps.exec(
      nodeId,
      'sh',
      [
        '-c',
        'd="${HELMX_DATA_DIR:-$HOME/.helmx}/cache/terminal-attachments"; mkdir -p "$d" && chmod 700 "$d" && cd -P -- "$d" && pwd -P',
      ],
      { cwd: '/', timeoutMs: 5_000 },
    )
    if (res.exitCode !== 0 || res.stdout.trim() === '') {
      throw new HelmxError(
        'terminal_attachment_storage_failed',
        `Failed to initialize terminal attachment cache on node '${nodeId}': ${res.stderr.trim() || `exit ${res.exitCode ?? 'unknown'}`}`,
        500,
        { nodeId },
      )
    }
    const resolved = res.stdout.trim()
    this.#remoteCacheRoots.set(nodeId, resolved)
    return resolved
  }

  async #cleanupScopedDir(nodeId: string, rootPath: string, relDir: string): Promise<void> {
    const fs = this.#deps.scopedFs({ nodeId, rootPath })
    let entries
    try {
      entries = await fs.listDir(relDir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.kind === 'file') {
        await fs.removeFile(`${relDir}/${entry.name}`).catch(() => undefined)
      }
    }
    if (nodeId === 'local') {
      await rm(join(rootPath, relDir), { recursive: true, force: true }).catch(() => undefined)
    } else {
      const node = this.#deps.getNodeInfo(nodeId)
      if (node?.online && node.platform !== 'win32') {
        const absDir = joinTargetAbsolutePath(rootPath, relDir, 'posix')
        await this.#deps
          .exec(nodeId, 'rmdir', ['--', absDir], { cwd: '/', timeoutMs: 5_000 })
          .catch(() => undefined)
      }
    }
  }
}
