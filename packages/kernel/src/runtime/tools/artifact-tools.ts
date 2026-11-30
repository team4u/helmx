/**
 * Conversation artifact tools (`register_artifact` / `read_artifact`).
 *
 * `register_artifact`: copies real regular files from the conversation's target node into the current
 * conversation's artifacts (written via `artifacts.writeUploaded` under Hub `dataDir` for Web preview/download),
 * preserving binary bytes up to a 15 MiB cap. Honesty contract: remote paths run via `EnvFabric`
 * `canonicalPath` / `fileInfo` preflight + `openBinaryReader` bounded same-fd reads; offline nodes or missing
 * `EnvFabric` fail explicitly (`guards.ts`), never falling back to Hub disk or unbounded `readBinaryFile`
 * buffering; regular files only (`stat` preflight + `O_NONBLOCK` when supported to close `stat -> open` races +
 * authoritative `fstat` on the same fd); local uses bounded loops to EOF (`readArtifactBytesFromHandle`).
 * Size/mutation messages are defined once and shared across preflight, post-open, and post-read without drift.
 *
 * `read_artifact`: paginated reads (`<= 32 KiB`, default 16 KiB, guaranteed forward progress on UTF-8 boundaries)
 * and bounded literal substring search (`query`) of text artifacts; restricted to artifacts readable by the
 * current conversation (self, ancestor chain, or derived descendant chain) — never accepts arbitrary file paths;
 * explicitly rejects binary artifacts with `artifact_not_text`. Honesty: only missing artifacts (`FileNotFoundError`)
 * map to `artifact_not_found`; storage failures surface the redacted underlying error (`artifact_read_failed`) rather
 * than masquerading as missing.
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable'
import type { BinaryReader } from '@earendil-works/pi-durable/env'
import { bool, int, obj, opt, str } from '@earendil-works/pi-schema'
import type { JsonSchema } from '@helmx/protocol'
import { constants as fsConstants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { BINARY_MIME, MAX_ARTIFACT_BYTES, detectWorkspaceFileMime, isTextMime } from '../../services/index.js'
import { FileNotFoundError } from '../../services/index.js'
import { cwdScopeViolationText } from './cwd-scope.js'
import { resolveTargetPath } from './target-path.js'
import { resolveToolTarget } from './tool-target.js'
import { requireRemoteEnv } from './guards.js'
import { basenameForShape } from './file-env.js'
import type { HelmxToolDeps } from '../tool-deps.js'

/** Shared classification/limit messages for `register_artifact` (shared across preflight, post-open, and post-read).
 * Note: `'is directory'`, `'15 MiB'`, and `'not ordinary file'` wording are preserved for test compatibility. */
const registerIsDirectoryText = (path: string): string =>
  `register_failed: ${path} is directory; register_artifact only supports regular files`
const artifactTooLargeText = (path: string, size: number): string =>
  `artifact_too_large: ${path} is ${size} bytes, exceeding the ${MAX_ARTIFACT_BYTES}-byte (15 MiB) per-artifact cap`
const artifactTooLargeReadText = (path: string, size: number): string =>
  `artifact_too_large: ${path} read ${size} bytes, exceeding the ${MAX_ARTIFACT_BYTES}-byte (15 MiB) per-artifact cap`

/** Local `register_artifact` read outcome: complete bytes on success, or machine-readable failure code. */
export type ArtifactFileBytes =
  | { ok: true; bytes: Buffer; size: number }
  | { ok: false; code: 'artifact_too_large'; read: number }
  | { ok: false; code: 'file_changed'; detail: string }

/** Minimal file-handle interface needed for helper reads (structurally satisfied by real FileHandle; allows short-read/mutation fakes in tests). */
export interface ArtifactReadHandle {
  stat(): Promise<{ size: number; mtimeMs: number; ctimeMs: number }>
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ bytesRead: number; buffer: Buffer }>
}

/** Per-iteration chunk size (bounded streaming loop avoids eagerly allocating 15 MiB buffers). */
const ARTIFACT_READ_CHUNK_BYTES = 256 * 1024

/** Local open flags: `O_RDONLY` plus `O_NONBLOCK` (and optional `O_NOFOLLOW`) where supported. Prevents `stat -> open` swap races
 * (replacing a regular file with a FIFO/device node before open would otherwise block `O_RDONLY` indefinitely)
 * so `fstat` on the same fd can reject safely; Windows libuv omits `O_NONBLOCK` and has no FIFOs. */
export function artifactOpenFlags(opts?: { noFollow?: boolean }): number {
  if (process.platform === 'win32') return fsConstants.O_RDONLY
  return (
    fsConstants.O_RDONLY |
    (fsConstants as { O_NONBLOCK?: number }).O_NONBLOCK! |
    (opts?.noFollow ? ((fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0) : 0)
  )
}

/**
 * Bounded read to EOF on a single `FileHandle` (sole local implementation for `register_artifact`):
 * loops across chunks until EOF (short reads advance the offset rather than assuming EOF); caps total budget
 * at `MAX+1` (triggering explicit overflow at `cap+1`); verifies `size`/`mtime`/`ctime` via post-read `stat` on the
 * same fd and rejects mid-read mutations explicitly with `file_changed` rather than registering stale prefixes.
 */
export async function readArtifactBytesFromHandle(handle: ArtifactReadHandle): Promise<ArtifactFileBytes> {
  const before = await handle.stat()
  const budget = MAX_ARTIFACT_BYTES + 1
  const chunks: Buffer[] = []
  let total = 0
  let position = 0
  for (;;) {
    const want = Math.min(ARTIFACT_READ_CHUNK_BYTES, budget - total)
    if (want <= 0) return { ok: false, code: 'artifact_too_large', read: total }
    const chunk = Buffer.alloc(want)
    const { bytesRead } = await handle.read(chunk, 0, want, position)
    if (bytesRead === 0) break
    chunks.push(chunk.subarray(0, bytesRead))
    total += bytesRead
    position += bytesRead
    if (total > MAX_ARTIFACT_BYTES) return { ok: false, code: 'artifact_too_large', read: total }
  }
  const after = await handle.stat()
  if (
    after.size !== before.size ||
    after.mtimeMs !== before.mtimeMs ||
    after.ctimeMs !== before.ctimeMs
  ) {
    return {
      ok: false,
      code: 'file_changed',
      detail: `file changed during read (size ${before.size} -> ${after.size}, mtime ${before.mtimeMs} -> ${after.mtimeMs}, ctime ${before.ctimeMs} -> ${after.ctimeMs}); refusing incomplete snapshot`,
    }
  }
  return { ok: true, bytes: Buffer.concat(chunks, total), size: after.size }
}

/** Machine-readable `register_artifact` failure (redacted; no structured output). */
const registerFailure = (
  text: string,
  redact: (value: string) => string = (value) => value,
): ToolExecutionResult => ({
  output: [{ type: 'text', text: redact(text) }],
  isError: true,
})

/** Lexically resolved source file request shared by the local and remote readers. */
interface ArtifactSourceRequest {
  /** Path exactly as the model gave it (used verbatim in diagnostics before redaction). */
  readonly displayPath: string
  readonly lexicalAbs: string
  readonly redact: (value: string) => string
}

/** Bytes read from the source on the target node plus the path they were read from (canonical remotely). */
type ArtifactSourceRead =
  | { ok: true; bytes: Uint8Array; sourcePath: string }
  | { ok: false; error: ToolExecutionResult }

/** Classify a local `stat` result for `register_artifact`: directory / special file / over-cap rejections. */
function localStatRejection(
  displayPath: string,
  info: { isDirectory(): boolean; isFile(): boolean; size: number },
  notOrdinaryFileText: string,
  redact: (value: string) => string,
): ToolExecutionResult | undefined {
  if (info.isDirectory()) return registerFailure(registerIsDirectoryText(displayPath), redact)
  if (!info.isFile()) return registerFailure(`register_failed: ${notOrdinaryFileText}`, redact)
  if (info.size > MAX_ARTIFACT_BYTES) return registerFailure(artifactTooLargeText(displayPath, info.size), redact)
  return undefined
}

/**
 * Remote source read: requires EnvFabric (explicit failure on missing/offline; never falls back locally).
 * Transport-level failures throw to the tool's catch-all (`register_failed`); shape/size/mutation rejections return.
 */
async function readRemoteArtifactSource(
  deps: HelmxToolDeps,
  context: Context,
  target: { nodeId: string; base: string },
  request: ArtifactSourceRequest,
): Promise<ArtifactSourceRead> {
  const remote = requireRemoteEnv(deps.envFabric, target.nodeId, target.base, 'read')
  if ('error' in remote) return { ok: false, error: registerFailure(remote.error, request.redact) }
  const env = remote.env
  // Resolve symlinks via `canonicalPath` first (consistent with `read`): `fileInfo` uses `lstat` semantics.
  const targetRealR = await env.canonicalPath(request.lexicalAbs, context)
  if (!targetRealR.ok) throw new Error(targetRealR.error.message)
  const sourcePath = targetRealR.value
  const infoR = await env.fileInfo(sourcePath, context)
  if (!infoR.ok) throw new Error(infoR.error.message)
  const info = infoR.value
  if (info.kind === 'directory') {
    return { ok: false, error: registerFailure(registerIsDirectoryText(request.displayPath), request.redact) }
  }
  if (info.kind !== 'file') {
    return {
      ok: false,
      error: registerFailure(
        `register_failed: ${request.displayPath} is not ordinary file (kind=${info.kind})`,
        request.redact,
      ),
    }
  }
  if (info.size > MAX_ARTIFACT_BYTES) {
    return { ok: false, error: registerFailure(artifactTooLargeText(request.displayPath, info.size), request.redact) }
  }
  // Bounded binary read: `openBinaryReader` performs positional reads on one fd (daemon uses
  // `O_NONBLOCK` + `fstat` to reject special files), avoiding unbounded `readBinaryFile` full-file buffering
  // that would buffer gigabytes before rejecting. Open failures fail loudly with no fallback.
  const readerR = await env.openBinaryReader(sourcePath, { noFollow: true }, context)
  if (!readerR.ok) throw new Error(readerR.error.message)
  try {
    return await readThroughRemoteReader(readerR.value, request, sourcePath, context)
  } finally {
    // Release remote handle on cancel/error too (node readers tie to connection lifecycle; explicit close frees immediately).
    await readerR.value.close(BACKGROUND_CONTEXT)
  }
}

/** Re-verify kind/size on the opened fd, read `cap+1` bytes, then reject any mid-read mutation or size mismatch. */
async function readThroughRemoteReader(
  reader: BinaryReader,
  request: ArtifactSourceRequest,
  sourcePath: string,
  context: Context,
): Promise<ArtifactSourceRead> {
  // Authoritative post-open metadata on the same fd (not path view); preflight size was only fast-reject.
  const openedR = await reader.info(context)
  if (!openedR.ok) throw new Error(openedR.error.message)
  const opened = openedR.value
  if (opened.kind !== 'file') {
    return {
      ok: false,
      error: registerFailure(
        `register_failed: ${request.displayPath} is not ordinary file after open (kind=${opened.kind}); read rejected`,
        request.redact,
      ),
    }
  }
  if (opened.size > MAX_ARTIFACT_BYTES) {
    return { ok: false, error: registerFailure(artifactTooLargeText(request.displayPath, opened.size), request.redact) }
  }
  // Request cap+1: SDK reads up to `length` bytes (stopping only on EOF) — enforces cap cleanly without reading entire multi-GB files.
  const readR = await reader.read(0, MAX_ARTIFACT_BYTES + 1, context)
  if (!readR.ok) throw new Error(readR.error.message)
  const readBytes = readR.value
  if (readBytes.byteLength > MAX_ARTIFACT_BYTES) {
    return {
      ok: false,
      error: registerFailure(artifactTooLargeReadText(request.displayPath, readBytes.byteLength), request.redact),
    }
  }
  // Post-read check on same fd: reject if size/mtime shifted or byte count differs from opened size (never register truncated files as complete).
  const afterR = await reader.info(context)
  if (!afterR.ok) throw new Error(afterR.error.message)
  const after = afterR.value
  if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) {
    return {
      ok: false,
      error: registerFailure(
        `file_changed: ${request.displayPath} changed during read ` +
          `(size ${opened.size} -> ${after.size}, mtime ${opened.mtimeMs} -> ${after.mtimeMs}); refusing incomplete snapshot`,
        request.redact,
      ),
    }
  }
  if (readBytes.byteLength !== opened.size) {
    return {
      ok: false,
      error: registerFailure(
        `file_changed: ${request.displayPath} read ${readBytes.byteLength} bytes, mismatching stable size ${opened.size}; refusing truncated snapshot`,
        request.redact,
      ),
    }
  }
  return { ok: true, bytes: readBytes, sourcePath }
}

/**
 * Local source read (matches `read` semantics): `stat` (follows symlinks) classifies dirs/special files/caps cleanly;
 * `open` uses `O_NONBLOCK` (when supported) to prevent `stat -> open` FIFO swaps from blocking; `fstat` re-verifies
 * on the same fd, then reads boundedly to EOF and checks mid-read changes (`file_changed`).
 * `stat`/`open` failures throw raw OS errors to the tool's catch-all (`register_failed`).
 */
async function readLocalArtifactSource(request: ArtifactSourceRequest): Promise<ArtifactSourceRead> {
  const preInfo = await stat(request.lexicalAbs)
  const preflight = localStatRejection(
    request.displayPath,
    preInfo,
    `${request.displayPath} is not ordinary file (special file)`,
    request.redact,
  )
  if (preflight !== undefined) return { ok: false, error: preflight }
  const handle = await open(request.lexicalAbs, artifactOpenFlags())
  try {
    const statInfo = await handle.stat()
    const opened = localStatRejection(
      request.displayPath,
      statInfo,
      `${request.displayPath} is not ordinary file after open (special file); read rejected`,
      request.redact,
    )
    if (opened !== undefined) return { ok: false, error: opened }
    const read = await readArtifactBytesFromHandle(handle)
    if (!read.ok) {
      if (read.code === 'artifact_too_large') {
        return {
          ok: false,
          error: registerFailure(artifactTooLargeReadText(request.displayPath, read.read), request.redact),
        }
      }
      return { ok: false, error: registerFailure(`file_changed: ${request.displayPath} ${read.detail}`, request.redact) }
    }
    return { ok: true, bytes: read.bytes, sourcePath: request.lexicalAbs }
  } finally {
    await handle.close()
  }
}

const registerArtifactParameters = obj({
  path: str({ description: 'Source file path (relative to cwd or absolute)' }),
  name: opt(str({ description: 'Display name (defaults to source filename)' })),
  mimeType: opt(str({ description: 'MIME type (inferred by default)' })),
})

/**
 * `register_artifact` tool: copies an existing regular file on the conversation's target node into the current
 * conversation's artifacts (written via `artifacts.writeUploaded` for Web preview/download).
 * Returns structured `artifactId`, resolved absolute path (lexical locally, canonical remotely), `nodeId`, `name`,
 * `size`/`mime`; binary fidelity and text redaction are unified in `ArtifactService`; all errors pass through `deps.redact`.
 */
export function createRegisterArtifactTool(
  deps: HelmxToolDeps,
): ToolRegistration<typeof registerArtifactParameters> {
  return defineTool({
    name: 'register_artifact',
    description:
      'Register an existing file (<= 15 MiB) on the bound node as a conversation artifact for Web preview/download. Prefer write/edit(..., artifact: true) for creating or editing text files.',
    parameters: registerArtifactParameters,
    structuredOutputSchema: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'Artifact ID (renderable via [filename](artifact:<id>))' },
        path: { type: 'string', description: 'Source file absolute path (canonicalized remotely)' },
        nodeId: { type: 'string', description: 'Node where file was read' },
        name: { type: 'string', description: 'Artifact display name' },
        size: { type: 'number', description: 'Registered byte length (post-redaction size for text)' },
        mimeType: { type: 'string', description: 'Artifact MIME type' },
      },
      required: ['artifactId', 'path', 'nodeId', 'name', 'size', 'mimeType'],
    },
    async execute(args, api, context): Promise<ToolExecutionResult> {
      if (deps.artifacts.writeUploaded === undefined) {
        return registerFailure(
          'register_failed: artifact service does not support writeUploaded; cannot register conversation artifact',
        )
      }
      const target0 = await resolveToolTarget(deps, api, context)
      if ('error' in target0) {
        return registerFailure(`register_failed: ${target0.error}`, deps.redact)
      }
      const { nodeId, base, platform } = target0
      try {
        const resolvedR = resolveTargetPath(args.path, base, platform)
        if (!resolvedR.ok) {
          return registerFailure(`invalid_path: ${resolvedR.reason}`, deps.redact)
        }
        const lexicalAbs = resolvedR.abs
        // Profile.restrictToCwd guardrail: lexical escapes (absolute paths / ../) reject before any IO.
        if (
          deps.restrictToCwdOf !== undefined &&
          (await deps.restrictToCwdOf(api.conversationId as number)) === true
        ) {
          const violation = cwdScopeViolationText(args.path, base, platform)
          if (violation !== undefined) return registerFailure(violation, deps.redact)
        }
        const source: ArtifactSourceRequest = { displayPath: args.path, lexicalAbs, redact: deps.redact }
        const read =
          nodeId !== 'local'
            ? await readRemoteArtifactSource(deps, context, { nodeId, base }, source)
            : await readLocalArtifactSource(source)
        if (!read.ok) return read.error

        const meta = await deps.artifacts.writeUploaded(api.conversationId as number, {
          name: args.name ?? basenameForShape(lexicalAbs),
          bytes: read.bytes,
          ...(args.mimeType !== undefined ? { mimeType: args.mimeType } : {}),
        })
        const safeId = deps.redact(meta.id)
        const safeSourcePath = deps.redact(read.sourcePath)
        const safeNodeId = deps.redact(nodeId)
        const safeName = deps.redact(meta.name)
        const safeMimeType = deps.redact(meta.mimeType)
        const registered = {
          artifactId: safeId,
          path: safeSourcePath,
          nodeId: safeNodeId,
          name: safeName,
          size: meta.size,
          mimeType: safeMimeType,
        }
        return {
          output: [
            {
              type: 'text',
              text:
                `[Artifact] id=${safeId} name=${safeName}\n` +
                `register_artifact_ok: source ${safeSourcePath} (node ${safeNodeId}, ${meta.size} bytes, ${safeMimeType})`,
            },
          ],
          structuredOutput: registered as JsonValue,
          // Persist lightweight registration metadata to the UI channel (`ARTIFACT_REGISTER_META_SCHEMA`).
          details: { ...registered } as JsonValue,
        }
      } catch (error) {
        return registerFailure(`register_failed: ${String(error)}`, deps.redact)
      }
    },
  })
}

const DEFAULT_ARTIFACT_PAGE_BYTES = 16 * 1024
const MAX_ARTIFACT_PAGE_BYTES = 32 * 1024
const ARTIFACT_READ_OUTPUT_MAX_BYTES = 40 * 1024
const ARTIFACT_READ_OUTPUT_MAX_LINES = 10_000
const MAX_ARTIFACT_SEARCH_OUTPUT_BYTES = 32 * 1024
const ARTIFACT_SEARCH_SCAN_CHUNK_BYTES = 256 * 1024
const MAX_SEARCH_EXCERPT_LINE_CHARS = 800
const DEFAULT_SEARCH_CONTEXT_LINES = 2
const MAX_SEARCH_CONTEXT_LINES = 10
const DEFAULT_SEARCH_MAX_MATCHES = 50
const MAX_SEARCH_MATCHES = 200

const readArtifactParameters = obj({
  id: str({ description: 'Artifact ID (id from artifact metadata)' }),
  offset: opt(int({ minimum: 0, description: 'Starting byte offset (default 0; mutually exclusive with query)' })),
  limit: opt(
    int({
      minimum: 1,
      maximum: MAX_ARTIFACT_PAGE_BYTES,
      description: `Maximum bytes to read this page (default ${DEFAULT_ARTIFACT_PAGE_BYTES}, max ${MAX_ARTIFACT_PAGE_BYTES})`,
    }),
  ),
  query: opt(
    str({
      minLength: 1,
      description: 'Literal substring to search inside text artifact (mutually exclusive with offset; returns line + byteOffset matches)',
    }),
  ),
  ignoreCase: opt(bool({ description: 'Case-insensitive literal search when query is set (default false)' })),
  contextLines: opt(
    int({
      minimum: 0,
      maximum: MAX_SEARCH_CONTEXT_LINES,
      description: `Context lines before/after each search match (default ${DEFAULT_SEARCH_CONTEXT_LINES}, max ${MAX_SEARCH_CONTEXT_LINES})`,
    }),
  ),
  maxMatches: opt(
    int({
      minimum: 1,
      maximum: MAX_SEARCH_MATCHES,
      description: `Maximum matches to return in search mode (default ${DEFAULT_SEARCH_MAX_MATCHES}, max ${MAX_SEARCH_MATCHES})`,
    }),
  ),
})

const READ_ARTIFACT_STRUCTURED_OUTPUT_SCHEMA: JsonSchema = {
  oneOf: [
    {
      type: 'object',
      properties: {
        id: { type: 'string' },
        conversationId: { type: 'integer' },
        name: { type: 'string' },
        mimeType: { type: 'string' },
        size: { type: 'integer' },
        offset: { type: 'number' },
        nextOffset: { type: 'number' },
        chunk: { type: 'string' },
      },
      required: ['id', 'conversationId', 'name', 'mimeType', 'size', 'offset', 'chunk'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        id: { type: 'string' },
        conversationId: { type: 'integer' },
        name: { type: 'string' },
        mimeType: { type: 'string' },
        size: { type: 'integer' },
        query: { type: 'string' },
        matchCount: { type: 'integer' },
        truncatedMatches: { type: 'boolean' },
        matches: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              line: { type: 'integer' },
              byteOffset: { type: 'integer' },
              excerpt: { type: 'string' },
            },
            required: ['line', 'byteOffset', 'excerpt'],
            additionalProperties: false,
          },
        },
      },
      required: [
        'id',
        'conversationId',
        'name',
        'mimeType',
        'size',
        'query',
        'matchCount',
        'truncatedMatches',
        'matches',
      ],
      additionalProperties: false,
    },
  ],
}

/** Format a single line for search excerpt, trimming very long lines around the match window. */
function formatSearchExcerptLine(lineNumber: number, text: string, matchIdx: number): string {
  let body = text
  if (text.length > MAX_SEARCH_EXCERPT_LINE_CHARS) {
    if (matchIdx >= 0) {
      const start = Math.max(0, matchIdx - 160)
      const end = Math.min(text.length, start + MAX_SEARCH_EXCERPT_LINE_CHARS)
      body = `${start > 0 ? '...' : ''}${text.slice(start, end)}${end < text.length ? '...' : ''}`
    } else {
      body = `${text.slice(0, MAX_SEARCH_EXCERPT_LINE_CHARS)}...`
    }
  }
  return `${lineNumber}: ${body}`
}

function decodeLineBuffer(parts: Buffer[]): string {
  const raw = parts.length === 1 ? parts[0]! : Buffer.concat(parts)
  const trimmed = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.subarray(0, raw.length - 1) : raw
  return trimmed.toString('utf8')
}

/** Stream lines with exact 1-based line numbers and UTF-8 start byte offsets (no ReDoS, bounded chunk memory). */
async function scanArtifactLines(
  deps: HelmxToolDeps,
  id: string,
  onLine: (line: number, byteOffset: number, text: string) => boolean,
): Promise<{ totalSize: number }> {
  let lineNum = 1
  let lineStartByteOffset = 0
  let pending: Buffer[] = []
  let stopped = false

  const consumeChunk = (chunk: Buffer, chunkFileOffset: number): void => {
    let pos = 0
    while (pos < chunk.length && !stopped) {
      const nl = chunk.indexOf(0x0a, pos)
      if (nl === -1) {
        pending.push(chunk.subarray(pos))
        break
      }
      pending.push(chunk.subarray(pos, nl))
      const text = decodeLineBuffer(pending)
      pending = []
      const keepGoing = onLine(lineNum, lineStartByteOffset, text)
      lineNum += 1
      lineStartByteOffset = chunkFileOffset + nl + 1
      pos = nl + 1
      if (!keepGoing) {
        stopped = true
        break
      }
    }
  }

  let totalSize = 0
  if (typeof deps.artifacts.readSlice === 'function') {
    let fileOffset = 0
    for (;;) {
      const res = await deps.artifacts.readSlice(id, fileOffset, ARTIFACT_SEARCH_SCAN_CHUNK_BYTES)
      totalSize = res.totalSize
      if (res.slice.length === 0) break
      consumeChunk(res.slice, fileOffset)
      fileOffset += res.slice.length
      if (stopped || fileOffset >= totalSize) break
    }
  } else {
    const full = Buffer.from(await deps.artifacts.readBuffer(id))
    totalSize = full.length
    if (full.length > 0) consumeChunk(full, 0)
  }

  if (!stopped && pending.length > 0) {
    onLine(lineNum, lineStartByteOffset, decodeLineBuffer(pending))
  }
  return { totalSize }
}

/** Verify artifact has text MIME (or passes UTF-8/NUL sniff for `application/octet-stream`); returns error result if binary. */
async function checkTextArtifact(
  deps: HelmxToolDeps,
  id: string,
  meta: { name: string; mimeType: string; size: number },
): Promise<{ ok: true } | { ok: false; result: ToolExecutionResult }> {
  if (isTextMime(meta.mimeType)) return { ok: true }
  if (meta.mimeType === BINARY_MIME) {
    let sample: Buffer
    try {
      if (typeof deps.artifacts.readSlice === 'function') {
        sample = (await deps.artifacts.readSlice(id, 0, 8192)).slice
      } else {
        sample = Buffer.from(await deps.artifacts.readBuffer(id)).subarray(0, 8192)
      }
    } catch (error) {
      return {
        ok: false,
        result: {
          output: [{ type: 'text', text: `artifact_read_failed: ${deps.redact(String(error))}` }],
          isError: true,
        },
      }
    }
    if (detectWorkspaceFileMime(meta.name, sample).isText) return { ok: true }
  }
  return {
    ok: false,
    result: {
      output: [
        {
          type: 'text',
          text: deps.redact(
            `artifact_not_text: artifact ${id} (${meta.name}, ${meta.mimeType}, ${meta.size} bytes) is binary; ` +
              `use \`helmx artifacts get ${id} --output <path>\` in bash to save it`,
          ),
        },
      ],
      isError: true,
    },
  }
}

/**
 * `read_artifact` tool: paginated reads (`<= 32 KiB`, default 16 KiB, UTF-8 safe) and literal substring search (`query`)
 * of readable text artifacts (self, ancestor chain, or derived descendant chain).
 */
export function createReadArtifactTool(
  deps: HelmxToolDeps,
  isAuthorized: (conversationId: number, artifactConversationId: number) => boolean,
): ToolRegistration<typeof readArtifactParameters> {
  return defineTool({
    name: 'read_artifact',
    // Pure read-only pagination/search: safe to replay after interruption.
    replay: 'safe',
    description:
      'Read or search a text artifact. Paginates by byte offset/limit (default 16 KiB, max 32 KiB, UTF-8 safe with nextOffset) or searches literal substring query (returning line + byteOffset for jumping with offset).',
    parameters: readArtifactParameters,
    // Declare explicit outputLimits above max page/search response so pi-durable never slices off [nextOffset=...].
    outputLimits: {
      maxBytes: ARTIFACT_READ_OUTPUT_MAX_BYTES,
      maxLines: ARTIFACT_READ_OUTPUT_MAX_LINES,
    },
    structuredOutputSchema: READ_ARTIFACT_STRUCTURED_OUTPUT_SCHEMA,
    async execute(args, api, _context) {
      const id = args.id
      if (args.query !== undefined && args.offset !== undefined) {
        return {
          output: [{ type: 'text', text: 'invalid_arguments: offset and query are mutually exclusive' }],
          isError: true,
        }
      }
      if (args.query !== undefined && args.query.length === 0) {
        return {
          output: [{ type: 'text', text: 'invalid_arguments: query must be a non-empty string' }],
          isError: true,
        }
      }
      const conversationId = api.conversationId as number
      // Honesty: only missing artifacts (`FileNotFoundError`) map to `artifact_not_found`;
      // genuine storage/DB read failures surface the redacted underlying error (`artifact_read_failed`, matching `readBuffer` below).
      let meta: Awaited<ReturnType<HelmxToolDeps['artifacts']['get']>>
      try {
        meta = await deps.artifacts.get(id)
      } catch (error) {
        if (error instanceof FileNotFoundError) {
          return {
            output: [{ type: 'text', text: deps.redact(`artifact_not_found: ${id}`) }],
            isError: true,
          }
        }
        return {
          output: [{ type: 'text', text: `artifact_read_failed: ${deps.redact(String(error))}` }],
          isError: true,
        }
      }
      const safeId = deps.redact(id)
      const safeName = deps.redact(meta.name)
      const safeMime = deps.redact(meta.mimeType)
      if (!isAuthorized(conversationId, meta.conversationId)) {
        return {
          output: [
            {
              type: 'text',
              text: `artifact_forbidden: artifact ${safeId} belongs to conversation ${meta.conversationId}; conversation ${conversationId} is not authorized to read it`,
            },
          ],
          isError: true,
        }
      }

      const textCheck = await checkTextArtifact(deps, id, meta)
      if (!textCheck.ok) return textCheck.result

      if (args.query !== undefined) {
        const query = args.query
        const ignoreCase = args.ignoreCase === true
        const contextLines = Math.max(
          0,
          Math.min(MAX_SEARCH_CONTEXT_LINES, args.contextLines ?? DEFAULT_SEARCH_CONTEXT_LINES),
        )
        const maxMatches = Math.max(1, Math.min(MAX_SEARCH_MATCHES, args.maxMatches ?? DEFAULT_SEARCH_MAX_MATCHES))
        const needle = ignoreCase ? query.toLowerCase() : query

        const history: Array<{ line: number; text: string }> = []
        const inFlight: Array<{
          line: number
          byteOffset: number
          excerptLines: string[]
          remainingAfter: number
        }> = []
        const matches: Array<{ line: number; byteOffset: number; excerpt: string }> = []
        let usedBytes = 0
        let seenMatches = 0
        let truncatedMatches = false
        let stopNewMatches = false
        const maxSearchTextBytes = MAX_ARTIFACT_SEARCH_OUTPUT_BYTES - 1024

        const flushCompleted = (): boolean => {
          while (inFlight.length > 0 && inFlight[0]!.remainingAfter === 0) {
            const done = inFlight.shift()!
            const excerpt = deps.redact(done.excerptLines.join('\n'))
            const entryCost = Buffer.byteLength(`[line ${done.line} byteOffset=${done.byteOffset}]\n${excerpt}\n\n`, 'utf8')
            if (matches.length > 0 && usedBytes + entryCost > maxSearchTextBytes) {
              truncatedMatches = true
              stopNewMatches = true
              inFlight.length = 0
              return false
            }
            usedBytes += entryCost
            matches.push({ line: done.line, byteOffset: done.byteOffset, excerpt })
            if (usedBytes >= maxSearchTextBytes) {
              truncatedMatches = true
              stopNewMatches = true
            }
          }
          return true
        }

        let totalSize = 0
        try {
          const scanned = await scanArtifactLines(deps, id, (line, byteOffset, lineText) => {
            for (const active of inFlight) {
              if (active.remainingAfter > 0) {
                active.excerptLines.push(formatSearchExcerptLine(line, lineText, -1))
                active.remainingAfter -= 1
              }
            }
            if (!flushCompleted()) return false

            if (!stopNewMatches) {
              const haystack = ignoreCase ? lineText.toLowerCase() : lineText
              const matchIdx = haystack.indexOf(needle)
              if (matchIdx !== -1) {
                if (seenMatches >= maxMatches) {
                  truncatedMatches = true
                  stopNewMatches = true
                  if (inFlight.length === 0) return false
                } else {
                  seenMatches += 1
                  const excerptLines = [
                    ...history.map((h) => formatSearchExcerptLine(h.line, h.text, -1)),
                    formatSearchExcerptLine(line, lineText, matchIdx),
                  ]
                  inFlight.push({
                    line,
                    byteOffset,
                    excerptLines,
                    remainingAfter: contextLines,
                  })
                  if (!flushCompleted()) return false
                }
              }
            } else if (inFlight.length === 0) {
              return false
            }

            if (contextLines > 0) {
              history.push({ line, text: lineText })
              if (history.length > contextLines) history.shift()
            }
            return true
          })
          totalSize = scanned.totalSize
        } catch (error) {
          return {
            output: [{ type: 'text', text: `artifact_read_failed: ${deps.redact(String(error))}` }],
            isError: true,
          }
        }

        // Flush any remaining in-flight matches whose trailing context reached EOF.
        for (const active of inFlight) active.remainingAfter = 0
        flushCompleted()

        const safeQuery = deps.redact(query)
        const header =
          `[artifact ${safeId} name=${safeName} mime=${safeMime} size=${totalSize} ` +
          `query=${JSON.stringify(safeQuery)} matches=${matches.length}${truncatedMatches ? ' (truncated)' : ''}]`
        const body =
          matches.length === 0
            ? '(no matches)'
            : matches.map((m) => `[line ${m.line} byteOffset=${m.byteOffset}]\n${m.excerpt}`).join('\n\n')
        const footer =
          matches.length > 0
            ? `\n\n[hint: call read_artifact({ id: "${safeId}", offset: <byteOffset> }) to inspect around any match]`
            : ''
        const text = `${header}\n${body}${footer}`

        const structured = {
          id: safeId,
          conversationId: meta.conversationId,
          name: safeName,
          mimeType: safeMime,
          size: totalSize,
          query: safeQuery,
          matchCount: matches.length,
          truncatedMatches,
          matches,
        }
        const details: Record<string, unknown> = {
          id: safeId,
          query: safeQuery.slice(0, 200),
          matchCount: matches.length,
          ...(truncatedMatches ? { truncatedMatches: true } : {}),
        }
        return {
          output: [{ type: 'text', text }],
          structuredOutput: structured as JsonValue,
          details: details as JsonValue,
        }
      }

      const offset = args.offset ?? 0
      const limit = args.limit ?? DEFAULT_ARTIFACT_PAGE_BYTES
      if (offset < 0 || limit < 1 || limit > MAX_ARTIFACT_PAGE_BYTES) {
        return {
          output: [
            {
              type: 'text',
              text: `invalid_arguments: offset must be >= 0 and limit must be in 1..${MAX_ARTIFACT_PAGE_BYTES}`,
            },
          ],
          isError: true,
        }
      }
      let windowBuf: Buffer
      let totalSize: number
      try {
        if (typeof deps.artifacts.readSlice === 'function') {
          const res = await deps.artifacts.readSlice(id, offset, limit + 8)
          windowBuf = res.slice
          totalSize = res.totalSize
        } else {
          const full = Buffer.from(await deps.artifacts.readBuffer(id))
          totalSize = full.length
          windowBuf = offset < totalSize ? full.subarray(offset, Math.min(totalSize, offset + limit + 8)) : Buffer.alloc(0)
        }
      } catch (error) {
        return {
          output: [{ type: 'text', text: `artifact_read_failed: ${deps.redact(String(error))}` }],
          isError: true,
        }
      }
      if (offset > totalSize) {
        return {
          output: [{ type: 'text', text: `offset_out_of_range: ${offset} > ${totalSize}` }],
          isError: true,
        }
      }
      if (offset === totalSize) {
        return {
          output: [
            {
              type: 'text',
              text: `[artifact ${safeId} name=${safeName} mime=${safeMime} bytes ${offset}-${offset}/${totalSize}]\n(EOF reached)`,
            },
          ],
          structuredOutput: {
            id: safeId,
            conversationId: meta.conversationId,
            name: safeName,
            mimeType: safeMime,
            size: totalSize,
            offset,
            chunk: '',
          } as JsonValue,
          // Persist lightweight pagination metadata only (`ARTIFACT_READ_META_SCHEMA`); never duplicate chunk text.
          details: { id: safeId, offset, bytes: 0 } as JsonValue,
        }
      }
      // UTF-8 boundary alignment within the positioned slice (`windowBuf` starts at `offset` with up to 8 lookahead bytes):
      // if `offset` or `end` lands inside a multi-byte sequence, advance `relStart` to the next leading byte and step
      // `relSafeEnd` back to a leading byte (ensures forward progress without U+FFFD replacement).
      let relStart = 0
      while (offset + relStart < totalSize && relStart < windowBuf.length && (windowBuf[relStart]! & 0xc0) === 0x80) {
        relStart += 1
      }
      const relEnd = Math.min(windowBuf.length, limit)
      let relSafeEnd = Math.max(relEnd, relStart)
      while (
        offset + relSafeEnd < totalSize &&
        relSafeEnd < windowBuf.length &&
        (windowBuf[relSafeEnd]! & 0xc0) === 0x80
      ) {
        relSafeEnd -= 1
      }
      // Fallback: when `limit=1` and `relStart` is a multi-byte lead byte, `relSafeEnd` could align back to `relStart`;
      // advance past that character so each page reads at least one full character.
      while (relSafeEnd <= relStart && offset + relSafeEnd < totalSize && relSafeEnd < windowBuf.length) {
        relSafeEnd += 1
        while (
          offset + relSafeEnd < totalSize &&
          relSafeEnd < windowBuf.length &&
          (windowBuf[relSafeEnd]! & 0xc0) === 0x80
        ) {
          relSafeEnd += 1
        }
      }
      const start = offset + relStart
      const safeEnd = offset + relSafeEnd
      const slice = windowBuf.subarray(relStart, relSafeEnd)
      const chunk = deps.redact(slice.toString('utf8'))
      const hasMore = safeEnd < totalSize
      const header = `[artifact ${safeId} name=${safeName} mime=${safeMime} bytes ${offset}-${safeEnd}/${totalSize}${start > offset ? ` (offset ${offset} landed mid-character; started at ${start})` : ''}]`
      const text = hasMore ? `${header}\n${chunk}\n[nextOffset=${safeEnd}]` : `${header}\n${chunk}`
      // Emit `nextOffset` only when more bytes remain so no undefined fields leak (JSON-safe).
      const structured: Record<string, unknown> = {
        id: safeId,
        conversationId: meta.conversationId,
        name: safeName,
        mimeType: safeMime,
        size: totalSize,
        offset,
        chunk,
      }
      // Persist lightweight pagination metadata only (`ARTIFACT_READ_META_SCHEMA`); omit `chunk` already in model output.
      const details: Record<string, unknown> = { id: safeId, offset, bytes: slice.byteLength }
      if (hasMore) {
        structured['nextOffset'] = safeEnd
        details['nextOffset'] = safeEnd
      }
      return {
        output: [{ type: 'text', text }],
        structuredOutput: structured as JsonValue,
        details: details as JsonValue,
      }
    },
  })
}
