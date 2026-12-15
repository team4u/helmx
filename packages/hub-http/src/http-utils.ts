/**
 * HTTP boundary utilities: envelopes, CORS/Origin checks, bounded streams/body reading,
 * outbound JSON gzip compression, strict path decoding, and shared RouteContext helpers.
 */
import { promisify } from 'node:util'
import { gzip as gzipCallback, gzipSync } from 'node:zlib'
import {
  BodyError,
  HelmxError,
  readBody,
  redactJsonValue,
  type CoreOperationProcessAuth,
  type PluginRouteMethod,
  type ProcessTokenScope,
} from '@helmx/protocol'
import { stripUndefinedProperties, ValidationError } from '@helmx/kernel'
import type { SseTransportOptions } from './sse.js'

const gzipAsync = promisify(gzipCallback)
const GZIP_MIN_BYTES = 1024
const ASYNC_GZIP_THRESHOLD_BYTES = 32 * 1024
const GZIP_JSON_MAX_BYTES = 4 * 1024 * 1024
const streamingJsonBodies = new WeakSet<ReadableStream<Uint8Array>>()
const identityRedact = (text: string): string => text

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024
export const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

export interface JsonRedactor { (value: unknown): string }
export interface BoundedReadResult { readonly chunks: Uint8Array[]; readonly totalBytes: number; readonly exceeded: boolean }
export interface StreamingTextRedactor { push(text: string): string; flush(): string }
export interface RouteContext {
  request: Request
  method: string
  segments: string[]
  url: URL
  readonly authKind?: 'user' | 'process'
  readonly processScope?: ProcessTokenScope
  readonly assertProcessAuth?: (policy: CoreOperationProcessAuth, action: { pluginId: string; actionId: string; idempotent?: boolean }) => Promise<void>
  readonly sse: SseTransportOptions
}

export function makeJsonRedactor(redact?: (text: string) => string): JsonRedactor {
  const fn = redact ?? identityRedact
  return (value) => JSON.stringify(redactJsonValue(stripUndefinedProperties(value, { objectFilter: 'object-or-null', onCycle: 'keep' }), fn))
}

export function jsonOk(redact: JsonRedactor | undefined, body: unknown, init?: ResponseInit): Response {
  if (body === undefined) {
    throw new HelmxError('invalid_output', 'service returned undefined; refusing to serialize as a success response', 500)
  }
  return new Response((redact ?? makeJsonRedactor())(body), {
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(init?.headers ?? {}) },
  })
}

export function errorResponse(redact: JsonRedactor | undefined, status: number, code: string, message: string, details?: unknown): Response {
  const envelope: Record<string, unknown> = details !== undefined ? { code, message, details } : { code, message }
  return new Response((redact ?? makeJsonRedactor())({ error: envelope }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

export function errorToResponse(redactor: JsonRedactor | undefined, redactText: (text: string) => string, error: unknown): Response {
  if (error instanceof HelmxError) return errorResponse(redactor, error.status, error.code, error.message, error.details)
  console.error('[hub] unhandled error:', redactText(describeError(error)))
  return errorResponse(undefined, 500, 'internal_error', 'internal server error')
}

export const describeError = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ''}` : String(error)

export function bearerToken(request: Request): string | undefined {
  const header = request.headers.get('authorization')
  return header === null ? undefined : (/^Bearer\s+(.+)$/i.exec(header.trim())?.[1] ?? undefined)
}

export function parseStrictHttpOrigin(origin: string): URL | undefined {
  const trimmed = origin.trim()
  if (!trimmed || trimmed.toLowerCase() === 'null') return undefined
  try {
    const u = new URL(trimmed)
    return (u.protocol === 'http:' || u.protocol === 'https:') &&
      !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash ? u : undefined
  } catch { return undefined }
}

export function extractHostHeaderHostname(hostHeader: string | undefined): string | undefined {
  const trimmed = hostHeader?.trim()
  if (!trimmed) return undefined
  try { return new URL(`http://${trimmed}`).hostname.toLowerCase() } catch { return undefined }
}

export function isSetupOriginAllowed(request: Request, origin: string | null): boolean {
  if (origin === null) return true
  let parsed: URL
  try { parsed = new URL(origin) } catch { return false }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase()
  return LOOPBACK_HOSTS.has(host) || host === (extractHostHeaderHostname(request.headers.get('host') ?? undefined) ?? new URL(request.url).hostname.toLowerCase())
}

export function isStrictSameOriginAllowed(request: Request, origin: string | null): boolean {
  if (origin === null) return true
  const parsed = parseStrictHttpOrigin(origin)
  if (!parsed) return false
  const reqUrl = new URL(request.url)
  const hostHeader = request.headers.get('host')?.trim()
  let expected = reqUrl.origin
  if (hostHeader) {
    try { expected = new URL(`${reqUrl.protocol}//${hostHeader}`).origin } catch { return false }
  }
  return parsed.origin.toLowerCase() === expected.toLowerCase()
}

function corsHeaders(origin: string | null): Record<string, string> {
  return origin === null ? {} : {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type,x-artifact-filename,x-artifact-mime-type,x-helmx-file-scope',
    'access-control-max-age': '600',
    vary: 'Origin',
  }
}

function appendHeaderToken(headers: Headers, name: string, token: string): void {
  const tokens = (headers.get(name) ?? '').split(',').map((t) => t.trim()).filter(Boolean)
  const lower = tokens.map((t) => t.toLowerCase())
  if (lower.includes('*') || lower.includes(token.toLowerCase())) return
  headers.set(name, [...tokens, token].join(', '))
}

export function withCors(response: Response, origin: string | null): Response {
  const headers = corsHeaders(origin)
  if (Object.keys(headers).length === 0) return response
  for (const [k, v] of Object.entries(headers)) if (k !== 'vary') response.headers.set(k, v)
  appendHeaderToken(response.headers, 'access-control-expose-headers', 'X-Helmx-Plugin-Route')
  appendHeaderToken(response.headers, 'vary', 'Origin')
  return response
}

export const preflightResponse = (origin: string | null): Response =>
  new Response(null, { status: 204, headers: corsHeaders(origin) })

export function concatUint8Arrays(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(totalBytes))
  let offset = 0
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength }
  return out
}

export async function readBoundedChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  options?: { readonly cancelOnExceed?: boolean },
): Promise<BoundedReadResult> {
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  let exceeded = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.byteLength) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        exceeded = true
        if (options?.cancelOnExceed) await reader.cancel().catch(() => {})
        else chunks.push(value)
        break
      }
      chunks.push(value)
    }
  } catch (err) {
    await reader.cancel(err).catch(() => {})
    throw err
  }
  return { chunks, totalBytes, exceeded }
}

export function stitchRemainingStream(chunks: Uint8Array[], reader: ReadableStreamDefaultReader<Uint8Array>): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < chunks.length) {
        const next = chunks[index]!
        chunks[index++] = new Uint8Array(0)
        controller.enqueue(next)
        return
      }
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) { reader.releaseLock(); controller.close(); return }
          if (value?.byteLength) { controller.enqueue(value); return }
        }
      } catch (err) { reader.releaseLock(); controller.error(err) }
    },
    async cancel(reason) { chunks.length = 0; await reader.cancel(reason).catch(() => {}) },
  })
}

export async function readJsonValue(request: Request, maxBytes: number = DEFAULT_MAX_BODY_BYTES): Promise<unknown> {
  const raw = await readBody(request, maxBytes)
  if (raw.length === 0) throw new BodyError('invalid_json', 'request body cannot be empty')
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) } catch {
    throw new BodyError('invalid_json', 'request body is not valid JSON')
  }
}

export async function readJsonBody(request: Request, maxBytes: number = DEFAULT_MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const parsed = await readJsonValue(request, maxBytes)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BodyError('invalid_json', 'request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

export async function readBinaryBodyWithLimit(request: Request, maxBytes: number): Promise<Uint8Array> {
  const cl = request.headers.get('content-length')
  if (cl !== null && Number.isFinite(Number(cl)) && Number(cl) > maxBytes) {
    throw new HelmxError('artifact_too_large', `request body exceeds ${maxBytes} byte limit`, 413, { maxBytes })
  }
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const { chunks, totalBytes, exceeded } = await readBoundedChunks(reader, maxBytes, { cancelOnExceed: true })
  if (exceeded) throw new HelmxError('artifact_too_large', `request body exceeds ${maxBytes} byte limit`, 413, { maxBytes })
  reader.releaseLock()
  return concatUint8Arrays(chunks, totalBytes)
}

export function buildContentDisposition(name: string, inline: boolean): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

export const compressGzip = (input: Uint8Array): Buffer | Promise<Buffer> =>
  input.byteLength < ASYNC_GZIP_THRESHOLD_BYTES ? gzipSync(input) : gzipAsync(input)

export function markStreamingJsonBody(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  streamingJsonBodies.add(body)
  return body
}

export function acceptsGzip(request: Request): boolean {
  const header = request.headers.get('accept-encoding')
  if (header === null) return false
  for (const part of header.split(',')) {
    const [tokenRaw, ...params] = part.trim().split(';')
    const token = tokenRaw?.trim().toLowerCase()
    if (token !== 'gzip' && token !== 'x-gzip') continue
    const q = params.map((p) => p.trim()).find((p) => p.toLowerCase().startsWith('q='))
    if (q !== undefined && (!Number.isFinite(Number(q.slice(2))) || Number(q.slice(2)) === 0)) continue
    return true
  }
  return false
}

export async function gzipJsonResponse(request: Request, response: Response): Promise<Response> {
  if (response.headers.has('content-encoding') || !(response.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return response
  }
  appendHeaderToken(response.headers, 'vary', 'Accept-Encoding')
  if (request.method === 'HEAD' || response.body === null || !acceptsGzip(request) || streamingJsonBodies.has(response.body)) {
    return response
  }
  const declared = response.headers.get('content-length')?.trim()
  if (declared && /^\d+$/.test(declared) && Number.isSafeInteger(Number(declared)) && Number(declared) > GZIP_JSON_MAX_BYTES) {
    return response
  }
  const reader = response.body.getReader()
  const { chunks, totalBytes, exceeded } = await readBoundedChunks(reader, GZIP_JSON_MAX_BYTES)
  const rebuild = (body: BodyInit, headers = new Headers(response.headers)) =>
    new Response(body, { status: response.status, statusText: response.statusText, headers })
  if (exceeded) return rebuild(stitchRemainingStream(chunks, reader))
  reader.releaseLock()
  const raw = concatUint8Arrays(chunks, totalBytes)
  if (raw.byteLength < GZIP_MIN_BYTES) return rebuild(raw)
  let compressed: Uint8Array
  try { compressed = await compressGzip(raw) } catch { return rebuild(raw) }
  if (compressed.byteLength >= raw.byteLength) return rebuild(raw)
  const headers = new Headers(response.headers)
  headers.set('content-length', String(compressed.byteLength))
  headers.set('content-encoding', 'gzip')
  appendHeaderToken(headers, 'vary', 'Accept-Encoding')
  return rebuild(new Uint8Array(compressed), headers)
}

export class PathDecodeError extends Error {
  constructor(segment: string) { super(`path segment contains invalid percent-encoding: ${segment}`); this.name = 'PathDecodeError' }
}

export function decodeSegment(segment: string): string {
  if (!segment.includes('%')) return segment
  try { return decodeURIComponent(segment) } catch { throw new PathDecodeError(segment) }
}

export const decodeSegments = (pathname: string): string[] =>
  pathname.split('/').filter((s) => s.length > 0).map(decodeSegment)

export function findPluginRoute<T extends { pluginId: string; method: PluginRouteMethod; path: string; public?: boolean }>(
  routes: readonly T[],
  method: string,
  requestSegments: string[],
): { route: T; pluginId: string; restSegments: string[]; params: Readonly<Record<string, string>> } | undefined {
  if (requestSegments.length < 5 || requestSegments[0] !== 'api' || requestSegments[1] !== 'plugins' || requestSegments[3] !== 'routes') {
    return undefined
  }
  const pluginId = requestSegments[2]!
  let best: { route: T; params: Readonly<Record<string, string>>; literalCount: number } | undefined
  for (const candidate of routes) {
    if (candidate.pluginId !== pluginId || candidate.method !== method) continue
    const parts = decodeSegments(candidate.path)
    if (parts.length !== requestSegments.length) continue
    const params: Record<string, string> = {}
    let literalCount = 0
    let ok = true
    for (let i = 0; i < parts.length; i += 1) {
      const p = parts[i]!
      if (p.startsWith(':') && p.length > 1) params[p.slice(1)] = requestSegments[i]!
      else if (p === requestSegments[i]) literalCount += 1
      else { ok = false; break }
    }
    if (ok && (!best || literalCount > best.literalCount)) best = { route: candidate, params: Object.freeze(params), literalCount }
  }
  return best ? { route: best.route, pluginId, restSegments: requestSegments.slice(4), params: best.params } : undefined
}

export const methodNotAllowed = (redactor: JsonRedactor | undefined, method: string): Response =>
  errorResponse(redactor, 405, 'method_not_allowed', `method not allowed: ${method}`)

export const routeNotFound = (redactor: JsonRedactor | undefined): Response =>
  errorResponse(redactor, 404, 'not_found', 'route not found')

export function parseOptionalBooleanFlag(url: URL, param: string): boolean | undefined {
  const raw = url.searchParams.get(param)
  if (raw === null) return undefined
  if (raw === '1' || raw === 'true') return true
  if (raw === '0' || raw === 'false') return false
  throw new ValidationError(`${param} must be 1/0 or true/false`)
}

export async function parseOptionalJsonObjectBody<T>(request: Request, parse: (body: Record<string, unknown>) => T): Promise<T> {
  const raw = await readBinaryBodyWithLimit(request, DEFAULT_MAX_BODY_BYTES)
  if (raw.length === 0) return parse({})
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) } catch {
    throw new ValidationError('request body is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ValidationError('request body must be a JSON object')
  }
  return parse(parsed as Record<string, unknown>)
}

export async function dispatchOrNotFound<TTarget>(
  dispatch: (kernel: TTarget) => (ctx: RouteContext, redactor: JsonRedactor | undefined) => Promise<Response | undefined>,
  kernel: TTarget,
  ctx: RouteContext,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return (await dispatch(kernel)(ctx, redactor)) ?? routeNotFound(redactor)
}

export function assertPort<T>(port: T | undefined, message: string, code = 'not_implemented', details?: unknown): asserts port is T {
  if (port === undefined) throw new HelmxError(code, message, 501, details)
}

export function createStreamingTextRedactor(
  stash: { redact(text: string): string; createStreamingRedactor?(): StreamingTextRedactor } | undefined,
): StreamingTextRedactor {
  if (stash?.createStreamingRedactor) return stash.createStreamingRedactor()
  const redact = stash ? (text: string) => stash.redact(text) : identityRedact
  let buf = ''
  return { push(t) { buf += t; return '' }, flush() { const s = redact(buf); buf = ''; return s } }
}
