import type { ToolViewProps } from '@helmx/protocol/browser'
import { formatErrorMessage, useConversation, useHostNodes, useHostProfiles, usePluginAction, usePluginContext, usePluginDocState } from '@helmx/plugin-client'
import { Button, TimelineRow, TimelineRowAction } from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.ts'
import type { DiscussionDestination, DiscussionSuggestion } from '../discussion.ts'
import { nodeIssue, useText } from './project-model.ts'

function isSuggestion(meta: ToolViewProps['presentationMeta']): meta is DiscussionSuggestion {
  return !!meta && typeof meta.projectId === 'string' && Number.isSafeInteger(meta.conversationId)
    && typeof meta.title === 'string' && typeof meta.draft === 'string'
    && (meta.targetConversationId === undefined || Number.isSafeInteger(meta.targetConversationId))
}

export function DiscussionRow({ conversationId, presentationMeta: meta, detail, status, isError }: ToolViewProps) {
  const t = useText()
  const label = t('Discussion suggestion', '讨论建议')
  if (isError || status === 'error') return <TimelineRow title={label} detail={detail} icon="x" error errorLabel={t('Suggestion failed', '建议生成失败')} />
  if (status === 'running') return <TimelineRow title={label} detail={detail} icon="loader" spinning />
  // Forked history may contain proposals addressed to the source conversation.
  if (!isSuggestion(meta) || meta.conversationId !== conversationId) {
    return <TimelineRow title={label} detail={detail} icon="message-square" summary={t('Unavailable here', '当前会话不可用')} />
  }
  return <DiscussionActions proposal={meta} detail={detail} />
}

function DiscussionActions({ proposal, detail }: { proposal: DiscussionSuggestion; detail: ToolViewProps['detail'] }) {
  const t = useText()
  const ctx = usePluginContext()
  const action = usePluginAction<DiscussionDestination>({ notifyError: true })
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const { conversationId, projectId, targetConversationId, title, draft } = proposal
  const group = directory.data?.groups.find(g => g.id === projectId)
  const members = directory.data?.byConversation
  const { summary: source } = useConversation(conversationId, { includeLive: false, includeDetail: false })
  const { summary: target } = useConversation(targetConversationId, { includeLive: false, includeDetail: false })
  const profiles = useHostProfiles()
  const nodes = useHostNodes()
  const profileId = group?.profileId ?? source?.profileId
  const canResume = targetConversationId !== undefined && members?.[targetConversationId] === projectId
  const problem = directory.status === 'loading' ? t('Checking project…', '正在核对项目…')
    : directory.error || (!group || members?.[conversationId] !== projectId ? t('Project membership changed', '项目归属已变更')
      : group.archived ? t('Project archived', '项目已归档') : undefined)

  const open = (resume: boolean) => {
    // Use fresh membership and defaults. A stale target must never silently become a new conversation.
    void action.run('suggest_discussion', {
      projectId, conversationId, title, draft, ...(resume && { targetConversationId }),
    }, { key: resume ? 'resume' : 'new', onSuccess: result => {
      if (resume) { ctx.openScreen(result.target); return }
      const profile = profiles?.find(p => p.id === result.profileId)
      const nodeId = result.nodeId ?? profile?.nodeId
      const issue = profiles && !profile ? t('Profile unavailable', '角色不可用') : nodeId && nodeIssue(nodes, nodeId, t)
      if (issue) { ctx.notify(issue, 'error'); return }
      try {
        ctx.openAgentStandby(result.profileId, {
          draftScope: { pluginId: ctx.pluginId, id: projectId }, nodeId: result.nodeId, cwd: result.cwd,
          appendText: result.draft, references: [result.reference], onlyIfEmpty: true,
        })
      } catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
    } })
  }
  const description = targetConversationId && !canResume ? t('Original conversation unavailable', '原会话不可用')
    : [group?.label, canResume ? target?.profileId : profileId, draft.replace(/\s+/g, ' ').slice(0, 140)].filter(Boolean).join(' · ')
  return <TimelineRow title={canResume ? target?.title || `#${targetConversationId}` : title} detail={detail} icon="message-square"
    summary={problem || description} stacked actions={directory.error ? <TimelineRowAction>
      <Button variant="inline" size="xs" onClick={directory.retry}>{t('Retry', '重试')}</Button>
    </TimelineRowAction> : problem ? undefined : <>
      <TimelineRowAction><Button size="xs" variant={canResume ? 'ghost' : 'secondary'} disabled={action.pending} pending={action.pendingKey === 'new'}
        onClick={() => open(false)}>{targetConversationId ? t('Start new', '另开会话') : t('Start discussion', '进入独立讨论')}</Button></TimelineRowAction>
      {canResume && <TimelineRowAction><Button size="xs" variant="secondary" disabled={action.pending} pending={action.pendingKey === 'resume'}
        onClick={() => open(true)}>{t('Continue', '继续讨论')}</Button></TimelineRowAction>}
    </>} />
}
