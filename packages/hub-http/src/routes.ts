/**
 * Core API router (thin layer): strips `/api` prefix, strictly decodes path segments, and statically
 * dispatches by first segment to domain routers (auth / conversations / asks / search /
 * profiles / models / providers / credentials / skills / artifacts /
 * plugins / actions / nodes / env). Domain handlers are responsible for concrete endpoints.
 *
 * Routing rules: exact method + path segment matching (exact segment count required; extra segments
 * always return 404 rather than letting routes like `/auth/status/foo` fall through); segments use
 * strict percent-decoding (invalid encoding returns 400 via `PathDecodeError` caught in `hub.ts`).
 * Auth runs upfront in `hub.ts`, so this module only sees authenticated requests (except the three
 * public auth endpoints). `CoreRoutesTarget` is a structural port satisfied by `@helmx/kernel`'s
 * `KernelRuntime`; domain handlers only call through it and the kernel's public validation/guard helpers.
 *
 * Outbound JSON is redacted when `kernel.stash` is present; plugin action results are returned
 * verbatim (`null` stays `null`, while `undefined` violates the output contract and returns 500).
 */
import { HelmxError, type ProcessTokenScope } from '@helmx/protocol'
import {
  AuthAlreadyConfiguredError,
  InvalidCredentialsError,
  WeakPasswordError,
  type EventHub,
  type EventResumeCredentials,
} from '@helmx/kernel'
import { errorResponse, type JsonRedactor } from './http-utils.js'
import { DEFAULT_KEEPALIVE_MS, DEFAULT_MAX_PENDING_BYTES, eventStreamResponse, type SseTransportOptions } from './sse.js'
import { assertProcessAuth } from './process-auth.js'
import { decodeSegment } from './route-match.js'
import type { RouteContext } from './route-context.js'
import { FileNotFoundError } from '@helmx/env-io'
import { handleAuthDomain, type AuthRoutesTarget } from './auth-routes.js'
import {
  handleAsksDomain,
  handleConversationsDomain,
  handleSearchDomain,
  type ConversationRoutesTarget,
} from './conversation-routes.js'
import { handleProfilesDomain, type ProfileRoutesTarget } from './profile-routes.js'
import { handleTemplatesDomain, type TemplateRoutesTarget } from './template-routes.js'
import {
  handleCredentialsDomain,
  handleModelsDomain,
  handleProvidersDomain,
  type ModelRoutesTarget,
} from './model-routes.js'
import { handleNodeDomain, handleEnvExecDomain, type NodeRoutesTarget } from './node-routes.js'
import { handleOmniboxDomain, type OmniboxRoutesTarget } from './omnibox-routes.js'
import { handlePluginsDomain, handleActionsDomain, type PluginRoutesTarget } from './plugin-routes.js'
import { handleArtifactsDomain, handleSkillsDomain, type AssetRoutesTarget } from './asset-routes.js'
import { handleSessionDocsDomain, type SessionDocRoutesTarget } from './session-doc-routes.js'

/** Global event stream port: the kernel owns subscribe/snapshot/replay/goLive; this package frames SSE (see `sse.ts`). */
export type HttpEventHub = Pick<EventHub, 'openStream'>

export type CoreRoutesTarget = AuthRoutesTarget &
  ConversationRoutesTarget &
  AssetRoutesTarget &
  ProfileRoutesTarget &
  TemplateRoutesTarget &
  ModelRoutesTarget &
  NodeRoutesTarget &
  OmniboxRoutesTarget &
  PluginRoutesTarget &
  SessionDocRoutesTarget & {
    readonly events: HttpEventHub
  }

export interface HandleApiOptions {
  readonly authKind?: 'user' | 'process'
  readonly processScope?: ProcessTokenScope
  /** SSE transport budgets (byte backpressure cap / idle heartbeat); defaults suit production, tests tighten them. */
  readonly sse?: Partial<SseTransportOptions>
}

export function resolveSseTransportOptions(sse?: Partial<SseTransportOptions>): SseTransportOptions {
  return {
    maxPendingBytes: sse?.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES,
    keepaliveMs: sse?.keepaliveMs ?? DEFAULT_KEEPALIVE_MS,
  }
}

export async function handleApi(
  request: Request,
  kernel: CoreRoutesTarget,
  redactor?: JsonRedactor,
  options?: HandleApiOptions,
): Promise<Response> {
  const url = new URL(request.url)
  const segments = url.pathname.split('/').filter((s) => s.length > 0)
  // Strip api prefix
  if (segments[0] === 'api') segments.shift()
  const authKind = options?.authKind ?? 'user'
  const processScope = options?.processScope
  // hub.ts path validation does not mutate Request; parse and decode path segments from the original URL here.
  const ctx: RouteContext = {
    request,
    method: request.method,
    segments: segments.map((s) => decodeSegment(s)),
    url,
    authKind,
    sse: resolveSseTransportOptions(options?.sse),
    ...(processScope !== undefined ? { processScope } : {}),
    assertProcessAuth: (policy, action) =>
      assertProcessAuth({ authKind, processScope }, kernel, policy, action),
  }

  try {
    return await dispatch(ctx, kernel, redactor)
  } catch (error) {
    const mapped = mapServiceError(redactor, error)
    if (mapped !== undefined) return mapped
    throw error // top-level 500 handling lives in hub.ts
  }
}

/** Static dispatch table mapping first segment -> domain handler (no fallthrough, no priority rules). */
const DOMAIN_HANDLERS: Readonly<
  Record<string, (ctx: RouteContext, kernel: CoreRoutesTarget, redactor: JsonRedactor | undefined) => Promise<Response>>
> = {
  auth: handleAuthDomain,
  conversations: handleConversationsDomain,
  asks: handleAsksDomain,
  search: handleSearchDomain,
  omnibox: handleOmniboxDomain,
  profiles: handleProfilesDomain,
  templates: handleTemplatesDomain,
  models: handleModelsDomain,
  providers: handleProvidersDomain,
  credentials: handleCredentialsDomain,
  skills: handleSkillsDomain,
  artifacts: handleArtifactsDomain,
  plugins: handlePluginsDomain,
  actions: handleActionsDomain,
  'session-docs': handleSessionDocsDomain,
  nodes: handleNodeDomain,
  env: handleEnvExecDomain,
}

async function dispatch(
  ctx: RouteContext,
  kernel: CoreRoutesTarget,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  const head = ctx.segments[0]
  if (head === undefined) return errorResponse(redactor, 404, 'not_found', 'route not found')

  // ---- events: global SSE (the only top-level endpoint outside a domain module) --------------------------
  if (head === 'events') {
    if (ctx.method === 'GET' && ctx.segments[1] === undefined) {
      return eventsResponse(kernel.events, ctx)
    }
    return errorResponse(redactor, 404, 'not_found', 'route not found')
  }

  const handler = Object.hasOwn(DOMAIN_HANDLERS, head) ? DOMAIN_HANDLERS[head] : undefined
  if (handler === undefined) return errorResponse(redactor, 404, 'not_found', 'route not found')
  return handler(ctx, kernel, redactor)
}

/**
 * `GET /api/events[?afterSeq=N&bootId=...]`: resume credentials are an HTTP concern and validated here; the kernel
 * decides eligibility (same epoch + contiguous ring coverage) and falls back to a snapshot by itself.
 */
function eventsResponse(port: HttpEventHub, ctx: RouteContext): Response {
  const resume = parseEventResumeQuery(ctx.request)
  return eventStreamResponse((sink) => port.openStream(sink, resume), { request: ctx.request, ...ctx.sse })
}

/**
 * Parse `?afterSeq`/`?bootId` resume parameters: omitted means normal connection; when present, both must be paired,
 * unique, and well-formed (non-negative safe integer / 1..64 non-empty string). Malformed or duplicated params fail with
 * `400 invalid_input` rather than partially resuming (URLSearchParams.get would silently ignore duplicate params, so reject
 * explicitly via getAll).
 */
export function parseEventResumeQuery(request: Request): EventResumeCredentials | undefined {
  let params: URLSearchParams
  try {
    params = new URL(request.url).searchParams
  } catch {
    throw new HelmxError('invalid_input', 'cannot parse request URL query parameters', 400)
  }
  const afterSeqAll = params.getAll('afterSeq')
  const bootIdAll = params.getAll('bootId')
  if (afterSeqAll.length > 1 || bootIdAll.length > 1) {
    throw new HelmxError('invalid_input', '?afterSeq and ?bootId must not be specified multiple times', 400)
  }
  if (afterSeqAll.length === 0 && bootIdAll.length === 0) return undefined
  if (afterSeqAll.length === 0 || bootIdAll.length === 0) {
    throw new HelmxError('invalid_input', '?afterSeq and ?bootId must be provided together to resume', 400)
  }
  const afterSeqRaw = afterSeqAll[0]!
  const bootIdRaw = bootIdAll[0]!
  if (!/^\d{1,16}$/.test(afterSeqRaw) || !Number.isSafeInteger(Number(afterSeqRaw))) {
    throw new HelmxError('invalid_input', 'afterSeq must be a non-negative safe integer', 400)
  }
  if (bootIdRaw.length === 0 || bootIdRaw.length > 64) {
    throw new HelmxError('invalid_input', 'bootId must be a non-empty string of length 1..64', 400)
  }
  return { afterSeq: Number(afterSeqRaw), bootId: bootIdRaw }
}

/**
 * Map service-layer custom Errors to structured HTTP errors (never let them fall through as 500).
 * - Auth: AuthAlreadyConfiguredError 409 / InvalidCredentialsError 401 / WeakPasswordError 400.
 * - File assets: FileNotFoundError 404; other validation errors 400.
 */
function mapServiceError(redactor: JsonRedactor | undefined, error: unknown): Response | undefined {
  if (error instanceof AuthAlreadyConfiguredError) {
    return errorResponse(redactor, 409, 'already_setup', error.message)
  }
  if (error instanceof InvalidCredentialsError) {
    return errorResponse(redactor, 401, 'invalid_credentials', error.message)
  }
  if (error instanceof WeakPasswordError) {
    return errorResponse(redactor, 400, 'weak_password', error.message)
  }
  if (error instanceof FileNotFoundError) {
    return errorResponse(redactor, 404, 'not_found', error.message)
  }
  if (error instanceof HelmxError && error.code === 'auth_not_setup') {
    return errorResponse(redactor, 409, 'not_setup', error.message)
  }
  return undefined
}
