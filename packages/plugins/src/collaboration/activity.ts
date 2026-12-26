import {
  CONVERSATION_DTO_SCHEMAS, HelmxError, isConversationArchived, redactJsonValue, s, summarizeConversationActivity,
  type DraftScope, type HelmxPluginContext, type Infer, type Schema,
} from '@helmx/protocol'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID, SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID,
  type ConversationActivityCapability, type ConversationExecution,
} from '../contracts.js'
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
const inputSchema = s.extend(activityOptions, { conversationIds })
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
export function readActivity<T extends object>(
  ctx: HelmxPluginContext, roots: number[], input: Infer<typeof activityOptions>,
  fieldsFor: (id: number) => T | undefined, scope?: DraftScope,
) {
  const { offset = 0, limit = 100 } = input
  const { ids, trees } = collectTrees(ctx, input.rootId === undefined ? roots : roots.filter(id => id === input.rootId))
  const { byConversation, unavailable } = executionsFor(ctx, ids)
  const service = collaboration(ctx)
  const items: Array<ConversationActivityItem & T> = []
  for (const { root, members } of trees) {
    if (input.previewLimit !== undefined && isConversationArchived(root)) continue
    const fields = fieldsFor(root.id)
    if (!fields) continue
    const tracking = service?.tracking(root.id)
    const report = service?.latest(root.id, scope)
    const executions = members.flatMap((c) => byConversation.get(c.id) ?? [])
    const tree = summarizeConversationActivity(root, members, (id) => byConversation.get(id)?.some((e) => e.status === 'running') === true)
    const unresolvedBlock = report?.kind === 'blocked' && tracking === 'open' && !tree.hasMachineActive
    const bucket = tree.hasWaiting || tree.hasError || unresolvedBlock ? 'attention' : tree.hasMachineActive ? 'running'
      : tracking === 'resolved' ? 'resolved' : tracking === 'open' ? 'tracking' : 'recent'
    const targetConversationId = !tree.hasWaiting && tree.hasError ? members.find((c) => c.status === 'error')!.id : tree.targetConversationId
    items.push({
      ...fields, conversation: root, bucket, targetConversationId, executions,
      ...(tracking && { tracking }), ...(report && { report }),
    })
  }
  const latest = (a: ConversationActivityItem, b: ConversationActivityItem) => b.conversation.updatedAt - a.conversation.updatedAt || b.conversation.id - a.conversation.id
  // Priority paging can otherwise bury the newest conversation under a full page of approvals.
  const rows = input.previewLimit === undefined ? items.sort((a, b) => rank[a.bucket] - rank[b.bucket] || latest(a, b))
    : items.filter(i => i.bucket === 'attention').sort(latest).slice(0, input.previewLimit)
      .concat(items.filter(i => i.bucket !== 'attention' && i.bucket !== 'resolved').sort(latest).slice(0, input.previewLimit))
  // In-memory summaries contain unset optional fields. The action boundary requires JSON DTOs.
  const page = redactJsonValue(rows.slice(offset, offset + limit), text => ctx.host.redact(text), { stripUndefined: 'plain' }) as typeof items
  return { items: page, unavailable, total: rows.length }
}

export function registerConversationQueries(ctx: HelmxPluginContext): void {
  ctx.action<Infer<typeof inputSchema>, ConversationActivity>({
    id: 'activity', idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema, outputSchema,
    description: 'Review activity, approvals, active executions, follow-ups and latest reports for the specified conversations.',
    handler: input => readActivity(ctx, explicitRoots(ctx, input.conversationIds), input, () => ({})),
  })
  registerConversationArtifacts(ctx)
}
