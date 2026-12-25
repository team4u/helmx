import {
  CONVERSATION_DTO_SCHEMAS, HELMX_SEARCH_CAPABILITY_ID, HelmxError, s, summarizeConversationActivity,
  type ConversationSummary, type HelmxPluginContext, type Infer, type PluginSearchProvider, type Schema,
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
const activityInput = s.object(page)
const searchInput = s.object({ ...page, q: s.string({ pattern: /\S/, maxLength: 1000 }), limit: s.optional(s.integer({ minimum: 1, maximum: 100 })) })
const searchOutput = s.object({
  hasMore: s.boolean(), hits: s.array(s.object({
    conversationId: projectConversationIdSchema, entryId: s.optional(projectConversationIdSchema), snippet: s.string(), title: s.optional(s.string()),
    profileId: s.optional(s.string()), ownedBy: s.optional(s.enum(['human', 'helmx'])), updatedAt: s.optional(s.number()),
    highlights: s.optional(s.array(s.object({ start: s.integer(), end: s.integer() }))),
  })),
})
const activityOutput = s.object({
  total: s.integer(), unavailable: s.array(s.string()), items: s.array(s.object({
    conversation: CONVERSATION_DTO_SCHEMAS.summary as unknown as Schema<ConversationSummary>, membership: membershipSchema,
    bucket: s.enum(['attention', 'running', 'tracking', 'recent', 'resolved']), targetConversationId: projectConversationIdSchema,
    report: s.optional(s.object({ kind: s.enum(['result', 'blocked']), summary: s.string(), createdAt: s.number(), entryId: s.optional(projectConversationIdSchema) })),
    executions: s.array(s.object({ kind: s.enum(['workflow', 'subagent', 'swarm']), id: s.string(), title: s.string(), status: s.string(), target: s.optional(s.string()) })),
  })),
})

/** Only execution ancestry participates. Ordinary forks are independent roots. */
function collectTrees(ctx: HelmxPluginContext, roots: number[]) {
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

function executionsFor(ctx: HelmxPluginContext, ids: Set<number>, strict = false) {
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

export function isProjectTreeBusy(ctx: HelmxPluginContext, conversationId: number): boolean {
  const { ids, trees } = collectTrees(ctx, [conversationId])
  const { byConversation } = executionsFor(ctx, ids, true)
  return byConversation.size > 0 || trees.some(({ members }) => members.some((c) => c.status === 'working' || c.status === 'blocked' || c.pendingAskCount > 0 || c.contextUsage?.compacting))
}

const rank = { attention: 0, running: 1, tracking: 2, recent: 3, resolved: 4 }
export function readProjectActivity(ctx: HelmxPluginContext, store: ActivityStore, coordination: Pick<ProjectCoordination, 'latest'>, input: Infer<typeof activityInput>): ProjectActivity {
  const { projectId, offset = 0, limit = 100 } = input
  store.require(projectId)
  const { ids, trees } = collectTrees(ctx, store.members(projectId))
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
  items.sort((a, b) => rank[a.bucket] - rank[b.bucket] || b.conversation.updatedAt - a.conversation.updatedAt || b.conversation.id - a.conversation.id)
  return { items: items.slice(offset, offset + limit), unavailable, total: items.length }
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
  ctx.action<Infer<typeof searchInput>, Infer<typeof searchOutput>>({
    id: 'search', description: 'Search project conversations and their execution descendants for original messages. Use entry IDs to verify decisions.',
    idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: searchInput, outputSchema: searchOutput,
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
