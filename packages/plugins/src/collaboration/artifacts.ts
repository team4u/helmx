import {
  HelmxError, SCHEMA_PRIMITIVES, s, type ConversationEntry, type HelmxPluginContext, type Infer, type PublicArtifactMetadata,
} from '@helmx/protocol'
import { cid } from './contracts.js'
import { collectTrees, conversationIds, explicitRoots } from './query-scope.js'

export const artifactOptions = s.object({
  offset: s.optional(SCHEMA_PRIMITIVES.safeNonNegativeInt),
  limit: s.optional(s.integer({ minimum: 1, maximum: 50, description: 'Page size, default 30.' })),
  q: s.optional(s.string({ maxLength: 1000, description: 'Substring of file name, MIME type, artifact ID or conversation title.' })),
})
export const artifactOutput = s.object({
  total: s.integer({ minimum: 0 }), items: s.array(s.object({
    artifact: s.object({
      id: SCHEMA_PRIMITIVES.idString, conversationId: cid, kind: s.enum(['registered', 'upload']),
      name: s.string(), mimeType: s.string(), size: s.integer({ minimum: 0 }), createdAt: s.integer({ minimum: 0 }),
    }),
    conversationTitle: s.string(), source: s.enum(['generated', 'user', 'registered', 'upload']),
    entryId: s.optional(cid),
  })),
})
export type ConversationArtifactPage = Infer<typeof artifactOutput>
type Item = ConversationArtifactPage['items'][number]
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

export async function readArtifacts(
  ctx: HelmxPluginContext, { offset = 0, limit = 30, q }: Infer<typeof artifactOptions>,
  roots: () => number[], scopeChanged: () => HelmxError,
): Promise<ConversationArtifactPage> {
  const { ids } = collectTrees(ctx, roots())
  const checks = Array.from(ids, id => ctx.host.guardConversationAccess(id, 'read'))
  const titles = new Map<number, string>()
  for (const id of ids) titles.set(id, ctx.host.redact(ctx.host.getConversation(id).title))
  const needle = q?.trim().toLowerCase()
  const matches = new Map<string, Item>()
  for (const [sourceId, conversationTitle] of titles) {
    for (const row of await ctx.host.listArtifacts(sourceId)) {
      if (row.conversationId !== sourceId || row.kind === 'spill' || matches.has(row.id)) continue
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
  const current = collectTrees(ctx, roots()).ids
  if (current.size !== ids.size || [...ids].some(id => !current.has(id))) {
    throw scopeChanged()
  }
  for (const check of checks) check()
  return { total: matches.size, items }
}

export function registerConversationArtifacts(ctx: HelmxPluginContext) {
  const inputSchema = s.extend(artifactOptions, { conversationIds })
  ctx.action<Infer<typeof inputSchema>, ConversationArtifactPage>({
    id: 'artifacts', idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema, outputSchema: artifactOutput,
    description: 'List files for the specified conversations and execution descendants, newest first. Excludes tool spills. entryId identifies a verified reference when available.',
    handler: input => readArtifacts(ctx, input, () => explicitRoots(ctx, input.conversationIds),
      () => new HelmxError('conversation_scope_changed', '会话范围已变更，请重新查询', 409)),
  })
}
