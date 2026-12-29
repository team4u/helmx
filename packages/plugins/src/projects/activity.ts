import {
  CONVERSATION_READ_OUTPUT_SCHEMAS, HELMX_SEARCH_CAPABILITY_ID, HelmxError, s,
  type ConversationSearchResponse, type HelmxPluginContext, type Infer, type PluginSearchProvider,
} from '@helmx/protocol'
import { activityItemSchema, activityOptions, activityPageSchema, readActivity } from '../collaboration/activity.js'
import { collectTrees } from '../collaboration/query-scope.js'
import { compactOneLine, rankSearchCandidates } from '../search-utils.js'
import { registerProjectAttachCandidates } from './conversation-catalog.js'
import { membershipSchema, projectIdSchema, type ProjectActivity } from './contracts.js'
import { projectConversationsTarget } from './navigation.js'
import { isConsultation } from './visibility.js'
import type { ProjectStore } from './store.js'

type ActivityStore = Pick<ProjectStore, 'members' | 'require' | 'membership' | 'resolve' | 'list'>

const activityInput = s.extend(activityOptions, { projectId: projectIdSchema })
const activityOutput = s.extend(activityPageSchema(s.extend(activityItemSchema, { membership: membershipSchema })), {
  conversationCount: s.optional(s.integer({ minimum: 0 })),
})
const searchInput = s.object({
  projectId: projectIdSchema, q: s.string({ pattern: /\S/, maxLength: 1000 }),
  offset: s.optional(s.integer({ minimum: 0, maximum: 10000 })), limit: s.optional(s.integer({ minimum: 1, maximum: 100 })),
})

type MemberStore = Pick<ProjectStore, 'require' | 'members'>

export function projectRoots(ctx: HelmxPluginContext, store: MemberStore, projectId: string) {
  store.require(projectId)
  return store.members(projectId).filter(id => !isConsultation(ctx.host.getConversation(id)))
}

export function registerProjectQueries(ctx: HelmxPluginContext, store: ActivityStore): void {
  registerProjectAttachCandidates(ctx, store)
  for (const id of ['activity', 'conversations']) {
    ctx.action<Infer<typeof activityInput>, ProjectActivity>({
      id, description: id === 'activity' ? 'Review project trees in order of needs_attention, running, unread_done and idle. Manual follow-up marks are independent of activity.'
        : 'List project trees in activity order, including idle conversations, manual marks, reports and the conversation to open.',
      idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: activityInput, outputSchema: activityOutput,
      handler(input) {
        const { projectId } = input
        store.require(projectId)
        const selection = collectTrees(ctx, store.members(projectId, input.rootId))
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
    async handler({ projectId, q, ...pageOptions }) {
      const { ids } = collectTrees(ctx, projectRoots(ctx, store, projectId))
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
        target: projectConversationsTarget(p.id) }),
    }),
  })
}
