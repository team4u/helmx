import { useMemo } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { formatErrorMessage, isConversationArchived, useConversations, useEnvironmentCheck, usePluginContext, usePluginLocale, usePluginQuery, useScreenParams } from '@helmx/plugin-client'
import { isConsultation } from '../visibility.js'
import type { Project, ProjectDirectory, ProjectResource } from '../contracts.ts'

export const projectsTarget = 'screen:builtin:projects/projects'
export const projectTarget = (id: string) => `${projectsTarget}?projectId=${encodeURIComponent(id)}`
export const projectHomeTarget = (id: string, dialog?: 'settings' | 'attach' | `conversation-${number}`) =>
  `${projectTarget(id)}&tab=home${dialog ? `&dialog=${dialog}` : ''}`
export const projectResourcesTarget = (id: string) => `${projectTarget(id)}&tab=resources`
export const projectConversationsTarget = (id: string, bucket?: 'needs_attention' | 'running') =>
  `overview?scope=${encodeURIComponent(`groups:builtin:projects/directory/${id}`)}&fixed=1${bucket ? `&bucket=${bucket}&source=all` : ''}`

export type Workspace = Extract<ProjectResource, { kind: 'workspace' }>
export type Text = (en: string, zh: string) => string

export function projectNavigation(t: Text, projectId: string, conversationId: number, open: (target: string) => void) {
  const home = { id: 'home', icon: 'home', label: t('Project home', '项目首页'), onSelect: () => open(projectHomeTarget(projectId)) } as const
  const actions = [
    { id: 'conversations', icon: 'list', label: t('View all conversations', '查看全部会话'), onSelect: () => open(projectConversationsTarget(projectId)) },
    { id: 'details', icon: 'info', label: t('Project conversation details', '项目会话详情'), onSelect: () => open(projectHomeTarget(projectId, `conversation-${conversationId}`)) },
  ] as const
  return { home, actions }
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

export interface ProjectSummary {
  count: number
  recent?: ConversationSummary
  waiting?: ConversationSummary
  running: number
}

// A snapshot may arrive before a parent or temporarily contain a cycle. The catalog
// can use the last known ancestor, while artifacts require a resolved root.
export function projectAncestor(
  byId: ReadonlyMap<number, ConversationSummary>, start: ConversationSummary,
  matches?: (id: number) => boolean,
) {
  let current = start
  const seen = new Set<number>()
  while (current.parentConversationId !== undefined && !seen.has(current.id)) {
    if (matches?.(current.id)) break
    seen.add(current.id)
    const parent = byId.get(current.parentConversationId)
    if (!parent) return { current, missing: current.parentConversationId }
    current = parent
  }
  return { current }
}

// The catalog needs a recent conversation and an approval target without querying every project.
function summarize(directory: ProjectDirectory | undefined, conversations: ConversationSummary[]) {
  const groups = new Map<string, ProjectSummary>()
  if (!directory) return groups
  const byId = new Map(conversations.map(c => [c.id, c]))
  for (const [rootId, id] of Object.entries(directory.byConversation)) {
    const group = groups.get(id) ?? { count: 0, running: 0 }
    const root = byId.get(Number(rootId))
    if (!root || !isConsultation(root)) group.count++
    groups.set(id, group)
  }
  for (const c of conversations) {
    const { current: root } = projectAncestor(byId, c)
    const id = directory.byConversation[root.id]
    const group = id && groups.get(id)
    if (!group || isConversationArchived(root)) continue
    if (c.pendingAskCount > 0 && (!group.waiting || c.updatedAt > group.waiting.updatedAt)) group.waiting = c
    if (isConsultation(root)) continue
    if (c === root && (!group.recent || c.updatedAt > group.recent.updatedAt)) group.recent = c
    if (c.status === 'working') group.running++
  }
  return groups
}

export function useProjectSummaries(directory?: ProjectDirectory) {
  const conversations = useConversations()
  return useMemo(() => summarize(directory, conversations), [directory, conversations])
}
