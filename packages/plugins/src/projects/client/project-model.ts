import { formatErrorMessage, isPosInt, useConversationSummaries, useEnvironmentCheck, usePluginContext, usePluginDocState, usePluginLocale, usePluginQuery, useScreenParams } from '@helmx/plugin-client'
import type { Project, ProjectDirectory, ProjectQueryRevision, ProjectResource } from '../contracts.ts'

import { PROJECT_QUERY_REVISION_DOC, projectConversationsTarget, projectResourcesTarget } from '../navigation.js'
export { projectConversationsTarget, projectResourcesTarget, projectsTarget } from '../navigation.js'

export type Workspace = Extract<ProjectResource, { kind: 'workspace' }>
export type Text = (en: string, zh: string) => string

export function projectNavigation(t: Text, projectId: string, conversationId: number, open: (target: string) => void) {
  return {
    conversations: { id: 'conversations', icon: 'list', label: t('View all conversations', '查看全部会话'), onSelect: () => open(projectConversationsTarget(projectId)) },
    details: { id: 'details', icon: 'info', label: t('Project conversation details', '项目会话详情'), onSelect: () => open(projectResourcesTarget(projectId, `conversation-${conversationId}`)) },
  } as const
}

export function useText(): Text {
  const locale = usePluginLocale()
  return (en, zh) => locale === 'zh-CN' ? zh : en
}

export function useProjectLink() {
  const ctx = usePluginContext()
  return useScreenParams()?.isSplit ? ctx.openSplitScreen : ctx.openScreen
}

export function useProjectDetails(projectId: string, revision?: number) {
  const query = usePluginQuery<Project>('get', { projectId }, { revision })
  const project = query.data?.id === projectId && Array.isArray(query.data.resources) ? query.data : undefined
  return query.ready && !project ? {
    ...query, data: undefined, error: 'invalid_plugin_output: projects.get did not return the requested project with a resource list.',
  } : { ...query, data: project }
}

export function defaultProjectWorkspace(project?: Project) {
  return project?.resources.find((r): r is Workspace => r.kind === 'workspace' && r.id === project.defaultWorkspaceId)
}

export function useProjectStandby(project: Project | undefined, selected?: Workspace) {
  const ctx = usePluginContext()
  const t = useText()
  const split = useScreenParams()?.isSplit
  const check = useEnvironmentCheck()
  const workspace = selected ?? defaultProjectWorkspace(project)
  let issue: string | undefined
  if (!project || project.archivedAt !== undefined) issue = t('Archived', '已归档')
  else if (project.defaultWorkspaceId && !workspace) issue = t('Default directory unavailable', '默认工作目录不可用')
  else issue = check(project.defaultProfileId, workspace?.nodeId)
  const open = (cwd?: string) => {
    if (!project || issue) return false
    const options = {
      ...(split && { split: true }),
      ...(workspace ? { nodeId: workspace.nodeId, cwd: cwd ?? workspace.cwd } : {}),
      draftScope: { pluginId: 'builtin:projects', id: project.id } as const,
    }
    try {
      ctx.openAgentStandby(project.defaultProfileId, options)
      return true
    } catch (error) {
      ctx.notify(formatErrorMessage(error), 'error')
      return false
    }
  }
  return { open, issue }
}

export function useProjectQueryRevision(projectId?: string) {
  const doc = usePluginDocState<ProjectQueryRevision>(PROJECT_QUERY_REVISION_DOC)
  const changes = doc.data
  const revision = changes && `${changes.generation}/${projectId === undefined
    ? changes.revision : (Object.hasOwn(changes.byProject, projectId) ? changes.byProject[projectId] : changes.base)}`
  return { ...doc, revision }
}

export function useProjectMemberSummaries(projectId: string, directory?: ProjectDirectory) {
  const ids = Object.entries(directory?.byConversation ?? {}).flatMap(([id, group]) => {
    const numeric = Number(id)
    return group === projectId && isPosInt(numeric) ? [numeric] : []
  })
  const { byId, reload } = useConversationSummaries(ids)
  const loading = ids.some(id => !byId.has(id))
  const error = [...byId.values()].find(state => state.loadError)?.loadError
  const rows = [...byId.values()].flatMap(state => state.summary ? [state.summary] : []).sort((a, b) => a.id - b.id)
  return { byId, rows, loading, error, reload }
}
