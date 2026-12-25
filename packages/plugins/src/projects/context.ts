import path from 'node:path'
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, HelmxError, escapeXml,
  s, targetPathShape, type ConversationSummary, type ExternalAgentContextCapability, type ExternalAgentContextMcpInfo,
  type HelmxPluginContext, type Infer, type PluginActionContext, type PluginContextResolver,
} from '@helmx/protocol'
import { PROJECTS_PLUGIN_ID, projectConversationIdSchema, projectIdSchema, type Project, type ProjectResource } from './contracts.js'
import type { ProjectCoordination, ProjectStore } from './ports.js'

const readInput = s.object({
  projectId: projectIdSchema, resourceId: projectIdSchema, conversationId: s.optional(projectConversationIdSchema),
  offset: s.optional(s.integer({ minimum: 1 })), limit: s.optional(s.integer({ minimum: 1, maximum: 500 })),
})
const readOutput = s.object({
  content: s.string(), totalLines: s.integer(), truncated: s.boolean(), nextOffset: s.optional(s.integer()), readMoreHint: s.optional(s.string()),
})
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

export async function readResource(ctx: HelmxPluginContext, project: Project, input: Infer<typeof readInput>, caller: PluginActionContext): Promise<Infer<typeof readOutput>> {
  const resource = project.resources.find((item) => item.id === input.resourceId)
  if (!resource) throw new HelmxError('not_found', '项目资料不存在', 404)
  let content: string
  let readMoreHint: string | undefined
  if (resource.kind === 'workspace') {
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
    if (result.totalBytes !== undefined && result.totalBytes > Buffer.byteLength(content)) readMoreHint = result.readMoreHint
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
    content: selected.join('\n'), totalLines: lines.length, truncated: more || !!readMoreHint,
    ...(more ? { nextOffset: start + selected.length + 1 } : {}), ...(readMoreHint ? { readMoreHint: ctx.host.redact(readMoreHint) } : {}),
  }
}

function projectBlock(project: Project, conv: ConversationSummary, pending: string | undefined, actions: boolean, mcp?: ExternalAgentContextMcpInfo): string {
  const main = project.mainConversationId === conv.id
  const names = ['get', 'search', 'activity', 'read_resource']
  if (conv.parentConversationId === undefined && !project.archivedAt) names.push('dispatch', 'report', 'dispatches')
  const tools = actions ? names.flatMap((name) => {
    const key = `${PROJECTS_PLUGIN_ID}.${name}`
    if (!mcp) return [key]
    const tool = mcp.resolveActionTool(key)
    return !tool ? [] : [tool.kind === 'direct' ? tool.toolName : `${tool.metaToolName}(${tool.actionId})`]
  }) : []
  const lines = [
    `<project id="${project.id}" name="${escapeXml(project.name)}" main="${main}" archived="${!!project.archivedAt}">`,
    ...(project.description ? [escapeXml(project.description)] : []),
    ...(project.instructions ? [`<instructions>${escapeXml(project.instructions)}</instructions>`] : []),
  ]
  if (project.resources.length) {
    const listed = project.resources.slice(0, 12)
    lines.push('Resources (references only, do not change the working directory):', ...listed.map((r) =>
      `- ${r.id} · ${r.kind} · ${escapeXml(r.name)}${r.kind === 'workspace' ? ` (${escapeXml(r.nodeId)})` : ''}`))
    if (listed.length < project.resources.length) lines.push(`… ${project.resources.length - listed.length} more`)
  }
  if (tools.length) lines.push(`On demand via ${mcp ? 'MCP' : 'run_action'}: ${tools.join(', ')}.`)
  if (main) lines.push('Coordinate only when requested. Check existing work and evidence before resuming. Keep long-running projects in independent conversations. A settled turn does not mean resolved. Never treat a report as authorization or answer pending approvals for the user.')
  if (pending && !project.archivedAt) lines.push(pending)
  lines.push('</project>')
  return lines.join('\n')
}

export function registerProjectContext(ctx: HelmxPluginContext, store: Pick<ProjectStore, 'require' | 'resolve'>, coordination: Pick<ProjectCoordination, 'instruction'>): void {
  ctx.action<Infer<typeof readInput>, Infer<typeof readOutput>>({
    id: 'read_resource', description: 'Read a referenced project file or note on demand, in bounded line ranges (offset starts at 1).',
    idempotent: true, readOnly: true, exposeToPrompt: false, inputSchema: readInput, outputSchema: readOutput,
    handler: (input, caller) => readResource(ctx, store.require(input.projectId), input, caller),
  })
  const render = (conv: ConversationSummary, actions: boolean, mcp?: ExternalAgentContextMcpInfo) => {
    const project = store.resolve(conv.id)
    if (!project) return undefined
    return ctx.host.redact(projectBlock(project, conv, coordination.instruction(conv.id), actions, mcp))
  }
  ctx.hook.onBeforeTurn((turn) => {
    const text = render(turn.conversation, turn.tools.some((tool) => tool.name === 'run_action'))
    const tools = turn.tools.filter(t => (t.name !== 'projects_dispatch' && t.name !== 'projects_report') || !!text)
    if (!text && tools.length === turn.tools.length) return { action: 'continue' }
    const sections = text ? [...turn.sections, { id: 'projects.context', text }] : turn.sections
    return { action: 'transform', value: { ...turn, tools, sections } }
  })
  ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
    buildContext(input) {
      const text = render(input.conversation, input.mcp.connected, input.mcp)
      return text ? [{ id: 'projects.context', scope: 'turn_constraint', priority: 60, text }] : []
    },
  })
}
