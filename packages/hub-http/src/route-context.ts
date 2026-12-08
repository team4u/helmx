/**
 * Shared request context and small helpers for domain routers (no business semantics).
 *
 * `RouteContext.segments` holds strictly decoded path segments (the `api` prefix is stripped, and invalid
 * percent-encoding is rejected upfront with 400 by `routes.ts` before entering domain handlers). Each
 * domain handler matches only segments at or below its own prefix: exact method + path segment matching,
 * exact segment count required, and extra segments always return domain-level 404 (never fall through).
 */
import { HelmxError, type CoreOperationProcessAuth, type ProcessTokenScope } from '@helmx/protocol'
import { DEFAULT_MAX_BODY_BYTES, errorResponse, readBinaryBodyWithLimit, type JsonRedactor } from './http-utils.js'
import { ValidationError } from '@helmx/kernel'
import type { SseTransportOptions } from './sse.js'

export interface RouteContext {
  request: Request
  method: string
  /** Strictly decoded path segments (with leading `api` prefix stripped). */
  segments: string[]
  url: URL
  /** Authenticated credential classification stamped by Hub middleware (defaults to `'user'` on direct `handleApi`). */
  readonly authKind?: 'user' | 'process'
  /** Cryptographically verified `(nodeId, conversationId)` scope attached to scoped process tokens. */
  readonly processScope?: ProcessTokenScope
  /** Host-wired process-token authorization guard shared across HTTP domain dispatchers. */
  readonly assertProcessAuth?: (
    policy: CoreOperationProcessAuth,
    action: { pluginId: string; actionId: string; idempotent?: boolean },
  ) => Promise<void>
  /** Resolved SSE transport budgets (byte backpressure cap / idle heartbeat) shared by every event stream route. */
  readonly sse: SseTransportOptions
}

export function methodNotAllowed(redactor: JsonRedactor | undefined, method: string): Response {
  return errorResponse(redactor, 405, 'method_not_allowed', `method not allowed: ${method}`)
}

/** `?flag=1/true/0/false` query parameter: any other value fails with 400 (never guesses truthiness). */
export function parseOptionalBooleanFlag(url: URL, param: string): boolean | undefined {
  const raw = url.searchParams.get(param)
  if (raw === null) return undefined
  if (raw === '1' || raw === 'true') return true
  if (raw === '0' || raw === 'false') return false
  throw new ValidationError(`${param} must be 1/0 or true/false`)
}

/**
 * Optional JSON object body: empty body is parsed as `{}` (matching original semantics so `parse`
 * decides whether `{}` is valid); non-empty bodies must be a JSON object (arrays/scalars rejected).
 */
export async function parseOptionalJsonObjectBody<T>(
  request: Request,
  parse: (body: Record<string, unknown>) => T,
): Promise<T> {
  const raw = await readBinaryBodyWithLimit(request, DEFAULT_MAX_BODY_BYTES)
  if (raw.length === 0) return parse({})
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    throw new ValidationError('request body is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ValidationError('request body must be a JSON object')
  }
  return parse(parsed as Record<string, unknown>)
}

export function routeNotFound(redactor: JsonRedactor | undefined): Response {
  return errorResponse(redactor, 404, 'not_found', 'route not found')
}

/** Return a 501 Response directly without throwing (required at sites called directly via `handleApi`). */
export function routeNotSupported(
  redactor: JsonRedactor | undefined,
  message: string,
  code = 'not_supported',
): Response {
  return errorResponse(redactor, 501, code, message)
}

/** Execute a compiled `createCoreOperationRouter` dispatcher and fall back to standard 404 `not_found`. */
export async function dispatchOrNotFound<TTarget>(
  dispatch: (kernel: TTarget) => (ctx: RouteContext, redactor: JsonRedactor | undefined) => Promise<Response | undefined>,
  kernel: TTarget,
  ctx: RouteContext,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  const matched = await dispatch(kernel)(ctx, redactor)
  return matched ?? routeNotFound(redactor)
}

/** Fail closed with 501 when an optional service port is not wired on the current host (throwing sites only). */
export function assertPort<T>(
  port: T | undefined,
  message: string,
  code = 'not_implemented',
  details?: unknown,
): asserts port is T {
  if (port === undefined) {
    throw new HelmxError(code, message, 501, details)
  }
}

export interface StreamingTextRedactor {
  push(text: string): string
  flush(): string
}

/** Wrap optional `SecretStash.createStreamingRedactor` with a safe buffering fallback when only sync `redact` is wired. */
export function createStreamingTextRedactor(
  stash: { redact(text: string): string; createStreamingRedactor?(): StreamingTextRedactor } | undefined,
): StreamingTextRedactor {
  if (stash?.createStreamingRedactor !== undefined) {
    return stash.createStreamingRedactor()
  }
  const redact = stash !== undefined ? (text: string) => stash.redact(text) : (text: string) => text
  let buffered = ''
  return {
    push(text: string) {
      buffered += text
      return ''
    },
    flush() {
      const safe = redact(buffered)
      buffered = ''
      return safe
    },
  }
}
