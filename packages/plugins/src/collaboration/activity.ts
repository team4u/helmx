import {
  CONVERSATION_ACTIVITY_BUCKETS, CONVERSATION_TREE_BUCKETS, CONVERSATION_DTO_SCHEMAS, conversationActivityBucket,
  hasUnreadConversationResult, isConversationArchived, pickDefinedFields, redactJsonValue, s, sameJsonValue, summarizeConversationActivity,
  type ConversationSummary, type DraftScope, type HelmxPluginContext, type Infer, type Schema,
} from '@helmx/protocol'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, type ConversationActivityCapability, type ConversationExecution } from '../contracts.js'
import { conversationExecutions, executionSchema } from './executions.js'
import { isConsultation } from '../projects/visibility.js'
import { registerConversationArtifacts } from './artifacts.js'
import { cid, collaboration } from './contracts.js'
import { collectTrees, conversationIds, explicitRoots } from './query-scope.js'

export const activityOptions = s.object({
  offset: s.optional(s.integer({ minimum: 0, maximum: 10000 })),
  limit: s.optional(s.integer({ minimum: 1, maximum: 500 })),
  rootId: s.optional(cid),
  previewLimit: s.optional(s.integer({ minimum: 1, maximum: 50, description: 'Before pagination, limit unarchived attention items and other unarchived items separately, in activity order.' })),
})
// A host summary can carry additional properties. Never forward private turn data from those extensions.
const quietFields = Object.keys(CONVERSATION_DTO_SCHEMAS.summary.properties).filter(k => k !== 'doing') as (keyof ConversationSummary)[]

export const activityItemSchema = s.object({
  conversation: CONVERSATION_DTO_SCHEMAS.summary,
  bucket: s.enum(CONVERSATION_ACTIVITY_BUCKETS), targetConversationId: cid,
  report: s.optional(s.object({ kind: s.enum(['result', 'blocked']), summary: s.string(), createdAt: s.number(), entryId: s.optional(cid) })),
  executions: s.array(executionSchema),
})
export function activityPageSchema<T>(item: Schema<T>) {
  return s.object({ total: s.integer(), unavailable: s.array(s.string()), items: s.array(item) })
}
export type ConversationActivityItem = Infer<typeof activityItemSchema>
const inputSchema = s.extend(activityOptions, {
  conversationIds: s.optional(conversationIds), range: s.optional(s.literal('global')),
}, { oneOf: [{ required: ['conversationIds'] }, { required: ['range'] }] })
const outputSchema = activityPageSchema(activityItemSchema)
export type ConversationActivity = Infer<typeof outputSchema>

// Shards identify the owner even after its last execution disappears. Progress and board
// traffic can rewrite them without changing the activity exposed by the capability.
export function watchActivity(ctx: HelmxPluginContext, options: {
  scope(): ReadonlySet<number>
  changed(keys: Set<number>, availabilityChanged: boolean): void
}) {
  const previous = new Map<number, ConversationExecution[]>()
  let unavailable: string[] = []
  function refresh(ids: ReadonlySet<number>, initial = false) {
    const issues: string[] = []
    const snapshot = conversationExecutions(ctx, ids, issues)
    const availabilityChanged = !sameJsonValue(unavailable, issues)
    unavailable = issues
    const changed = new Set<number>()
    for (const id of ids) {
      const after = snapshot.get(id)
      if (sameJsonValue(previous.get(id), after)) continue
      changed.add(id)
      if (after) previous.set(id, structuredClone(after))
      else previous.delete(id)
    }
    if (!initial && (changed.size || availabilityChanged)) options.changed(changed, availabilityChanged)
  }
  const sources = () => new Map(ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
    .map(({ pluginId, impl }) => [pluginId, impl.activityDocs]))
  let docs = sources()
  refresh(options.scope(), true)
  const offCapability = ctx.onCapabilityChanged(CONVERSATION_ACTIVITY_CAPABILITY_ID, () => {
    if (ctx.host.isClosing) return
    docs = sources()
    refresh(new Set([...previous.keys(), ...options.scope()]))
  })
  const offDoc = ctx.host.onEvent('plugin.session_doc.updated', ({ doc: { pluginId, name, conversationId } }) => {
    if (docs.get(pluginId)?.includes(name)) refresh(new Set([conversationId]))
  })
  const offDeleted = ctx.host.onEvent('conversation.deleted', ({ conversationId }) => { previous.delete(conversationId) })
  return () => { offDoc(); offDeleted(); offCapability() }
}

export function hasExecutions(ctx: HelmxPluginContext, ids: ReadonlySet<number>): boolean {
  return conversationExecutions(ctx, ids).size > 0
}

export function activitySnapshot(ctx: HelmxPluginContext, ids: ReadonlySet<number>) {
  const unavailable: string[] = []
  const byConversation = conversationExecutions(ctx, ids, unavailable)
  const service = collaboration(ctx)
  function summarize(root: ConversationSummary, members: readonly number[], scope?: DraftScope) {
    const states = members.map(id => id === root.id ? root : ctx.host.getConversation(id))
    const running = new Set<number>()
    for (const c of states) {
      if (c.contextUsage?.compacting || byConversation.get(c.id)?.some(e => e.status === 'running')) running.add(c.id)
    }
    const tree = summarizeConversationActivity(root, states, id => running.has(id))
    const attention = service?.needsAttention(root.id, scope, byConversation.get(root.id) ?? [])
    const bucket = conversationActivityBucket(tree, root.ownedBy !== 'helmx' && hasUnreadConversationResult(root), attention)
    return { bucket, targetConversationId: tree.targetConversationId, states }
  }
  return { byConversation, unavailable, service, summarize }
}

export function readActivity<T extends object>(
  ctx: HelmxPluginContext, { ids, trees, global }: ReturnType<typeof collectTrees>, input: Infer<typeof activityOptions>,
  fieldsFor: (id: number) => T | undefined, scope?: DraftScope,
) {
  const { offset = 0, limit = 100, previewLimit } = input
  const { byConversation, unavailable, service, summarize } = activitySnapshot(ctx, ids)
  type Candidate = Pick<ConversationActivityItem, 'bucket' | 'targetConversationId'> & {
    id: number; rank: number; updatedAt: number; members: number[]; fields: T
  }
  const items: Candidate[] = []
  for (const members of trees) {
    const root = ctx.host.getConversation(members[0])
    const archived = isConversationArchived(root)
    if (previewLimit !== undefined && archived) continue
    const fields = fieldsFor(root.id)
    if (!fields) continue
    const { bucket, targetConversationId, states } = summarize(root, members, scope)
    if (global && isConsultation(root) && !states.some(c => c.pendingAskCount > 0)) continue
    if (global && (bucket === 'idle' || root.ownedBy === 'helmx' && bucket !== 'needs_attention')) continue
    const rank = CONVERSATION_TREE_BUCKETS.indexOf(archived ? 'archived' : bucket)
    items.push({ id: root.id, rank, updatedAt: root.updatedAt, members, fields, bucket, targetConversationId })
  }
  items.sort((a, b) => a.rank - b.rank || b.updatedAt - a.updatedAt || b.id - a.id)
  // Keep room for other activity even when requests fill an entire preview.
  let attention = 0, other = 0
  const rows = previewLimit === undefined ? items : items.filter(({ bucket }) =>
    bucket === 'needs_attention' ? attention++ < previewLimit : other++ < previewLimit)
  const page = rows.slice(offset, offset + limit).map(({ id, members, fields, bucket, targetConversationId }) => {
    const root = ctx.host.getConversation(id)
    const executions = members.flatMap(member => byConversation.get(member) ?? [])
    const conversation = root.quiet ? pickDefinedFields(root, ...quietFields) as ConversationSummary : root
    const preview = scope !== undefined && previewLimit !== undefined
    const report = !preview || bucket === 'needs_attention' ? service?.latest(id, scope) : undefined
    return { ...fields, conversation, bucket, targetConversationId, executions,
      report: preview && report?.kind !== 'blocked' ? undefined : report }
  })
  const result = redactJsonValue(page, text => ctx.host.redact(text), { stripUndefined: 'plain' }) as typeof page
  return { items: result, unavailable, total: rows.length }
}

export function registerConversationQueries(ctx: HelmxPluginContext): void {
  ctx.action<Infer<typeof inputSchema>, ConversationActivity>({
    id: 'activity', idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema, outputSchema,
    description: 'Find conversation and execution activity. Global lists unarchived conversations needing attention, done and unread, or running, in that order. Pass conversationIds for specific trees including idle ones, with archived roots last. Check unavailable sources.',
    handler: input => readActivity(ctx, collectTrees(ctx, input.range ?? explicitRoots(ctx, input.conversationIds!), input.rootId), input, () => ({})),
  })
  registerConversationArtifacts(ctx)
}
