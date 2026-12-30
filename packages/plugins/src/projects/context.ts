import { paginateResource, readResourcePage } from '@helmx/env-io'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, HelmxError, escapeXml,
  s, resourcePageSchema, resourceReadFields, sameJsonValue, type ConversationSummary, type ExternalAgentContextCapability, type ExternalAgentContextMcpInfo,
  type HelmxPluginContext, type Infer, type PluginActionContext,
} from '@helmx/protocol'
import { DEFAULT_PROJECT_ID, PROJECTS_PLUGIN_ID, projectConversationIdSchema, projectIdSchema, type Project } from './contracts.js'
import { getConversationOrUndefined, remainingTurnContext } from '../shared-helpers.js'
import {
  assertReferenceReadable, canRead, canReadMember, findNotesScopeReader, projectReadBinding, projectRef, referenceResolver,
  requireNotesScopeReader, scopeChain, scopeVaults, visibleProjectResources, workspaceReadChain,
} from './store-fields.js'
import { registerProjectDiscovery } from './references.js'
import type { ProjectStore } from './store.js'
import { isConsultation } from './visibility.js'

const readInput = s.object({
  projectId: projectIdSchema, ...resourceReadFields,
  query: s.optional(s.string({ minLength: 1, maxLength: 512, description: 'Search only inside this noteScope. Omit path.' })),
  path: s.optional(s.string({ minLength: 1, maxLength: 512, description: 'Read one Markdown note within this noteScope using its vault-relative path. Omit query.' })),
})
export type ReadResourceResult = Infer<typeof resourcePageSchema>

async function readResource(
  ctx: HelmxPluginContext, store: Pick<ProjectStore, 'require' | 'resolveMembership'>, input: Infer<typeof readInput>, caller: PluginActionContext,
): Promise<ReadResourceResult> {
  const { projectId, query, path } = input
  const conversationId = caller.conversationId ?? input.conversationId
  const owner = [projectRef(projectId)]
  ctx.host.assertResourceAccess(owner, 'read', conversationId)
  const project = store.require(projectId)
  const resource = project.resources.find((item) => item.id === input.resourceId)
  if (!resource) throw new HelmxError('not_found', '项目资料不存在', 404)
  const checkTarget = () => {
    caller.signal?.throwIfAborted()
    if (resource.kind === 'noteScope') return
    if (resource.kind !== 'reference') return ctx.host.assertResourceAccess(workspaceReadChain(resource), 'read', conversationId)
    if (conversationId === undefined) throw new HelmxError('validation_error', '引用资料需指定解析会话 conversationId', 400)
    const membership = store.resolveMembership(ctx.host.getConversation(conversationId))
    if (membership.projectId !== projectId || !canReadMember(ctx, projectId, conversationId, conversationId)) {
      throw new HelmxError('resource_forbidden', '请使用该项目内可访问的会话解析引用', 403)
    }
    assertReferenceReadable(ctx, resource, conversationId)
    return membership
  }
  const membership = checkTarget()
  function assertCurrent() {
    ctx.host.assertResourceAccess(owner, 'read', conversationId)
    const current = store.require(projectId)
    if (current.updatedAt !== project.updatedAt || !sameJsonValue(current.resources.find(r => r.id === input.resourceId), resource) ||
        !sameJsonValue(checkTarget(), membership)) {
      throw new HelmxError('resource_changed', '项目资料或会话归属已变更，请重新选择', 409)
    }
  }
  if (query !== undefined && (!query.trim() || path !== undefined)) {
    throw new HelmxError('validation_error', '请提供非空搜索词，搜索和读取单篇笔记不能同时进行', 400)
  }
  if (resource.kind === 'noteScope') {
    const reader = requireNotesScopeReader(ctx)
    const checkScope = async () => {
      const vaults = await scopeVaults(ctx, conversationId, caller.signal)
      assertCurrent()
      if (reader !== requireNotesScopeReader(ctx)) throw new HelmxError('reference_provider_unavailable', '笔记插件已更改', 409)
      const chain = scopeChain(resource, vaults, path)
      ctx.host.assertResourceAccess(chain, 'read', conversationId)
      return chain
    }
    const before = await checkScope()
    const result = await reader.read(resource, { query, path, signal: caller.signal })
    if (!sameJsonValue(before, await checkScope())) throw new HelmxError('resource_changed', '笔记库绑定已更改', 409)
    return paginateResource(result, input, text => ctx.host.redact(text))
  }
  if (query !== undefined || path !== undefined) throw new HelmxError('validation_error', '只有笔记库和笔记目录支持 query 或 path', 400)
  const result = await readResourcePage({
    getConversation: id => ctx.host.getConversation(id),
    getProfile: id => ctx.host.profiles.get(id),
    isOnline: id => ctx.host.nodeIpc.isOnline(id),
    scopedFs: location => {
      // The profile lookup in readResourcePage may yield before the file is opened.
      assertCurrent()
      return ctx.host.scopedFs(location)
    },
    resolver: provider => referenceResolver(ctx, provider),
    redact: text => ctx.host.redact(text),
  }, resource, input, caller)
  assertCurrent()
  return result
}

function projectBlock(ctx: HelmxPluginContext, project: Project, conv: ConversationSummary, available: {
  actions: boolean; mcp?: ExternalAgentContextMcpInfo
}): string {
  const { actions, mcp } = available
  const names = ['get', 'search', 'activity', 'artifacts', 'read_resource']
  const resolve = (key: string) => {
    if (!actions) return
    if (!mcp) return key
    const tool = mcp.resolveActionTool(key)
    if (tool) return tool.kind === 'direct' ? tool.toolName : `${tool.metaToolName}(${tool.actionId})`
  }
  const tools = new Map<string, string>()
  for (const name of names) {
    const tool = resolve(`${PROJECTS_PLUGIN_ID}.${name}`)
    if (tool) tools.set(name, tool)
  }
  const lines = [
    `<project id="${project.id}" name="${escapeXml(project.name)}" archived="${!!project.archivedAt}">`,
    ...(project.description ? [escapeXml(project.description)] : []),
    ...(project.instructions ? [`<instructions>${escapeXml(project.instructions)}</instructions>`] : []),
  ]
  const { resources } = project
  if (resources.length) {
    const listed = resources.slice(0, 12)
    const canReadScopes = listed.some(r => r.kind === 'noteScope')
    lines.push('Resources (references only, do not change the working directory):', ...listed.map(r => {
      const location = r.kind === 'noteScope' ? `${r.vault}:/${r.folder}` : r.kind === 'workspace' ? r.nodeId : ''
      return `- ${r.id} · ${r.kind} · ${escapeXml(r.name)}${location ? ` (${escapeXml(location)})` : ''}`
    }))
    const read = tools.get('read_resource')
    if (read && canReadScopes) {
      lines.push(`For noteScope use ${read} with projectId and resourceId to list current entries, add query to search, or path (vault-relative) to read one note.`)
    }
    if (listed.length < resources.length) lines.push(`… ${resources.length - listed.length} more`)
  }
  if (tools.size) lines.push(`On demand via ${mcp ? 'MCP' : 'run_action'}: ${[...tools.values()].join(', ')}.`)
  if (tools.has('search') && conv.parentConversationId === undefined) lines.push('For an earlier discussion, search this project first and verify the original entries.')
  lines.push('</project>')
  return lines.join('\n')
}

const fileConversationInput = s.object({ projectId: projectIdSchema, resourceId: resourceReadFields.resourceId })
const fileConversationOutput = s.object({ conversationId: s.nullable(projectConversationIdSchema) })
export type ProjectFileConversation = Infer<typeof fileConversationOutput>

export function registerProjectContext(ctx: HelmxPluginContext, store: Pick<ProjectStore, 'require' | 'resolve' | 'resolveMembership' | 'list' | 'members'>): void {
  const discover = registerProjectDiscovery(ctx, store)
  ctx.action<Infer<typeof fileConversationInput>, ProjectFileConversation>({
    id: 'file_conversation', description: 'Find the preferred project conversation on the same node as a registered file.',
    idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: fileConversationInput, outputSchema: fileConversationOutput,
    resource: projectReadBinding,
    handler({ projectId, resourceId }, { conversationId }) {
      ctx.host.assertResourceAccess([projectRef(projectId)], 'read', conversationId)
      const file = store.require(projectId).resources.find(resource => resource.id === resourceId)
      if (file?.kind !== 'file') throw new HelmxError('not_found', '项目文件不存在', 404)
      ctx.host.assertResourceAccess(workspaceReadChain(file), 'read', conversationId)
      let best: ConversationSummary | undefined
      for (const id of store.members(projectId)) {
        if (!canReadMember(ctx, projectId, id, conversationId)) continue
        const candidate = getConversationOrUndefined(ctx.host, id)
        if (!candidate || candidate.parentConversationId !== undefined || isConsultation(candidate) || (candidate.nodeId ?? 'local') !== file.nodeId) continue
        if (!best || (Number(!!candidate.pinned) - Number(!!best.pinned) || candidate.updatedAt - best.updatedAt || candidate.id - best.id) > 0) best = candidate
      }
      return { conversationId: best?.id ?? null }
    },
  })
  ctx.action<Infer<typeof readInput>, Infer<typeof resourcePageSchema>>({
    id: 'read_resource', description: 'Read a project file or note. For references outside a conversation, supply conversationId to resolve them. For noteScope, list current entries, search with query, or read one note with path. Page by line using offset (starts at 1) and limit.',
    idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: readInput, outputSchema: resourcePageSchema,
    resource: projectReadBinding,
    handler: (input, caller) => readResource(ctx, store, input, caller),
  })
  async function contextProject(id: number, signal?: AbortSignal) {
    const project = store.resolve(id)
    if (!project || !canRead(ctx, [projectRef(project.id)], id)) return
    const reader = project.resources.some(r => r.kind === 'noteScope') && findNotesScopeReader(ctx)
    const vaults = reader ? await scopeVaults(ctx, id, signal) : undefined
    if (reader) {
      const current = store.resolve(id)
      if (reader !== findNotesScopeReader(ctx) || current?.id !== project.id || current.updatedAt !== project.updatedAt || !canRead(ctx, [projectRef(project.id)], id)) return
    }
    return { ...project, resources: visibleProjectResources(ctx, project, id, vaults) }
  }
  ctx.hook.onBeforeTurn(async (turn) => {
    const project = await contextProject(turn.conversation.id)
    if (!project) return { action: 'continue' }
    const dynamic = turn.dynamicContext ?? []
    const directory = project.id === DEFAULT_PROJECT_ID && discover(turn.conversation, { tools: turn.tools }, remainingTurnContext(dynamic))
    const actions = turn.tools.some(t => t.name === 'run_action')
    const text = ctx.host.redact(projectBlock(ctx, project, turn.conversation, { actions }))
    return { action: 'transform', value: {
      ...turn, sections: [...turn.sections, { id: 'projects.context', text }],
      ...(directory && { dynamicContext: [...dynamic, directory] }),
    } }
  }, { priority: -60 })
  ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
    async buildContext({ conversation, mcp, readOnly, isTopLevel, signal }) {
      const project = await contextProject(conversation.id, signal)
      if (!project) return []
      const directory = isTopLevel && project.id === DEFAULT_PROJECT_ID && discover(conversation, { mcp, readOnly })
      const text = ctx.host.redact(projectBlock(ctx, project, conversation, { actions: mcp.connected, mcp }))
      return [
        { id: 'projects.context', scope: 'turn_constraint', priority: 60, text },
        ...(directory ? [{ ...directory, scope: 'turn_constraint' as const, priority: 50 }] : []),
      ]
    },
  })
}
