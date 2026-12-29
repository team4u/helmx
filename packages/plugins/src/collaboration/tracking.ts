import { randomUUID } from 'node:crypto'
import { CONVERSATION_TRACKING_LOOKUP_LIMIT, s, sameJsonValue, type ConversationTrackingDoc, type HelmxPluginContext, type Infer } from '@helmx/protocol'
import { asDeletedConversationId, getConversationOrUndefined, ignoreConversationNotFound } from '../shared-helpers.js'
import { cid, trackingSchema, type Tracking } from './contracts.js'
import { memberId, topLevel } from './member.js'

export const TRACKING_DOC = 'tracking-index'
const SESSION_DOC = 'tracking'
const HISTORY_ACTION = 'tracking_by_ids'

const record = s.object({ conversationId: cid, tracking: s.nullable(trackingSchema) })
const lookup = s.object({ conversationId: s.optional(cid) })
const batch = s.object({ conversationIds: s.array(cid, { minItems: 1, maxItems: CONVERSATION_TRACKING_LOOKUP_LIMIT }) })
const list = s.object({
  tracking: s.optional(trackingSchema), offset: s.optional(s.integer({ minimum: 0 })), limit: s.optional(s.integer({ minimum: 1, maximum: 100 })),
})
const query = { visibility: 'public', exposeToPrompt: false, readOnly: true, idempotent: true } as const

export function registerTracking(ctx: HelmxPluginContext, changed: () => void) {
  const doc = ctx.sessionDoc<Tracking | null>(SESSION_DOC, null, { public: true, durable: true })
  // Ownership belongs to the current follow-up, not to any assignment that once opened it.
  const automatic = ctx.sessionDoc<boolean>('automatic-follow-up', false, { durable: true, public: false })
  const get = (id: number) => ignoreConversationNotFound(() => doc.get(id)) ?? undefined
  const history = { sessionDoc: SESSION_DOC, action: HISTORY_ACTION, generation: randomUUID(), revision: 0 }
  const projection = ctx.doc<ConversationTrackingDoc>(TRACKING_DOC, { byConversation: {}, history }, { public: true, durable: false })
  const open = new Set<number>()
  let work: ConversationTrackingDoc['work']
  let completions: ConversationTrackingDoc['completions']
  let unsubscribe: () => void

  function publish(exclude?: number) {
    const byConversation: ConversationTrackingDoc['byConversation'] = {}
    for (const id of open) byConversation[id] = 'open'
    // Preserve the follow-up label alongside live work, independently of its execution status.
    for (const id of new Set(work?.map(row => row.targetConversationId))) {
      if (id !== exclude && !open.has(id) && get(id) === 'resolved') byConversation[id] = 'resolved'
    }
    projection.set({ byConversation, history, ...(work?.length && { work }), ...(completions && { completions }) })
  }

  ctx.service({
    id: TRACKING_DOC,
    start() {
      unsubscribe = ctx.host.onEvent('conversation.deleted', payload => {
        const id = asDeletedConversationId(payload)
        if (id !== undefined && (open.delete(id) || work?.some(row => row.targetConversationId === id))) {
          history.revision++
          publish(id)
        }
      })
    },
    reconcile() {
      // Session docs also cascade while the plugin is disabled. Rebuild once per activation.
      open.clear()
      for (const id of doc.listConversationIds()) if (get(id) === 'open') open.add(id)
      publish()
    },
    stop() { unsubscribe() },
  })
  async function set(id: number, tracking: Tracking | null, manual = false) {
    topLevel(ctx, id)
    const current = doc.get(id)
    const owned = automatic.get(id)
    if (!manual && current === 'open' && !owned) return
    if (owned && manual) automatic.delete(id)
    if (current === tracking) return automatic.flush()
    if (!manual && tracking === 'open') automatic.set(id, true)
    if (tracking === null) doc.delete(id)
    else doc.set(id, tracking)
    if (!manual && owned && tracking !== 'open') automatic.delete(id)
    if (tracking === 'open') open.add(id)
    else open.delete(id)
    history.revision++
    publish()
    changed()
    await Promise.all([doc.flush(), automatic.flush()])
  }

  ctx.action({
    id: 'track', visibility: 'public', exposeToPrompt: false, inputSchema: record, outputSchema: record,
    description: 'Mark a top-level conversation open or resolved, or clear its follow-up with null. Does not change execution status.',
    handler: async (input: Infer<typeof record>, context) => {
      await set(memberId(input.conversationId, context), input.tracking, true)
      return input
    },
  })
  ctx.action({
    ...query, id: 'tracking', inputSchema: lookup, outputSchema: record,
    description: 'Read the follow-up for a top-level conversation or --current. Null means no follow-up.',
    handler: (input: Infer<typeof lookup>, context) => {
      const conversationId = memberId(input.conversationId, context)
      topLevel(ctx, conversationId)
      return { conversationId, tracking: doc.get(conversationId) }
    },
  })
  ctx.action({
    ...query, id: HISTORY_ACTION, inputSchema: batch,
    outputSchema: s.object({ items: s.array(record) }),
    description: 'Read follow-ups for selected top-level conversation IDs. Missing conversations and child conversations are omitted. Null means no follow-up.',
    handler: ({ conversationIds }: Infer<typeof batch>) => ({
      items: [...new Set(conversationIds)].flatMap(conversationId => {
        const conversation = getConversationOrUndefined(ctx.host, conversationId)
        return conversation && conversation.parentConversationId === undefined ? [{ conversationId, tracking: doc.get(conversationId) }] : []
      }),
    }),
  })
  ctx.action({
    ...query, id: 'list_tracking', inputSchema: list,
    outputSchema: s.object({ total: s.integer(), items: s.array(s.object({ conversationId: cid, tracking: trackingSchema })) }),
    description: 'List tracked conversations by conversation ID, optionally filtered by open or resolved status.',
    handler: ({ tracking, offset = 0, limit = 30 }: Infer<typeof list>) => {
      let total = 0
      const items: { conversationId: number; tracking: Tracking }[] = []
      for (const conversationId of doc.listConversationIds()) {
        const value = get(conversationId)
        if (!value || (tracking && value !== tracking)) continue
        if (total >= offset && items.length < limit) items.push({ conversationId, tracking: value })
        total++
      }
      return { total, items }
    },
  })
  return {
    get, set,
    publishWork(nextWork: typeof work, nextCompletions: typeof completions) {
      const active = nextWork?.length ? nextWork : undefined
      if (sameJsonValue(work, active) && sameJsonValue(completions, nextCompletions)) return
      work = active
      completions = nextCompletions
      publish()
    },
  }
}
