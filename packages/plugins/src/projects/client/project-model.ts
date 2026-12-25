import { useMemo } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { formatErrorMessage, isConversationArchived, useConversations, useEnvironmentCheck, usePluginContext, usePluginLocale, useScreenParams } from '@helmx/plugin-client'
import type { Project, ProjectDirectory, ProjectResource } from '../contracts.ts'

export const projectsTarget = 'screen:builtin:projects/projects'
export const projectTarget = (id: string) => `${projectsTarget}?projectId=${encodeURIComponent(id)}`
export const projectHomeTarget = (id: string, dialog?: 'settings' | 'attach' | `conversation-${number}`) =>
  `${projectTarget(id)}&tab=home${dialog ? `&dialog=${dialog}` : ''}`
export const projectConversationsTarget = (id: string, bucket?: 'needs_attention' | 'running') =>
  `overview?scope=${encodeURIComponent(`groups:builtin:projects/directory/${id}`)}&fixed=1${bucket ? `&bucket=${bucket}&source=all` : ''}`

export type Workspace = Extract<ProjectResource, { kind: 'workspace' }>
export type Text = (en: string, zh: string) => string

export function useText(): Text {
  const locale = usePluginLocale()
  return (en, zh) => locale === 'zh-CN' ? zh : en
}

export function useProjectLink() {
  const ctx = usePluginContext()
  return useScreenParams()?.isSplit ? ctx.openSplitScreen : ctx.openScreen
}

export function useProjectStandby(project: Project | undefined, selected?: Workspace) {
  const ctx = usePluginContext()
  const t = useText()
  const split = useScreenParams()?.isSplit
  const check = useEnvironmentCheck()
  const workspace = selected ?? project?.resources.find((r): r is Workspace => r.kind === 'workspace' && r.id === project.defaultWorkspaceId)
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
  mainId?: number
  count: number
  recent?: ConversationSummary
  waiting?: ConversationSummary
  running: number
}

export function verifiedMain(group: ProjectDirectory['groups'][number], directory: ProjectDirectory, main?: ConversationSummary) {
  if (!group.archived && main && main.id === group.mainConversationId && directory.byConversation[main.id] === group.id
    && main.parentConversationId === undefined && !isConversationArchived(main)) return main.id
}

// The catalog needs a recent conversation and an approval target without querying every project.
function summarize(directory: ProjectDirectory | undefined, conversations: ConversationSummary[]) {
  const groups = new Map<string, ProjectSummary>()
  if (!directory) return groups
  for (const id of Object.values(directory.byConversation)) {
    const group = groups.get(id) ?? { count: 0, running: 0 }
    group.count++
    groups.set(id, group)
  }
  const byId = new Map(conversations.map(c => [c.id, c]))
  for (const entry of directory.groups) {
    const group = groups.get(entry.id)
    if (group && entry.mainConversationId) group.mainId = verifiedMain(entry, directory, byId.get(entry.mainConversationId))
  }
  for (const c of conversations) {
    let root = c
    const seen = new Set<number>()
    while (root.parentConversationId !== undefined && !seen.has(root.id)) {
      seen.add(root.id)
      const parent = byId.get(root.parentConversationId)
      if (!parent) break
      root = parent
    }
    const id = directory.byConversation[root.id]
    const group = id && groups.get(id)
    if (!group || isConversationArchived(root)) continue
    if (c === root && (!group.recent || c.updatedAt > group.recent.updatedAt)) group.recent = c
    if (c.pendingAskCount > 0 && (!group.waiting || c.updatedAt > group.waiting.updatedAt)) group.waiting = c
    if (c.status === 'working') group.running++
  }
  return groups
}

export function useProjectSummaries(directory?: ProjectDirectory) {
  const conversations = useConversations()
  return useMemo(() => summarize(directory, conversations), [directory, conversations])
}
