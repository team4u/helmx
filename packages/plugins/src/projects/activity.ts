import {
  CONVERSATION_ACTIVITY_BUCKETS, CONVERSATION_READ_OUTPUT_SCHEMAS, HELMX_SEARCH_CAPABILITY_ID, HelmxError, s,
  type ConversationSearchResponse, type HelmxPluginContext, type Infer, type PluginSearchProvider,
} from '@helmx/protocol'
import { activityItemSchema, activityOptions, activityPageSchema, readActivity } from '../collaboration/activity.js'
import { collectTrees } from '../collaboration/query-scope.js'
import { compactOneLine, rankSearchCandidates } from '../search-utils.js'
import { membershipSchema, projectIdSchema, type ProjectActivity } from './contracts.js'
import { projectConversationsTarget } from './navigation.js'
import { isConsultation } from './visibility.js'
import type { ProjectStore } from './store.js'
import { canRead, canReadMember, projectReadBinding, projectRef, visibleProjectResources } from './store-fields.js'

type ActivityStore = Pick<ProjectStore, 'members' | 'require' | 'membership' | 'resolve' | 'list'>

const activityInput = s.extend(activityOptions, { projectId: projectIdSchema })
const activityOutput = s.extend(activityPageSchema(s.extend(activityItemSchema, { membership: membershipSchema })), {
  conversationCount: s.optional(s.integer({ minimum: 0 })),
})
const searchInput = s.object({
  projectId: projectIdSchema, q: s.string({ pattern: /\S/, maxLength: 1000 }),
  offset: s.optional(s.integer({ minimum: 0, maximum: 10000 })), limit: s.optional(s.integer({ minimum: 1, maximum: 100 })),
})

type MemberStore = Pick<ProjectStore, 'require' | 'members' | 'membership'>

export function visibleTrees(ctx: HelmxPluginContext, roots: number[], projectOf: (id: number) => string | undefined, caller?: number) {
  const selection = collectTrees(ctx, roots)
  selection.ids.clear()
  selection.trees = selection.trees.flatMap(([root, ...children]) => {
    const projectId = projectOf(root)
    if (!projectId || !canReadMember(ctx, projectId, root, caller)) return []
    const members: [number, ...number[]] = [root, ...children.filter(id => canReadMember(ctx, projectId, id, caller))]
    for (const id of members) selection.ids.add(id)
    return [members]
  })
  return selection
}

/** An in-flight page can include counts from roots that no longer appear on the page. */
export function guardProjectRoots(ctx: HelmxPluginContext, store: MemberStore, projectId: string, conversationId?: number) {
  let initial: Map<number, number> | undefined
  return () => {
    ctx.host.assertResourceAccess([projectRef(projectId)], 'read', conversationId)
    store.require(projectId)
    const roots = store.members(projectId).filter(id => canReadMember(ctx, projectId, id, conversationId) && !isConsultation(ctx.host.getConversation(id)))
    const current = new Map<number, number>()
    for (const id of roots) {
      const membership = store.membership(id)
      if (membership?.projectId !== projectId || (initial && initial.get(id) !== membership.generation)) {
        throw new HelmxError('project_membership_changed', '项目成员已变更，请重新查询', 409)
      }
      current.set(id, membership.generation)
    }
    if (initial && initial.size !== current.size) throw new HelmxError('project_membership_changed', '项目成员已变更，请重新查询', 409)
    initial ??= current
    return roots
  }
}

export function registerProjectQueries(ctx: HelmxPluginContext, store: ActivityStore): void {
  for (const id of ['activity', 'conversations']) {
    ctx.action<Infer<typeof activityInput>, ProjectActivity>({
      id, description: id === 'activity' ? `Review project trees in order of ${CONVERSATION_ACTIVITY_BUCKETS.join(', ')}. Archived roots come last.`
        : 'List project trees in activity order, with archived roots last. Includes reports and the conversation to open.',
      idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: activityInput, outputSchema: activityOutput,
      resource: projectReadBinding,
      handler(input, caller) {
        const { projectId } = input
        ctx.host.assertResourceAccess([projectRef(projectId)], 'read', caller.conversationId)
        store.require(projectId)
        const selection = visibleTrees(ctx, store.members(projectId, input.rootId), () => projectId, caller.conversationId)
        let conversationCount = 0
        selection.trees = selection.trees.filter(members => {
          const root = ctx.host.getConversation(members[0])
          if (!isConsultation(root)) { conversationCount++; return true }
          // A consultation is visible only when it or an execution descendant needs a decision.
          if (members.some(id => (id === root.id ? root : ctx.host.getConversation(id)).pendingAskCount > 0)) return true
          for (const id of members) selection.ids.delete(id)
          return false
        })
        const result = readActivity(ctx, selection, input, conversationId => {
          const membership = store.membership(conversationId)
          if (membership?.projectId === projectId) return { membership }
        }, { pluginId: ctx.pluginId, id: projectId })
        return { ...result, ...(input.rootId === undefined && input.previewLimit !== undefined && { conversationCount }) }
      },
    })
  }
  ctx.action<Infer<typeof searchInput>, ConversationSearchResponse>({
    id: 'search', description: 'Search project conversations and their execution descendants for original messages. Use entry IDs to verify decisions.',
    idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: searchInput, outputSchema: CONVERSATION_READ_OUTPUT_SCHEMAS.search,
    resource: projectReadBinding,
    async handler({ projectId, q, ...pageOptions }, { conversationId, signal }) {
      signal?.throwIfAborted()
      const roots = guardProjectRoots(ctx, store, projectId, conversationId)
      const { ids } = collectTrees(ctx, roots())
      const visible = (id: number) => canReadMember(ctx, projectId, id, conversationId)
      for (const id of ids) if (!visible(id)) ids.delete(id)
      if (!ids.size) return { hits: [], hasMore: false }
      const opts = { ...pageOptions, conversationIds: [...ids] }
      const result = await ctx.host.searchConversations(q, opts)
      signal?.throwIfAborted()
      // A revoked member can affect hasMore even when its hit isn't on this page.
      for (const id of ids) {
        if (!visible(id)) throw new HelmxError('resource_forbidden', '搜索范围已变更，请重新搜索', 403)
      }
      roots()
      if (result.hits.some((hit) => !ids.has(hit.conversationId) || store.resolve(hit.conversationId)?.id !== projectId)) {
        throw new HelmxError('project_membership_changed', '项目成员已变更，请重新搜索', 409)
      }
      return result
    },
  })
  ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
    meta: { label: { en: 'Projects', 'zh-CN': '项目' }, icon: 'folder' },
    search({ query, limit, conversationId }, signal) {
      if (signal.aborted) return []
      const projects = store.list().filter(p => p.archivedAt === undefined && canRead(ctx, [projectRef(p.id)], conversationId))
      return rankSearchCandidates({
        query, limit, signal, items: projects, tieBreaker: p => p.id,
        fields: p => ({ primary: [p.name], secondary: [p.description, ...visibleProjectResources(ctx, p, conversationId).map(r => r.name)] }),
        toResult: (p, score) => ({ id: p.id, title: p.name, subtitle: compactOneLine(p.description), icon: 'folder', score,
          target: projectConversationsTarget(p.id) }),
      })
    },
  })
}
