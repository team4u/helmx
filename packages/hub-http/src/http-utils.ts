/**
 * HTTP boundary primitives: error envelopes, CORS, body reading, and size limits.
 *
 * - Success: raw entity or array (not wrapped in `{ data }`).
 * - Failure: `{ error: { code, message, details? } }`; HelmxError carries status and code.
 * - Unexpected 500: never leaks stack traces or internal secrets to clients.
 * - Outbound JSON is redacted value-by-value through redactJsonValue (preserving stash markers and
 *   preventing secrets with quotes/newlines from escaping via serialization) before stringifying.
 */
import { HelmxError, redactJsonValue, BodyError, readBody } from '@helmx/protocol'
import { stripUndefinedProperties } from '@helmx/kernel'
import { concatUint8Arrays, readBoundedChunks } from './stream-utils.js'

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024 // 1 MiB

/** Identity redactor used when no secret stash is attached: values are already safe. */
const identityRedact = (text: string): string => text

export function makeJsonRedactor(redact?: (text: string) => string): JsonRedactor {
  const fn = redact ?? identityRedact
  return (value: unknown): string =>
    JSON.stringify(redactJsonValue(stripUndefinedProperties(value, { objectFilter: 'object-or-null', onCycle: 'keep' }), fn))
}

/** Outbound JSON redactor: recursively processes string values before serialization; rejects invalid JSON values (cycles/undefined/NaN/sparse arrays/non-plain objects) via redactJsonValue. */
export interface JsonRedactor {
  (value: unknown): string
}

export function jsonOk(redact: JsonRedactor | undefined, body: unknown, init?: ResponseInit): Response {
  // Valid null is returned as-is; undefined violates the output contract (must not fabricate success)
  // and fails explicitly with 500 for upstream diagnosis. Cycles and non-JSON values are also rejected by redactJsonValue.
  if (body === undefined) {
    throw new HelmxError('invalid_output', 'service returned undefined; refusing to serialize as a success response', 500)
  }
  const serialize = redact ?? makeJsonRedactor()
  return new Response(serialize(body), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...(init?.headers ?? {}),
    },
  })
}

export function errorResponse(
  redact: JsonRedactor | undefined,
  status: number,
  code: string,
  message: string,
  details?: unknown,
): Response {
  const serialize = redact ?? makeJsonRedactor()
  const envelope: Record<string, unknown> = { code, message }
  if (details !== undefined) envelope.details = details
  return new Response(serialize({ error: envelope }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/** HelmxError -> Response; all other exceptions become 500 internal_error without leaking stack traces. */
export function errorToResponse(redactor: JsonRedactor | undefined, redactText: (text: string) => string, error: unknown): Response {
  if (error instanceof HelmxError) {
    // details may contain internal values (including secrets), so serialize through redaction too.
    return errorResponse(redactor, error.status, error.code, error.message, error.details)
  }
  // Honest without leaking: preserve redacted diagnostics in server logs while sending only a stable envelope to clients.
  console.error('[hub] unhandled error:', redactText(describeError(error)))
  return errorResponse(undefined, 500, 'internal_error', 'internal server error')
}

/** Printable error summary: name + message + stack for Error instances, String() otherwise. */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}\n${error.stack ?? ''}`
  }
  return String(error)
}

/** Extract Bearer token from the `Authorization` header (case-insensitive scheme), or `undefined`. */
export function bearerToken(request: Request): string | undefined {
  const header = request.headers.get('authorization')
  if (header === null) return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match?.[1] ?? undefined
}

// ---------------------------------------------------------------------------
// CORS: unrestricted origin—reflect Origin and allow credentials on requests carrying Origin
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function extractHostHostname(request: Request): string {
  const hostHeader = request.headers.get('host')?.trim()
  if (hostHeader !== undefined && hostHeader !== '') {
    try {
      return new URL(`http://${hostHeader}`).hostname.toLowerCase()
    } catch {
      // Fall back to request.url hostname if Host header is malformed.
    }
  }
  return new URL(request.url).hostname.toLowerCase()
}

/**
 * Unauthenticated `/api/auth/setup` origin gate: permits absent `Origin` (CLI/non-browser),
 * loopback development origins, or an HTTP(S) `Origin` sharing the exact hostname of `Host`.
 * Rejects arbitrary third-party cross-site origins and `'null'` origins.
 */
export function isSetupOriginAllowed(request: Request, origin: string | null): boolean {
  if (origin === null) return true
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const originHost = parsed.hostname.toLowerCase()
  if (LOOPBACK_HOSTS.has(originHost)) return true
  return originHost === extractHostHostname(request)
}

/**
 * Strict same-origin guard for `/api/mcp`:
 * - Absent `Origin` header (`null`): allowed (CLI / external agent direct HTTP clients).
 * - Malformed, `'null'`, or non-HTTP(S) `Origin`: rejected.
 * - Valid HTTP(S) `Origin` matching the exact scheme + host + port of the request target: allowed.
 * - Any cross-origin browser `Origin` (different host, port, or scheme): rejected with `403`.
 */
export function isStrictSameOriginAllowed(request: Request, origin: string | null): boolean {
  if (origin === null) return true
  const trimmed = origin.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'null') return false
  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(trimmed)
  } catch {
    return false
  }
  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') return false
  if (
    parsedOrigin.username !== '' ||
    parsedOrigin.password !== '' ||
    parsedOrigin.pathname !== '/' ||
    parsedOrigin.search !== '' ||
    parsedOrigin.hash !== ''
  ) {
    return false
  }
  const requestUrl = new URL(request.url)
  const hostHeader = request.headers.get('host')?.trim()
  let expectedOrigin = requestUrl.origin
  if (hostHeader !== undefined && hostHeader !== '') {
    try {
      expectedOrigin = new URL(`${requestUrl.protocol}//${hostHeader}`).origin
    } catch {
      return false
    }
  }
  return parsedOrigin.origin.toLowerCase() === expectedOrigin.toLowerCase()
}

function corsHeaders(origin: string | null): Record<string, string> {
  if (origin === null) return {}
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type,x-artifact-filename,x-artifact-mime-type,x-helmx-file-scope',
    'access-control-max-age': '600',
    vary: 'Origin',
  }
}

export function withCors(response: Response, origin: string | null): Response {
  const headers = corsHeaders(origin)
  if (Object.keys(headers).length === 0) return response
  for (const [k, v] of Object.entries(headers)) {
    if (k !== 'vary') response.headers.set(k, v)
  }
  const expose = new Set(
    (response.headers.get('access-control-expose-headers') ?? '')
      .split(',')
      .map((token) => token.trim())
      .filter(Boolean),
  )
  if (![...expose].some((token) => token.toLowerCase() === '*')) {
    if (![...expose].some((token) => token.toLowerCase() === 'x-helmx-plugin-route')) {
      expose.add('X-Helmx-Plugin-Route')
    }
    response.headers.set('access-control-expose-headers', [...expose].join(', '))
  }
  const vary = new Set((response.headers.get('vary') ?? '').split(',').map((token) => token.trim()).filter(Boolean))
  if (![...vary].some((token) => token.toLowerCase() === '*')) {
    if (![...vary].some((token) => token.toLowerCase() === 'origin')) vary.add('Origin')
    response.headers.set('vary', [...vary].join(', '))
  }
  return response
}

export function preflightResponse(origin: string | null): Response {
  return new Response(null, { status: 204, headers: corsHeaders(origin) })
}

// ---------------------------------------------------------------------------
// Body parsing: reject invalid JSON, oversized payloads, and bad encodings uniformly
// ---------------------------------------------------------------------------

/** Read any JSON value (object, array, scalar, or null). */
export async function readJsonValue(
  request: Request,
  maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<unknown> {
  const raw = await readBody(request, maxBytes)
  if (raw.length === 0) {
    throw new BodyError('invalid_json', 'request body cannot be empty')
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    throw new BodyError('invalid_json', 'request body is not valid JSON')
  }
}

export async function readJsonBody(
  request: Request,
  maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const parsed = await readJsonValue(request, maxBytes)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BodyError('invalid_json', 'request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

/**
 * Read binary upload body (cross-platform artifact uploads, etc.): content-length preflight + streaming
 * byte counter; cancels the reader immediately on overflow and throws 413 artifact_too_large.
 */
export async function readBinaryBodyWithLimit(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declaredHeader = request.headers.get('content-length')
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HelmxError('artifact_too_large', `request body exceeds ${maxBytes} byte limit`, 413, { maxBytes })
    }
  }
  const reader = request.body?.getReader()
  if (reader === undefined) return new Uint8Array(0)
  const { chunks, totalBytes, exceeded } = await readBoundedChunks(reader, maxBytes, { cancelOnExceed: true })
  if (exceeded) {
    throw new HelmxError('artifact_too_large', `request body exceeds ${maxBytes} byte limit`, 413, { maxBytes })
  }
  reader.releaseLock()
  return concatUint8Arrays(chunks, totalBytes)
}

/** RFC 5987 / ASCII fallback content-disposition header for binary/file downloads. */
export function buildContentDisposition(name: string, inline: boolean): string {
  const disposition = inline ? 'inline' : 'attachment'
  const fallbackName = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const encodedName = encodeURIComponent(name).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${disposition}; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`
}
