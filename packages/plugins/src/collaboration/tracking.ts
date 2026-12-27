import { s, type ConversationTrackingDoc, type DraftScope, type HelmxPluginContext, type Infer } from '@helmx/protocol'
import { asDeletedConversationId, ignoreConversationNotFound, resolveTargetConversationId } from '../shared-helpers.js'
import { cid, sameScope, trackingSchema, type Tracking } from './contracts.js'
import { topLevel } from './member.js'

export const TRACKING_DOC = 'tracking-index'

const record = s.object({ conversationId: cid, tracking: s.nullable(trackingSchema) })
const lookup = s.object({ conversationId: s.optional(cid) })
const list = s.object({
  tracking: s.optional(trackingSchema), offset: s.optional(s.integer({ minimum: 0 })), limit: s.optional(s.integer({ minimum: 1, maximum: 100 })),
})
const query = { visibility: 'public', exposeToPrompt: false, readOnly: true, idempotent: true } as const

export function registerTracking(ctx: HelmxPluginContext, changed: () => void, blockedScopes: (id: number) => (DraftScope | null)[]) {
  const doc = ctx.sessionDoc<Tracking | null>('tracking', null, { public: true, durable: true })
  const get = (id: number) => ignoreConversationNotFound(() => doc.get(id)) ?? undefined
  const projection = ctx.doc<ConversationTrackingDoc>(TRACKING_DOC, { byConversation: {} }, { public: true, durable: false })
  let index: ConversationTrackingDoc = { byConversation: {} }
  let unsubscribe: () => void
  function update(id: number, tracking: Tracking | null) {
    const scopes = tracking === 'open' ? blockedScopes(id) : []
    const previous = index.attentionScopes?.[id] ?? []
    if ((index.byConversation[id] ?? null) === tracking && scopes.length === previous.length && scopes.every((s, i) => sameScope(s, previous[i]))) return false
    if (tracking === null) delete index.byConversation[id]
    else index.byConversation[id] = tracking
    if (scopes.length) (index.attentionScopes ??= {})[id] = scopes
    else delete index.attentionScopes?.[id]
    return true
  }
  function publish(id: number, tracking: Tracking | null) {
    if (update(id, tracking)) projection.set(index)
  }
  ctx.service({
    id: TRACKING_DOC,
    start() {
      unsubscribe = ctx.host.onEvent('conversation.deleted', payload => {
        const id = asDeletedConversationId(payload)
        if (id !== undefined) publish(id, null)
      })
    },
    reconcile() {
      // Session docs also cascade while the plugin is disabled. Rebuild once per activation.
      index = { byConversation: {} }
      for (const id of doc.listConversationIds()) {
        const value = get(id)
        if (value) update(id, value)
      }
      projection.set(index)
    },
    stop() { unsubscribe() },
  })
  async function set(id: number, tracking: Tracking | null) {
    topLevel(ctx, id)
    if (doc.get(id) === tracking) return
    if (tracking === null) doc.delete(id)
    else doc.set(id, tracking)
    publish(id, tracking)
    changed()
    await doc.flush()
  }

  ctx.action({
    id: 'track', visibility: 'public', exposeToPrompt: false, inputSchema: record, outputSchema: record,
    description: 'Mark a top-level conversation open or resolved, or clear its follow-up with null. Does not change execution status.',
    handler: async (input: Infer<typeof record>) => {
      await set(input.conversationId, input.tracking)
      return input
    },
  })
  ctx.action({
    ...query, id: 'tracking', inputSchema: lookup, outputSchema: record,
    description: 'Read the follow-up for a top-level conversation or --current. Null means no follow-up.',
    handler: (input: Infer<typeof lookup>, context) => {
      const conversationId = input.conversationId ?? resolveTargetConversationId(undefined, context)
      topLevel(ctx, conversationId)
      return { conversationId, tracking: doc.get(conversationId) }
    },
  })
  ctx.action({
    ...query, id: 'list_tracking', inputSchema: list,
    outputSchema: s.object({ total: s.integer(), items: s.array(s.object({ conversationId: cid, tracking: trackingSchema })) }),
    description: 'List tracked conversations by conversation ID, optionally filtered by open or resolved status.',
    handler: ({ tracking, offset = 0, limit = 30 }: Infer<typeof list>) => {
      const items = doc.listConversationIds().flatMap(conversationId => {
        const value = get(conversationId)
        return value && (!tracking || value === tracking) ? [{ conversationId, tracking: value }] : []
      })
      return { total: items.length, items: items.slice(offset, offset + limit) }
    },
  })
  return {
    get, set, refresh: (id: number) => publish(id, index.byConversation[id] ?? null),
    publishWork(work: ConversationTrackingDoc['work'], completions: ConversationTrackingDoc['completions']) {
      if (!work?.length && !index.work && !completions && !index.completions) return
      if (completions) index.completions = completions
      else delete index.completions
      if (work?.length) index.work = work
      else delete index.work
      projection.set(index)
    },
  }
}
