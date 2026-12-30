import { AsyncLocalStorage } from 'node:async_hooks'
import type { AskCommandsDeps, EventStreamFrame, PluginHost } from '@helmx/kernel'
import {
  conversationResource,
  HelmxError,
  type HelmxEventFrame,
  type HelmxSnapshot,
  type HelmxTransientLiveDeltaFrame,
  type HelmxTransientLiveFrame,
  type PublicPluginDoc,
} from '@helmx/protocol'
import type { RouteContext } from './http-utils.js'

export function assertHubRead(ctx: RouteContext, plugins: Pick<PluginHost, 'assertResourceAccess'>) {
  if (!ctx.authKind) throw new HelmxError('unauthorized', 'Hub access requires authentication', 401)
  plugins.assertResourceAccess([{ provider: 'core:hub', kind: 'hub', id: 'local' }], 'read')
}

export function assertReadable(ctx: RouteContext, ids: Iterable<number>) {
  for (const id of new Set(ids)) ctx.assertConversationAccess(id, 'read')
}

const decoder = new TextDecoder()

// The replay ring stores one provider value. Never cache or mutate a subscriber-specific view there.
export function projectDocuments(plugins: Pick<PluginHost, 'projectPublicDoc'>) {
  return AsyncLocalStorage.bind((frame: EventStreamFrame): EventStreamFrame => {
    if (!['snapshot', 'snapshot.part', 'session_doc', 'plugin.doc.updated', 'plugin.session_doc.updated'].includes(frame.name)) return frame
    const body: { pluginDocs?: PublicPluginDoc[]; doc?: PublicPluginDoc; event?: { doc: PublicPluginDoc } } = JSON.parse(decoder.decode(frame.data))
    if (!body.pluginDocs?.length && !body.doc && !body.event?.doc) return frame
    if (!frame.documentsCurrent?.()) {
      throw new HelmxError('plugin_doc_stale', 'Document registration changed during streaming. Reconnect to resynchronize.', 409)
    }
    let changed = false
    const project = (doc: PublicPluginDoc) => {
      const next = plugins.projectPublicDoc(doc)
      if (next !== doc) changed = true
      return next
    }
    if (body.pluginDocs) body.pluginDocs = body.pluginDocs.map(project)
    if (body.doc) body.doc = project(body.doc)
    if (body.event?.doc) body.event.doc = project(body.event.doc)
    return changed ? { ...frame, data: Buffer.from(JSON.stringify(body)) } : frame
  })
}

// The global sequence cannot skip frames. Only the core envelopes below identify a conversation.
function* frameConversationIds(frame: EventStreamFrame, asks: AskCommandsDeps['asks']) {
  const payload = () => JSON.parse(decoder.decode(frame.data))
  switch (frame.name) {
    case 'snapshot': case 'snapshot.part': case 'resumed': {
      const data = payload() as Partial<HelmxSnapshot>
      for (const item of data.conversations ?? []) yield item.id
      for (const item of data.pendingAsks ?? []) yield item.conversationId
      for (const item of data.conversationLives ?? []) yield item.conversationId
      break
    }
    case 'conversation.live': yield (payload() as HelmxTransientLiveFrame).live.conversationId; break
    case 'conversation.live.delta': yield (payload() as HelmxTransientLiveDeltaFrame).delta.conversationId; break
    case 'conversation.upsert': case 'conversation.entry': case 'conversation.deleted':
    case 'notification': case 'ask.upsert': case 'ask.resolved': {
      const { event } = payload() as HelmxEventFrame
      if ('conversation' in event) yield event.conversation.id
      else if ('ask' in event) yield event.ask.conversationId
      else if ('askId' in event) {
        const id = asks.conversationIdOfAsk(event.askId)
        if (id === undefined) throw new HelmxError('resource_forbidden', 'Cannot resolve event owner', 403)
        yield id
      } else if ('conversationId' in event && event.conversationId !== undefined) yield event.conversationId
      break
    }
  }
}

export function eventDeliveryGuard(ctx: RouteContext, plugins: Pick<PluginHost, 'assertResourceAccess'>, asks: AskCommandsDeps['asks']) {
  assertHubRead(ctx, plugins)
  // Publishers and readers may have different invocations. Always use the subscriber for delivery.
  const asSubscriber = AsyncLocalStorage.snapshot()
  return (frame?: EventStreamFrame) => {
    const ids = frame ? asSubscriber(() => new Set(frameConversationIds(frame, asks))) : new Set<number>()
    const deleted = frame?.name === 'conversation.deleted'
    let guards: Array<() => void> | undefined
    return () => asSubscriber(() => {
      assertHubRead(ctx, plugins)
      // A tombstone only has an ID. Its former project membership is no longer resolvable.
      if (deleted) {
        for (const id of ids) plugins.assertResourceAccess([conversationResource(id)], 'read')
      } else if (guards) {
        for (const check of guards) check()
      } else {
        guards = [...ids].map(ctx.guardConversationRead)
      }
    })
  }
}
