/**
 * Conversation document SSE routes: the multiplexed `GET /api/session-docs/events?sub=...` and the dedicated
 * `GET /api/plugins/:id/docs/:name/events?conversationId=N` (routed here from `plugin-routes.ts`).
 *
 * Both routes validate inputs strictly, refuse a pre-aborted request with `499 aborted` before subscribing,
 * and open the kernel stream over the shared SSE transport adapter (`sse.ts`) with a synchronous
 * snapshot-after-subscribe provider (document read before hub `seq`) so no frame is lost or duplicated.
 */
import { HelmxError, parseSessionDocSubParam, type SessionDocSubscription } from '@helmx/protocol'
import {
  parseDocNameParam,
  parseIdParam,
  ValidationError,
  type PluginHost,
  type SessionDocEventHub,
  type SessionDocSnapshot,
} from '@helmx/kernel'
import type { JsonRedactor } from './http-utils.js'
import { routeNotFound, type RouteContext } from './route-context.js'
import { eventStreamResponse } from './sse.js'

export interface SessionDocRoutesTarget {
  readonly plugins: Pick<PluginHost, 'getPublicSessionDoc'>
  readonly sessionDocEvents: Pick<SessionDocEventHub, 'seq' | 'openMultiplexStream'>
}

/** Upper bound on `?sub=` tuples per multiplexed SSE connection. */
const MAX_SESSION_DOC_MULTIPLEX_SUBS = 64

export async function handleSessionDocsDomain(
  ctx: RouteContext,
  kernel: SessionDocRoutesTarget,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  if (ctx.method !== 'GET' || ctx.segments[1] !== 'events' || ctx.segments[2] !== undefined) {
    return routeNotFound(redactor)
  }

  const rawSubs = ctx.url.searchParams.getAll('sub')
  if (rawSubs.length === 0) {
    throw new ValidationError('at least one ?sub=<pluginId>/<name>/<conversationId> query parameter is required')
  }
  if (rawSubs.length > MAX_SESSION_DOC_MULTIPLEX_SUBS) {
    throw new ValidationError(
      `too many session doc subscriptions (${rawSubs.length}); maximum is ${MAX_SESSION_DOC_MULTIPLEX_SUBS}`,
    )
  }

  const seen = new Set<string>()
  const subs: SessionDocSubscription[] = []
  for (const raw of rawSubs) {
    const parsed = parseSessionDocSubParam(raw)
    const key = `${parsed.pluginId}\0${parsed.name}\0${parsed.conversationId}`
    if (seen.has(key)) {
      throw new ValidationError(
        `duplicate session doc subscription: ${parsed.pluginId}/${parsed.name}/${parsed.conversationId}`,
      )
    }
    seen.add(key)
    subs.push(parsed)
  }

  assertRequestNotAborted(ctx)
  return eventStreamResponse(
    (sink) =>
      kernel.sessionDocEvents.openMultiplexStream(sink, subs, {
        snapshot: (sub) =>
          sessionDocSnapshot(kernel.sessionDocEvents, kernel.plugins, sub.pluginId, sub.name, sub.conversationId),
      }),
    { request: ctx.request, ...ctx.sse },
  )
}

/**
 * Dedicated sessionDoc SSE: `GET /api/plugins/:id/docs/:name/events?conversationId=N`.
 * - Auth shares hub middleware; returns structured JSON 401 when unauthorized;
 * - Sync snapshot provider runs after registering the buffered subscription to prevent missed frames;
 * - Stream closes cleanly on `plugin.changed` (`enabled=false`) or `conversation.deleted` events;
 * - SSE framing, keepalive and byte budgets come from the shared transport adapter (`sse.ts`).
 */
export function sessionDocEventsResponse(
  ctx: RouteContext,
  kernel: {
    readonly plugins: Pick<PluginHost, 'getPublicSessionDoc'>
    readonly sessionDocEvents: Pick<SessionDocEventHub, 'seq' | 'openStream'>
  },
  pluginId: string,
  rawName: string,
): Response {
  const name = parseDocNameParam(rawName)
  const raw = ctx.url.searchParams.get('conversationId')
  const conversationId = raw === null ? undefined : parseIdParam(raw, 'conversationId')
  if (conversationId === undefined) {
    throw new ValidationError('sessionDoc subscription requires ?conversationId=<positive integer>')
  }
  const target = { pluginId, name, conversationId }
  assertRequestNotAborted(ctx)
  return eventStreamResponse(
    (sink) =>
      kernel.sessionDocEvents.openStream(sink, {
        snapshot: () => sessionDocSnapshot(kernel.sessionDocEvents, kernel.plugins, pluginId, name, conversationId),
        target,
      }),
    { request: ctx.request, ...ctx.sse },
  )
}

/** Both session-doc SSE routes apply this gate right before subscribing: an already-aborted request never registers a subscription. */
function assertRequestNotAborted(ctx: RouteContext): void {
  if (ctx.request.signal.aborted) {
    throw new HelmxError('aborted', 'request aborted before subscription was established', 499)
  }
}

/** Snapshot provider sampled after the buffered subscription exists: the document is read first and the hub seq
 * afterwards, so a synchronous update published during the read is covered by the watermark and `goLive()` never
 * re-sends it. */
function sessionDocSnapshot(
  port: { readonly seq: number },
  plugins: Pick<PluginHost, 'getPublicSessionDoc'>,
  pluginId: string,
  name: string,
  conversationId: number,
): SessionDocSnapshot {
  const doc = plugins.getPublicSessionDoc(pluginId, name, conversationId)
  return { seq: port.seq, doc }
}
