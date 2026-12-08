/**
 * Multiplexed session-doc SSE domain routing: `GET /api/session-docs/events?sub=<pluginId>/<name>/<conversationId>&...`.
 *
 * Strictly validates every `?sub=` tuple via `@helmx/protocol`'s `parseSessionDocSubParam`,
 * rejects empty/malformed/duplicate/over-limit subscriptions with `400 validation_error`,
 * checks plugin/session-doc service availability (`501 not_implemented` when missing),
 * and opens the kernel's multiplexed stream over the shared SSE transport adapter (`sse.ts`) without modifying `plugin-routes.ts`.
 */
import {
  HelmxError,
  parseSessionDocSubParam,
  type PublicPluginSessionDoc,
  type SessionDocSubscription,
} from '@helmx/protocol'
import { type PluginHost, type SessionDocEventHub, ValidationError } from '@helmx/kernel'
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
  if (ctx.request.signal.aborted) {
    throw new HelmxError('aborted', 'request aborted before subscription was established', 499)
  }

  return eventStreamResponse(
    (sink) =>
      openMultiplexStream(sink, subs, {
        snapshot: (sub) => {
          const doc = snapshotDocOf(plugins, sub.pluginId, sub.name, sub.conversationId)
          return { seq: port.seq, doc }
        },
      }),
    { request: ctx.request, ...ctx.sse },
  )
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
