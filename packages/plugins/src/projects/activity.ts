import {
  CONVERSATION_READ_OUTPUT_SCHEMAS, HELMX_SEARCH_CAPABILITY_ID, HelmxError, s,
  type ConversationSearchResponse, type HelmxPluginContext, type Infer, type PluginSearchProvider,
} from '@helmx/protocol'
import { activityItemSchema, activityOptions, activityPageSchema, readActivity } from '../collaboration/activity.js'
import { collectTrees } from '../collaboration/query-scope.js'
import { compactOneLine, rankSearchCandidates } from '../search-utils.js'
import { membershipSchema, projectIdSchema, PROJECTS_PLUGIN_ID, PROJECTS_SCREEN_ID, type ProjectActivity } from './contracts.js'
import { isTemporaryConsultation } from './visibility.js'
import type { ProjectStore } from './store.js'

type ActivityStore = Pick<ProjectStore, 'members' | 'require' | 'membership' | 'resolve' | 'list'>

const activityInput = s.extend(activityOptions, { projectId: projectIdSchema })
const activityOutput = activityPageSchema(s.extend(activityItemSchema, { membership: membershipSchema }))
const searchInput = s.object({
  projectId: projectIdSchema, q: s.string({ pattern: /\S/, maxLength: 1000 }),
  offset: s.optional(s.integer({ minimum: 0, maximum: 10000 })), limit: s.optional(s.integer({ minimum: 1, maximum: 100 })),
})

export function projectRoots(ctx: HelmxPluginContext, store: Pick<ProjectStore, 'require' | 'members'>, projectId: string, includeWaiting = false) {
  store.require(projectId)
  const roots = store.members(projectId)
  const hidden = new Set(ctx.host.listConversations({ tag: 'consult', level: 'top', ownedBy: 'helmx' })
    .filter(isTemporaryConsultation).map(c => c.id))
  if (!hidden.size) return roots
  // A pending question or approval may belong to a child of the temporary conversation.
  if (includeWaiting) {
    const consultations = roots.filter(id => hidden.has(id))
    if (consultations.length) {
      for (const { root, members } of collectTrees(ctx, consultations).trees) {
        if (members.some(c => c.pendingAskCount > 0)) hidden.delete(root.id)
      }
    }
  }
  return roots.filter(id => !hidden.has(id))
}

export function registerProjectQueries(ctx: HelmxPluginContext, store: ActivityStore): void {
  for (const id of ['activity', 'conversations']) {
    ctx.action<Infer<typeof activityInput>, ProjectActivity>({
      id, description: id === 'activity' ? 'Review project work, approvals, active executions, follow-ups and latest reports. Idle does not mean resolved.'
        : 'List project conversations with tracking, progress and the original conversation to open.',
      idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: activityInput, outputSchema: activityOutput,
      handler(input) {
        const { projectId } = input
        return readActivity(ctx, projectRoots(ctx, store, projectId, true), input, conversationId => {
          const membership = store.membership(conversationId)
          if (membership?.projectId === projectId) return { membership }
        }, { pluginId: ctx.pluginId, id: projectId })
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
        target: `screen:${PROJECTS_PLUGIN_ID}/${PROJECTS_SCREEN_ID}?projectId=${encodeURIComponent(p.id)}&tab=home` }),
    }),
  })
}
