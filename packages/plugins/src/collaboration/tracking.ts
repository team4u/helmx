import { s, type HelmxPluginContext, type Infer } from '@helmx/protocol'
import { ignoreConversationNotFound, resolveTargetConversationId } from '../shared-helpers.js'
import { cid, trackingSchema, type FollowUps, type Tracking } from './contracts.js'
import { topLevel } from './member.js'

const record = s.object({ conversationId: cid, tracking: s.nullable(trackingSchema) })
const lookup = s.object({ conversationId: s.optional(cid) })
const list = s.object({
  tracking: s.optional(trackingSchema), offset: s.optional(s.integer({ minimum: 0 })), limit: s.optional(s.integer({ minimum: 1, maximum: 100 })),
})
const query = { visibility: 'public', exposeToPrompt: false, readOnly: true, idempotent: true } as const

export function registerTracking(ctx: HelmxPluginContext, changed: () => void): FollowUps {
  const doc = ctx.sessionDoc<Tracking | null>('tracking', null, { public: true, durable: true })
  const get = (id: number) => ignoreConversationNotFound(() => doc.get(id)) ?? undefined
  async function set(id: number, tracking: Tracking | null) {
    topLevel(ctx, id)
    if (doc.get(id) === tracking) return
    if (tracking === null) doc.delete(id)
    else doc.set(id, tracking)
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
  return { get, set }
}
