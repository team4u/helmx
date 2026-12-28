import { paginateResource, readResourcePage } from '@helmx/env-io'
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, HelmxError, escapeXml,
  s, resourcePageSchema, resourceReadFields, type ConversationSummary, type ExternalAgentContextCapability, type ExternalAgentContextMcpInfo,
  type HelmxPluginContext, type Infer, type PluginActionContext, type PluginContextResolver,
} from '@helmx/protocol'
import { PROJECTS_PLUGIN_ID, projectConversationIdSchema, projectIdSchema, type Project } from './contracts.js'
import { getConversationOrUndefined, remainingTurnContext } from '../shared-helpers.js'
import { findNotesScopeReader, requireNotesScopeReader } from './store-fields.js'
import { registerProjectDiscovery } from './references.js'
import type { ProjectStore } from './store.js'
import { isConsultation } from './visibility.js'

const readInput = s.object({
  projectId: projectIdSchema, ...resourceReadFields,
  query: s.optional(s.string({ minLength: 1, maxLength: 512, description: 'Search only inside this noteScope. Omit path.' })),
  path: s.optional(s.string({ minLength: 1, maxLength: 512, description: 'Read one Markdown note within this noteScope using its vault-relative path. Omit query.' })),
})
export type ReadResourceResult = Infer<typeof resourcePageSchema>

export async function readResource(ctx: HelmxPluginContext, project: Project, input: Infer<typeof readInput>, caller: PluginActionContext): Promise<ReadResourceResult> {
  const resource = project.resources.find((item) => item.id === input.resourceId)
  if (!resource) throw new HelmxError('not_found', '项目资料不存在', 404)
  const { query, path } = input
  if (query !== undefined && (!query.trim() || path !== undefined)) {
    throw new HelmxError('validation_error', '请提供非空搜索词，搜索和读取单篇笔记不能同时进行', 400)
  }
  if (resource.kind === 'noteScope') {
    const result = await requireNotesScopeReader(ctx).read(resource, { query, path, signal: caller.signal })
    return paginateResource(result, input, text => ctx.host.redact(text))
  }
  if (query !== undefined || path !== undefined) throw new HelmxError('validation_error', '只有笔记库和笔记目录支持 query 或 path', 400)
  return readResourcePage({
    getConversation: id => ctx.host.getConversation(id),
    getProfile: id => ctx.host.profiles.get(id),
    isOnline: id => ctx.host.nodeIpc.isOnline(id),
    scopedFs: target => ctx.host.scopedFs(target),
    resolver: provider => ctx.consume<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find(p => p.pluginId === provider)?.impl,
    redact: text => ctx.host.redact(text),
  }, resource, input, caller)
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
  if (project.resources.length) {
    const listed = project.resources.slice(0, 12)
    const hasScopes = listed.some(r => r.kind === 'noteScope')
    const canReadScopes = hasScopes && !!findNotesScopeReader(ctx)
    lines.push('Resources (references only, do not change the working directory):', ...listed.map(r => {
      if (r.kind === 'noteScope' && !canReadScopes) return `- ${r.id} · ${escapeXml(r.name)} (provider unavailable)`
      const location = r.kind === 'noteScope' ? `${r.vault}:/${r.folder}` : r.kind === 'workspace' ? r.nodeId : ''
      return `- ${r.id} · ${r.kind} · ${escapeXml(r.name)}${location ? ` (${escapeXml(location)})` : ''}`
    }))
    const read = tools.get('read_resource')
    if (read && canReadScopes) {
      lines.push(`For noteScope use ${read} with projectId and resourceId to list current entries, add query to search, or path (vault-relative) to read one note.`)
    }
    if (listed.length < project.resources.length) lines.push(`… ${project.resources.length - listed.length} more`)
  }
  if (tools.size) lines.push(`On demand via ${mcp ? 'MCP' : 'run_action'}: ${[...tools.values()].join(', ')}.`)
  if (tools.has('search') && conv.parentConversationId === undefined) lines.push('For an earlier discussion, search this project first and verify the original entries.')
  lines.push('</project>')
  return lines.join('\n')
}

const fileConversationInput = s.object({ projectId: projectIdSchema, resourceId: resourceReadFields.resourceId })
const fileConversationOutput = s.object({ conversationId: s.nullable(projectConversationIdSchema) })
export type ProjectFileConversation = Infer<typeof fileConversationOutput>

export function registerProjectContext(ctx: HelmxPluginContext, store: Pick<ProjectStore, 'require' | 'resolve' | 'list' | 'members'>): void {
  const discover = registerProjectDiscovery(ctx, store)
  ctx.action<Infer<typeof fileConversationInput>, ProjectFileConversation>({
    id: 'file_conversation', description: 'Find the preferred project conversation on the same node as a registered file.',
    idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: fileConversationInput, outputSchema: fileConversationOutput,
    handler({ projectId, resourceId }) {
      const file = store.require(projectId).resources.find(resource => resource.id === resourceId)
      if (file?.kind !== 'file') throw new HelmxError('not_found', '项目文件不存在', 404)
      let best: ConversationSummary | undefined
      for (const id of store.members(projectId)) {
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
    handler: (input, caller) => readResource(ctx, store.require(input.projectId), input, caller),
  })
  ctx.hook.onBeforeTurn((turn) => {
    const project = store.resolve(turn.conversation.id)
    if (!project) {
      const dynamic = turn.dynamicContext ?? []
      const remaining = remainingTurnContext(dynamic)
      if (!remaining) return { action: 'continue' }
      const directory = discover(turn.conversation, { tools: turn.tools }, remaining)
      if (!directory) return { action: 'continue' }
      return { action: 'transform', value: { ...turn, dynamicContext: [...dynamic, directory] } }
    }
    const actions = turn.tools.some(t => t.name === 'run_action')
    const text = ctx.host.redact(projectBlock(ctx, project, turn.conversation, { actions }))
    return { action: 'transform', value: { ...turn, sections: [...turn.sections, { id: 'projects.context', text }] } }
  }, { priority: -60 })
  ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
    buildContext({ conversation, mcp, readOnly, isTopLevel }) {
      const project = store.resolve(conversation.id)
      if (!project) {
        const directory = isTopLevel && discover(conversation, { mcp, readOnly })
        return directory ? [{ ...directory, scope: 'turn_constraint', priority: 50 }] : []
      }
      const text = ctx.host.redact(projectBlock(ctx, project, conversation, { actions: mcp.connected, mcp }))
      return [{ id: 'projects.context', scope: 'turn_constraint', priority: 60, text }]
    },
  })
}
