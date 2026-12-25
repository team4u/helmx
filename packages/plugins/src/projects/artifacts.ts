import {
  HelmxError, SCHEMA_PRIMITIVES, s, type ConversationEntry, type HelmxPluginContext, type Infer, type PublicArtifactMetadata,
} from '@helmx/protocol'
import { collectTrees } from './activity.js'
import { projectConversationIdSchema, projectIdSchema } from './contracts.js'
import type { ProjectStore } from './ports.js'

const inputSchema = s.object({
  projectId: projectIdSchema,
  offset: s.optional(SCHEMA_PRIMITIVES.safeNonNegativeInt),
  limit: s.optional(s.integer({ minimum: 1, maximum: 50, description: 'Page size, default 30.' })),
  q: s.optional(s.string({ maxLength: 1000, description: 'Substring of file name, MIME type, artifact ID or conversation title.' })),
})
const outputSchema = s.object({
  total: s.integer({ minimum: 0 }), items: s.array(s.object({
    artifact: s.object({
      id: SCHEMA_PRIMITIVES.idString, conversationId: projectConversationIdSchema, kind: s.enum(['registered', 'upload']),
      name: s.string(), mimeType: s.string(), size: s.integer({ minimum: 0 }), createdAt: s.integer({ minimum: 0 }),
    }),
    conversationTitle: s.string(), source: s.enum(['generated', 'user', 'registered', 'upload']),
    entryId: s.optional(projectConversationIdSchema),
  })),
})
export type ProjectArtifactPage = Infer<typeof outputSchema>
type Item = ProjectArtifactPage['items'][number]
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const creationTools = new Set(['write', 'edit', 'register_artifact'])

function textContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(b => isRecord(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : '').join('')
}

function links(text: string): string[] {
  return Array.from(text.matchAll(/\bartifact:(?:\/\/)?([\w][\w.:-]{0,127})(?![\w.:-])/g), m => m[1]!)
}

// Tool-created files and human attachments share the storage kind `upload`. A link alone proves
// a message refers to the artifact, but says nothing about who produced it.
function correlate(entries: ConversationEntry[], items: Item[], complete: boolean) {
  const byId = new Map(items.map(item => [item.artifact.id, item]))
  for (const { id, kind, data, model } of entries) {
    if (!Number.isSafeInteger(id) || id <= 0) continue
    const mention = (key: string) => {
      const item = byId.get(key)
      if (item) item.entryId ??= id
    }
    if (kind === 'helmx.input' && isRecord(data)) {
      if (Array.isArray(data.attachments)) for (const a of data.attachments) {
        if (!isRecord(a) || typeof a.id !== 'string') continue
        const item = byId.get(a.id)
        if (!item) continue
        // An attachment may reuse a generated artifact whose creation predates this page.
        if (complete && data.origin === 'human' && item.source === 'upload') {
          item.source = 'user'
          item.entryId = id
        } else mention(a.id)
      }
      if (Array.isArray(data.references)) for (const r of data.references) {
        if (isRecord(r) && typeof r.id === 'string') links(r.id).forEach(mention)
      }
      if (typeof data.text === 'string') links(data.text).forEach(mention)
    }
    for (const message of model ?? []) {
      if (!isRecord(message)) continue
      if (message.role === 'assistant') {
        links(textContent(message.content)).forEach(mention)
        continue
      }
      if ((message.role !== 'toolResult' && message.role !== 'tool') || message.isError === true
        || typeof message.toolName !== 'string' || !creationTools.has(message.toolName)) continue
      const details = isRecord(message.details) ? message.details : undefined
      const key = typeof details?.artifactId === 'string' ? details.artifactId
        : /(?:^|\n)\[Artifact\] id=(\S+) name=/.exec(textContent(message.content))?.[1]
      const item = key && byId.get(key)
      if (item) { item.source = 'generated'; item.entryId = id }
    }
  }
}

async function locateSources(ctx: HelmxPluginContext, items: Item[]) {
  const groups = new Map<number, Item[]>()
  for (const item of items) {
    const id = item.artifact.conversationId
    const group = groups.get(id) ?? []
    group.push(item)
    groups.set(id, group)
  }
  for (const [conversationId, group] of groups) {
    // One bounded page per source, only for the requested results. Never walk history cursors.
    const detail = await ctx.host.getConversationDetail(conversationId, { limit: 60, view: 'full' })
    if (detail.id !== conversationId) throw new HelmxError('conversation_mismatch', '来源会话不匹配', 409)
    correlate(detail.entries, group, !detail.nextCursor)
    if (!detail.nextCursor) continue
    for (const item of group) {
      if (item.entryId) continue
      const { id } = item.artifact
      const { hits } = await ctx.host.searchConversations(`artifact:${id}`, { conversationId, limit: 3 })
      const hit = hits.find(h => h.conversationId === conversationId && h.entryId && links(h.snippet).includes(id))
      if (hit?.entryId) item.entryId = hit.entryId
    }
  }
}

export function registerProjectArtifacts(ctx: HelmxPluginContext, store: Pick<ProjectStore, 'require' | 'members'>) {
  const scope = (projectId: string) => {
    store.require(projectId)
    return collectTrees(ctx, store.members(projectId))
  }
  ctx.action<Infer<typeof inputSchema>, ProjectArtifactPage>({
    id: 'artifacts', idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema, outputSchema,
    description: 'List project files newest first, including execution descendants. Excludes tool spills. Source distinguishes generated files, user attachments, registrations and unattributed uploads. entryId is present only for verified references.',
    async handler({ projectId, offset = 0, limit = 30, q }) {
      const { ids, trees } = scope(projectId)
      const needle = q?.trim().toLowerCase()
      const matches = new Map<string, Item>()
      for (const conversation of trees.flatMap(tree => tree.members)) {
        const conversationTitle = ctx.host.redact(conversation.title)
        for (const row of await ctx.host.listArtifacts(conversation.id)) {
          if (row.conversationId !== conversation.id || row.kind === 'spill' || matches.has(row.id)) continue
          if (ctx.host.redact(row.id) !== row.id) continue
          const { id, conversationId, kind, size, createdAt } = row
          const artifact = {
            id, conversationId, kind, size, createdAt, name: ctx.host.redact(row.name), mimeType: ctx.host.redact(row.mimeType),
          } satisfies PublicArtifactMetadata
          if (needle && ![artifact.name, artifact.mimeType, id, conversationTitle].some(value => value.toLowerCase().includes(needle))) continue
          matches.set(id, { artifact, conversationTitle, source: kind })
        }
      }
      const items = [...matches.values()].sort(({ artifact: a }, { artifact: b }) =>
        b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(offset, offset + limit)
      await locateSources(ctx, items)
      // Recheck the full scope, including sources contributing only to the count.
      const current = scope(projectId).ids
      if (current.size !== ids.size || [...ids].some(id => !current.has(id))) {
        throw new HelmxError('project_membership_changed', '项目成员已变更，请重新查询', 409)
      }
      return { total: matches.size, items }
    },
  })
}
