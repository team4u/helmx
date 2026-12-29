import {
  errorMessageOf,
  CONVERSATION_DTO_SCHEMAS, HelmxError, isConversationArchived, redactJsonValue, s, summarizeConversationActivity,
  type DraftScope, type HelmxPluginContext, type Infer, type Schema,
} from '@helmx/protocol'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID, SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID,
  type ConversationActivityCapability, type ConversationExecution,
} from '../contracts.js'
import { isConsultation } from '../projects/visibility.js'
import { registerConversationArtifacts } from './artifacts.js'
import { cid, collaboration, trackingSchema } from './contracts.js'
import { collectTrees, conversationIds, explicitRoots } from './query-scope.js'

export const activityOptions = s.object({
  offset: s.optional(s.integer({ minimum: 0, maximum: 10000 })),
  limit: s.optional(s.integer({ minimum: 1, maximum: 500 })),
  rootId: s.optional(cid),
  previewLimit: s.optional(s.integer({ minimum: 1, maximum: 50, description: 'Select this many newest unarchived attention and other unresolved conversations each, before pagination.' })),
})
export const activityItemSchema = s.object({
  conversation: CONVERSATION_DTO_SCHEMAS.summary,
  bucket: s.enum(['attention', 'running', 'tracking', 'recent', 'resolved']), targetConversationId: cid,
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

export function hasExecutions(ctx: HelmxPluginContext, ids: ReadonlySet<number>): boolean {
  return executionsFor(ctx, ids, true).byConversation.size > 0
}

const rank = { attention: 0, running: 1, tracking: 2, recent: 3, resolved: 4 }
// In the global feed, recent contains only unread results. Match the conversation lights.
const globalRank = { attention: 0, recent: 1, running: 2, tracking: 3, resolved: 4 }
export function readActivity<T extends object>(
  ctx: HelmxPluginContext, { ids, trees, global }: ReturnType<typeof collectTrees>, input: Infer<typeof activityOptions>,
  fieldsFor: (id: number) => T | undefined, scope?: DraftScope,
) {
  const { offset = 0, limit = 100 } = input
  const { byConversation, unavailable } = executionsFor(ctx, ids)
  const running = new Set<number>()
  for (const [id, executions] of byConversation) if (executions.some(e => e.status === 'running')) running.add(id)
  const service = collaboration(ctx)
  type Candidate = Pick<ConversationActivityItem, 'bucket' | 'targetConversationId' | 'tracking'> & {
    id: number; updatedAt: number; members: number[]; fields: T
  }
  const items: Candidate[] = []
  for (const members of trees) {
    const root = ctx.host.getConversation(members[0])
    if (input.previewLimit !== undefined && isConversationArchived(root)) continue
    const fields = fieldsFor(root.id)
    if (!fields) continue
    const tracking = service?.tracking(root.id)
    const visible = []
    for (const id of members) {
      const c = id === root.id ? root : ctx.host.getConversation(id)
      if (c.contextUsage?.compacting) running.add(id)
      if (c.quiet && !c.pendingAskCount && c.status === 'working' && !running.has(id)) continue
      visible.push({ id, status: c.status, pendingAskCount: c.pendingAskCount, updatedAt: c.updatedAt })
    }
    if (global && isConsultation(root) && !visible.some(c => c.pendingAskCount > 0)) continue
    const tree = summarizeConversationActivity(root, visible, id => running.has(id))
    const userAction = tracking !== 'resolved' && !tree.hasMachineActive && service?.requiresUser(root.id, scope)
    if (global && root.ownedBy === 'helmx' && !tree.hasWaiting && !tree.hasError && !userAction) continue
    const unread = global && root.unread && (root.status === 'done' || (root.quiet && root.status === 'working'))
    const bucket = tree.hasWaiting || tree.hasError || userAction ? 'attention' : tree.hasMachineActive ? 'running' : unread ? 'recent'
      : tracking === 'resolved' ? 'resolved' : tracking === 'open' ? 'tracking' : 'recent'
    if (global && !unread && (bucket === 'recent' || bucket === 'resolved')) continue
    const targetConversationId = !tree.hasWaiting && tree.hasError ? visible.find(c => c.status === 'error')!.id : tree.targetConversationId
    items.push({ id: root.id, updatedAt: root.updatedAt, members, fields, bucket, targetConversationId, tracking })
  }
  const latest = (a: Candidate, b: Candidate) => b.updatedAt - a.updatedAt || b.id - a.id
  // Priority paging can otherwise bury the newest conversation under a full page of approvals.
  const priority = global ? globalRank : rank
  const rows = input.previewLimit === undefined ? items.sort((a, b) => priority[a.bucket] - priority[b.bucket] || latest(a, b))
    : items.filter(i => i.bucket === 'attention').sort(latest).slice(0, input.previewLimit)
      .concat(items.filter(i => i.bucket !== 'attention' && i.bucket !== 'resolved').sort(latest).slice(0, input.previewLimit))
  const page = rows.slice(offset, offset + limit).map(({ id, members, fields, bucket, targetConversationId, tracking }) => {
    const root = ctx.host.getConversation(id)
    const executions = members.flatMap(member => byConversation.get(member) ?? [])
    return { ...fields, conversation: root.quiet ? { ...root, doing: undefined } : root, bucket, targetConversationId,
      executions, tracking, report: service?.latest(id, scope) }
  })
  const result = redactJsonValue(page, text => ctx.host.redact(text), { stripUndefined: 'plain' }) as typeof page
  return { items: result, unavailable, total: rows.length }
}

export function registerConversationQueries(ctx: HelmxPluginContext): void {
  ctx.action<Infer<typeof inputSchema>, ConversationActivity>({
    id: 'activity', idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema, outputSchema,
    description: 'Find activity even without registered work. Pass range global for unarchived conversations needing attention, running, followed or done and unread. Or pass conversationIds to inspect specific trees including idle ones. Check unavailable sources.',
    handler: input => readActivity(ctx, collectTrees(ctx, input.range ?? explicitRoots(ctx, input.conversationIds!), input.rootId), input, () => ({})),
  })
  registerConversationArtifacts(ctx)
}
