import { AsyncLocalStorage } from 'node:async_hooks'
import type { AskCommandsDeps, EventStreamFrame, PluginHost } from '@helmx/kernel'
import {
  conversationResource,
  HelmxError,
  type ConversationTreeQueryResult,
  type HelmxEventFrame,
  type HelmxSnapshot,
  type HelmxTransientLiveDeltaFrame,
  type HelmxTransientLiveFrame,
} from '@helmx/protocol'
import type { RouteContext } from './http-utils.js'

export function assertHubRead(ctx: RouteContext, plugins: Pick<PluginHost, 'assertResourceAccess'>) {
  if (!ctx.authKind) throw new HelmxError('unauthorized', 'Hub access requires authentication', 401)
  plugins.assertResourceAccess([{ provider: 'core:hub', kind: 'hub', id: 'local' }], 'read')
}

export function assertReadable(ctx: RouteContext, ids: Iterable<number>) {
  for (const id of new Set(ids)) ctx.assertConversationAccess(id, 'read')
}

// A page is already ranked and counted. Refuse it as a whole if a projected conversation is inaccessible.
export function* treeConversationIds({ page }: ConversationTreeQueryResult) {
  if (!page) return
  for (const item of page.selection ?? []) {
    yield item.rowId
    if (item.root) yield item.root.id
  }
  for (const row of page.rows) {
    yield row.rowId
    yield row.root.id
    yield row.representative.id
    yield row.targetConversationId
    if (row.childMatch) yield row.childMatch.id
    if (row.activeSource) yield row.activeSource.id
    if (row.activeSourceId !== undefined) yield row.activeSourceId
    if (row.waitingConversationId !== undefined) yield row.waitingConversationId
    for (const ancestor of row.ancestorPath) yield ancestor.id
    yield* row.attentionIds ?? []
  }
}

const decoder = new TextDecoder()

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
