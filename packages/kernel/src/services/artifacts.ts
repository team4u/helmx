/**
 * ArtifactService: manages conversation artifacts (registered/uploaded/spill) with 3-layer
 * realpath + O_NOFOLLOW containment, per-conversation serialization, and SecretStash redaction.
 */
import { FileNotFoundError, atomicWriteFile, copyFilePrivate, createKeyedMutex, readTextFile } from '@helmx/env-io'
import { HelmxError, isArtifactKind, type ArtifactKind, type ArtifactMetadata, type ReadArtifactOptions } from '@helmx/protocol'
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { BINARY_MIME, detectMimeByExtension, detectWorkspaceFileMime, isTextMime } from './file-mime.js'

export type { ArtifactKind, ArtifactMetadata }
export const MAX_ARTIFACT_BYTES = 15 * 1024 * 1024

const SPILL_THRESHOLD_BYTES = 32 * 1024
const PREVIEW_HEAD_BYTES = 4 * 1024
const ARTIFACT_HANDLE_READ_CHUNK_BYTES = 64 * 1024
const MAX_UPLOAD_NAME_LENGTH = 200
const CALL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:|+-]{0,255}$/
const DIRECT_FILENAME_CALL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/

interface ArtifactRepository {
  get(id: string): ArtifactMetadata | undefined
  list(conversationId: number): ArtifactMetadata[]
  put(metadata: ArtifactMetadata): void
  deleteByConversation(conversationId: number): void
}

export class InMemoryArtifactRepository implements ArtifactRepository {
  private readonly items = new Map<string, ArtifactMetadata>()
  get(id: string): ArtifactMetadata | undefined { return this.items.get(id) }
  list(conversationId: number): ArtifactMetadata[] {
    return [...this.items.values()].filter((a) => a.conversationId === conversationId).sort((a, b) => a.createdAt - b.createdAt)
  }
  put(metadata: ArtifactMetadata): void { this.items.set(metadata.id, metadata) }
  deleteByConversation(conversationId: number): void {
    for (const [id, item] of this.items) if (item.conversationId === conversationId) this.items.delete(id)
  }
}

async function readHandleRange(fh: Awaited<ReturnType<typeof open>>, offset: number, maxBytes: number): Promise<Buffer> {
  if (maxBytes <= 0) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let total = 0
  while (total < maxBytes) {
    const want = Math.min(ARTIFACT_HANDLE_READ_CHUNK_BYTES, maxBytes - total)
    const chunk = Buffer.allocUnsafe(want)
    const { bytesRead } = await fh.read(chunk, 0, want, offset + total)
    if (bytesRead === 0) break
    chunks.push(bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead))
    total += bytesRead
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)
}

function toSpillFileName(callId: string): string {
  if (DIRECT_FILENAME_CALL_ID_PATTERN.test(callId)) return `tool-spill-${callId}.txt`
  return `tool-spill-${callId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)}-${createHash('sha256').update(callId).digest('hex').slice(0, 12)}.txt`
}

export function sanitizeUploadFilename(raw: string, redact: (text: string) => string = (t) => t): string {
  const safeRaw = redact(raw)
  const name = safeRaw.trim()
  if (!name || name.length > MAX_UPLOAD_NAME_LENGTH || name === '.' || name === '..' || /[\\/\0\x00-\x1f\x7f]/.test(name)) {
    throw new HelmxError('validation_error', `invalid artifact filename: ${safeRaw}`, 400)
  }
  return name
}

function tryDecodeUtf8WithoutNul(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { return undefined }
}

function truncateUtf8(text: string, maxBytes: number, mode: 'head' | 'tail'): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  if (mode === 'head') {
    let end = maxBytes
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1
    return buf.subarray(0, end).toString('utf8')
  }
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1
  return buf.subarray(start).toString('utf8')
}

export function formatArtifactSpillMarker(metadata: Pick<ArtifactMetadata, 'id' | 'name' | 'size'>): string {
  return `[Artifact] id=${metadata.id} name=${metadata.name} size=${metadata.size} (read_artifact to inspect/search; bash: helmx artifacts get ${metadata.id} --output <path>)`
}

const artifactRelPath = (conversationId: number, storedName: string) => `artifacts/${String(conversationId)}/${storedName}`
const artifactReadOpenFlags = (): number =>
  process.platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW : fsConstants.O_RDONLY

const mapArtifactFileMissing = (metadata: ArtifactMetadata) => (error: unknown): never => {
  if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
    throw new HelmxError('artifact_file_missing', `artifact file missing: ${metadata.id}`, 404, { artifactId: metadata.id })
  }
  throw error
}

export class ArtifactService {
  private readonly conversationWrites = createKeyedMutex<number>()

  constructor(
    private readonly dataDir: string,
    private readonly repository: ArtifactRepository,
    private readonly stash?: { redact(text: string): string },
    private readonly options?: { assertWritable?: () => void; capture?: (conversationId: number, text: string) => string },
  ) {}

  private assertConversationId(conversationId: number): void {
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      throw new HelmxError('validation_error', `invalid conversationId: ${String(conversationId)}`, 400, { conversationId })
    }
  }

  private redactText(text: string, conversationId?: number): string {
    const safe = this.stash?.redact(text) ?? text
    return conversationId === undefined ? safe : this.options?.capture?.(conversationId, safe) ?? safe
  }

  private async checkSubdir(parentReal: string, segment: string, roleLabel: string, opts: { create: boolean; actionLabel?: string }): Promise<string | undefined> {
    const candidate = join(parentReal, segment)
    const errMsg = opts.actionLabel ? `${roleLabel} escapes allowed root; ${opts.actionLabel} rejected` : `${roleLabel} escapes allowed root or is not a directory`
    let missing = false
    try {
      const lst = await lstat(candidate)
      if (lst.isSymbolicLink() || !lst.isDirectory()) throw new HelmxError('artifact_path_illegal', errMsg, 500)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing = true
      else throw error
    }
    if (missing) {
      if (!opts.create) return undefined
      await mkdir(candidate, { recursive: true })
      const lst = await lstat(candidate)
      if (lst.isSymbolicLink() || !lst.isDirectory()) throw new HelmxError('artifact_path_illegal', errMsg, 500)
    }
    const real = await realpath(candidate)
    if (!real.startsWith(parentReal + sep)) {
      throw new HelmxError('artifact_path_illegal', opts.actionLabel ? errMsg : `${roleLabel} escapes allowed root`, 500)
    }
    return real
  }

  private async resolveContainedWriteDir(conversationId: number): Promise<string> {
    await mkdir(this.dataDir, { recursive: true })
    const dataRoot = await realpath(this.dataDir)
    const artifactsRoot = (await this.checkSubdir(dataRoot, 'artifacts', 'artifacts root', { create: true }))!
    return (await this.checkSubdir(artifactsRoot, String(conversationId), 'artifact conversation directory', { create: true }))!
  }

  private async resolveContainedExistingDir(conversationId: number, actionLabel: string): Promise<string | undefined> {
    let dataRoot: string
    try { dataRoot = await realpath(this.dataDir) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
    const artifactsRoot = await this.checkSubdir(dataRoot, 'artifacts', 'artifacts root', { create: false, actionLabel })
    if (!artifactsRoot) return undefined
    return this.checkSubdir(artifactsRoot, String(conversationId), 'artifact conversation directory', { create: false, actionLabel })
  }

  async register(conversationId: number, sourcePath: string, opts: { name?: string; mimeType?: string } = {}): Promise<ArtifactMetadata> {
    this.options?.assertWritable?.()
    this.assertConversationId(conversationId)
    if (typeof sourcePath !== 'string' || !sourcePath) throw new Error('sourcePath cannot be empty')
    const rawName = opts.name ?? sourcePath.split(/[\\/]/).pop() ?? 'artifact'
    const detectedMime = detectMimeByExtension(rawName.trim()) ?? BINARY_MIME
    const name = this.redactText(rawName, conversationId)
    if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) throw new Error(`invalid artifact name: ${name}`)
    const rawMime = opts.mimeType?.trim() ? opts.mimeType.trim().toLowerCase() : detectedMime
    const mimeType = this.redactText(rawMime)
    const declaredText = isTextMime(rawMime) || isTextMime(mimeType) || isTextMime(detectedMime)
    return this.conversationWrites.run(conversationId, async () => {
      const convDir = await this.resolveContainedWriteDir(conversationId)
      const id = randomUUID()
      const storedName = `${id}-${name}`
      const dest = join(convDir, storedName)
      let size: number
      if (declaredText) {
        const safe = this.redactText(await readTextFile(sourcePath), conversationId)
        await atomicWriteFile(dest, safe)
        size = Buffer.byteLength(safe, 'utf8')
      } else if (this.stash) {
        const srcBuf = await readFile(sourcePath)
        const srcBytes = new Uint8Array(srcBuf.buffer, srcBuf.byteOffset, srcBuf.byteLength)
        const utf8 = tryDecodeUtf8WithoutNul(srcBytes)
        const safe = utf8 !== undefined ? this.redactText(utf8, conversationId) : undefined
        if (utf8 !== undefined && safe !== undefined && (safe !== utf8 || detectWorkspaceFileMime(rawName, srcBytes).isText)) {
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
      const metadata: ArtifactMetadata = { id, conversationId, kind: 'registered', name, path: artifactRelPath(conversationId, storedName), mimeType, size, createdAt: Date.now() }
      this.repository.put(metadata)
      return metadata
    })
  }

  async writeUploaded(
    conversationId: number,
    input: { name: string; bytes: Uint8Array; mimeType?: string },
    deps?: { conversationExists(conversationId: number): boolean | Promise<boolean>; assertScope?: () => void },
  ): Promise<ArtifactMetadata> {
    this.options?.assertWritable?.()
    this.assertConversationId(conversationId)
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new HelmxError('validation_error', 'artifact upload input must be an object', 400)
    if (typeof input.name !== 'string') throw new HelmxError('validation_error', 'artifact name must be a string', 400)
    if (!(input.bytes instanceof Uint8Array)) throw new HelmxError('validation_error', 'artifact bytes must be a Uint8Array', 400)
    if (input.mimeType !== undefined && typeof input.mimeType !== 'string') throw new HelmxError('validation_error', 'artifact mimeType must be a string', 400)
    const detectedMime = detectMimeByExtension(input.name.trim()) ?? BINARY_MIME
    if (input.bytes.byteLength > MAX_ARTIFACT_BYTES) {
      throw new HelmxError('artifact_too_large', `artifact size exceeds 15 MiB limit (${input.bytes.byteLength} > ${MAX_ARTIFACT_BYTES})`, 413, { maxBytes: MAX_ARTIFACT_BYTES, actualBytes: input.bytes.byteLength })
    }
    const rawMime = input.mimeType?.trim() ? input.mimeType.trim().toLowerCase() : detectedMime
    const mimeType = this.redactText(rawMime)
    const declaredText = isTextMime(rawMime) || isTextMime(mimeType) || isTextMime(detectedMime)
    return this.conversationWrites.run(conversationId, async () => {
      if (deps && !(await deps.conversationExists(conversationId))) {
        throw new HelmxError('not_found', `conversation not found: ${conversationId}`, 404, { conversationId })
      }
      const convDir = await this.resolveContainedWriteDir(conversationId)
      // Capturing protected values can itself persist conversation data.
      deps?.assertScope?.()
      const safeName = sanitizeUploadFilename(input.name, (t) => this.redactText(t, conversationId))
      const id = randomUUID()
      const storedName = `${id}-${safeName}`
      const dest = join(convDir, storedName)
      // A binary download can carry a text extension without being UTF-8 (for example, a GBK CSV).
      const utf8 = declaredText && rawMime !== BINARY_MIME
        ? Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength).toString('utf8')
        : declaredText || this.stash ? tryDecodeUtf8WithoutNul(input.bytes) : undefined
      const safe = utf8 === undefined ? undefined : this.redactText(utf8, conversationId)
      const content = safe !== undefined && safe !== utf8 ? safe : input.bytes
      const size = typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content.byteLength
      await atomicWriteFile(dest, content)
      const metadata: ArtifactMetadata = { id, conversationId, kind: 'upload', name: safeName, path: artifactRelPath(conversationId, storedName), mimeType, size, createdAt: Date.now() }
      try {
        // Group changes are independent of the artifact write lock. Keep the recheck and registration synchronous.
        deps?.assertScope?.()
        this.repository.put(metadata)
      } catch (error) {
        await rm(dest, { force: true })
        throw error
      }
      return metadata
    })
  }

  async get(id: string): Promise<ArtifactMetadata> {
    const metadata = this.repository.get(id)
    if (!metadata) throw new FileNotFoundError(`artifact ${id}`)
    return metadata
  }

  async list(conversationId: number): Promise<ArtifactMetadata[]> {
    this.assertConversationId(conversationId)
    return this.repository.list(conversationId)
  }

  private async resolveStoredPath(metadata: ArtifactMetadata): Promise<string> {
    if (!Number.isSafeInteger(metadata.conversationId) || metadata.conversationId <= 0 || !isArtifactKind(metadata.kind) || typeof metadata.path !== 'string') {
      throw new HelmxError('artifact_metadata_illegal', `invalid artifact metadata: ${metadata.id}`, 500)
    }
    const parts = metadata.path.split('/')
    if (parts.length !== 3 || parts[0] !== 'artifacts' || parts[1] !== String(metadata.conversationId) || !parts[2] || parts[2] === '.' || parts[2] === '..' || /[\\\0]/.test(parts[2])) {
      throw new HelmxError('artifact_metadata_illegal', `invalid artifact registration path; read rejected: ${metadata.path}`, 500)
    }
    const mapMissing = mapArtifactFileMissing(metadata)
    const dataRoot = await realpath(this.dataDir).catch(mapMissing)
    const artifactsRoot = await realpath(join(dataRoot, 'artifacts')).catch(mapMissing)
    if (!artifactsRoot.startsWith(dataRoot + sep)) throw new HelmxError('artifact_path_illegal', 'artifacts root escapes dataDir; read rejected', 500)
    const convRoot = await realpath(join(artifactsRoot, String(metadata.conversationId))).catch(mapMissing)
    if (!convRoot.startsWith(artifactsRoot + sep)) throw new HelmxError('artifact_path_illegal', 'artifact conversation directory escapes artifacts root; read rejected', 500)
    const filePath = await realpath(join(convRoot, parts[2])).catch(mapMissing)
    if (!filePath.startsWith(convRoot + sep)) throw new HelmxError('artifact_path_illegal', 'artifact registration path escapes allowed root; read rejected', 500)
    return filePath
  }

  private async openRegularArtifactFile(metadata: ArtifactMetadata, targetReal: string) {
    const fh = await open(targetReal, artifactReadOpenFlags()).catch(mapArtifactFileMissing(metadata))
    try {
      const info = await fh.stat()
      if (!info.isFile()) throw new HelmxError('artifact_path_illegal', `artifact path is not a regular file: ${metadata.id}`, 500)
      return { fh, size: info.size }
    } catch (error) {
      await fh.close()
      throw error
    }
  }

  async readBufferForMetadata(metadata: ArtifactMetadata, options?: ReadArtifactOptions): Promise<Uint8Array> {
    const maxBytes = options?.maxBytes
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
      throw new HelmxError('validation_error', `readArtifact maxBytes must be a non-negative safe integer (got ${String(maxBytes)})`, 400, { maxBytes })
    }
    const { fh, size } = await this.openRegularArtifactFile(metadata, await this.resolveStoredPath(metadata))
    try {
      if (maxBytes === undefined) {
        const buf = await fh.readFile()
        return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
      }
      if (size > maxBytes) {
        throw new HelmxError('artifact_too_large', `artifact '${metadata.id}' size (${size} bytes) exceeds read limit of ${maxBytes} bytes`, 413, { artifactId: metadata.id, actualBytes: size, maxBytes })
      }
      const probe = await readHandleRange(fh, 0, maxBytes + 1)
      if (probe.byteLength > maxBytes) {
        throw new HelmxError('artifact_too_large', `artifact '${metadata.id}' read size (${probe.byteLength}+ bytes) exceeds read limit of ${maxBytes} bytes`, 413, { artifactId: metadata.id, actualBytes: probe.byteLength, maxBytes })
      }
      return new Uint8Array(probe.buffer.slice(probe.byteOffset, probe.byteOffset + probe.byteLength))
    } finally {
      await fh.close()
    }
  }

  async readContent(id: string): Promise<string> {
    const bytes = await this.readBufferForMetadata(await this.get(id))
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')
  }

  async readBuffer(id: string): Promise<Uint8Array> {
    return this.readBufferForMetadata(await this.get(id))
  }

  async readSlice(id: string, offset: number, maxBytes: number): Promise<{ slice: Buffer; totalSize: number }> {
    const metadata = await this.get(id)
    const { fh, size: totalSize } = await this.openRegularArtifactFile(metadata, await this.resolveStoredPath(metadata))
    try {
      if (offset >= totalSize || maxBytes <= 0) return { slice: Buffer.alloc(0), totalSize }
      return { slice: await readHandleRange(fh, offset, Math.min(maxBytes, totalSize - offset)), totalSize }
    } finally {
      await fh.close()
    }
  }

  private validateAndRedactSpill(conversationId: number, callId: string, text: string) {
    this.assertConversationId(conversationId)
    if (typeof text !== 'string') throw new Error('spill text must be a string')
    if (typeof callId !== 'string' || !callId) throw new Error('callId cannot be empty')
    if (!CALL_ID_PATTERN.test(callId) || callId.includes('..')) throw new Error(`invalid callId: ${callId}`)
    const safeText = this.redactText(text, conversationId)
    return { safeText, totalBytes: Buffer.byteLength(safeText, 'utf8') }
  }

  private persistValidatedSpill(conversationId: number, callId: string, safeText: string, totalBytes: number): Promise<ArtifactMetadata> {
    return this.conversationWrites.run(conversationId, async () => {
      const convDir = await this.resolveContainedWriteDir(conversationId)
      const fileName = toSpillFileName(callId)
      await atomicWriteFile(join(convDir, fileName), safeText)
      const metadata: ArtifactMetadata = { id: randomUUID(), conversationId, kind: 'spill', name: fileName, path: artifactRelPath(conversationId, fileName), mimeType: 'text/plain', size: totalBytes, createdAt: Date.now() }
      this.repository.put(metadata)
      return metadata
    })
  }

  async writeSpillArtifact(conversationId: number, callId: string, text: string): Promise<ArtifactMetadata> {
    const { safeText, totalBytes } = this.validateAndRedactSpill(conversationId, callId, text)
    return this.persistValidatedSpill(conversationId, callId, safeText, totalBytes)
  }

  async spill(conversationId: number, callId: string, text: string): Promise<{ text: string; artifact?: ArtifactMetadata }> {
    const { safeText, totalBytes } = this.validateAndRedactSpill(conversationId, callId, text)
    if (totalBytes <= SPILL_THRESHOLD_BYTES) return { text: safeText }
    const metadata = await this.persistValidatedSpill(conversationId, callId, safeText, totalBytes)
    const text2 =
      `${truncateUtf8(safeText, PREVIEW_HEAD_BYTES, 'head')}\n\n...[output too long, truncated. Full result (${totalBytes} bytes) written to artifact]...\n\n` +
      `--- tail summary ---\n${truncateUtf8(safeText, 256, 'tail')}\n\n${formatArtifactSpillMarker(metadata)}`
    return { text: text2, artifact: metadata }
  }

  async deleteConversation(conversationId: number): Promise<void> {
    this.options?.assertWritable?.()
    this.assertConversationId(conversationId)
    await this.conversationWrites.run(conversationId, async () => {
      const dir = await this.resolveContainedExistingDir(conversationId, 'delete')
      if (dir) await rm(dir, { recursive: true, force: true })
      this.repository.deleteByConversation(conversationId)
    })
  }

  async listFiles(conversationId: number): Promise<string[]> {
    this.assertConversationId(conversationId)
    const dir = await this.resolveContainedExistingDir(conversationId, 'list')
    if (!dir) return []
    try { return (await readdir(dir)).sort() }
    catch (err) { if ((err as { code?: string }).code === 'ENOENT') return []; throw err }
  }

  async ensureConversationDir(conversationId: number): Promise<string> {
    this.options?.assertWritable?.()
    this.assertConversationId(conversationId)
    return this.resolveContainedWriteDir(conversationId)
  }
}
