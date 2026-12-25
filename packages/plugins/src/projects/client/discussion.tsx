import { useRef } from 'react'
import type { ToolViewProps } from '@helmx/protocol/browser'
import { formatErrorMessage, useConversation, usePluginAction, usePluginContext, usePluginDocState } from '@helmx/plugin-client'
import { Button, TimelineRow, TimelineRowAction } from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.ts'
import type { DiscussionDestination, DiscussionSuggestion } from '../discussion.ts'
import { useProjectComparison, useProjectConversationLink, useProjectEnvironmentCheck, useText } from './project-model.ts'

type Topic = DiscussionSuggestion['suggestions'][number]

function isSuggestion(value: unknown): value is DiscussionSuggestion {
  if (!value || typeof value !== 'object') return false
  const meta = value as Partial<DiscussionSuggestion>
  return typeof meta.projectId === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(meta.projectId)
    && typeof meta.conversationId === 'number' && Number.isSafeInteger(meta.conversationId) && meta.conversationId > 0
    && Object.keys(meta).every(k => ['projectId', 'conversationId', 'suggestions'].includes(k))
    && Array.isArray(meta.suggestions) && meta.suggestions.length >= 1 && meta.suggestions.length <= 5
    && meta.suggestions.every(item => item && typeof item === 'object'
      && Object.keys(item).every(k => ['title', 'draft', 'targetConversationId'].includes(k))
      && typeof item.title === 'string' && !!item.title.trim() && item.title.length <= 120 && !/[\x00-\x1f\x7f]/.test(item.title)
      && typeof item.draft === 'string' && !!item.draft.trim() && item.draft.length <= 2000 && !item.draft.trimStart().startsWith('/')
      && (item.targetConversationId === undefined || (Number.isSafeInteger(item.targetConversationId)
        && item.targetConversationId > 0 && item.targetConversationId !== meta.conversationId)))
}

export function DiscussionRow({ conversationId, callId, input, presentationMeta, detail, status, isError }: ToolViewProps) {
  const t = useText()
  const label = t('Discussion suggestions', '讨论建议')
  if (isError || status === 'error') return <TimelineRow title={label} detail={detail} icon="x" error errorLabel={t('Suggestion failed', '建议生成失败')} />
  if (status === 'running') return <TimelineRow title={label} detail={detail} icon="loader" spinning />
  // Direct MCP and wrapped actions carry the same source-bound proposal in their structured input.
  const meta = presentationMeta ?? (input && typeof input === 'object' && 'input' in input ? input.input : input)
  if (!isSuggestion(meta) || meta.conversationId !== conversationId) {
    return <TimelineRow title={label} detail={detail} icon="message-square" summary={t('Unavailable here', '当前会话不可用')} />
  }
  return <DiscussionActions key={callId} proposal={meta} detail={detail} />
}

function DiscussionActions({ proposal, detail }: { proposal: DiscussionSuggestion; detail: ToolViewProps['detail'] }) {
  const t = useText()
  const ctx = usePluginContext()
  const split = useProjectComparison()
  const jump = useProjectConversationLink()
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const { conversationId, projectId, suggestions } = proposal
  const group = directory.data?.groups.find(g => g.id === projectId)
  const members = directory.data?.byConversation
  const problem = directory.status === 'loading' ? t('Checking project…', '正在核对项目…')
    : directory.error || (!group || members?.[conversationId] !== projectId ? t('Project membership changed', '项目归属已变更')
      : group.archived ? t('Project archived', '项目已归档') : undefined)
  const { summary: source } = useConversation(problem ? undefined : conversationId, { includeLive: false, includeDetail: false })
  const check = useProjectEnvironmentCheck()
  const profileId = group?.profileId ?? source?.profileId
  const selected = useRef<Topic | undefined>(undefined)
  // One action serializes choices across the group. Its callback sees current membership and node availability.
  const action = usePluginAction<DiscussionDestination>({ notifyError: true, onSuccess: result => {
    const choice = selected.current
    const item = result.suggestions[0]
    if (problem || !group || result.projectId !== projectId || result.conversationId !== conversationId
      || !choice || !item || result.suggestions.length !== 1 || item.targetConversationId !== choice.targetConversationId
      || item.title !== choice.title.trim() || item.draft !== choice.draft.trim()) return
    if (item.targetConversationId !== undefined) {
      if (members?.[item.targetConversationId] === projectId) jump(`conversation:${item.targetConversationId}`)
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
        ...(split && { split }), draftScope: { pluginId: ctx.pluginId, id: projectId }, nodeId: result.nodeId, cwd: result.cwd,
        appendText: item.draft, references: [result.reference], onlyIfEmpty: true,
      })
    } catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
  } })
  const label = t('Discussion suggestions', '讨论建议')
  if (problem) return <TimelineRow title={label} icon="message-square" detail={detail} summary={problem} actions={directory.error && <TimelineRowAction>
    <Button variant="inline" size="xs" onClick={directory.retry}>{t('Retry', '重试')}</Button>
  </TimelineRowAction>} />
  const multiple = suggestions.length > 1
  const [pendingIndex, pendingMode] = action.pendingKey?.split('/') ?? []
  return <div role="group" aria-label={label}>
    {multiple && <TimelineRow title={`${label} · ${suggestions.length}`} detail={detail} icon="message-square" summary={group?.label} />}
    {suggestions.map((item, index) => <TopicRow key={index} item={item} detail={multiple ? undefined : detail}
      canResume={item.targetConversationId !== undefined && members?.[item.targetConversationId] === projectId}
      pending={action.pending} pendingKey={pendingIndex === String(index) ? pendingMode : undefined}
      open={resume => {
        if (selected.current) return
        const choice = resume ? item : { title: item.title, draft: item.draft }
        selected.current = choice
        void action.run('suggest_discussion', { projectId, conversationId, suggestions: [choice] }, { key: `${index}/${resume ? 'resume' : 'new'}` })
          .finally(() => { selected.current = undefined })
      }} />)}
  </div>
}

function TopicRow({ item, detail, canResume, pending, pendingKey, open }: {
  item: Topic; detail: ToolViewProps['detail']; canResume: boolean; pending: boolean; pendingKey?: string; open: (resume: boolean) => void
}) {
  const t = useText()
  const { title, draft, targetConversationId } = item
  const { summary: target } = useConversation(canResume ? targetConversationId : undefined, { includeLive: false, includeDetail: false })
  const destination = targetConversationId && (canResume ? target?.title || `#${targetConversationId}` : t('Original conversation unavailable', '原会话不可用'))
  return <TimelineRow title={title} detail={detail} icon={detail ? 'message-square' : undefined} stacked
    summary={[destination !== title && destination, draft.replace(/\s+/g, ' ').slice(0, 140)].filter(Boolean).join(' · ')} actions={<>
      <TimelineRowAction><Button size="xs" variant={canResume ? 'ghost' : 'secondary'} disabled={pending} pending={pendingKey === 'new'}
        onClick={() => open(false)}>{targetConversationId ? t('Start new', '另开会话') : t('Start discussion', '开始讨论')}</Button></TimelineRowAction>
      {canResume && <TimelineRowAction><Button size="xs" variant="secondary" disabled={pending} pending={pendingKey === 'resume'}
        onClick={() => open(true)}>{t('Continue', '继续讨论')}</Button></TimelineRowAction>}
    </>} />
}
