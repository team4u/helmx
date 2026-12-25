import { useCallback, useEffect, useState } from 'react'
import { formatErrorMessage, useHostNodes, useHostProfiles, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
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

export interface Query<T> {
  data?: T
  error?: string
  retry: () => void
}

// A new identity (including search text and page) must never render the previous result.
// Refreshing the same identity keeps the list and any in-progress edits mounted.
export function useQuery<T>(action: string, input: object, options: {
  revision?: string | number; pluginId?: string; delay?: number; enabled?: boolean
} = {}): Query<T> {
  const { callAction } = usePluginContext()
  const { revision, pluginId, delay = 0, enabled = true } = options
  const body = JSON.stringify(input)
  const key = `${pluginId}/${action}/${body}`
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>()
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt(n => n + 1), [])
  useEffect(() => {
    if (!enabled) return
    let active = true
    const load = async () => {
      try {
        const data = await callAction(action, JSON.parse(body), pluginId ? { pluginId } : undefined) as T
        if (active) setResult({ key, data })
      } catch (error) {
        if (active) setResult({ key, error: formatErrorMessage(error) })
      }
    }
    const timeout = delay ? setTimeout(load, delay) : undefined
    if (!delay) void load()
    return () => { active = false; clearTimeout(timeout) }
  }, [action, body, key, callAction, pluginId, revision, attempt, delay, enabled])
  return { ...(result?.key === key ? result : {}), retry }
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

export function useProjectStandby(project: Project | undefined, selected?: Workspace) {
  const ctx = usePluginContext()
  const t = useText()
  const check = useProjectEnvironmentCheck()
  const workspace = selected ?? project?.resources.find((r): r is Workspace => r.kind === 'workspace' && r.id === project.defaultWorkspaceId)
  let issue: string | undefined
  if (!project || project.archivedAt !== undefined) issue = t('Archived', '已归档')
  else if (project.defaultWorkspaceId && !workspace) issue = t('Default directory unavailable', '默认工作目录不可用')
  else issue = check(project.defaultProfileId, workspace?.nodeId)
  const open = (cwd?: string) => {
    if (!project || issue) return
    const options = {
      ...(workspace ? { nodeId: workspace.nodeId, cwd: cwd ?? workspace.cwd } : {}),
      draftScope: { pluginId: 'builtin:projects', id: project.id } as const,
    }
    try { ctx.openAgentStandby(project.defaultProfileId, options) }
    catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
  }
  return { open, issue }
}
