/**
 * Cross-node pasted image storage, magic-byte validation, streaming upload limit,
 * `Profile.restrictToCwd` boundary enforcement, and session-scoped cleanup for `builtin:terminal`.
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { HelmxError, type ScopedFsTarget, type ScopedNodeFs } from '@helmx/protocol'
import type { TerminalExecResult, TerminalNodeDescriptor } from './actor.js'
import type { TerminalSession } from './contracts.js'

export const MAX_TERMINAL_PASTE_IMAGE_BYTES = 15 * 1024 * 1024 // 15 MiB
export const TERMINAL_PASTE_IMAGE_ROUTE_PATH = '/terminals/:id/paste-image' as const
export const TERMINAL_PASTE_IMAGE_LOCAL_SUBDIR = 'paste-images' as const
export const TERMINAL_PASTE_IMAGE_RESTRICTED_SUBDIR = '.helmx/terminal-paste' as const

export type TerminalPasteImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
export type TerminalPasteImageExt = 'png' | 'jpg' | 'gif' | 'webp'

export interface SniffedTerminalPasteImage {
  readonly mime: TerminalPasteImageMime
  readonly ext: TerminalPasteImageExt
}

export interface TerminalPasteImageResult {
  readonly path: string
  readonly filename: string
  readonly mime: TerminalPasteImageMime
  readonly size: number
  readonly restricted: boolean
}

const SAFE_DIR_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

/**
 * Verifies raw image magic bytes and rejects everything outside the safe raster image allowlist
 * (`image/png`, `image/jpeg`, `image/gif`, `image/webp`). SVG, HTML, scripts, and arbitrary
 * binaries are always rejected regardless of client-supplied MIME headers or filenames.
 */
export function sniffTerminalPasteImage(bytes: Uint8Array): SniffedTerminalPasteImage | null {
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

function imageTooLargeError(maxBytes: number, details?: Record<string, unknown>): HelmxError {
  return new HelmxError(
    'terminal_image_too_large',
    `Pasted image exceeds maximum allowed size (${maxBytes} bytes)`,
    413,
    { maxBytes, ...(details ?? {}) },
  )
}

/**
 * Stream-read a raw binary image upload body chunk-by-chunk, rejecting upfront on oversized
 * `Content-Length` and aborting mid-stream as soon as cumulative bytes exceed `maxBytes`.
 */
export async function readImageUploadStreamWithLimit(
  request: Request,
  maxBytes: number = MAX_TERMINAL_PASTE_IMAGE_BYTES,
): Promise<Uint8Array> {
  const declaredHeader = request.headers.get('content-length')
  if (declaredHeader !== null && declaredHeader.trim() !== '') {
    const declared = Number(declaredHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel().catch(() => undefined)
      throw imageTooLargeError(maxBytes, { declaredBytes: declared })
    }
  }

  if (request.body === null) {
    throw new HelmxError('validation_error', 'Image upload body must not be empty', 400)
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
        await reader.cancel().catch(() => undefined)
        throw imageTooLargeError(maxBytes)
      }
      chunks.push(value)
    }
  } catch (err) {
    if (!(err instanceof HelmxError && err.code === 'terminal_image_too_large')) {
      await reader.cancel(err).catch(() => undefined)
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
    throw new HelmxError('validation_error', 'Image upload body must not be empty', 400)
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

/** Generates a collision-free, shell-safe filename (`paste-YYYYMMDD-HHmmss-<8hex>.<ext>`). */
export function generatePasteImageFilename(
  ext: TerminalPasteImageExt,
  nowMs: number = Date.now(),
  randHex: string = randomBytes(4).toString('hex'),
): string {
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
  const cleanHex = randHex.replace(/[^a-fA-F0-9]/g, '').slice(0, 16) || '00000000'
  return `paste-${stamp}-${cleanHex.toLowerCase()}.${ext}`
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

export interface TerminalPasteImageStoreDeps {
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

interface TrackedPasteLocation {
  readonly kind: 'restricted' | 'remote-cache'
  readonly nodeId: string
  readonly rootPath: string
  readonly relDir: string
}

export class TerminalPasteImageStore {
  readonly #deps: TerminalPasteImageStoreDeps
  readonly #maxBytes: number
  readonly #remoteCacheRoots = new Map<string, string>()
  readonly #trackedLocations = new Map<string, TrackedPasteLocation[]>()

  constructor(deps: TerminalPasteImageStoreDeps) {
    this.#deps = deps
    this.#maxBytes = deps.maxBytes ?? MAX_TERMINAL_PASTE_IMAGE_BYTES
  }

  get localCacheRoot(): string {
    return join(this.#deps.localDataDir, TERMINAL_PASTE_IMAGE_LOCAL_SUBDIR)
  }

  onNodeOffline(nodeId: string): void {
    this.#remoteCacheRoots.delete(nodeId)
  }

  async writeImage(input: {
    session: TerminalSession
    bytes: Uint8Array
    restricted: boolean
    signal?: AbortSignal
  }): Promise<TerminalPasteImageResult> {
    const { session, bytes, restricted, signal } = input
    if (bytes.byteLength === 0) {
      throw new HelmxError('validation_error', 'Image upload body must not be empty', 400)
    }
    if (bytes.byteLength > this.#maxBytes) {
      throw imageTooLargeError(this.#maxBytes, { size: bytes.byteLength })
    }

    const sniffed = sniffTerminalPasteImage(bytes)
    if (sniffed === null) {
      throw new HelmxError(
        'unsupported_media_type',
        'Only PNG, JPEG, GIF, and WebP images are supported for terminal image paste',
        415,
      )
    }

    const nodeInfo = this.#deps.getNodeInfo(session.nodeId)
    if (!nodeInfo?.online) {
      throw new HelmxError(
        'node_offline',
        `Compute node '${session.nodeId}' is offline; cannot store pasted image`,
        409,
        { nodeId: session.nodeId, id: session.id },
      )
    }

    const platform: 'posix' | 'win32' = nodeInfo.platform === 'win32' ? 'win32' : 'posix'
    const safeId = sanitizeTerminalDirSegment(session.id)
    const filename = generatePasteImageFilename(
      sniffed.ext,
      this.#deps.now?.(),
      this.#deps.randomHex?.(),
    )

    let rootPath: string
    let relDir: string

    if (restricted) {
      rootPath = session.cwd
      relDir = `${TERMINAL_PASTE_IMAGE_RESTRICTED_SUBDIR}/${safeId}`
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
      mime: sniffed.mime,
      size: bytes.byteLength,
      restricted,
    }
  }

  /** Best-effort cleanup of pasted image directories when terminals are removed. */
  async cleanupSessions(sessions: ReadonlyArray<TerminalSession>): Promise<void> {
    for (const session of sessions) {
      let safeId: string
      try {
        safeId = sanitizeTerminalDirSegment(session.id)
      } catch {
        continue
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

  #recordTrackedLocation(sessionId: string, loc: TrackedPasteLocation): void {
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
        `Remote Windows node '${nodeId}' does not support unrestricted terminal paste cache`,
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
        'd="${HELMX_DATA_DIR:-$HOME/.helmx}/cache/terminal-paste"; mkdir -p "$d" && chmod 700 "$d" && cd -P -- "$d" && pwd -P',
      ],
      { cwd: '/', timeoutMs: 5_000 },
    )
    if (res.exitCode !== 0 || res.stdout.trim() === '') {
      throw new HelmxError(
        'terminal_paste_storage_failed',
        `Failed to initialize terminal image paste cache on node '${nodeId}': ${res.stderr.trim() || `exit ${res.exitCode ?? 'unknown'}`}`,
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
