import path from 'node:path'
import {
  HelmxError, targetPathShape, type ConversationSummary, type PluginContextResolver, type Profile,
  type ProfileResource, type ResourcePage, type ScopedFsTarget, type ScopedNodeFs,
} from '@helmx/protocol'

export interface ResourceReader {
  getConversation(id: number): ConversationSummary
  getProfile(id: string): Promise<Profile | undefined>
  isOnline(nodeId: string): boolean
  scopedFs(target: ScopedFsTarget): ScopedNodeFs
  resolver(provider: string): PluginContextResolver | undefined
  redact(text: string): string
}

interface PageOptions { offset?: number; limit?: number }
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_PAGE_CHARS = 32_768

async function readFile(host: ResourceReader, file: Extract<ProfileResource, { kind: 'file' }>, conversationId?: number, signal?: AbortSignal): Promise<string> {
  const { nodeId, path: filePath } = file
  const platform = targetPathShape(filePath)
  if (!platform) throw new HelmxError('invalid_path', '资料文件需要绝对路径', 400)
  const rules = path[platform]
  let rootPath = rules.dirname(filePath)
  if (conversationId !== undefined) {
    const conversation = host.getConversation(conversationId)
    const profile = await host.getProfile(conversation.profileId)
    if (!profile) throw new HelmxError('profile_not_found', '无法核实当前角色的目录范围', 404)
    if (profile.restrictToCwd) {
      if ((conversation.nodeId ?? 'local') !== nodeId || targetPathShape(conversation.cwd) !== platform) {
        throw new HelmxError('path_outside_workspace', '资料文件不在当前会话的节点与目录内', 403)
      }
      // Keep realpath and symlink enforcement inside the scoped filesystem, even for nested directories.
      rootPath = conversation.cwd
    }
  }
  const rel = rules.relative(rootPath, filePath)
  if (!rel || rules.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${rules.sep}`)) {
    throw new HelmxError('path_outside_workspace', '资料文件不在当前会话目录内', 403)
  }
  if (nodeId !== 'local' && !host.isOnline(nodeId)) throw new HelmxError('node_offline', `节点 ${nodeId} 离线`, 409, { nodeId })
  const result = await host.scopedFs({ nodeId, rootPath }).readText(rel.split(rules.sep).join('/'), {
    signal, maxBytes: MAX_FILE_BYTES, requireExactUtf8: true,
  })
  return result.content
}

export async function readResourcePage(
  host: ResourceReader, resource: ProfileResource, input: PageOptions & { conversationId?: number },
  caller: { conversationId?: number; signal?: AbortSignal },
): Promise<ResourcePage> {
  const conversationId = caller.conversationId ?? input.conversationId
  if (resource.kind === 'workspace') throw new HelmxError('validation_error', '工作目录是环境指针，请选择具体的文件或引用读取', 400)
  if (resource.kind === 'file') {
    const content = await readFile(host, resource, conversationId, caller.signal)
    return paginateResource({ content }, input, host.redact)
  }
  const { reference } = resource
  const provider = host.resolver(reference.provider)
  if (!provider) throw new HelmxError('reference_provider_unavailable', `资料提供方 ${reference.provider} 不可用`, 409)
  if (!conversationId) throw new HelmxError('validation_error', '引用资料需指定解析会话 conversationId', 400)
  const result = await provider.resolve({ purpose: 'resource', reference, conversation: host.getConversation(conversationId), maxBytes: MAX_FILE_BYTES, signal: caller.signal })
  if (host.resolver(reference.provider) !== provider) throw new HelmxError('reference_provider_unavailable', `资料提供方 ${reference.provider} 已更改`, 409)
  provider.assertBeforeCommit?.({ reference, conversationId })
  const truncated = result.totalBytes !== undefined && result.totalBytes > Buffer.byteLength(result.content)
  return paginateResource({ content: result.content, truncated, readMoreHint: truncated ? result.readMoreHint : undefined }, input, host.redact)
}

export function paginateResource(
  source: { content: string; truncated?: boolean; readMoreHint?: string }, input: PageOptions, redact: (text: string) => string,
): ResourcePage {
  // Redact before slicing so a multi-line credential cannot leak through either page.
  const lines = redact(source.content).split(/\r?\n/)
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
    content: selected.join('\n'), totalLines: lines.length, truncated: more || !!source.truncated,
    ...(more ? { nextOffset: start + selected.length + 1 } : {}), ...(source.readMoreHint ? { readMoreHint: redact(source.readMoreHint) } : {}),
  }
}
