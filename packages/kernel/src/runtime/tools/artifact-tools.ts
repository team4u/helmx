/**
 * Conversation artifact tools (`register_artifact` / `read_artifact`).
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable'
import type { BinaryReader, ExecutionEnv } from '@earendil-works/pi-durable/env'
import { bool, int, obj, opt, str } from '@earendil-works/pi-schema'
import { FileNotFoundError } from '@helmx/env-io'
import { s, type JsonSchema } from '@helmx/protocol'
import { constants as fsConstants } from 'node:fs'
import { BINARY_MIME, MAX_ARTIFACT_BYTES, detectWorkspaceFileMime, isTextMime } from '../../services/index.js'
import type { HelmxToolDeps } from '../tool-deps.js'
import { basenameForShape } from './file-env.js'
import { resolveTargetPath } from './target-path.js'
import { acquireNodeFileEnv, checkCwdScope, resolveToolTarget, toolTextError } from './tool-target.js'

const ARTIFACT_READ_CHUNK_BYTES = 256 * 1024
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

const registerIsDirectoryText = (path: string) => `register_failed: ${path} is directory; register_artifact only supports regular files`
const artifactTooLargeText = (path: string, size: number) => `artifact_too_large: ${path} is ${size} bytes, exceeding the ${MAX_ARTIFACT_BYTES}-byte (15 MiB) per-artifact cap`
const artifactTooLargeReadText = (path: string, size: number) => `artifact_too_large: ${path} read ${size} bytes, exceeding the ${MAX_ARTIFACT_BYTES}-byte (15 MiB) per-artifact cap`
const registerFailure = (text: string, redact: (v: string) => string = (v) => v): ToolExecutionResult => toolTextError(redact(text))

export type ArtifactFileBytes =
  | { ok: true; bytes: Buffer; size: number }
  | { ok: false; code: 'artifact_too_large'; read: number }
  | { ok: false; code: 'file_changed'; detail: string }

export interface ArtifactReadHandle {
  stat(): Promise<{ size: number; mtimeMs: number; ctimeMs: number }>
  read(buffer: Buffer, offset: number, length: number, position: number | null): Promise<{ bytesRead: number; buffer: Buffer }>
}

export function artifactOpenFlags(opts?: { noFollow?: boolean }): number {
  if (process.platform === 'win32') return fsConstants.O_RDONLY
  const c = fsConstants as { O_RDONLY: number; O_NONBLOCK?: number; O_NOFOLLOW?: number }
  return c.O_RDONLY | c.O_NONBLOCK! | (opts?.noFollow ? (c.O_NOFOLLOW ?? 0) : 0)
}

export async function readArtifactBytesFromHandle(handle: ArtifactReadHandle): Promise<ArtifactFileBytes> {
  const before = await handle.stat()
  const budget = MAX_ARTIFACT_BYTES + 1
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const want = Math.min(ARTIFACT_READ_CHUNK_BYTES, budget - total)
    if (want <= 0) return { ok: false, code: 'artifact_too_large', read: total }
    const chunk = Buffer.alloc(want)
    const { bytesRead } = await handle.read(chunk, 0, want, total)
    if (bytesRead === 0) break
    chunks.push(chunk.subarray(0, bytesRead))
    total += bytesRead
    if (total > MAX_ARTIFACT_BYTES) return { ok: false, code: 'artifact_too_large', read: total }
  }
  const after = await handle.stat()
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
    return {
      ok: false,
      code: 'file_changed',
      detail: `file changed during read (size ${before.size} -> ${after.size}, mtime ${before.mtimeMs} -> ${after.mtimeMs}, ctime ${before.ctimeMs} -> ${after.ctimeMs}); refusing incomplete snapshot`,
    }
  }
  return { ok: true, bytes: Buffer.concat(chunks, total), size: after.size }
}

interface ArtifactSourceRequest { readonly displayPath: string; readonly lexicalAbs: string; readonly redact: (v: string) => string }
type ArtifactSourceRead = { ok: true; bytes: Uint8Array; sourcePath: string } | { ok: false; error: ToolExecutionResult }

function unwrapOrdinary<T>(
  res: { ok: true; value: T } | { ok: false; error: { code: string; message: string } },
  req: ArtifactSourceRequest,
): { ok: true; value: T } | { ok: false; error: ToolExecutionResult } {
  if (res.ok) return res
  if (res.error.code === 'invalid') {
    return { ok: false, error: registerFailure(`register_failed: ${req.displayPath} is not ordinary file (${res.error.message})`, req.redact) }
  }
  throw new Error(res.error.message)
}

async function readThroughBinaryReader(reader: BinaryReader, req: ArtifactSourceRequest, sourcePath: string, ctx: Context): Promise<ArtifactSourceRead> {
  const openedR = await reader.info(ctx)
  if (!openedR.ok) throw new Error(openedR.error.message)
  const opened = openedR.value
  if (opened.kind !== 'file') return { ok: false, error: registerFailure(`register_failed: ${req.displayPath} is not ordinary file after open (kind=${opened.kind}); read rejected`, req.redact) }
  if (opened.size > MAX_ARTIFACT_BYTES) return { ok: false, error: registerFailure(artifactTooLargeText(req.displayPath, opened.size), req.redact) }
  const readR = await reader.read(0, MAX_ARTIFACT_BYTES + 1, ctx)
  if (!readR.ok) throw new Error(readR.error.message)
  const bytes = readR.value
  if (bytes.byteLength > MAX_ARTIFACT_BYTES) return { ok: false, error: registerFailure(artifactTooLargeReadText(req.displayPath, bytes.byteLength), req.redact) }
  const afterR = await reader.info(ctx)
  if (!afterR.ok) throw new Error(afterR.error.message)
  if (afterR.value.size !== opened.size || afterR.value.mtimeMs !== opened.mtimeMs) {
    return { ok: false, error: registerFailure(`file_changed: ${req.displayPath} changed during read (size ${opened.size} -> ${afterR.value.size}, mtime ${opened.mtimeMs} -> ${afterR.value.mtimeMs}); refusing incomplete snapshot`, req.redact) }
  }
  if (bytes.byteLength !== opened.size) {
    return { ok: false, error: registerFailure(`file_changed: ${req.displayPath} read ${bytes.byteLength} bytes, mismatching stable size ${opened.size}; refusing truncated snapshot`, req.redact) }
  }
  return { ok: true, bytes, sourcePath }
}

async function readArtifactSourceFromEnv(env: ExecutionEnv, req: ArtifactSourceRequest, preferCanonical: boolean, ctx: Context): Promise<ArtifactSourceRead> {
  const targetRealR = await env.canonicalPath(req.lexicalAbs, ctx)
  if (!targetRealR.ok) throw new Error(targetRealR.error.message)
  const canonicalPath = targetRealR.value
  const infoRes = unwrapOrdinary(await env.fileInfo(canonicalPath, ctx), req)
  if (!infoRes.ok) return infoRes
  const info = infoRes.value
  if (info.kind === 'directory') return { ok: false, error: registerFailure(registerIsDirectoryText(req.displayPath), req.redact) }
  if (info.kind !== 'file') return { ok: false, error: registerFailure(`register_failed: ${req.displayPath} is not ordinary file (kind=${info.kind})`, req.redact) }
  if (info.size > MAX_ARTIFACT_BYTES) return { ok: false, error: registerFailure(artifactTooLargeText(req.displayPath, info.size), req.redact) }
  const readerRes = unwrapOrdinary(await env.openBinaryReader(canonicalPath, { noFollow: true }, ctx), req)
  if (!readerRes.ok) return readerRes
  try {
    return await readThroughBinaryReader(readerRes.value, req, preferCanonical ? canonicalPath : req.lexicalAbs, ctx)
  } finally {
    await readerRes.value.close(BACKGROUND_CONTEXT).catch(() => undefined)
  }
}

const registerArtifactParameters = obj({
  path: str({ description: 'Source file path (relative to cwd or absolute)' }),
  name: opt(str({ description: 'Display name (defaults to source filename)' })),
  mimeType: opt(str({ description: 'MIME type (inferred by default)' })),
})

const REGISTER_ARTIFACT_STRUCTURED_OUTPUT_SCHEMA: JsonSchema = s.object({
  artifactId: s.string({ description: 'Artifact ID (renderable via [filename](artifact:<id>))' }),
  path: s.string({ description: 'Source file absolute path (canonicalized remotely)' }),
  nodeId: s.string({ description: 'Node where file was read' }),
  name: s.string({ description: 'Artifact display name' }),
  size: s.number({ description: 'Registered byte length (post-redaction size for text)' }),
  mimeType: s.string({ description: 'Artifact MIME type' }),
})

export function createRegisterArtifactTool(deps: HelmxToolDeps): ToolRegistration<typeof registerArtifactParameters> {
  return defineTool({
    name: 'register_artifact',
    description: 'Register an existing file (<= 15 MiB) on the bound node as a conversation artifact for Web preview/download. Prefer write/edit(..., artifact: true) for creating or editing text files.',
    parameters: registerArtifactParameters,
    structuredOutputSchema: REGISTER_ARTIFACT_STRUCTURED_OUTPUT_SCHEMA,
    async execute(args, api, context): Promise<ToolExecutionResult> {
      if (!deps.artifacts.writeUploaded) {
        return registerFailure('register_failed: artifact service does not support writeUploaded; cannot register conversation artifact')
      }
      const target0 = await resolveToolTarget(deps, api, context)
      if ('error' in target0) return registerFailure(`register_failed: ${target0.error}`, deps.redact)
      const { nodeId, base, platform } = target0
      try {
        const resolvedR = resolveTargetPath(args.path, base, platform)
        if (!resolvedR.ok) return registerFailure(`invalid_path: ${resolvedR.reason}`, deps.redact)
        const lexicalAbs = resolvedR.abs
        const violation = await checkCwdScope(deps, api.conversationId as number, args.path, base, platform)
        if (violation !== undefined) return registerFailure(violation, deps.redact)
        const acquired = acquireNodeFileEnv(deps, api, nodeId, base, 'read')
        if ('error' in acquired) return registerFailure(acquired.error, deps.redact)
        const read = await readArtifactSourceFromEnv(acquired.env, { displayPath: args.path, lexicalAbs, redact: deps.redact }, nodeId !== 'local', context ?? BACKGROUND_CONTEXT)
        if (!read.ok) return read.error
        const meta = await deps.artifacts.writeUploaded(api.conversationId as number, {
          name: args.name ?? basenameForShape(lexicalAbs),
          bytes: read.bytes,
          ...(args.mimeType !== undefined ? { mimeType: args.mimeType } : {}),
        })
        const registered = {
          artifactId: deps.redact(meta.id),
          path: deps.redact(read.sourcePath),
          nodeId: deps.redact(nodeId),
          name: deps.redact(meta.name),
          size: meta.size,
          mimeType: deps.redact(meta.mimeType),
        }
        return {
          output: [{
            type: 'text',
            text: `[Artifact] id=${registered.artifactId} name=${registered.name}\nregister_artifact_ok: source ${registered.path} (node ${registered.nodeId}, ${meta.size} bytes, ${registered.mimeType})`,
          }],
          structuredOutput: registered as JsonValue,
          details: { ...registered } as JsonValue,
        }
      } catch (error) {
        return registerFailure(`register_failed: ${String(error)}`, deps.redact)
      }
    },
  })
}

const readArtifactParameters = obj({
  id: str({ description: 'Artifact ID (id from artifact metadata)' }),
  offset: opt(int({ minimum: 0, description: 'Starting byte offset (default 0; mutually exclusive with query)' })),
  limit: opt(int({ minimum: 1, maximum: MAX_ARTIFACT_PAGE_BYTES, description: `Maximum bytes to read this page (default ${DEFAULT_ARTIFACT_PAGE_BYTES}, max ${MAX_ARTIFACT_PAGE_BYTES})` })),
  query: opt(str({ minLength: 1, description: 'Literal substring to search inside text artifact (mutually exclusive with offset; returns line + byteOffset matches)' })),
  ignoreCase: opt(bool({ description: 'Case-insensitive literal search when query is set (default false)' })),
  contextLines: opt(int({ minimum: 0, maximum: MAX_SEARCH_CONTEXT_LINES, description: `Context lines before/after each search match (default ${DEFAULT_SEARCH_CONTEXT_LINES}, max ${MAX_SEARCH_CONTEXT_LINES})` })),
  maxMatches: opt(int({ minimum: 1, maximum: MAX_SEARCH_MATCHES, description: `Maximum matches to return in search mode (default ${DEFAULT_SEARCH_MAX_MATCHES}, max ${MAX_SEARCH_MATCHES})` })),
})

const READ_ARTIFACT_BASE = { id: s.string(), conversationId: s.integer(), name: s.string(), mimeType: s.string(), size: s.integer() } as const
const READ_ARTIFACT_STRUCTURED_OUTPUT_SCHEMA: JsonSchema = {
  oneOf: [
    s.object({ ...READ_ARTIFACT_BASE, offset: s.number(), nextOffset: s.optional(s.number()), chunk: s.string() }),
    s.object({
      ...READ_ARTIFACT_BASE,
      query: s.string(),
      matchCount: s.integer(),
      truncatedMatches: s.boolean(),
      matches: s.array(s.object({ line: s.integer(), byteOffset: s.integer(), excerpt: s.string() })),
    }),
  ],
}

function formatSearchExcerptLine(lineNumber: number, text: string, matchIdx: number): string {
  if (text.length <= MAX_SEARCH_EXCERPT_LINE_CHARS) return `${lineNumber}: ${text}`
  if (matchIdx >= 0) {
    const start = Math.max(0, matchIdx - 160)
    const end = Math.min(text.length, start + MAX_SEARCH_EXCERPT_LINE_CHARS)
    return `${lineNumber}: ${start > 0 ? '...' : ''}${text.slice(start, end)}${end < text.length ? '...' : ''}`
  }
  return `${lineNumber}: ${text.slice(0, MAX_SEARCH_EXCERPT_LINE_CHARS)}...`
}

const decodeLineBuffer = (parts: Buffer[]): string => {
  const raw = parts.length === 1 ? parts[0]! : Buffer.concat(parts)
  return (raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.subarray(0, raw.length - 1) : raw).toString('utf8')
}

async function scanArtifactLines(
  deps: HelmxToolDeps,
  id: string,
  onLine: (line: number, byteOffset: number, text: string) => boolean,
): Promise<{ totalSize: number }> {
  let lineNum = 1
  let lineStart = 0
  let pending: Buffer[] = []
  let stopped = false
  const consume = (chunk: Buffer, chunkOffset: number): void => {
    let pos = 0
    while (pos < chunk.length && !stopped) {
      const nl = chunk.indexOf(0x0a, pos)
      if (nl === -1) { pending.push(chunk.subarray(pos)); break }
      pending.push(chunk.subarray(pos, nl))
      const keep = onLine(lineNum++, lineStart, decodeLineBuffer(pending))
      pending = []
      lineStart = chunkOffset + nl + 1
      pos = nl + 1
      if (!keep) stopped = true
    }
  }
  let totalSize = 0
  if (typeof deps.artifacts.readSlice === 'function') {
    let fileOffset = 0
    for (;;) {
      const res = await deps.artifacts.readSlice(id, fileOffset, ARTIFACT_SEARCH_SCAN_CHUNK_BYTES)
      totalSize = res.totalSize
      if (res.slice.length === 0) break
      consume(res.slice, fileOffset)
      fileOffset += res.slice.length
      if (stopped || fileOffset >= totalSize) break
    }
  } else {
    const full = Buffer.from(await deps.artifacts.readBuffer(id))
    totalSize = full.length
    if (full.length > 0) consume(full, 0)
  }
  if (!stopped && pending.length > 0) onLine(lineNum, lineStart, decodeLineBuffer(pending))
  return { totalSize }
}

async function checkTextArtifact(
  deps: HelmxToolDeps,
  id: string,
  meta: { name: string; mimeType: string; size: number },
): Promise<{ ok: true } | { ok: false; result: ToolExecutionResult }> {
  if (isTextMime(meta.mimeType)) return { ok: true }
  if (meta.mimeType === BINARY_MIME) {
    try {
      const sample = typeof deps.artifacts.readSlice === 'function'
        ? (await deps.artifacts.readSlice(id, 0, 8192)).slice
        : Buffer.from(await deps.artifacts.readBuffer(id)).subarray(0, 8192)
      if (detectWorkspaceFileMime(meta.name, sample).isText) return { ok: true }
    } catch (error) {
      return { ok: false, result: toolTextError(`artifact_read_failed: ${deps.redact(String(error))}`) }
    }
  }
  return {
    ok: false,
    result: toolTextError(deps.redact(`artifact_not_text: artifact ${id} (${meta.name}, ${meta.mimeType}, ${meta.size} bytes) is binary; use \`helmx artifacts get ${id} --output <path>\` in bash to save it`)),
  }
}

export function createReadArtifactTool(
  deps: HelmxToolDeps,
  isAuthorized: (conversationId: number, artifactConversationId: number) => boolean,
): ToolRegistration<typeof readArtifactParameters> {
  return defineTool({
    name: 'read_artifact',
    replay: 'safe',
    description: 'Read or search text artifacts, including user-uploaded attachments. Use the artifact ID from [Attached Files] to read directly. Pages are UTF-8 safe (default 16 KiB, max 32 KiB). To continue, use the same ID and set offset to the returned nextOffset in bytes. A literal substring query returns matches with line and byteOffset.',
    parameters: readArtifactParameters,
    outputLimits: { maxBytes: ARTIFACT_READ_OUTPUT_MAX_BYTES, maxLines: ARTIFACT_READ_OUTPUT_MAX_LINES },
    structuredOutputSchema: READ_ARTIFACT_STRUCTURED_OUTPUT_SCHEMA,
    async execute(args, api) {
      const id = args.id
      if (args.query !== undefined && args.offset !== undefined) return toolTextError('invalid_arguments: offset and query are mutually exclusive')
      if (args.query !== undefined && args.query.length === 0) return toolTextError('invalid_arguments: query must be a non-empty string')
      const conversationId = api.conversationId as number
      let meta: Awaited<ReturnType<HelmxToolDeps['artifacts']['get']>>
      try {
        meta = await deps.artifacts.get(id)
      } catch (error) {
        return error instanceof FileNotFoundError
          ? toolTextError(deps.redact(`artifact_not_found: ${id}`))
          : toolTextError(`artifact_read_failed: ${deps.redact(String(error))}`)
      }
      const safeId = deps.redact(id)
      const safeName = deps.redact(meta.name)
      const safeMime = deps.redact(meta.mimeType)
      if (!isAuthorized(conversationId, meta.conversationId)) {
        return toolTextError(`artifact_forbidden: artifact ${safeId} belongs to conversation ${meta.conversationId}; conversation ${conversationId} is not authorized to read it`)
      }
      const textCheck = await checkTextArtifact(deps, id, meta)
      if (!textCheck.ok) return textCheck.result

      if (args.query !== undefined) {
        const query = args.query
        const ignoreCase = args.ignoreCase === true
        const contextLines = Math.max(0, Math.min(MAX_SEARCH_CONTEXT_LINES, args.contextLines ?? DEFAULT_SEARCH_CONTEXT_LINES))
        const maxMatches = Math.max(1, Math.min(MAX_SEARCH_MATCHES, args.maxMatches ?? DEFAULT_SEARCH_MAX_MATCHES))
        const needle = ignoreCase ? query.toLowerCase() : query
        const history: Array<{ line: number; text: string }> = []
        const inFlight: Array<{ line: number; byteOffset: number; excerptLines: string[]; remainingAfter: number }> = []
        const matches: Array<{ line: number; byteOffset: number; excerpt: string }> = []
        let usedBytes = 0
        let seenMatches = 0
        let truncatedMatches = false
        let stopNew = false
        const maxBytes = MAX_ARTIFACT_SEARCH_OUTPUT_BYTES - 1024

        const flush = (): boolean => {
          while (inFlight.length > 0 && inFlight[0]!.remainingAfter === 0) {
            const done = inFlight.shift()!
            const excerpt = deps.redact(done.excerptLines.join('\n'))
            const cost = Buffer.byteLength(`[line ${done.line} byteOffset=${done.byteOffset}]\n${excerpt}\n\n`, 'utf8')
            if (matches.length > 0 && usedBytes + cost > maxBytes) {
              truncatedMatches = true; stopNew = true; inFlight.length = 0; return false
            }
            usedBytes += cost
            matches.push({ line: done.line, byteOffset: done.byteOffset, excerpt })
            if (usedBytes >= maxBytes) { truncatedMatches = true; stopNew = true }
          }
          return true
        }

        let totalSize = 0
        try {
          totalSize = (await scanArtifactLines(deps, id, (line, byteOffset, lineText) => {
            for (const active of inFlight) {
              if (active.remainingAfter > 0) { active.excerptLines.push(formatSearchExcerptLine(line, lineText, -1)); active.remainingAfter -= 1 }
            }
            if (!flush()) return false
            if (!stopNew) {
              const idx = (ignoreCase ? lineText.toLowerCase() : lineText).indexOf(needle)
              if (idx !== -1) {
                if (seenMatches >= maxMatches) {
                  truncatedMatches = true; stopNew = true
                  if (inFlight.length === 0) return false
                } else {
                  seenMatches += 1
                  inFlight.push({
                    line, byteOffset,
                    excerptLines: [...history.map((h) => formatSearchExcerptLine(h.line, h.text, -1)), formatSearchExcerptLine(line, lineText, idx)],
                    remainingAfter: contextLines,
                  })
                  if (!flush()) return false
                }
              }
            } else if (inFlight.length === 0) return false
            if (contextLines > 0) { history.push({ line, text: lineText }); if (history.length > contextLines) history.shift() }
            return true
          })).totalSize
        } catch (error) {
          return toolTextError(`artifact_read_failed: ${deps.redact(String(error))}`)
        }
        for (const active of inFlight) active.remainingAfter = 0
        flush()

        const safeQuery = deps.redact(query)
        const header = `[artifact ${safeId} name=${safeName} mime=${safeMime} size=${totalSize} query=${JSON.stringify(safeQuery)} matches=${matches.length}${truncatedMatches ? ' (truncated)' : ''}]`
        const body = matches.length === 0 ? '(no matches)' : matches.map((m) => `[line ${m.line} byteOffset=${m.byteOffset}]\n${m.excerpt}`).join('\n\n')
        const footer = matches.length > 0 ? `\n\n[hint: call read_artifact({ id: "${safeId}", offset: <byteOffset> }) to inspect around any match]` : ''
        return {
          output: [{ type: 'text', text: `${header}\n${body}${footer}` }],
          structuredOutput: { id: safeId, conversationId: meta.conversationId, name: safeName, mimeType: safeMime, size: totalSize, query: safeQuery, matchCount: matches.length, truncatedMatches, matches } as JsonValue,
          details: { id: safeId, query: safeQuery.slice(0, 200), matchCount: matches.length, ...(truncatedMatches ? { truncatedMatches: true } : {}) } as JsonValue,
        }
      }

      const offset = args.offset ?? 0
      const limit = args.limit ?? DEFAULT_ARTIFACT_PAGE_BYTES
      if (offset < 0 || limit < 1 || limit > MAX_ARTIFACT_PAGE_BYTES) {
        return toolTextError(`invalid_arguments: offset must be >= 0 and limit must be in 1..${MAX_ARTIFACT_PAGE_BYTES}`)
      }
      let windowBuf: Buffer
      let totalSize: number
      try {
        if (typeof deps.artifacts.readSlice === 'function') {
          const res = await deps.artifacts.readSlice(id, offset, limit + 8)
          windowBuf = res.slice; totalSize = res.totalSize
        } else {
          const full = Buffer.from(await deps.artifacts.readBuffer(id))
          totalSize = full.length
          windowBuf = offset < totalSize ? full.subarray(offset, Math.min(totalSize, offset + limit + 8)) : Buffer.alloc(0)
        }
      } catch (error) {
        return toolTextError(`artifact_read_failed: ${deps.redact(String(error))}`)
      }
      if (offset > totalSize) return toolTextError(`offset_out_of_range: ${offset} > ${totalSize}`)
      if (offset === totalSize) {
        return {
          output: [{ type: 'text', text: `[artifact ${safeId} name=${safeName} mime=${safeMime} bytes ${offset}-${offset}/${totalSize}]\n(EOF reached)` }],
          structuredOutput: { id: safeId, conversationId: meta.conversationId, name: safeName, mimeType: safeMime, size: totalSize, offset, chunk: '' } as JsonValue,
          details: { id: safeId, offset, bytes: 0 } as JsonValue,
        }
      }
      let relStart = 0
      while (offset + relStart < totalSize && relStart < windowBuf.length && (windowBuf[relStart]! & 0xc0) === 0x80) relStart += 1
      let relSafeEnd = Math.max(Math.min(windowBuf.length, limit), relStart)
      while (offset + relSafeEnd < totalSize && relSafeEnd < windowBuf.length && (windowBuf[relSafeEnd]! & 0xc0) === 0x80) relSafeEnd -= 1
      while (relSafeEnd <= relStart && offset + relSafeEnd < totalSize && relSafeEnd < windowBuf.length) {
        relSafeEnd += 1
        while (offset + relSafeEnd < totalSize && relSafeEnd < windowBuf.length && (windowBuf[relSafeEnd]! & 0xc0) === 0x80) relSafeEnd += 1
      }
      const start = offset + relStart
      const safeEnd = offset + relSafeEnd
      const slice = windowBuf.subarray(relStart, relSafeEnd)
      const chunk = deps.redact(slice.toString('utf8'))
      const hasMore = safeEnd < totalSize
      const header = `[artifact ${safeId} name=${safeName} mime=${safeMime} bytes ${offset}-${safeEnd}/${totalSize}${start > offset ? ` (offset ${offset} landed mid-character; started at ${start})` : ''}]`
      return {
        output: [{ type: 'text', text: hasMore ? `${header}\n${chunk}\n[nextOffset=${safeEnd}]` : `${header}\n${chunk}` }],
        structuredOutput: { id: safeId, conversationId: meta.conversationId, name: safeName, mimeType: safeMime, size: totalSize, offset, chunk, ...(hasMore ? { nextOffset: safeEnd } : {}) } as JsonValue,
        details: { id: safeId, offset, bytes: slice.byteLength, ...(hasMore ? { nextOffset: safeEnd } : {}) } as JsonValue,
      }
    },
  })
}
