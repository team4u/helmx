import { s, type ConversationListPage, type ConversationListQuery, type HelmxPluginContext, type Infer, type PublicPluginDoc } from '@helmx/protocol'
import type { ProjectDirectory } from '../projects/contracts.js'
import { cid, scopeProvider, scopeSchema } from './contracts.js'
import type { DispatchScope } from './dispatch-scope.js'

const continuation = s.object({ pinned: s.boolean(), cursor: s.optional(s.string({ minLength: 1, maxLength: 256 })) })
const candidate = s.object({ id: cid, title: s.string(), profileId: s.string(), scope: s.nullable(scopeSchema) })
const input = s.object({
  currentOwnerId: s.optional(cid),
  q: s.optional(s.string({ maxLength: 256 })),
  after: s.optional(continuation),
  limit: s.optional(s.integer({ minimum: 1, maximum: 50 })),
})
const output = s.object({ items: s.array(candidate, { maxItems: 50 }), next: s.optional(continuation) })
export type WorkOwnerCandidatePage = Infer<typeof output>

export function registerWorkOwnerCandidates(ctx: HelmxPluginContext, resolveOwnerBinding: DispatchScope['resolveOwnerBinding']) {
  ctx.action<Infer<typeof input>, WorkOwnerCandidatePage>({
    id: 'work_owner_candidates', readOnly: true, idempotent: true, exposeToPrompt: false,
    description: 'List eligible human root conversations for a work handoff, excluding currentOwnerId. Search by conversation ID, title, profile, or project label. Pass next as after with the same query to continue.',
    inputSchema: input, outputSchema: output,
    async handler({ currentOwnerId, q, after, limit = 30 }, { signal }) {
      const term = q?.trim().toLowerCase()
      const provider = term ? scopeProvider(ctx) : undefined
      const labels = new Map<string, string>()
      if (provider) {
        const doc = await ctx.host.invokeAction('core:plugins', 'doc', { pluginId: provider.pluginId, name: provider.impl.directoryDoc }) as PublicPluginDoc
        for (const group of (doc.value as ProjectDirectory).groups) labels.set(group.id, group.label)
      }
      const items: WorkOwnerCandidatePage['items'] = []
      let { pinned, cursor } = after ?? { pinned: true }
      for (;;) {
        signal?.throwIfAborted()
        const query = { ownedBy: 'human', level: 'top', pinned, cursor, limit: limit - items.length } satisfies ConversationListQuery
        const page = await ctx.host.invokeAction('core:conversations', 'list', query) as ConversationListPage
        for (const conversation of page.conversations) {
          const { id, title, profileId } = conversation
          if (id === currentOwnerId) continue
          const binding = resolveOwnerBinding(conversation)
          if (!binding) continue
          const scope = binding.scope ?? null
          if (term) {
            const scopeLabels = scope ? [scope.pluginId === provider?.pluginId ? labels.get(scope.id) : undefined] : ['Independent', '独立会话']
            if (!scopeLabels.some(label => [`#${id}`, title, profileId, label].filter(Boolean).join(' · ').toLowerCase().includes(term))) continue
          }
          items.push({ id, title, profileId, scope })
        }
        const next = page.nextCursor ? { pinned, cursor: page.nextCursor } : pinned ? { pinned: false } : undefined
        // Continue past pages with no matches. Cross into unpinned rows when there is room.
        if (!next) return { items }
        if (items.length === limit || (items.length && page.nextCursor)) return { items, next }
        pinned = next.pinned
        cursor = next.cursor
      }
    },
  })
}
