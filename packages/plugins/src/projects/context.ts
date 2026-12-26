import path from 'node:path'
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, HelmxError, escapeXml,
  s, targetPathShape, type ConversationSummary, type ExternalAgentContextCapability, type ExternalAgentContextMcpInfo,
  type HelmxPluginContext, type Infer, type PluginActionContext, type PluginContextResolver,
} from '@helmx/protocol'
import { COLLABORATION_CAPABILITY_ID, COLLABORATION_PLUGIN_ID } from '../collaboration/contracts.js'
import { PROJECTS_PLUGIN_ID, projectConversationIdSchema, projectIdSchema, type Project, type ProjectResource } from './contracts.js'
import { remainingTurnContext } from '../shared-helpers.js'
import { findNotesScopeReader, requireNotesScopeReader } from './store-fields.js'
import { registerProjectDiscovery } from './references.js'
import type { ProjectStore } from './store.js'

const readInput = s.object({
  projectId: projectIdSchema, resourceId: projectIdSchema, conversationId: s.optional(projectConversationIdSchema),
  query: s.optional(s.string({ minLength: 1, maxLength: 512, description: 'Search only inside this noteScope. Omit path.' })),
  path: s.optional(s.string({ minLength: 1, maxLength: 512, description: 'Read one Markdown note within this noteScope using its vault-relative path. Omit query.' })),
  offset: s.optional(s.integer({ minimum: 1 })), limit: s.optional(s.integer({ minimum: 1, maximum: 500 })),
})
const readOutput = s.object({
  content: s.string(), totalLines: s.integer(), truncated: s.boolean(), nextOffset: s.optional(s.integer()), readMoreHint: s.optional(s.string()),
})
export type ReadResourceResult = Infer<typeof readOutput>
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_PAGE_CHARS = 32_768

async function readFile(ctx: HelmxPluginContext, file: Extract<ProjectResource, { kind: 'file' }>, caller: PluginActionContext): Promise<string> {
  const { nodeId, path: filePath } = file
  const platform = targetPathShape(filePath)
  if (!platform) throw new HelmxError('invalid_path', '项目文件需要绝对路径', 400)
  const rules = path[platform]
  let rootPath = rules.dirname(filePath)
  if (caller.conversationId !== undefined) {
    const conversation = ctx.host.getConversation(caller.conversationId)
    const profile = await ctx.host.profiles.get(conversation.profileId)
    if (!profile) throw new HelmxError('profile_not_found', '无法核实当前角色的目录范围', 404)
    if (profile.restrictToCwd) {
      if ((conversation.nodeId ?? 'local') !== nodeId || targetPathShape(conversation.cwd) !== platform) {
        throw new HelmxError('path_outside_workspace', '项目文件不在当前会话的节点与目录内', 403)
      }
      // Keep realpath and symlink enforcement inside the scoped filesystem, even for nested directories.
      rootPath = conversation.cwd
    }
  }
  const rel = rules.relative(rootPath, filePath)
  if (!rel || rules.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${rules.sep}`)) {
    throw new HelmxError('path_outside_workspace', '项目文件不在当前会话目录内', 403)
  }
  if (nodeId !== 'local' && !ctx.host.nodeIpc.isOnline(nodeId)) throw new HelmxError('node_offline', `节点 ${nodeId} 离线`, 409, { nodeId })
  const result = await ctx.host.scopedFs({ nodeId, rootPath }).readText(rel.split(rules.sep).join('/'), {
    signal: caller.signal, maxBytes: MAX_FILE_BYTES, requireExactUtf8: true,
  })
  return result.content
}

export async function readResource(ctx: HelmxPluginContext, project: Project, input: Infer<typeof readInput>, caller: PluginActionContext): Promise<ReadResourceResult> {
  const resource = project.resources.find((item) => item.id === input.resourceId)
  if (!resource) throw new HelmxError('not_found', '项目资料不存在', 404)
  let content: string
  let readMoreHint: string | undefined
  let sourceTruncated = false
  const { query, path } = input
  if (query !== undefined && (!query.trim() || path !== undefined)) {
    throw new HelmxError('validation_error', '请提供非空搜索词，搜索和读取单篇笔记不能同时进行', 400)
  }
  if (resource.kind === 'noteScope') {
    const result = await requireNotesScopeReader(ctx).read(resource, { query, path, signal: caller.signal })
    content = result.content
    sourceTruncated = result.truncated
    readMoreHint = result.readMoreHint
  } else if (query !== undefined || path !== undefined) {
    throw new HelmxError('validation_error', '只有笔记库和笔记目录支持 query 或 path', 400)
  } else if (resource.kind === 'workspace') {
    throw new HelmxError('validation_error', '工作目录用于新建会话，请选择具体的文件或笔记读取', 400)
  } else if (resource.kind === 'file') {
    content = await readFile(ctx, resource, caller)
  } else {
    const { reference } = resource
    const provider = ctx.consume<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find((p) => p.pluginId === reference.provider)
    if (!provider) throw new HelmxError('reference_provider_unavailable', `资料提供方 ${reference.provider} 不可用`, 409)
    const conversationId = caller.conversationId ?? input.conversationId ?? project.mainConversationId
    if (!conversationId) throw new HelmxError('validation_error', '引用资料需指定解析会话 conversationId', 400)
    const result = await provider.impl.resolve({ reference, conversation: ctx.host.getConversation(conversationId), maxBytes: MAX_FILE_BYTES, signal: caller.signal })
    content = result.content
    sourceTruncated = result.totalBytes !== undefined && result.totalBytes > Buffer.byteLength(content)
    if (sourceTruncated) readMoreHint = result.readMoreHint
  }
  // Redact before slicing so a multi-line credential cannot leak through either page.
  const lines = ctx.host.redact(content).split(/\r?\n/)
  const start = (input.offset ?? 1) - 1
  const selected: string[] = []
  let remaining = MAX_PAGE_CHARS
  for (const line of lines.slice(start, start + (input.limit ?? 200))) {
    if (line.length > remaining) {
      if (selected.length === 0) throw new HelmxError('resource_line_too_long', `第 ${start + 1} 行过长，请在原文件中查看`, 413)
      break
    }
    selected.push(line)
    remaining -= line.length + 1
  }
  const more = start + selected.length < lines.length
  return {
    content: selected.join('\n'), totalLines: lines.length, truncated: more || sourceTruncated,
    ...(more ? { nextOffset: start + selected.length + 1 } : {}), ...(readMoreHint ? { readMoreHint: ctx.host.redact(readMoreHint) } : {}),
  }
}

function projectBlock(ctx: HelmxPluginContext, project: Project, conv: ConversationSummary, available: {
  actions: boolean; mcp?: ExternalAgentContextMcpInfo
}): string {
  const { actions, mcp } = available
  const main = project.mainConversationId === conv.id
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
    `<project id="${project.id}" name="${escapeXml(project.name)}" main="${main}" archived="${!!project.archivedAt}">`,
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
  if (main) {
    lines.push('Answer questions directly. Before resuming a discussion, check existing work and later corrections. Execute or delegate only as requested. Leave approvals to the user. For progress, cite sources and separate blockers, running work and reported results from verified outcomes.')
    if (actions && ctx.consume(COLLABORATION_CAPABILITY_ID).some(p => p.pluginId === COLLABORATION_PLUGIN_ID)) {
      const history = resolve(`${COLLABORATION_PLUGIN_ID}.dispatches`)
      if (history) lines.push(`Check ${history} with scope=${JSON.stringify({ pluginId: PROJECTS_PLUGIN_ID, id: project.id })} before delegating. Add orderBy="resultAt" for recent results.`)
    }
  }
  lines.push('</project>')
  return lines.join('\n')
}

export function registerProjectContext(ctx: HelmxPluginContext, store: Pick<ProjectStore, 'require' | 'resolve' | 'list' | 'membership'>): void {
  const discover = registerProjectDiscovery(ctx, store)
  ctx.action<Infer<typeof readInput>, Infer<typeof readOutput>>({
    id: 'read_resource', description: 'Read a project file or note. For noteScope, list current entries, search with query, or read one note with path. Page by line using offset (starts at 1) and limit.',
    idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: readInput, outputSchema: readOutput,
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
