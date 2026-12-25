import { formatErrorMessage, useHostNodes, useHostProfiles, usePluginContext, usePluginLocale, useScreenParams, useWorkbenchNavigation } from '@helmx/plugin-client'
import type { HostNodesSlice } from '@helmx/plugin-client'
import type { Project, ProjectResource } from '../contracts.ts'

export const projectsTarget = 'screen:builtin:projects/projects'
export const projectTarget = (id: string) => `${projectsTarget}?projectId=${encodeURIComponent(id)}`
export type Workspace = Extract<ProjectResource, { kind: 'workspace' }>
export type Text = (en: string, zh: string) => string

export function useText(): Text {
  const locale = usePluginLocale()
  return (en, zh) => locale === 'zh-CN' ? zh : en
}

export function nodeIssue(nodes: HostNodesSlice | undefined, id: string, t: Text) {
  if (!nodes) return t('Checking nodes…', '正在检查节点…')
  const node = nodes.find(n => n.id === id)
  if (!node) return t(`Unknown node · ${id}`, `节点不存在 · ${id}`)
  if (!node.online) return t(`Offline · ${id}`, `节点离线 · ${id}`)
}

export function useProjectEnvironmentCheck() {
  const nodes = useHostNodes()
  const profiles = useHostProfiles()
  const t = useText()
  return (profileId?: string, nodeId?: string) => {
    const profile = profiles?.find(p => p.id === profileId)
    if (profileId && !profiles) return t('Checking profiles…', '正在检查角色…')
    if (profileId && !profile) return t(`Profile unavailable · ${profileId}`, `角色不可用 · ${profileId}`)
    const node = nodeId ?? profile?.nodeId
    return node ? nodeIssue(nodes, node, t) : undefined
  }
}

export function useProjectLink() {
  const ctx = usePluginContext()
  return useScreenParams()?.isSplit ? ctx.openSplitScreen : ctx.openScreen
}

export function useProjectComparison() {
  return useWorkbenchNavigation('projects').canCompare
}

/** Project activity and timeline links keep the current conversation in view when there is space. */
export function useProjectConversationLink() {
  const ctx = usePluginContext()
  return useProjectComparison() ? ctx.openSplitScreen : ctx.openScreen
}

export function useProjectStandby(project: Project | undefined, selected?: Workspace) {
  const ctx = usePluginContext()
  const t = useText()
  const split = useScreenParams()?.isSplit
  const check = useProjectEnvironmentCheck()
  const workspace = selected ?? project?.resources.find((r): r is Workspace => r.kind === 'workspace' && r.id === project.defaultWorkspaceId)
  let issue: string | undefined
  if (!project || project.archivedAt !== undefined) issue = t('Archived', '已归档')
  else if (project.defaultWorkspaceId && !workspace) issue = t('Default directory unavailable', '默认工作目录不可用')
  else issue = check(project.defaultProfileId, workspace?.nodeId)
  const open = (cwd?: string) => {
    if (!project || issue) return
    const options = {
      ...(split && { split: true }),
      ...(workspace ? { nodeId: workspace.nodeId, cwd: cwd ?? workspace.cwd } : {}),
      draftScope: { pluginId: 'builtin:projects', id: project.id } as const,
    }
    try { ctx.openAgentStandby(project.defaultProfileId, options) }
    catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
  }
  return { open, issue }
}
