import type { ToolViewProps } from '@helmx/protocol/browser'
import { usePluginContext, usePluginLocale, usePlugins, useToolActivity } from '@helmx/plugin-client'
import { TimelineRow } from '@helmx/ui'

export function MemoryUpdateRow({ callId, status, isError, presentationMeta: meta, detail }: ToolViewProps) {
  const ctx = usePluginContext()
  const zh = usePluginLocale() === 'zh-CN'
  const { plugins } = usePlugins()
  const running = status === 'running'
  useToolActivity(callId, running)
  const failed = isError || status === 'error'
  const projectId = typeof meta?.projectId === 'string' ? meta.projectId : undefined
  const scopeLabel = projectId ? zh ? '项目记忆' : 'Project memory' : zh ? '角色记忆' : 'Profile memory'
  const title = failed ? (zh ? '更新记忆失败' : 'Memory update failed') : running || !meta ? (zh ? '更新记忆' : 'Update memory')
    : `${scopeLabel}${meta.changed ? (zh ? '已更新' : ' updated') : (zh ? '未变化' : ' unchanged')}`
  const navigation = projectId && !failed && plugins.some(p => p.id === 'builtin:projects' && p.enabled) ? {
    label: zh ? '查看项目记忆' : 'View project memory',
    onClick: () => ctx.openScreen(`screen:builtin:projects/projects?projectId=${encodeURIComponent(projectId)}&tab=resources`),
  } : undefined
  return <TimelineRow title={title} icon={failed ? 'x' : 'brain'} detail={detail} error={failed} errorLabel={failed ? title : undefined}
    summary={typeof meta?.target === 'string' ? meta.target : undefined} navigation={navigation} spinning={running} />
}
