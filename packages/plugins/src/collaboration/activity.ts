import {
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
      const reason = `${pluginId}: ${ctx.host.redact(error instanceof Error ? error.message : String(error)).slice(0, 240)}`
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
  ctx: HelmxPluginContext, roots: number[] | 'global', input: Infer<typeof activityOptions>,
  fieldsFor: (id: number) => T | undefined, scope?: DraftScope,
) {
  const { offset = 0, limit = 100 } = input
  const { ids, trees } = collectTrees(ctx, roots === 'global'
    ? root => !isConversationArchived(root) && (input.rootId === undefined || root.id === input.rootId)
    : input.rootId === undefined ? roots : roots.filter(id => id === input.rootId))
  const { byConversation, unavailable } = executionsFor(ctx, ids)
  const running = new Set<number>()
  for (const [id, executions] of byConversation) if (executions.some(e => e.status === 'running')) running.add(id)
  const service = collaboration(ctx)
  const items: Array<ConversationActivityItem & T> = []
  for (const { root, members } of trees) {
    if (input.previewLimit !== undefined && isConversationArchived(root)) continue
    if (roots === 'global' && isConsultation(root) && !members.some(c => c.pendingAskCount > 0)) continue
    const fields = fieldsFor(root.id)
    if (!fields) continue
    const tracking = service?.tracking(root.id)
    const report = service?.latest(root.id, scope)
    const executions = members.flatMap((c) => byConversation.get(c.id) ?? [])
    for (const c of members) if (c.contextUsage?.compacting) running.add(c.id)
    const visible = members.filter(c => !c.quiet || c.pendingAskCount || c.status !== 'working' || running.has(c.id))
    const tree = summarizeConversationActivity(root, visible, id => running.has(id))
    const unresolvedBlock = report?.kind === 'blocked' && tracking === 'open' && !tree.hasMachineActive
    if (roots === 'global' && root.ownedBy === 'helmx' && !tree.hasWaiting && !tree.hasError && !unresolvedBlock) continue
    const unread = roots === 'global' && root.unread && (root.status === 'done' || (root.quiet && root.status === 'working'))
    const bucket = tree.hasWaiting || tree.hasError || unresolvedBlock ? 'attention' : tree.hasMachineActive ? 'running' : unread ? 'recent'
      : tracking === 'resolved' ? 'resolved' : tracking === 'open' ? 'tracking' : 'recent'
    if (roots === 'global' && !unread && (bucket === 'recent' || bucket === 'resolved')) continue
    const targetConversationId = !tree.hasWaiting && tree.hasError ? members.find((c) => c.status === 'error')!.id : tree.targetConversationId
    items.push({
      ...fields, conversation: root.quiet ? { ...root, doing: undefined } : root, bucket, targetConversationId, executions,
      ...(tracking && { tracking }), ...(report && { report }),
    })
  }
  const latest = (a: ConversationActivityItem, b: ConversationActivityItem) => b.conversation.updatedAt - a.conversation.updatedAt || b.conversation.id - a.conversation.id
  // Priority paging can otherwise bury the newest conversation under a full page of approvals.
  const priority = roots === 'global' ? globalRank : rank
  const rows = input.previewLimit === undefined ? items.sort((a, b) => priority[a.bucket] - priority[b.bucket] || latest(a, b))
    : items.filter(i => i.bucket === 'attention').sort(latest).slice(0, input.previewLimit)
      .concat(items.filter(i => i.bucket !== 'attention' && i.bucket !== 'resolved').sort(latest).slice(0, input.previewLimit))
  // In-memory summaries contain unset optional fields. The action boundary requires JSON DTOs.
  const page = redactJsonValue(rows.slice(offset, offset + limit), text => ctx.host.redact(text), { stripUndefined: 'plain' }) as typeof items
  return { items: page, unavailable, total: rows.length }
}

export function registerConversationQueries(ctx: HelmxPluginContext): void {
  ctx.action<Infer<typeof inputSchema>, ConversationActivity>({
    id: 'activity', idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema, outputSchema,
    description: 'Find activity even without registered work. Pass range global for unarchived conversations needing attention, running, followed or done and unread. Or pass conversationIds to inspect specific trees including idle ones. Check unavailable sources.',
    handler: input => readActivity(ctx, input.range ?? explicitRoots(ctx, input.conversationIds!), input, () => ({})),
  })
  registerConversationArtifacts(ctx)
}
