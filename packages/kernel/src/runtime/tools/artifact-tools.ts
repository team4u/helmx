/**
 * Conversation artifact tools (`register_artifact` / `read_artifact`).
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { bool, int, obj, opt, str } from '@earendil-works/pi-schema'
import { FileNotFoundError } from '@helmx/env-io'
import { s, type JsonSchema } from '@helmx/protocol'
import { constants as fsConstants } from 'node:fs'
import { BINARY_MIME, MAX_ARTIFACT_BYTES, detectWorkspaceFileMime, isTextMime } from '../../services/index.js'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'
import { assertCurrentProtection, captureFileText, captureToolText, ContentBoundaryError, rejectTargetReferences } from './content-boundary.js'
import { basenameForShape, decodeStrictUtf8, fileValue, InvalidUtf8FileError } from './file-env.js'
import { nodeAccessErrorText } from './guards.js'
import { fileAccess, resolveToolTarget, toolTextError } from './tool-target.js'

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

async function readArtifactSource(
  env: ExecutionEnv, lexicalAbs: string, display: string, ctx: Context,
): Promise<{ bytes: Uint8Array; canonical: string } | { error: string }> {
  const tooLarge = (size: number, verb = 'is') => ({
    error: `artifact_too_large: ${display} ${verb} ${size} bytes, exceeding the ${MAX_ARTIFACT_BYTES}-byte (15 MiB) per-artifact cap`,
  })
  const invalid = (message: string) => ({ error: `register_failed: ${display} is not ordinary file (${message})` })
  const canonical = fileValue(await env.canonicalPath(lexicalAbs, ctx))
  const stat = await env.fileInfo(canonical, ctx)
  if (!stat.ok && stat.error.code === 'invalid') return invalid(stat.error.message)
  const info = fileValue(stat)
  if (info.kind === 'directory') return { error: `register_failed: ${display} is directory; register_artifact only supports regular files` }
  if (info.kind !== 'file') return invalid(`kind=${info.kind}`)
  if (info.size > MAX_ARTIFACT_BYTES) return tooLarge(info.size)
  const open = await env.openBinaryReader(canonical, { noFollow: true }, ctx)
  if (!open.ok && open.error.code === 'invalid') return invalid(open.error.message)
  const reader = fileValue(open)
  try {
    // Recheck the open handle: a concurrent replacement can invalidate the preflight stat.
    const before = fileValue(await reader.info(ctx))
    if (before.kind !== 'file') return { error: `register_failed: ${display} is not ordinary file after open (kind=${before.kind}); read rejected` }
    if (before.size > MAX_ARTIFACT_BYTES) return tooLarge(before.size)
    const bytes = fileValue(await reader.read(0, MAX_ARTIFACT_BYTES + 1, ctx))
    if (bytes.byteLength > MAX_ARTIFACT_BYTES) return tooLarge(bytes.byteLength, 'read')
    const after = fileValue(await reader.info(ctx))
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      return { error: `file_changed: ${display} changed during read (size ${before.size} -> ${after.size}, mtime ${before.mtimeMs} -> ${after.mtimeMs}); refusing incomplete snapshot` }
    }
    if (bytes.byteLength !== before.size) {
      return { error: `file_changed: ${display} read ${bytes.byteLength} bytes, mismatching stable size ${before.size}; refusing truncated snapshot` }
    }
    return { bytes, canonical }
  } finally {
    await reader.close(BACKGROUND_CONTEXT).catch(() => undefined)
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
        return toolTextError('register_failed: artifact service does not support writeUploaded; cannot register conversation artifact')
      }
      const protection = deps.contentProtection?.()
      const redact = protection ? (text: string) => captureToolText(deps, protection, api.conversationId, deps.redact, text) : deps.redact
      const fail = (message: string) => toolTextError(redact(message))
      try {
        rejectTargetReferences(args.path)
        const target0 = await resolveToolTarget(deps, api, context)
        if (target0.error !== undefined) return fail(`register_failed: ${target0.error}`)
        const { nodeId } = target0
        const access = await fileAccess(deps, api, target0, args.path, 'read')
        if (access.error !== undefined) return fail(access.error)
        const lexicalAbs = access.path.abs
        const read = await readArtifactSource(access.env, lexicalAbs, args.path, context ?? BACKGROUND_CONTEXT)
        if ('error' in read) return fail(read.error)
        let bytes = read.bytes
        const name = args.name ?? basenameForShape(lexicalAbs)
        if (protection) {
          try {
            const text = decodeStrictUtf8(bytes, lexicalAbs)
            if (text.includes('\0')) return toolTextError('register_failed: content protection requires UTF-8 text without NUL bytes')
            bytes = Buffer.from(captureFileText(redact, deps.redact, text))
          } catch (error) {
            if (!(error instanceof InvalidUtf8FileError)) throw error
            return toolTextError('register_failed: content protection requires valid UTF-8 text')
          }
        }
        assertCurrentProtection(deps, protection)
        deps.assertNodeAccess(nodeId, 'read', api.conversationId)
        const meta = await deps.artifacts.writeUploaded(api.conversationId, {
          name: protection ? redact(name) : name,
          bytes,
          ...(args.mimeType !== undefined ? { mimeType: protection ? redact(args.mimeType) : args.mimeType } : {}),
        })
        const registered = {
          artifactId: deps.redact(meta.id),
          path: redact(nodeId === 'local' ? lexicalAbs : read.canonical),
          nodeId: deps.redact(nodeId),
          name: redact(meta.name),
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
        throwIfToolAborted(context?.abortSignal)
        if (error instanceof ContentBoundaryError) return toolTextError(`register_failed: ${error.message}`)
        try {
          return fail(`register_failed: ${nodeAccessErrorText(error) ?? String(error)}`)
        } catch (captureError) {
          if (!(captureError instanceof ContentBoundaryError)) throw captureError
          return toolTextError(`register_failed: ${captureError.message}`)
        }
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

async function artifactSlice(artifacts: HelmxToolDeps['artifacts'], id: string, offset: number, limit: number) {
  if (typeof artifacts.readSlice === 'function') return artifacts.readSlice(id, offset, limit)
  const full = Buffer.from(await artifacts.readBuffer(id))
  return { slice: full.subarray(offset, offset + limit), totalSize: full.length }
}

async function scanArtifactLines(
  readSlice: (offset: number, limit: number) => ReturnType<typeof artifactSlice>,
  limit: number,
  onLine: (line: number, byteOffset: number, text: string) => boolean,
): Promise<number> {
  let lineNum = 1
  let lineStart = 0
  let pending: Buffer[] = []
  let offset = 0
  let totalSize: number
  do {
    const page = await readSlice(offset, limit)
    totalSize = page.totalSize
    const chunk = page.slice
    if (!chunk.length) break
    let pos = 0
    while (pos < chunk.length) {
      const nl = chunk.indexOf(0x0a, pos)
      if (nl === -1) { pending.push(chunk.subarray(pos)); break }
      pending.push(chunk.subarray(pos, nl))
      if (!onLine(lineNum++, lineStart, decodeLineBuffer(pending))) return totalSize
      pending = []
      pos = nl + 1
      lineStart = offset + pos
    }
    offset += chunk.length
  } while (offset < totalSize)
  if (pending.length) onLine(lineNum, lineStart, decodeLineBuffer(pending))
  return totalSize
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
    async execute(args, api, context) {
      const id = args.id
      const protection = deps.contentProtection?.()
      if (args.query !== undefined && args.offset !== undefined) return toolTextError('invalid_arguments: offset and query are mutually exclusive')
      if (args.query !== undefined && args.query.length === 0) return toolTextError('invalid_arguments: query must be a non-empty string')
      const conversationId = api.conversationId
      const redact = protection ? (text: string) => captureToolText(deps, protection, conversationId, deps.redact, text) : deps.redact
      const fail = (message: string) => {
        throwIfToolAborted(context?.abortSignal)
        try { return toolTextError(redact(message)) }
        catch (error) {
          if (!(error instanceof ContentBoundaryError)) throw error
          return toolTextError(`artifact_read_failed: ${error.message}`)
        }
      }
      let meta: Awaited<ReturnType<HelmxToolDeps['artifacts']['get']>>
      try {
        meta = await deps.artifacts.get(id)
      } catch (error) {
        return error instanceof FileNotFoundError
          ? fail(`artifact_not_found: ${id}`)
          : fail(`artifact_read_failed: ${String(error)}`)
      }
      if (!isAuthorized(conversationId, meta.conversationId)) {
        return fail(`artifact_forbidden: artifact ${id} belongs to conversation ${meta.conversationId}; conversation ${conversationId} is not authorized to read it`)
      }
      if (!isTextMime(meta.mimeType)) {
        try {
          if (meta.mimeType !== BINARY_MIME || !detectWorkspaceFileMime(meta.name, (await artifactSlice(deps.artifacts, id, 0, 8192)).slice).isText) {
            return fail(`artifact_not_text: artifact ${id} (${meta.name}, ${meta.mimeType}, ${meta.size} bytes) is binary; use \`helmx artifacts get ${id} --output <path>\` in bash to save it`)
          }
        } catch (error) {
          return fail(`artifact_read_failed: ${String(error)}`)
        }
      }
      let safeId: string, safeName: string, safeMime: string, safeQuery: string | undefined
      let protectedBytes: Buffer | undefined
      try {
        if (protection) {
          const full = await artifactSlice(deps.artifacts, id, 0, MAX_ARTIFACT_BYTES + 1)
          if (full.totalSize > MAX_ARTIFACT_BYTES) return toolTextError('artifact_read_failed: artifact exceeds the complete protection buffer')
          if (full.slice.length !== full.totalSize) return toolTextError('artifact_read_failed: cannot protect an incomplete artifact')
          protectedBytes = Buffer.from(captureFileText(redact, deps.redact, decodeStrictUtf8(full.slice, id)))
        }
        throwIfToolAborted(context?.abortSignal)
        assertCurrentProtection(deps, protection)
        safeId = deps.redact(id)
        safeName = redact(meta.name)
        safeMime = redact(meta.mimeType)
        safeQuery = args.query === undefined ? undefined : redact(args.query)
      } catch (error) {
        throwIfToolAborted(context?.abortSignal)
        if (!protection) return fail(`artifact_read_failed: ${String(error)}`)
        return toolTextError(`artifact_read_failed: ${error instanceof ContentBoundaryError ? error.message : 'could not protect the complete UTF-8 artifact'}`)
      }
      const readSlice = async (offset: number, limit: number) => protectedBytes
        ? { slice: protectedBytes.subarray(offset, offset + limit), totalSize: protectedBytes.length }
        : artifactSlice(deps.artifacts, id, offset, limit)
      const identity = { id: safeId, conversationId: meta.conversationId, name: safeName, mimeType: safeMime }

      if (args.query !== undefined && safeQuery !== undefined) {
        const query = args.query
        const ignoreCase = args.ignoreCase === true
        const contextLines = Math.max(0, Math.min(MAX_SEARCH_CONTEXT_LINES, args.contextLines ?? DEFAULT_SEARCH_CONTEXT_LINES))
        const maxMatches = Math.max(1, Math.min(MAX_SEARCH_MATCHES, args.maxMatches ?? DEFAULT_SEARCH_MAX_MATCHES))
        const needle = ignoreCase ? query.toLowerCase() : query
        const history: string[] = []
        const inFlight: Array<{ line: number; byteOffset: number; excerptLines: string[]; remainingAfter: number }> = []
        const matches: Array<{ line: number; byteOffset: number; excerpt: string }> = []
        let usedBytes = 0
        let truncatedMatches = false
        const maxBytes = MAX_ARTIFACT_SEARCH_OUTPUT_BYTES - 1024

        const flush = (): boolean => {
          while (inFlight.length > 0 && inFlight[0]!.remainingAfter === 0) {
            const done = inFlight.shift()!
            const excerpt = deps.redact(done.excerptLines.join('\n'))
            const cost = Buffer.byteLength(`[line ${done.line} byteOffset=${done.byteOffset}]\n${excerpt}\n\n`, 'utf8')
            if (matches.length > 0 && usedBytes + cost > maxBytes) {
              truncatedMatches = true; inFlight.length = 0; return false
            }
            usedBytes += cost
            matches.push({ line: done.line, byteOffset: done.byteOffset, excerpt })
            if (usedBytes >= maxBytes) { truncatedMatches = true }
          }
          return true
        }

        let totalSize = 0
        try {
          const scanLimit = typeof deps.artifacts.readSlice === 'function' ? ARTIFACT_SEARCH_SCAN_CHUNK_BYTES : Infinity
          totalSize = await scanArtifactLines(readSlice, scanLimit, (line, byteOffset, lineText) => {
            const context = formatSearchExcerptLine(line, lineText, -1)
            for (const active of inFlight) {
              if (active.remainingAfter > 0) { active.excerptLines.push(context); active.remainingAfter -= 1 }
            }
            if (!flush()) return false
            if (!truncatedMatches) {
              const idx = (ignoreCase ? lineText.toLowerCase() : lineText).indexOf(needle)
              if (idx !== -1) {
                if (matches.length + inFlight.length >= maxMatches) {
                  truncatedMatches = true
                  if (inFlight.length === 0) return false
                } else {
                  inFlight.push({
                    line, byteOffset,
                    excerptLines: [...history, formatSearchExcerptLine(line, lineText, idx)],
                    remainingAfter: contextLines,
                  })
                  if (!flush()) return false
                }
              }
            } else if (inFlight.length === 0) return false
            if (contextLines > 0) { history.push(context); if (history.length > contextLines) history.shift() }
            return true
          })
          assertCurrentProtection(deps, protection)
        } catch (error) {
          return fail(`artifact_read_failed: ${String(error)}`)
        }
        for (const active of inFlight) active.remainingAfter = 0
        flush()

        const header = `[artifact ${safeId} name=${safeName} mime=${safeMime} size=${totalSize} query=${JSON.stringify(safeQuery)} matches=${matches.length}${truncatedMatches ? ' (truncated)' : ''}]`
        const body = matches.length === 0 ? '(no matches)' : matches.map((m) => `[line ${m.line} byteOffset=${m.byteOffset}]\n${m.excerpt}`).join('\n\n')
        const footer = matches.length > 0 ? `\n\n[hint: call read_artifact({ id: "${safeId}", offset: <byteOffset> }) to inspect around any match]` : ''
        return {
          output: [{ type: 'text', text: `${header}\n${body}${footer}` }],
          structuredOutput: { ...identity, size: totalSize, query: safeQuery, matchCount: matches.length, truncatedMatches, matches } as JsonValue,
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
        const page = await readSlice(offset, limit + 8)
        assertCurrentProtection(deps, protection)
        windowBuf = page.slice
        totalSize = page.totalSize
      } catch (error) {
        return fail(`artifact_read_failed: ${String(error)}`)
      }
      if (offset > totalSize) return toolTextError(`offset_out_of_range: ${offset} > ${totalSize}`)
      if (offset === totalSize) {
        return {
          output: [{ type: 'text', text: `[artifact ${safeId} name=${safeName} mime=${safeMime} bytes ${offset}-${offset}/${totalSize}]\n(EOF reached)` }],
          structuredOutput: { ...identity, size: totalSize, offset, chunk: '' } as JsonValue,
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
        structuredOutput: { ...identity, size: totalSize, offset, chunk, ...(hasMore ? { nextOffset: safeEnd } : {}) } as JsonValue,
        details: { id: safeId, offset, bytes: slice.byteLength, ...(hasMore ? { nextOffset: safeEnd } : {}) } as JsonValue,
      }
    },
  })
}
