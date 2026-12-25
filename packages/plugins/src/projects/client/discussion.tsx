import type { ToolViewProps } from '@helmx/protocol/browser'
import { formatErrorMessage, useConversation, usePluginAction, usePluginContext, usePluginDocState } from '@helmx/plugin-client'
import { Button, TimelineRow, TimelineRowAction } from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.ts'
import type { DiscussionDestination, DiscussionSuggestion } from '../discussion.ts'
import { useProjectEnvironmentCheck, useText } from './project-model.ts'

function isSuggestion(value: unknown): value is DiscussionSuggestion {
  if (!value || typeof value !== 'object') return false
  const meta = value as Partial<DiscussionSuggestion>
  return typeof meta.projectId === 'string' && Number.isSafeInteger(meta.conversationId)
    && typeof meta.title === 'string' && !!meta.title.trim() && meta.title.length <= 120
    && typeof meta.draft === 'string' && !!meta.draft.trim() && meta.draft.length <= 2000 && !meta.draft.trimStart().startsWith('/')
    && (meta.targetConversationId === undefined || Number.isSafeInteger(meta.targetConversationId))
}

export function DiscussionRow({ conversationId, input, presentationMeta, detail, status, isError }: ToolViewProps) {
  const t = useText()
  const label = t('Discussion suggestion', '讨论建议')
  if (isError || status === 'error') return <TimelineRow title={label} detail={detail} icon="x" error errorLabel={t('Suggestion failed', '建议生成失败')} />
  if (status === 'running') return <TimelineRow title={label} detail={detail} icon="loader" spinning />
  // Direct MCP and wrapped actions carry the same source-bound proposal in their structured input.
  const meta = presentationMeta ?? (input && typeof input === 'object' && 'input' in input ? input.input : input)
  // Forked history may contain proposals addressed to the source conversation.
  if (!isSuggestion(meta) || meta.conversationId !== conversationId) {
    return <TimelineRow title={label} detail={detail} icon="message-square" summary={t('Unavailable here', '当前会话不可用')} />
  }
  return <DiscussionActions proposal={meta} detail={detail} />
}

function DiscussionActions({ proposal, detail }: { proposal: DiscussionSuggestion; detail: ToolViewProps['detail'] }) {
  const t = useText()
  const ctx = usePluginContext()
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const { conversationId, projectId, targetConversationId, title, draft } = proposal
  const group = directory.data?.groups.find(g => g.id === projectId)
  const members = directory.data?.byConversation
  const problem = directory.status === 'loading' ? t('Checking project…', '正在核对项目…')
    : directory.error || (!group || members?.[conversationId] !== projectId ? t('Project membership changed', '项目归属已变更')
      : group.archived ? t('Project archived', '项目已归档') : undefined)
  const canResume = !problem && targetConversationId !== undefined && members?.[targetConversationId] === projectId
  const { summary: source } = useConversation(problem ? undefined : conversationId, { includeLive: false, includeDetail: false })
  const { summary: target } = useConversation(canResume ? targetConversationId : undefined, { includeLive: false, includeDetail: false })
  const check = useProjectEnvironmentCheck()
  const profileId = group?.profileId ?? source?.profileId
  // Hook-level callbacks see the current directory and node catalog even when the response was delayed.
  const action = usePluginAction<DiscussionDestination>({ notifyError: true, onSuccess: result => {
    if (problem || !group || result.projectId !== projectId || result.conversationId !== conversationId) return
    if (result.targetConversationId !== undefined) {
      if (canResume && result.targetConversationId === targetConversationId) ctx.openScreen(`conversation:${targetConversationId}`)
      return
    }
    if (profileId !== result.profileId || group.nodeId !== result.nodeId || group.cwd !== result.cwd) {
      ctx.notify(t('Project settings changed. Try again.', '项目设置已变更，请重试。'), 'warning')
      return
    }
    const issue = check(result.profileId, result.nodeId)
    if (issue) { ctx.notify(issue, 'error'); return }
    try {
      ctx.openAgentStandby(result.profileId, {
        draftScope: { pluginId: ctx.pluginId, id: projectId }, nodeId: result.nodeId, cwd: result.cwd,
        appendText: result.draft, references: [result.reference], onlyIfEmpty: true,
      })
    } catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
  } })
  const open = (resume: boolean) => {
    void action.run('suggest_discussion', {
      projectId, conversationId, title, draft, ...(resume && { targetConversationId }),
    }, { key: resume ? 'resume' : 'new' })
  }
  const description = targetConversationId && !canResume ? t('Original conversation unavailable', '原会话不可用')
    : [group?.label, canResume ? target?.profileId : profileId, draft.replace(/\s+/g, ' ').slice(0, 140)].filter(Boolean).join(' · ')
  return <TimelineRow title={problem ? t('Discussion suggestion', '讨论建议') : canResume ? target?.title || `#${targetConversationId}` : title} detail={detail} icon="message-square"
    summary={problem || description} stacked actions={directory.error ? <TimelineRowAction>
      <Button variant="inline" size="xs" onClick={directory.retry}>{t('Retry', '重试')}</Button>
    </TimelineRowAction> : problem ? undefined : <>
      <TimelineRowAction><Button size="xs" variant={canResume ? 'ghost' : 'secondary'} disabled={action.pending} pending={action.pendingKey === 'new'}
        onClick={() => open(false)}>{targetConversationId ? t('Start new', '另开会话') : t('Start discussion', '进入独立讨论')}</Button></TimelineRowAction>
      {canResume && <TimelineRowAction><Button size="xs" variant="secondary" disabled={action.pending} pending={action.pendingKey === 'resume'}
        onClick={() => open(true)}>{t('Continue', '继续讨论')}</Button></TimelineRowAction>}
    </>} />
}
