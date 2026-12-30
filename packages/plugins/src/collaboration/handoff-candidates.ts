import { createHash, randomUUID } from 'node:crypto'
import { HelmxError, s, type ConversationListPage, type ConversationListQuery, type ConversationSummary, type HelmxPluginContext, type Infer, type PublicPluginDoc } from '@helmx/protocol'
import { canAccess } from '../resource-access.js'
import type { ProjectDirectory } from '../projects/contracts.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { cid, COLLABORATION_SCOPE_CAPABILITY_ID, scopeProvider, scopeSchema } from './contracts.js'
import type { MessageDirectory } from './message-scope.js'

const continuation = s.object({
  pinned: s.boolean(), cursor: s.optional(s.string({ minLength: 1, maxLength: 256 })), revision: s.string({ minLength: 1, maxLength: 128 }),
})
const candidate = s.object({ id: cid, title: s.string(), profileId: s.string(), scope: scopeSchema, projectLabel: s.string() })
const input = s.object({
  currentOwnerId: s.optional(cid),
  candidateId: s.optional(cid),
  q: s.optional(s.string({ maxLength: 256 })),
  after: s.optional(continuation),
  limit: s.optional(s.integer({ minimum: 1, maximum: 50 })),
}, { not: { required: ['candidateId'], anyOf: [{ required: ['q'] }, { required: ['after'] }, { required: ['limit'] }] } })
const output = s.object({ items: s.array(candidate, { maxItems: 50 }), next: s.optional(continuation), restarted: s.optional(s.literal(true)) })
export type HandoffCandidatePage = Infer<typeof output>

export function registerHandoffCandidates(ctx: HelmxPluginContext, resolveOwnerBinding: MessageDirectory['resolveOwnerBinding']) {
  // A replacement provider can start its directory revision counter over.
  let generation = randomUUID()
  ctx.onCapabilityChanged(COLLABORATION_SCOPE_CAPABILITY_ID, () => { generation = randomUUID() })

  async function readDirectory() {
    const epoch = generation
    const provider = scopeProvider(ctx)
    if (!provider) throw new HelmxError('message_scope_unavailable', 'Project directory unavailable', 409)
    const { pluginId, impl } = provider
    const doc = await ctx.host.invokeAction('core:plugins', 'doc', { pluginId, name: impl.directoryDoc }) as PublicPluginDoc
    const directory = doc.value as ProjectDirectory
    return { pluginId, directory, revision: `${epoch}:${directory.revision}` }
  }

  function project(conversation: ConversationSummary, snapshot: Awaited<ReturnType<typeof readDirectory>>,
    groups: ReadonlyMap<string, ProjectDirectory['groups'][number]>, currentOwnerId?: number): Infer<typeof candidate> | undefined {
    const { id, title, profileId } = conversation
    if (id === currentOwnerId) return
    const binding = resolveOwnerBinding(conversation)
    if (!binding) return
    const { scope } = binding
    const group = groups.get(scope.id)
    if (scope.pluginId !== snapshot.pluginId || !group || group.archived) return
    return { id, title, profileId, scope, projectLabel: group.label }
  }

  async function readPage({ currentOwnerId, candidateId, q, after, limit = 30 }: Infer<typeof input>, signal?: AbortSignal): Promise<HandoffCandidatePage | undefined> {
    signal?.throwIfAborted()
    const directory = await readDirectory()
    const groups = new Map(directory.directory.groups.map(group => [group.id, group]))
    const guards: (() => void)[] = []
    const term = q?.trim().toLowerCase()
    const items: HandoffCandidatePage['items'] = []
    if (candidateId !== undefined) {
      const conversation = getConversationOrUndefined(ctx.host, candidateId)
      const read = conversation && ctx.host.guardConversationAccess(candidateId, 'read')
      const row = conversation && project(conversation, directory, groups, currentOwnerId)
      if ((await readDirectory()).revision !== directory.revision) return
      read?.()
      return { items: row ? [row] : [] }
    }

    let { pinned, cursor, revision: expected } = after ?? { pinned: true }
    for (;;) {
      signal?.throwIfAborted()
      const query = { level: 'top', pinned, cursor, withRevision: true, limit: limit - items.length } satisfies ConversationListQuery
      const page = await ctx.host.invokeAction('core:conversations', 'list', query) as ConversationListPage
      if (!page.revision) throw new HelmxError('invalid_response', 'Conversation list revision is missing', 502)
      const revision = createHash('sha256').update(JSON.stringify([page.revision, directory.revision, currentOwnerId, term])).digest('base64url')
      if (expected !== undefined && revision !== expected) return
      expected = revision
      for (const conversation of page.conversations) {
        if (!canAccess(() => ctx.host.guardConversationAccess(conversation.id, 'read'))) continue
        const row = project(conversation, directory, groups, currentOwnerId)
        if (!row) continue
        if (term && ![`#${row.id}`, row.title, row.profileId, row.projectLabel].filter(Boolean).join(' · ').toLowerCase().includes(term)) continue
        guards.push(ctx.host.guardConversationAccess(row.id, 'read'))
        items.push(row)
      }
      const next = page.nextCursor ? { pinned, cursor: page.nextCursor, revision } : pinned ? { pinned: false, revision } : undefined
      // Continue past pages with no matches. Cross into unpinned rows when there is room.
      if (!next || items.length === limit || (items.length && page.nextCursor)) {
        if ((await readDirectory()).revision !== directory.revision) return
        for (const check of guards) check()
        return { items, ...(next && { next }) }
      }
      pinned = next.pinned
      cursor = next.cursor
    }
  }

  ctx.action<Infer<typeof input>, HandoffCandidatePage>({
    id: 'handoff_candidates', readOnly: true, idempotent: true, exposeToPrompt: false,
    description: 'List eligible top-level conversations for a handoff, excluding currentOwnerId. Search with q or verify one candidateId. Pass next as after with the same query. If the list changed, restarted marks a fresh first page.',
    inputSchema: input, outputSchema: output,
    async handler(input, { signal }) {
      const page = await readPage(input, signal)
      if (page) return page
      const fresh = await readPage({ ...input, after: undefined }, signal)
      if (!fresh) throw new HelmxError('handoff_candidates_changed', 'The candidate list changed while it was loading. Retry to refresh it.', 409)
      return input.after ? { ...fresh, restarted: true } : fresh
    },
  })
}
