import {
  CONVERSATION_ACTIVITY_BUCKETS, CONVERSATION_DTO_SCHEMAS, HelmxError, conversationActivityBucket, errorMessageOf,
  hasUnreadConversationResult, isConversationArchived, pickDefinedFields, redactJsonValue, s, sameJsonValue, summarizeConversationActivity,
  type ConversationSummary, type DraftScope, type HelmxPluginContext, type Infer, type Schema,
} from '@helmx/protocol'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID, SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID, WORKFLOW_RUNS_DOC,
  type ConversationActivityCapability, type ConversationExecution,
} from '../contracts.js'
import { isConsultation } from '../projects/visibility.js'
import { BOARD_STATE_DOC_NAME } from '../swarm/contracts.js'
import { WORKFLOW_TASK_SCOPE_DOC } from '../workflow/task-scope.js'
import { registerConversationArtifacts } from './artifacts.js'
import { cid, collaboration, trackingSchema } from './contracts.js'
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
  tracking: s.optional(trackingSchema),
  report: s.optional(s.object({ kind: s.enum(['result', 'blocked']), summary: s.string(), createdAt: s.number(), entryId: s.optional(cid) })),
  executions: s.array(s.object({ kind: s.enum(['workflow', 'subagent', 'swarm']), id: s.string(), workId:s.optional(s.string()), revision:s.optional(cid), childConversationIds:s.optional(s.array(cid)), title: s.string(), status: s.string(), target: s.optional(s.string()) })),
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

function executionsFor(ctx: HelmxPluginContext, ids: ReadonlySet<number>, strict = false) {
  const byConversation = new Map<number, ConversationExecution[]>()
  const providers = ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
  const unavailable: string[] = [WORKFLOW_PLUGIN_ID, SWARM_PLUGIN_ID].filter((id) => !providers.some((p) => p.pluginId === id))
  for (const { impl, pluginId } of providers) {
    try {
      for (const { conversationId, execution } of impl.active(ids)) {
        if (!ids.has(conversationId)) continue
        const items = byConversation.get(conversationId) ?? []
        items.push(execution)
        byConversation.set(conversationId, items)
      }
    } catch (error) {
      const reason = `${pluginId}: ${ctx.host.redact(errorMessageOf(error)).slice(0, 240)}`
      if (strict) throw new HelmxError('activity_unavailable', `无法核实在途工作 (${reason})`, 409)
      unavailable.push(reason)
    }
  }
  return { byConversation, unavailable }
}

// Shards identify the owner even after its last execution disappears. Progress and board
// traffic can rewrite them without changing the activity exposed by the capability.
export function watchActivity<K extends number | string>(ctx: HelmxPluginContext, options: {
  scope(): ReadonlySet<number>
  interested?(id: number): boolean
  key(id: number, execution: ConversationExecution): K | undefined
  changed(keys: Set<K>, availabilityChanged: boolean): void
}) {
  const previous = new Map<number, Map<K, ConversationExecution[]>>()
  let unavailable: string[] = []
  function refresh(ids: ReadonlySet<number>, initial = false) {
    const snapshot = executionsFor(ctx, ids)
    const availabilityChanged = !sameJsonValue(unavailable, snapshot.unavailable)
    unavailable = snapshot.unavailable
    const changed = new Set<K>()
    for (const id of ids) {
      const before = previous.get(id), executions = snapshot.byConversation.get(id)
      if (!before && !executions) continue
      const after = new Map<K, ConversationExecution[]>()
      for (const execution of executions ?? []) {
        const key = options.key(id, execution)
        if (key === undefined) continue
        const rows = after.get(key) ?? []
        rows.push(execution)
        after.set(key, rows)
      }
      let dirty = false
      for (const key of new Set([...(before?.keys() ?? []), ...after.keys()])) {
        if (sameJsonValue(before?.get(key), after.get(key))) continue
        changed.add(key)
        dirty = true
      }
      if (!dirty) continue
      if (after.size) previous.set(id, structuredClone(after))
      else previous.delete(id)
    }
    if (!initial && (changed.size || availabilityChanged)) options.changed(changed, availabilityChanged)
  }
  refresh(options.scope(), true)
  const offCapability = ctx.onCapabilityChanged(CONVERSATION_ACTIVITY_CAPABILITY_ID, () => {
    if (!ctx.host.isClosing) refresh(new Set([...previous.keys(), ...options.scope()]))
  })
  const offDoc = ctx.host.onEvent('plugin.session_doc.updated', ({ doc: { pluginId, name, conversationId } }) => {
    if (pluginId === WORKFLOW_PLUGIN_ID && (name === WORKFLOW_TASK_SCOPE_DOC || name === WORKFLOW_RUNS_DOC) ||
        pluginId === SWARM_PLUGIN_ID && name === BOARD_STATE_DOC_NAME) {
      if (options.interested?.(conversationId) !== false) refresh(new Set([conversationId]))
    }
  })
  const offDeleted = ctx.host.onEvent('conversation.deleted', ({ conversationId }) => { previous.delete(conversationId) })
  return () => { offDoc(); offDeleted(); offCapability() }
}

export function hasExecutions(ctx: HelmxPluginContext, ids: ReadonlySet<number>): boolean {
  return executionsFor(ctx, ids, true).byConversation.size > 0
}

export function activitySnapshot(ctx: HelmxPluginContext, ids: ReadonlySet<number>) {
  const { byConversation, unavailable } = executionsFor(ctx, ids)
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
    id: number; updatedAt: number; members: number[]; fields: T
  }
  const items: Candidate[] = []
  for (const members of trees) {
    const root = ctx.host.getConversation(members[0])
    if (previewLimit !== undefined && isConversationArchived(root)) continue
    const fields = fieldsFor(root.id)
    if (!fields) continue
    const { bucket, targetConversationId, states } = summarize(root, members, scope)
    if (global && isConsultation(root) && !states.some(c => c.pendingAskCount > 0)) continue
    if (global && (bucket === 'idle' || root.ownedBy === 'helmx' && bucket !== 'needs_attention')) continue
    items.push({ id: root.id, updatedAt: root.updatedAt, members, fields, bucket, targetConversationId })
  }
  items.sort((a, b) => CONVERSATION_ACTIVITY_BUCKETS.indexOf(a.bucket) - CONVERSATION_ACTIVITY_BUCKETS.indexOf(b.bucket)
    || b.updatedAt - a.updatedAt || b.id - a.id)
  // Keep room for other activity even when requests fill an entire preview.
  let attention = 0, other = 0
  const rows = previewLimit === undefined ? items : items.filter(({ bucket }) =>
    bucket === 'needs_attention' ? attention++ < previewLimit : other++ < previewLimit)
  const page = rows.slice(offset, offset + limit).map(({ id, members, fields, bucket, targetConversationId }) => {
    const root = ctx.host.getConversation(id)
    const executions = members.flatMap(member => byConversation.get(member) ?? [])
    const conversation = root.quiet ? pickDefinedFields(root, ...quietFields) as ConversationSummary : root
    return { ...fields, conversation, bucket, targetConversationId,
      executions, tracking: service?.tracking(id), report: service?.latest(id, scope) }
  })
  const result = redactJsonValue(page, text => ctx.host.redact(text), { stripUndefined: 'plain' }) as typeof page
  return { items: result, unavailable, total: rows.length }
}

export function registerConversationQueries(ctx: HelmxPluginContext): void {
  ctx.action<Infer<typeof inputSchema>, ConversationActivity>({
    id: 'activity', idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema, outputSchema,
    description: 'Find activity with or without registered work. Global lists unarchived conversations needing attention, running or done and unread, in that order. Pass conversationIds for specific trees including idle ones. Manual follow-ups are separate. Check unavailable sources.',
    handler: input => readActivity(ctx, collectTrees(ctx, input.range ?? explicitRoots(ctx, input.conversationIds!), input.rootId), input, () => ({})),
  })
  registerConversationArtifacts(ctx)
}
