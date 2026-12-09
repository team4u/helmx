/**
 * Conversation document HTTP surface: the dedicated stream `GET /api/plugins/:id/docs/:name/events?conversationId=N`
 * (routed here from `plugin-routes.ts`) and the multiplexed stream
 * `GET /api/session-docs/events?sub=<pluginId>/<name>/<conversationId>&...`.
 *
 * Both endpoints validate their inputs strictly, fail closed with `501 not_implemented` when the session-doc stream port
 * is unwired (never a polling/in-memory fallback), refuse a pre-aborted request with `499 aborted` before subscribing, and
 * open the kernel stream over the shared SSE transport adapter (`sse.ts`) with a synchronous snapshot-after-subscribe
 * provider so no frame is lost or duplicated between the snapshot and the first delta.
 */
import { HelmxError, parseSessionDocSubParam, type PublicPluginSessionDoc, type SessionDocSubscription } from '@helmx/protocol'
import {
  parseDocNameParam,
  parseIdParam,
  ValidationError,
  type PluginHost,
  type SessionDocEventHub,
  type SessionDocSnapshot,
} from '@helmx/kernel'
import type { JsonRedactor } from './http-utils.js'
import { assertPort, routeNotFound, type RouteContext } from './route-context.js'
import { eventStreamResponse } from './sse.js'

/** Kernel stream port shared by both conversation-document SSE endpoints. */
export type SessionDocStreamPort = Pick<SessionDocEventHub, 'seq' | 'openStream' | 'openMultiplexStream'>

export interface SessionDocRoutesTarget {
  readonly plugins: Pick<PluginHost, 'getPublicSessionDoc'>
  readonly sessionDocEvents?: SessionDocStreamPort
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

  const port = requireStreamPort(ctx, kernel)
  return eventStreamResponse(
    (sink) =>
      port.openMultiplexStream(sink, subs, {
        snapshot: (sub) => sessionDocSnapshot(port, kernel.plugins, sub.pluginId, sub.name, sub.conversationId),
      }),
    { request: ctx.request, ...ctx.sse },
  )
}

/**
 * Dedicated sessionDoc SSE: `GET /api/plugins/:id/docs/:name/events?conversationId=N`.
 * - Auth shares hub middleware; returns structured JSON 401 when unauthorized;
 * - Stream closes cleanly on `plugin.changed` (`enabled=false`) or `conversation.deleted` events;
 * - Returns 501 if the stream port is unavailable; SSE framing, keepalive and byte budgets come from `sse.ts`.
 */
export function sessionDocEventsResponse(
  ctx: RouteContext,
  kernel: SessionDocRoutesTarget,
  pluginId: string,
  rawName: string,
): Response {
  const name = parseDocNameParam(rawName)
  const raw = ctx.url.searchParams.get('conversationId')
  const conversationId = raw === null ? undefined : parseIdParam(raw, 'conversationId')
  if (conversationId === undefined) {
    throw new ValidationError('sessionDoc subscription requires ?conversationId=<positive integer>')
  }
  const port = requireStreamPort(ctx, kernel)
  return eventStreamResponse(
    (sink) =>
      port.openStream(sink, {
        target: { pluginId, name, conversationId },
        snapshot: () => sessionDocSnapshot(port, kernel.plugins, pluginId, name, conversationId),
      }),
    { request: ctx.request, ...ctx.sse },
  )
}

/** Fail closed with `501` when the host wires no session-doc stream port, then refuse an already-aborted request with
 * `499` so it never registers a subscription. Both session-doc SSE endpoints apply this gate right before subscribing. */
function requireStreamPort(ctx: RouteContext, kernel: SessionDocRoutesTarget): SessionDocStreamPort {
  assertPort(
    kernel.sessionDocEvents,
    'current runtime does not provide session doc event streams (sessionDocEvents port missing)',
  )
  if (ctx.request.signal.aborted) {
    throw new HelmxError('aborted', 'request aborted before subscription was established', 499)
  }
  return kernel.sessionDocEvents
}

/** Snapshot-after-subscribe provider: `seq` is read at call time (after the buffered subscription exists) so buffered
 * frames beyond it flush on goLive; the document comes from the synchronous `getPublicSessionDoc`. */
function sessionDocSnapshot(
  port: SessionDocStreamPort,
  plugins: Pick<PluginHost, 'getPublicSessionDoc'>,
  pluginId: string,
  name: string,
  conversationId: number,
): SessionDocSnapshot {
  return { seq: port.seq, doc: snapshotDocOf(plugins, pluginId, name, conversationId) }
}

/** Ensures `getPublicSessionDoc` returns synchronously for atomic snapshot-after-subscribe semantics. */
export function snapshotDocOf(
  plugins: Pick<PluginHost, 'getPublicSessionDoc'>,
  pluginId: string,
  name: string,
  conversationId: number,
): PublicPluginSessionDoc {
  const result = plugins.getPublicSessionDoc(pluginId, name, conversationId)
  if ((result as unknown) instanceof Promise) {
    throw new HelmxError(
      'not_implemented',
      'current runtime getPublicSessionDoc is async; cannot provide sync conversation document snapshot',
      501,
    )
  }
  return result
}
