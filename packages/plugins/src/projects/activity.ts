import {
  CONVERSATION_DTO_SCHEMAS, CONVERSATION_READ_OUTPUT_SCHEMAS, HELMX_SEARCH_CAPABILITY_ID, HelmxError, redactJsonValue, s, summarizeConversationActivity,
  type ConversationSearchResponse, type ConversationSummary, type HelmxPluginContext, type Infer, type PluginSearchProvider, type Schema,
} from '@helmx/protocol'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID, SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID,
  type ConversationActivityCapability, type ConversationExecution,
} from '../contracts.js'
import { compactOneLine, rankSearchCandidates } from '../search-utils.js'
import { membershipSchema, projectConversationIdSchema, projectIdSchema, PROJECTS_PLUGIN_ID, PROJECTS_SCREEN_ID, type ProjectActivity, type ProjectActivityItem } from './contracts.js'
import type { ProjectCoordination, ProjectStore } from './ports.js'

type ActivityStore = Pick<ProjectStore, 'members' | 'require' | 'membership' | 'resolve' | 'list'>

const page = {
  projectId: projectIdSchema, offset: s.optional(s.integer({ minimum: 0, maximum: 10000 })),
  limit: s.optional(s.integer({ minimum: 1, maximum: 500 })),
}
const activityInput = s.object({
  ...page, rootId: s.optional(projectConversationIdSchema),
  previewLimit: s.optional(s.integer({ minimum: 1, maximum: 50, description: 'Select this many newest attention and other unresolved conversations each, before pagination.' })),
})
const searchInput = s.object({ ...page, q: s.string({ pattern: /\S/, maxLength: 1000 }), limit: s.optional(s.integer({ minimum: 1, maximum: 100 })) })
const activityOutput = s.object({
  total: s.integer(), unavailable: s.array(s.string()), items: s.array(s.object({
    conversation: CONVERSATION_DTO_SCHEMAS.summary as unknown as Schema<ConversationSummary>, membership: membershipSchema,
    bucket: s.enum(['attention', 'running', 'tracking', 'recent', 'resolved']), targetConversationId: projectConversationIdSchema,
    report: s.optional(s.object({ kind: s.enum(['result', 'blocked']), summary: s.string(), createdAt: s.number(), entryId: s.optional(projectConversationIdSchema) })),
    executions: s.array(s.object({ kind: s.enum(['workflow', 'subagent', 'swarm']), id: s.string(), title: s.string(), status: s.string(), target: s.optional(s.string()) })),
  })),
})

/** Only execution ancestry participates. Ordinary forks are independent roots. */
export function collectTrees(ctx: HelmxPluginContext, roots: number[]) {
  const conversations = ctx.host.listConversations()
  const byId = new Map(conversations.map((c) => [c.id, c]))
  const children = new Map<number, ConversationSummary[]>()
  for (const conv of conversations) {
    if (conv.parentConversationId === undefined) continue
    const siblings = children.get(conv.parentConversationId) ?? []
    siblings.push(conv)
    children.set(conv.parentConversationId, siblings)
  }
  const ids = new Set<number>()
  const trees: Array<{ root: ConversationSummary; members: ConversationSummary[] }> = []
  for (const id of roots) {
    const root = byId.get(id)
    if (!root) continue
    const members = [root]
    ids.add(id)
    for (const member of members) {
      for (const child of children.get(member.id) ?? []) {
        if (ids.has(child.id)) continue
        ids.add(child.id)
        members.push(child)
      }
    }
    trees.push({ root, members })
  }
  return { ids, trees }
}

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

export function hasProjectExecutions(ctx: HelmxPluginContext, ids: ReadonlySet<number>): boolean {
  return executionsFor(ctx, ids, true).byConversation.size > 0
}

const rank = { attention: 0, running: 1, tracking: 2, recent: 3, resolved: 4 }
export function readProjectActivity(ctx: HelmxPluginContext, store: ActivityStore, coordination: Pick<ProjectCoordination, 'latest'>, input: Infer<typeof activityInput>): ProjectActivity {
  const { projectId, offset = 0, limit = 100 } = input
  store.require(projectId)
  const roots = store.members(projectId)
  const { ids, trees } = collectTrees(ctx, input.rootId === undefined ? roots : roots.filter(id => id === input.rootId))
  const { byConversation, unavailable } = executionsFor(ctx, ids)
  const items: ProjectActivityItem[] = []
  for (const { root, members } of trees) {
    const membership = store.membership(root.id)
    if (membership?.projectId !== projectId) continue
    const report = coordination.latest(projectId, root.id)
    const executions = members.flatMap((c) => byConversation.get(c.id) ?? [])
    const tree = summarizeConversationActivity(root, members, (id) => byConversation.get(id)?.some((e) => e.status === 'running') === true)
    const unresolvedBlock = report?.kind === 'blocked' && membership.tracking === 'open' && !tree.hasMachineActive
    const bucket = tree.hasWaiting || tree.hasError || unresolvedBlock ? 'attention' : tree.hasMachineActive ? 'running'
      : membership.tracking === 'resolved' ? 'resolved' : membership.tracking === 'open' ? 'tracking' : 'recent'
    const targetConversationId = !tree.hasWaiting && tree.hasError ? members.find((c) => c.status === 'error')!.id : tree.targetConversationId
    items.push({ conversation: root, membership, bucket, targetConversationId, executions, ...(report && { report }) })
  }
  const latest = (a: ProjectActivityItem, b: ProjectActivityItem) => b.conversation.updatedAt - a.conversation.updatedAt || b.conversation.id - a.conversation.id
  // Priority paging can otherwise bury the newest conversation under a full page of approvals.
  const rows = input.previewLimit === undefined ? items.sort((a, b) => rank[a.bucket] - rank[b.bucket] || latest(a, b))
    : items.filter(i => i.bucket === 'attention').sort(latest).slice(0, input.previewLimit)
      .concat(items.filter(i => i.bucket !== 'attention' && i.bucket !== 'resolved').sort(latest).slice(0, input.previewLimit))
  // In-memory summaries contain unset optional fields. The action boundary requires JSON DTOs.
  const page = redactJsonValue(rows.slice(offset, offset + limit), text => ctx.host.redact(text), { stripUndefined: 'plain' }) as ProjectActivityItem[]
  return { items: page, unavailable, total: rows.length }
}

export function registerProjectQueries(ctx: HelmxPluginContext, store: ActivityStore, coordination: Pick<ProjectCoordination, 'latest'>): void {
  for (const id of ['activity', 'conversations']) {
    ctx.action<Infer<typeof activityInput>, ProjectActivity>({
      id, description: id === 'activity' ? 'Review project work, approvals, active executions, follow-ups and latest reports. Idle does not mean resolved.'
        : 'List project conversations with tracking, progress and the original conversation to open.',
      idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: activityInput, outputSchema: activityOutput,
      handler: (input) => readProjectActivity(ctx, store, coordination, input),
    })
  }
  ctx.action<Infer<typeof searchInput>, ConversationSearchResponse>({
    id: 'search', description: 'Search project conversations and their execution descendants for original messages. Use entry IDs to verify decisions.',
    idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: searchInput, outputSchema: CONVERSATION_READ_OUTPUT_SCHEMAS.search as unknown as Schema<ConversationSearchResponse>,
    async handler({ projectId, q, ...pageOptions }) {
      store.require(projectId)
      const { ids } = collectTrees(ctx, store.members(projectId))
      if (!ids.size) return { hits: [], hasMore: false }
      const opts = { ...pageOptions, conversationIds: [...ids] }
      const result = await ctx.host.searchConversations(q, opts)
      if (result.hits.some((hit) => !ids.has(hit.conversationId) || store.resolve(hit.conversationId)?.id !== projectId)) {
        throw new HelmxError('project_membership_changed', '项目成员已变更，请重新搜索', 409)
      }
      return result
    },
  })
  ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
    meta: { label: { en: 'Projects', 'zh-CN': '项目' }, icon: 'folder' },
    search: ({ query, limit }, signal) => rankSearchCandidates({
      query, limit, signal, items: store.list().filter((p) => !p.archivedAt), tieBreaker: (p) => p.id,
      fields: (p) => ({ primary: [p.name], secondary: [p.description, ...p.resources.map((r) => r.name)] }),
      toResult: (p, score) => ({ id: p.id, title: p.name, subtitle: compactOneLine(p.description), icon: 'folder', score,
        target: `screen:${PROJECTS_PLUGIN_ID}/${PROJECTS_SCREEN_ID}?projectId=${encodeURIComponent(p.id)}` }),
    }),
  })
}
