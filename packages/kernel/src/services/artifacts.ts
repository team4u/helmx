/**
 * ArtifactService: manages conversation artifacts and oversized tool-output spills.
 * - Registering a source file copies it into `artifacts/<convId>/` and records metadata:
 *   text MIME types are decoded, redacted via `SecretStash.redact`, and atomically written (preserving the
 *   non-leakage guarantee across registered files); binary files are copied byte-for-byte with no re-encoding;
 * - Spill persists the full text when UTF-8 byte length exceeds 32 KiB and returns a 4 KiB head preview;
 * - All written text and model previews pass through SecretStash redaction while keeping existing placeholders intact.
 */
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import {
  HelmxError,
  isArtifactKind,
  type ArtifactKind,
  type ArtifactMetadata,
  type ReadArtifactOptions,
} from '@helmx/protocol'
import { FileNotFoundError, atomicWriteFile, copyFilePrivate, readTextFile } from '@helmx/env-io'
import { BINARY_MIME, detectMimeByExtension, detectWorkspaceFileMime, isTextMime } from './file-mime.js'

/** Metadata repository contract: implemented by the durable layer (`state.sqlite` artifacts table). */
interface ArtifactRepository {
  get(id: string): ArtifactMetadata | undefined
  list(conversationId: number): ArtifactMetadata[]
  put(metadata: ArtifactMetadata): void
  deleteByConversation(conversationId: number): void
}

/** In-memory/test implementation; production uses the `pi-durable` artifacts table. */
export class InMemoryArtifactRepository implements ArtifactRepository {
  private readonly items = new Map<string, ArtifactMetadata>()

  get(id: string): ArtifactMetadata | undefined {
    return this.items.get(id)
  }

  list(conversationId: number): ArtifactMetadata[] {
    return [...this.items.values()]
      .filter((a) => a.conversationId === conversationId)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  put(metadata: ArtifactMetadata): void {
    this.items.set(metadata.id, metadata)
  }

  deleteByConversation(conversationId: number): void {
    for (const [id, item] of this.items) {
      if (item.conversationId === conversationId) this.items.delete(id)
    }
  }
}

/** Spill threshold: only spills when exceeding 32 KiB (UTF-8 bytes). */
const SPILL_THRESHOLD_BYTES = 32 * 1024
/** Head preview length: 4 KiB (UTF-8 safe truncation). */
const PREVIEW_HEAD_BYTES = 4 * 1024
/** Bounded chunk size shared by fixed-length artifact handle reads (`fh.read`). */
const ARTIFACT_HANDLE_READ_CHUNK_BYTES = 64 * 1024

function assertValidReadMaxBytes(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new HelmxError(
      'validation_error',
      `readArtifact maxBytes must be a non-negative safe integer (got ${String(maxBytes)})`,
      400,
      { maxBytes },
    )
  }
}

async function readHandleRange(
  fh: Awaited<ReturnType<typeof open>>,
  offset: number,
  maxBytes: number,
): Promise<Buffer> {
  if (maxBytes <= 0) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let bytesReadTotal = 0
  while (bytesReadTotal < maxBytes) {
    const want = Math.min(ARTIFACT_HANDLE_READ_CHUNK_BYTES, maxBytes - bytesReadTotal)
    const chunk = Buffer.allocUnsafe(want)
    const { bytesRead } = await fh.read(chunk, 0, want, offset + bytesReadTotal)
    if (bytesRead === 0) break
    chunks.push(bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead))
    bytesReadTotal += bytesRead
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bytesReadTotal)
}
/** Uploaded artifact size cap: 15 MiB. */
export const MAX_ARTIFACT_BYTES = 15 * 1024 * 1024
/**
 * Valid protocol-layer `callId` format: starts with ASCII alphanumeric, followed by `A-Za-z0-9._:|+-`,
 * forbidding `..` and path separators. Covers Anthropic (`toolu_*`), OpenAI Completions (`call_*`),
 * and OpenAI Responses (`call_*|fc_*`).
 */
const CALL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:|+-]{0,255}$/
const DIRECT_FILENAME_CALL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/

function toSpillFileName(callId: string): string {
  if (DIRECT_FILENAME_CALL_ID_PATTERN.test(callId)) {
    return `tool-spill-${callId}.txt`
  }
  const slug = callId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
  const digest = createHash('sha256').update(callId).digest('hex').slice(0, 12)
  return `tool-spill-${slug}-${digest}.txt`
}

/** Maximum length for uploaded filenames. */
const MAX_UPLOAD_NAME_LENGTH = 200

/** Sanitize uploaded filename: redact secrets first (caller computes MIME on raw name beforehand), then reject traversal/controls/oversized names. */
export function sanitizeUploadFilename(
  raw: string,
  redact: (text: string) => string = (text) => text,
): string {
  const safeRaw = redact(raw)
  const name = safeRaw.trim()
  if (
    name === '' ||
    name.length > MAX_UPLOAD_NAME_LENGTH ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    /[\x00-\x1f\x7f]/.test(name)
  ) {
    throw new HelmxError('validation_error', `invalid artifact filename: ${safeRaw}`, 400)
  }
  return name
}

function tryDecodeUtf8WithoutNul(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return undefined
  }
}

interface RegisterOptions {
  /** Display name; defaults to source filename. */
  name?: string
  mimeType?: string
}

interface SpillResult {
  text: string
  artifact?: ArtifactMetadata
}

/**
 * Dependency for re-checking conversation existence right before write (injected by HTTP upload path):
 * closes the interleaving window between initial validation -> conversation deletion -> upload completion
 * (reading up to 15 MiB can take a while), preventing orphan files under `artifacts/<deletedConv>/`.
 * Omitted when not needed (tool path runs inside a live turn with a trusted conversation ID).
 */
interface WriteUploadedDeps {
  conversationExists(conversationId: number): boolean | Promise<boolean>
}

function detectMime(name: string): string {
  return detectMimeByExtension(name) ?? BINARY_MIME
}

/** UTF-8 safe head truncation: slices by byte budget without splitting multi-byte code points. */
function truncateUtf8Safe(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8')
}

/** UTF-8 safe tail truncation: takes the trailing `maxBytes` bytes (used for tail summaries). */
function truncateUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1
  return buf.subarray(start).toString('utf8')
}

export type { ArtifactKind, ArtifactMetadata }

/** Format `[Artifact]` marker for oversized tool-output spills (never exposes Hub-relative disk `path=`). */
export function formatArtifactSpillMarker(
  metadata: Pick<ArtifactMetadata, 'id' | 'name' | 'size'>,
): string {
  return (
    `[Artifact] id=${metadata.id} name=${metadata.name} size=${metadata.size} ` +
    `(read_artifact to inspect/search; bash: helmx artifacts get ${metadata.id} --output <path>)`
  )
}

/**
 * Artifact relative path (POSIX separator, the canonical form stored in DB and read cross-platform).
 *
 * Must NEVER be generated with `path.join`: Windows would produce backslashes, whereas `resolveStoredPath`
 * splits on `/` and explicitly rejects backslashes (traversal guard), breaking immediate reads on the same host.
 */
function artifactRelPath(conversationId: number, storedName: string): string {
  return `artifacts/${String(conversationId)}/${storedName}`
}

function artifactReadOpenFlags(): number {
  if (process.platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number') {
    return fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
  }
  return fsConstants.O_RDONLY
}

/** Map a vanished artifact path/file to 404 `artifact_file_missing`; any other failure (e.g. EACCES) propagates untouched. */
function mapArtifactFileMissing(metadata: ArtifactMetadata): (error: unknown) => never {
  return (error: unknown): never => {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HelmxError('artifact_file_missing', `artifact file missing: ${metadata.id}`, 404, {
        artifactId: metadata.id,
      })
    }
    throw error
  }
}

export class ArtifactService {
  constructor(
    private readonly dataDir: string,
    private readonly repository: ArtifactRepository,
    /** Filters registered secrets before touching disk or returning output to model context. */
    private readonly stash?: { redact(text: string): string },
    private readonly options?: { assertWritable?: () => void },
  ) {}

  /**
   * Per-conversation write/delete chain: serializes disk writes + metadata mutations for one
   * conversation so an upload that already passed its existence check can never recreate the
   * directory of a conversation deleted concurrently (existence checks alone cannot close that
   * interleaving — the write itself awaits). Chains settle to empty tails so keys never leak.
   */
  private readonly conversationChains = new Map<number, Promise<unknown>>()

  private runOnConversationChain<T>(conversationId: number, op: () => Promise<T>): Promise<T> {
    const prev = this.conversationChains.get(conversationId) ?? Promise.resolve()
    const run = prev.then(op, op)
    const tail = run.then(
      () => {},
      () => {},
    )
    this.conversationChains.set(conversationId, tail)
    void tail.then(() => {
      if (this.conversationChains.get(conversationId) === tail) this.conversationChains.delete(conversationId)
    })
    return run
  }

  /** Boundary check on `conversationId`: positive safe integer only (prevents `-1` or floats from escaping dirs). */
  private assertConversationId(conversationId: number): void {
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      throw new HelmxError(
        'validation_error',
        `invalid conversationId: ${String(conversationId)}`,
        400,
        { conversationId },
      )
    }
  }

  private redactText(text: string): string {
    return this.stash !== undefined ? this.stash.redact(text) : text
  }

  private isDeclaredText(rawMimeType: string, mimeType: string, detectedNameMime: string): boolean {
    return isTextMime(rawMimeType) || isTextMime(mimeType) || isTextMime(detectedNameMime)
  }

  private async ensureContainedSubdir(
    parentReal: string,
    segment: string,
    roleLabel: string,
  ): Promise<string> {
    const candidate = join(parentReal, segment)
    let missing = false
    try {
      const lst = await lstat(candidate)
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new HelmxError(
          'artifact_path_illegal',
          `${roleLabel} escapes allowed root or is not a directory`,
          500,
        )
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        missing = true
      } else {
        throw error
      }
    }
    if (missing) {
      await mkdir(candidate, { recursive: true })
    }
    const lst = await lstat(candidate)
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new HelmxError(
        'artifact_path_illegal',
        `${roleLabel} escapes allowed root or is not a directory`,
        500,
      )
    }
    const real = await realpath(candidate)
    if (!real.startsWith(parentReal + sep)) {
      throw new HelmxError('artifact_path_illegal', `${roleLabel} escapes allowed root`, 500)
    }
    return real
  }

  /**
   * Resolve (and create if absent) `dataDir/artifacts/<convId>` with 3-layer realpath + non-symlink
   * containment so writes never follow symlinked `artifacts/` or `<convId>` dirs outside `dataDir`.
   */
  private async resolveContainedWriteDir(conversationId: number): Promise<string> {
    await mkdir(this.dataDir, { recursive: true })
    const dataRoot = await realpath(this.dataDir)
    const artifactsRoot = await this.ensureContainedSubdir(dataRoot, 'artifacts', 'artifacts root')
    return this.ensureContainedSubdir(artifactsRoot, String(conversationId), 'artifact conversation directory')
  }

  /**
   * Resolve an existing `dataDir/artifacts/<convId>` for deletion/listing without creating missing dirs;
   * rejects any symlink escape at the `artifacts` or `<convId>` layers before `rm` runs.
   */
  private async resolveContainedExistingDir(conversationId: number, actionLabel: string): Promise<string | undefined> {
    let dataRoot: string
    try {
      dataRoot = await realpath(this.dataDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    const checkLayer = async (parentReal: string, segment: string, roleLabel: string): Promise<string | undefined> => {
      const candidate = join(parentReal, segment)
      let lst: Awaited<ReturnType<typeof lstat>>
      try {
        lst = await lstat(candidate)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new HelmxError('artifact_path_illegal', `${roleLabel} escapes allowed root; ${actionLabel} rejected`, 500)
      }
      const real = await realpath(candidate)
      if (!real.startsWith(parentReal + sep)) {
        throw new HelmxError('artifact_path_illegal', `${roleLabel} escapes allowed root; ${actionLabel} rejected`, 500)
      }
      return real
    }
    const artifactsRoot = await checkLayer(dataRoot, 'artifacts', 'artifacts root')
    if (artifactsRoot === undefined) return undefined
    return checkLayer(artifactsRoot, String(conversationId), 'artifact conversation directory')
  }

  /**
   * Register a source file: copies (0600) into `artifacts/<convId>/` and returns metadata.
   * - Text MIME types: read text -> `stash.redact` -> atomic write so registration never bypasses
   *   SecretStash guarantees; writes verbatim if no stash is configured (never fakes security silently);
   * - Binary files: copied byte-for-byte without text re-encoding.
   */
  async register(
    conversationId: number,
    sourcePath: string,
    opts: RegisterOptions = {},
  ): Promise<ArtifactMetadata> {
    this.options?.assertWritable?.()
    this.assertConversationId(conversationId)
    if (typeof sourcePath !== 'string' || sourcePath === '') {
      throw new Error('sourcePath cannot be empty')
    }
    const rawName = opts.name ?? sourcePath.split(/[\\/]/).pop() ?? 'artifact'
    const detectedNameMime = detectMime(rawName.trim())
    const name = this.redactText(rawName)
    if (name === '' || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
      throw new Error(`invalid artifact name: ${name}`)
    }
    const rawMimeType =
      opts.mimeType !== undefined && opts.mimeType.trim() !== '' ? opts.mimeType.trim().toLowerCase() : detectedNameMime
    const mimeType = this.redactText(rawMimeType)
    const declaredText = this.isDeclaredText(rawMimeType, mimeType, detectedNameMime)
    // Chained like uploads (ordering vs deleteConversation); no existence check by design —
    // the tool-spill path runs inside a live turn with a trusted conversation ID.
    return this.runOnConversationChain(conversationId, async () => {
      const convDir = await this.resolveContainedWriteDir(conversationId)
      const id = randomUUID()
      const storedName = `${id}-${name}`
      const dest = join(convDir, storedName)
      let size: number
      if (declaredText) {
        // Read source text and redact first: registration copies must honor stash non-leakage guarantees.
        const raw = await readTextFile(sourcePath)
        const safe = this.redactText(raw)
        await atomicWriteFile(dest, safe)
        size = Buffer.byteLength(safe, 'utf8')
      } else if (this.stash !== undefined) {
        const srcBuf = await readFile(sourcePath)
        const srcBytes = new Uint8Array(srcBuf.buffer, srcBuf.byteOffset, srcBuf.byteLength)
        const strictUtf8 = tryDecodeUtf8WithoutNul(srcBytes)
        if (strictUtf8 !== undefined) {
          const safe = this.stash.redact(strictUtf8)
          if (safe !== strictUtf8 || detectWorkspaceFileMime(rawName, srcBytes).isText) {
            await atomicWriteFile(dest, safe)
            size = Buffer.byteLength(safe, 'utf8')
          } else {
            await copyFilePrivate(sourcePath, dest)
            size = (await stat(dest)).size
          }
        } else {
          await copyFilePrivate(sourcePath, dest)
          size = (await stat(dest)).size
        }
      } else {
        await copyFilePrivate(sourcePath, dest)
        size = (await stat(dest)).size
      }
      const metadata: ArtifactMetadata = {
        id,
        conversationId,
        kind: 'registered',
        name,
        path: artifactRelPath(conversationId, storedName),
        mimeType,
        size,
        createdAt: Date.now(),
      }
      this.repository.put(metadata)
      return metadata
    })
  }

  /**
   * Upload write: cross-platform HTTP artifact upload entrypoint (handles both binary streams and JSON base64).
   * - Capped at 15 MiB (`413 artifact_too_large` on overflow);
   * - Text MIME types (and NUL-free valid UTF-8 text payloads) pass through `stash.redact` before atomic write;
   * - Genuine binary files are written atomically byte-for-byte (no UTF-8 re-encoding);
   * - Written verbatim when no stash is configured (never fakes security silently).
   */
  async writeUploaded(
    conversationId: number,
    input: { name: string; bytes: Uint8Array; mimeType?: string },
    deps?: WriteUploadedDeps,
  ): Promise<ArtifactMetadata> {
    this.options?.assertWritable?.()
    this.assertConversationId(conversationId)
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new HelmxError('validation_error', 'artifact upload input must be an object', 400)
    }
    if (typeof input.name !== 'string') {
      throw new HelmxError('validation_error', 'artifact name must be a string', 400)
    }
    if (!(input.bytes instanceof Uint8Array)) {
      throw new HelmxError('validation_error', 'artifact bytes must be a Uint8Array', 400)
    }
    if (input.mimeType !== undefined && typeof input.mimeType !== 'string') {
      throw new HelmxError('validation_error', 'artifact mimeType must be a string', 400)
    }
    // Detect MIME from raw name BEFORE redacting display name so redaction does not mask extension classification.
    const detectedNameMime = detectMime(input.name.trim())
    const redactFn = this.stash !== undefined ? (text: string) => this.stash!.redact(text) : undefined
    const safeName = sanitizeUploadFilename(input.name, redactFn)
    if (input.bytes.byteLength > MAX_ARTIFACT_BYTES) {
      throw new HelmxError(
        'artifact_too_large',
        `artifact size exceeds 15 MiB limit (${input.bytes.byteLength} > ${MAX_ARTIFACT_BYTES})`,
        413,
        { maxBytes: MAX_ARTIFACT_BYTES, actualBytes: input.bytes.byteLength },
      )
    }
    const rawMimeType =
      input.mimeType !== undefined && input.mimeType.trim() !== ''
        ? input.mimeType.trim().toLowerCase()
        : detectedNameMime
    const mimeType = this.redactText(rawMimeType)
    const declaredText = this.isDeclaredText(rawMimeType, mimeType, detectedNameMime)
    // Existence check, write, and metadata put run inside the per-conversation chain: relative to a
    // concurrently running deleteConversation (rm + metadata purge) the upload either completes
    // wholly before the purge (final state clean) or observes the deletion and rejects 404 — it can
    // never recreate the directory of a deleted conversation as an orphan.
    return this.runOnConversationChain(conversationId, async () => {
      if (deps !== undefined && !(await deps.conversationExists(conversationId))) {
        throw new HelmxError('not_found', `conversation not found: ${conversationId}`, 404, { conversationId })
      }
      const convDir = await this.resolveContainedWriteDir(conversationId)
      const id = randomUUID()
      const storedName = `${id}-${safeName}`
      const dest = join(convDir, storedName)
      let size: number
      if (declaredText) {
        const raw = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength).toString('utf8')
        const safeText = this.redactText(raw)
        await atomicWriteFile(dest, safeText)
        size = Buffer.byteLength(safeText, 'utf8')
      } else if (this.stash !== undefined) {
        const strictUtf8 = tryDecodeUtf8WithoutNul(input.bytes)
        if (strictUtf8 !== undefined) {
          const safeText = this.stash.redact(strictUtf8)
          if (safeText !== strictUtf8) {
            await atomicWriteFile(dest, safeText)
            size = Buffer.byteLength(safeText, 'utf8')
          } else {
            await atomicWriteFile(dest, input.bytes)
            size = input.bytes.byteLength
          }
        } else {
          await atomicWriteFile(dest, input.bytes)
          size = input.bytes.byteLength
        }
      } else {
        await atomicWriteFile(dest, input.bytes)
        size = input.bytes.byteLength
      }
      const metadata: ArtifactMetadata = {
        id,
        conversationId,
        kind: 'upload',
        name: safeName,
        path: artifactRelPath(conversationId, storedName),
        mimeType,
        size,
        createdAt: Date.now(),
      }
      this.repository.put(metadata)
      return metadata
    })
  }

  async get(id: string): Promise<ArtifactMetadata> {
    const metadata = this.repository.get(id)
    if (metadata === undefined) throw new FileNotFoundError(`artifact ${id}`)
    return metadata
  }

  async list(conversationId: number): Promise<ArtifactMetadata[]> {
    this.assertConversationId(conversationId)
    return this.repository.list(conversationId)
  }

  /**
   * Artifact metadata shape gate: path must have the form `artifacts/<positiveConvId>/<file>`,
   * conversationId must be a positive safe integer matching the path segment, and kind must be
   * `'upload' | 'registered' | 'spill'`. The store (in-memory Map / sqlite) is not a trusted
   * boundary; hand-edited DB entries must never allow reading arbitrary files.
   */
  private assertMetadataShape(metadata: ArtifactMetadata): void {
    if (
      !Number.isSafeInteger(metadata.conversationId) ||
      metadata.conversationId <= 0 ||
      !isArtifactKind(metadata.kind) ||
      typeof metadata.path !== 'string'
    ) {
      throw new HelmxError('artifact_metadata_illegal', `invalid artifact metadata: ${metadata.id}`, 500)
    }
    const parts = metadata.path.split('/')
    if (
      parts.length !== 3 ||
      parts[0] !== 'artifacts' ||
      parts[1] !== String(metadata.conversationId) ||
      parts[2] === undefined ||
      parts[2].length === 0 ||
      parts[2] === '.' ||
      parts[2] === '..' ||
      parts[2].includes('\\') ||
      parts[2].includes('\0')
    ) {
      throw new HelmxError('artifact_metadata_illegal', `invalid artifact registration path; read rejected: ${metadata.path}`, 500)
    }
  }

  /**
   * Resolve `metadata.path` to an absolute realpath inside `dataDir/artifacts/<convId>/`.
   * Three-layer realpath (dataDir -> artifacts root -> conversation dir -> target file) guards
   * against symlink escapes at every directory level; maps ENOENT faithfully to 404
   * `artifact_file_missing` while rethrowing non-ENOENT failures (e.g. EACCES) as-is.
   */
  private async resolveStoredPath(metadata: ArtifactMetadata): Promise<string> {
    this.assertMetadataShape(metadata)
    const fileSegment = metadata.path.split('/')[2]!
    const mapMissing = mapArtifactFileMissing(metadata)
    const dataRoot = await realpath(this.dataDir).catch(mapMissing)
    const artifactsRoot = await realpath(join(dataRoot, 'artifacts')).catch(mapMissing)
    if (!artifactsRoot.startsWith(dataRoot + sep)) {
      throw new HelmxError('artifact_path_illegal', 'artifacts root escapes dataDir; read rejected', 500)
    }
    const conversationRoot = await realpath(join(artifactsRoot, String(metadata.conversationId))).catch(mapMissing)
    if (!conversationRoot.startsWith(artifactsRoot + sep)) {
      throw new HelmxError(
        'artifact_path_illegal',
        'artifact conversation directory escapes artifacts root; read rejected',
        500,
      )
    }
    const filePath = await realpath(join(conversationRoot, fileSegment)).catch(mapMissing)
    if (!filePath.startsWith(conversationRoot + sep)) {
      throw new HelmxError('artifact_path_illegal', 'artifact registration path escapes allowed root; read rejected', 500)
    }
    return filePath
  }

  /**
   * Open a resolved artifact path with `O_NOFOLLOW` and verify it is a regular file; the handle is closed on any
   * failure so callers own a ready-to-read handle plus its size (single source for full and sliced reads).
   */
  private async openRegularArtifactFile(
    metadata: ArtifactMetadata,
    targetReal: string,
  ): Promise<{ fh: Awaited<ReturnType<typeof open>>; size: number }> {
    const fh = await open(targetReal, artifactReadOpenFlags()).catch(mapArtifactFileMissing(metadata))
    try {
      const info = await fh.stat()
      if (!info.isFile()) {
        throw new HelmxError('artifact_path_illegal', `artifact path is not a regular file: ${metadata.id}`, 500)
      }
      return { fh, size: info.size }
    } catch (error) {
      await fh.close()
      throw error
    }
  }

  private async readOpenedBytesForMetadata(
    metadata: ArtifactMetadata,
    options?: ReadArtifactOptions,
  ): Promise<Uint8Array> {
    const maxBytes = options?.maxBytes
    if (maxBytes !== undefined) {
      assertValidReadMaxBytes(maxBytes)
    }
    const targetReal = await this.resolveStoredPath(metadata)
    const { fh, size } = await this.openRegularArtifactFile(metadata, targetReal)
    try {
      if (maxBytes === undefined) {
        const buffer = await fh.readFile()
        return new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength))
      }
      if (size > maxBytes) {
        throw new HelmxError(
          'artifact_too_large',
          `artifact '${metadata.id}' size (${size} bytes) exceeds read limit of ${maxBytes} bytes`,
          413,
          { artifactId: metadata.id, actualBytes: size, maxBytes },
        )
      }
      // Probe up to maxBytes + 1 on the same open fd so concurrent appends after stat()
      // cannot silently expand past the limit or allocate an unbounded buffer.
      const probeLimit = maxBytes < Number.MAX_SAFE_INTEGER ? maxBytes + 1 : maxBytes
      const probe = await readHandleRange(fh, 0, probeLimit)
      if (probe.byteLength > maxBytes) {
        throw new HelmxError(
          'artifact_too_large',
          `artifact '${metadata.id}' read size (${probe.byteLength}+ bytes) exceeds read limit of ${maxBytes} bytes`,
          413,
          { artifactId: metadata.id, actualBytes: probe.byteLength, maxBytes },
        )
      }
      return new Uint8Array(probe.buffer.slice(probe.byteOffset, probe.byteOffset + probe.byteLength))
    } finally {
      await fh.close()
    }
  }

  /** Read artifact contents as UTF-8 text (using O_NOFOLLOW + fstat containment). */
  async readContent(id: string): Promise<string> {
    const metadata = await this.get(id)
    const bytes = await this.readOpenedBytesForMetadata(metadata)
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')
  }

  /**
   * Read raw artifact bytes from pre-fetched metadata (metadata shape gate + 3-layer realpath
   * symlink-escape guard + O_NOFOLLOW + fstat + ENOENT -> 404 artifact_file_missing + isolated Uint8Array copy).
   */
  async readBufferForMetadata(
    metadata: ArtifactMetadata,
    options?: ReadArtifactOptions,
  ): Promise<Uint8Array> {
    return this.readOpenedBytesForMetadata(metadata, options)
  }

  /** Read raw artifact bytes (used by HTTP downloads, plugin readArtifact, and multimodal attachments). */
  async readBuffer(id: string): Promise<Uint8Array> {
    const metadata = await this.get(id)
    return this.readBufferForMetadata(metadata)
  }

  /**
   * Positioned partial artifact read (`fh.read`) used by paginated `read_artifact` so reading a 4 KiB page
   * never copies the entire 15 MiB file into memory.
   */
  async readSlice(id: string, offset: number, maxBytes: number): Promise<{ slice: Buffer; totalSize: number }> {
    const metadata = await this.get(id)
    const targetReal = await this.resolveStoredPath(metadata)
    const { fh, size: totalSize } = await this.openRegularArtifactFile(metadata, targetReal)
    try {
      if (offset >= totalSize || maxBytes <= 0) {
        return { slice: Buffer.alloc(0), totalSize }
      }
      const slice = await readHandleRange(fh, offset, Math.min(maxBytes, totalSize - offset))
      return { slice, totalSize }
    } finally {
      await fh.close()
    }
  }

  /**
   * Persist an already-validated and redacted spill artifact without truncating to a preview.
   * Shared by both `spill()` (32 KiB preview policy) and `writeSpillArtifact()` (`bash` full tail capture).
   */
  private async persistValidatedSpill(
    conversationId: number,
    callId: string,
    safeText: string,
    totalBytes: number,
  ): Promise<ArtifactMetadata> {
    return this.runOnConversationChain(conversationId, async () => {
      const convDir = await this.resolveContainedWriteDir(conversationId)
      const fileName = toSpillFileName(callId)
      const absPath = join(convDir, fileName)
      await atomicWriteFile(absPath, safeText)
      const metadata: ArtifactMetadata = {
        id: randomUUID(),
        conversationId,
        kind: 'spill',
        name: fileName,
        path: artifactRelPath(conversationId, fileName),
        mimeType: 'text/plain',
        size: totalBytes,
        createdAt: Date.now(),
      }
      this.repository.put(metadata)
      return metadata
    })
  }

  private validateAndRedactSpill(conversationId: number, callId: string, text: string): {
    safeText: string
    totalBytes: number
  } {
    this.assertConversationId(conversationId)
    if (typeof text !== 'string') throw new Error('spill text must be a string')
    if (typeof callId !== 'string' || callId === '') throw new Error('callId cannot be empty')
    if (!CALL_ID_PATTERN.test(callId) || callId.includes('..')) {
      throw new Error(`invalid callId: ${callId}`)
    }
    // Redact content first: existing secret placeholders remain untouched while registered secrets are scrubbed.
    const safeText = this.stash !== undefined ? this.stash.redact(text) : text
    return { safeText, totalBytes: Buffer.byteLength(safeText, 'utf8') }
  }

  /**
   * Persist full output directly as a `spill` artifact (redacted, serialized on the conversation chain)
   * without returning a 4 KiB head preview. Used by tools like `bash` that manage their own tail retention.
   */
  async writeSpillArtifact(conversationId: number, callId: string, text: string): Promise<ArtifactMetadata> {
    const { safeText, totalBytes } = this.validateAndRedactSpill(conversationId, callId, text)
    return this.persistValidatedSpill(conversationId, callId, safeText, totalBytes)
  }

  /**
   * Oversized tool-output spill:
   * - `<= 32 KiB`: returned verbatim (no artifact created);
   * - `> 32 KiB`: writes full content to `tool-spill-<callId>.txt` (through stash redaction) and
   *   returns a 4 KiB head preview + truncation marker + tail summary + artifact reference.
   */
  async spill(conversationId: number, callId: string, text: string): Promise<SpillResult> {
    const { safeText, totalBytes } = this.validateAndRedactSpill(conversationId, callId, text)
    if (totalBytes <= SPILL_THRESHOLD_BYTES) {
      return { text: safeText }
    }
    const metadata = await this.persistValidatedSpill(conversationId, callId, safeText, totalBytes)
    const head = truncateUtf8Safe(safeText, PREVIEW_HEAD_BYTES)
    const tail = truncateUtf8Tail(safeText, 256)
    const text2 =
      `${head}\n\n...[output too long, truncated. Full result (${totalBytes} bytes) written to artifact]...\n\n` +
      `--- tail summary ---\n${tail}\n\n` +
      formatArtifactSpillMarker(metadata)
    return { text: text2, artifact: metadata }
  }

  /**
   * Cascading deletion: delete artifact files on disk first, then remove metadata on success.
   * Order must not be reversed: deleting metadata first before a failed `rm` leaves unindexed orphan files;
   * crashing between `rm` and deleting metadata can simply be retried idempotently on the next delete with zero data loss.
   */
  async deleteConversation(conversationId: number): Promise<void> {
    this.options?.assertWritable?.()
    this.assertConversationId(conversationId)
    // Runs on the same per-conversation chain as uploads/registrations: an in-flight write that
    // queued earlier finishes first and is then purged wholesale; anything queued after observes
    // its own existence re-check (upload path) or lands before the purge completes.
    await this.runOnConversationChain(conversationId, async () => {
      const containedDir = await this.resolveContainedExistingDir(conversationId, 'delete')
      if (containedDir !== undefined) {
        await rm(containedDir, { recursive: true, force: true })
      }
      this.repository.deleteByConversation(conversationId)
    })
  }

  /** Actual filenames in the conversation artifact directory (used by test assertions). */
  async listFiles(conversationId: number): Promise<string[]> {
    this.assertConversationId(conversationId)
    const containedDir = await this.resolveContainedExistingDir(conversationId, 'list')
    if (containedDir === undefined) return []
    try {
      return (await readdir(containedDir)).sort()
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return []
      throw err
    }
  }

  /** Ensure conversation artifact directory exists (for callers placing files directly). */
  async ensureConversationDir(conversationId: number): Promise<string> {
    this.options?.assertWritable?.()
    this.assertConversationId(conversationId)
    return this.resolveContainedWriteDir(conversationId)
  }
}
