/**
 * Conversation document SSE routes: the multiplexed `GET /api/session-docs/events?sub=...` and the dedicated
 * `GET /api/plugins/:id/docs/:name/events?conversationId=N` (routed here from `plugin-routes.ts`).
 *
 * Each route keeps its own port gate (a missing `plugins` / sync `getPublicSessionDoc` / `openMultiplexStream` on the
 * multiplex route, a missing `sessionDocEvents` on the dedicated route) and fails closed with `501 not_implemented`
 * (never a polling/in-memory fallback); both then refuse a pre-aborted request with `499 aborted` before subscribing
 * and open the kernel stream over the shared SSE transport adapter (`sse.ts`).
 */
import {
  HelmxError,
  parseSessionDocSubParam,
  type PublicPluginSessionDoc,
  type SessionDocSubscription,
} from '@helmx/protocol'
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

export interface SessionDocRoutesTarget {
  readonly plugins?: Pick<PluginHost, 'getPublicSessionDoc'>
  readonly sessionDocEvents?: Pick<SessionDocEventHub, 'seq'> &
    Partial<Pick<SessionDocEventHub, 'openMultiplexStream'>>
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

  const plugins = kernel.plugins
  assertPort(plugins, 'current runtime does not provide plugin session document service')
  assertPort(typeof plugins.getPublicSessionDoc === 'function' ? plugins.getPublicSessionDoc : undefined, 'current runtime does not provide plugin session document service')
  const port = kernel.sessionDocEvents
  assertPort(port, 'current runtime does not provide multiplexed conversation document event stream')
  // Structural port access: keep the hub as `this` (the method reads hub state).
  const openMultiplexStream = typeof port.openMultiplexStream === 'function' ? port.openMultiplexStream.bind(port) : undefined
  assertPort(openMultiplexStream, 'current runtime does not provide multiplexed conversation document event stream')
  assertRequestNotAborted(ctx)

  return eventStreamResponse(
    (sink) =>
      openMultiplexStream(sink, subs, {
        snapshot: (sub) => sessionDocSnapshot(port, plugins, sub.pluginId, sub.name, sub.conversationId),
      }),
    { request: ctx.request, ...ctx.sse },
  )
}

/**
 * Dedicated sessionDoc SSE: `GET /api/plugins/:id/docs/:name/events?conversationId=N`.
 * - Auth shares hub middleware; returns structured JSON 401 when unauthorized;
 * - Sync snapshot provider runs after registering the buffered subscription to prevent missed frames;
 * - Stream closes cleanly on `plugin.changed` (`enabled=false`) or `conversation.deleted` events;
 * - Returns 501 if `sessionDocEvents` port is unavailable (no polling/in-memory fallback); SSE framing,
 *   keepalive and byte budgets come from the shared transport adapter (`sse.ts`).
 */
export function sessionDocEventsResponse(
  ctx: RouteContext,
  kernel: {
    readonly plugins: Pick<PluginHost, 'getPublicSessionDoc'>
    readonly sessionDocEvents?: Pick<SessionDocEventHub, 'seq' | 'openStream'>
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
  const port = kernel.sessionDocEvents
  assertPort(
    port,
    'Current runtime does not support sessionDoc event streams (sessionDocEvents port missing)',
  )
  const target = { pluginId, name, conversationId }
  assertRequestNotAborted(ctx)
  return eventStreamResponse((sink) => port.openStream(sink, { snapshot: () => sessionDocSnapshot(port, kernel.plugins, pluginId, name, conversationId), target }), { request: ctx.request, ...ctx.sse })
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
  const doc = snapshotDocOf(plugins, pluginId, name, conversationId)
  return { seq: port.seq, doc }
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
