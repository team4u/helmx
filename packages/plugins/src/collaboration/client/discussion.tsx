import { useRef } from 'react'
import type { ToolViewProps } from '@helmx/protocol/browser'
import { formatErrorMessage, useConversation, usePluginAction, usePluginContext, usePluginDocState, usePlugins } from '@helmx/plugin-client'
import { Button, TimelineRow, TimelineRowAction } from '@helmx/ui'
import type { DiscussionDestination, DiscussionProposal, DiscussionSuggestion } from '../discussion.ts'
import { useComparison, useConversationLink, useEnvironmentCheck, useText } from './model.ts'

type Topic = DiscussionSuggestion['suggestions'][number]

function isSuggestion(value: unknown): value is DiscussionSuggestion {
  if (!value || typeof value !== 'object') return false
  const meta = value as Partial<DiscussionSuggestion>
  return typeof meta.conversationId === 'number' && Number.isSafeInteger(meta.conversationId) && meta.conversationId > 0
    && Object.keys(meta).every(k => ['conversationId', 'suggestions'].includes(k))
    && Array.isArray(meta.suggestions) && meta.suggestions.length >= 1 && meta.suggestions.length <= 5
    && meta.suggestions.every(item => item && typeof item === 'object'
      && Object.keys(item).every(k => ['title', 'draft', 'targetConversationId'].includes(k))
      && typeof item.title === 'string' && !!item.title.trim() && item.title.length <= 120 && !/[\x00-\x1f\x7f]/.test(item.title)
      && typeof item.draft === 'string' && !!item.draft.trim() && item.draft.length <= 2000 && !item.draft.trimStart().startsWith('/')
      && (item.targetConversationId === undefined || (Number.isSafeInteger(item.targetConversationId)
        && item.targetConversationId > 0 && item.targetConversationId !== meta.conversationId)))
}

function sameTopic(item: Topic, choice: Topic) {
  return item.targetConversationId === choice.targetConversationId && item.title === choice.title.trim() && item.draft === choice.draft.trim()
}

// Native tools persist metadata. MCP and run_action serialize the action result, including the original scope.
function readProposal({ conversationId, presentationMeta, input, result }: ToolViewProps): DiscussionProposal | undefined {
  let raw: unknown = presentationMeta ?? result
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { return }
  }
  if (!raw || typeof raw !== 'object') return
  const { conversationId: source, suggestions, scope, directory } = raw as Partial<DiscussionProposal>
  const proposal = { conversationId: source, suggestions }
  if (!isSuggestion(proposal) || source !== conversationId) return
  if (directory !== undefined && (!directory || typeof directory.pluginId !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(directory.pluginId)
    || typeof directory.doc !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(directory.doc))) return
  if (scope !== null && (!scope || !directory || scope.pluginId !== directory.pluginId || typeof scope.id !== 'string' || !scope.id.trim() || scope.id.length > 128)) return
  if (!presentationMeta) {
    const args = input && typeof input === 'object' && 'input' in input ? input.input : input
    if (!isSuggestion(args) || args.conversationId !== source || args.suggestions.length !== proposal.suggestions.length
      || !args.suggestions.every((choice, i) => sameTopic(proposal.suggestions[i]!, choice))) return
  }
  return { ...proposal, scope, directory }
}

type Directory = {
  groups: { id: string; label: string; profileId?: string; nodeId?: string; cwd?: string; archived?: boolean }[]
  byConversation: Record<string, string>
}
type RowProps = { proposal: DiscussionProposal; detail: ToolViewProps['detail'] }

export function DiscussionRow(props: ToolViewProps) {
  const { callId, detail, status, isError } = props
  const t = useText()
  const { plugins } = usePlugins()
  const label = t('Discussion suggestions', '讨论建议')
  if (isError || status === 'error') return <TimelineRow title={label} detail={detail} icon="x" error errorLabel={t('Suggestion failed', '建议生成失败')} />
  if (status === 'running') return <TimelineRow title={label} detail={detail} icon="loader" spinning />
  const proposal = readProposal(props)
  const directory = proposal?.directory
  const provider = directory && plugins.find(p => p.id === directory.pluginId)
  if (proposal && directory && provider?.enabled && (!provider.status || provider.status === 'active') && !provider.error) {
    return <DirectoryRow key={callId} proposal={proposal} detail={detail} directory={directory} />
  }
  if (proposal?.scope === null) return <DiscussionActions key={callId} proposal={proposal} detail={detail} />
  return <TimelineRow title={label} detail={detail} icon="message-square" summary={t('Unavailable here', '当前会话不可用')} />
}

function DirectoryRow({ proposal, detail, directory }: RowProps & { directory: NonNullable<DiscussionProposal['directory']> }) {
  const t = useText()
  const { data, error, retry, status } = usePluginDocState<Directory>(directory.doc, directory.pluginId)
  const { conversationId, scope } = proposal
  const group = data?.groups.find(g => g.id === scope?.id)
  const problem = status === 'loading' ? t('Checking membership…', '正在核对归属…')
    : error || (!data || data.byConversation[conversationId] !== scope?.id || (scope && !group) ? t('Membership changed', '会话归属已变更')
      : group?.archived ? t('Archived', '已归档') : undefined)
  if (problem) return <TimelineRow title={t('Discussion suggestions', '讨论建议')} icon="message-square" detail={detail} summary={problem} actions={error && <TimelineRowAction>
    <Button variant="inline" size="xs" onClick={retry}>{t('Retry', '重试')}</Button>
  </TimelineRowAction>} />
  return <DiscussionActions proposal={proposal} detail={detail} group={group} members={data?.byConversation} />
}

function DiscussionActions({ proposal, detail, group, members }: RowProps & { group?: Directory['groups'][number]; members?: Directory['byConversation'] }) {
  const t = useText()
  const ctx = usePluginContext()
  const split = useComparison()
  const jump = useConversationLink()
  const { conversationId, scope, suggestions } = proposal
  const { summary: source } = useConversation(conversationId, { includeLive: false, includeDetail: false })
  const check = useEnvironmentCheck()
  const profileId = group?.profileId ?? source?.profileId
  const selected = useRef<Topic | undefined>(undefined)
  // One action serializes choices across the group. Its callback sees current membership and node availability.
  const action = usePluginAction<DiscussionDestination>({ notifyError: true, onSuccess: result => {
    const choice = selected.current
    const item = result.suggestions[0]
    if (result.conversationId !== conversationId || !choice || !item || result.suggestions.length !== 1 || !sameTopic(item, choice)) return
    if (result.scope?.pluginId !== scope?.pluginId || result.scope?.id !== scope?.id || result.scope === undefined) {
      ctx.notify(t('Membership changed', '会话归属已变更'), 'warning')
      return
    }
    if (item.targetConversationId !== undefined) {
      if (members?.[item.targetConversationId] === scope?.id) jump(`conversation:${item.targetConversationId}`)
      return
    }
    if (result.reference.provider !== ctx.pluginId || result.reference.target !== `conversation:${conversationId}`) return
    if (profileId !== result.profileId || group?.nodeId !== result.nodeId || group?.cwd !== result.cwd) {
      ctx.notify(t('Defaults changed. Try again.', '默认设置已变更，请重试。'), 'warning')
      return
    }
    const issue = check(result.profileId, result.nodeId)
    if (issue) { ctx.notify(issue, 'error'); return }
    try {
      ctx.openAgentStandby(result.profileId, {
        ...(split && { split }), ...(result.scope && { draftScope: result.scope }),
        ...(result.nodeId && { nodeId: result.nodeId, cwd: result.cwd }),
        appendText: item.draft, references: [result.reference], onlyIfEmpty: true,
      })
    } catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
  } })
  const label = t('Discussion suggestions', '讨论建议')
  const multiple = suggestions.length > 1
  const [pendingIndex, pendingMode] = action.pendingKey?.split('/') ?? []
  return <div role="group" aria-label={label}>
    {multiple && <TimelineRow title={`${label} · ${suggestions.length}`} detail={detail} icon="message-square" summary={group?.label} />}
    {suggestions.map((item, index) => <TopicRow key={index} item={item} showTarget={!!members} detail={multiple ? undefined : detail}
      canResume={item.targetConversationId !== undefined && members?.[item.targetConversationId] === scope?.id}
      pending={action.pending} pendingKey={pendingIndex === String(index) ? pendingMode : undefined}
      open={resume => {
        if (selected.current) return
        const choice = resume ? item : { title: item.title, draft: item.draft }
        selected.current = choice
        void action.run('suggest_discussion', { conversationId, suggestions: [choice] }, { key: `${index}/${resume ? 'resume' : 'new'}` })
          .finally(() => { selected.current = undefined })
      }} />)}
  </div>
}

function TopicRow({ item, detail, showTarget, canResume, pending, pendingKey, open }: {
  item: Topic; detail: ToolViewProps['detail']; showTarget: boolean; canResume: boolean; pending: boolean; pendingKey?: string; open: (resume: boolean) => void
}) {
  const t = useText()
  const { title, draft, targetConversationId } = item
  const { summary: target } = useConversation(canResume && showTarget ? targetConversationId : undefined, { includeLive: false, includeDetail: false })
  const destination = targetConversationId && (canResume ? target?.title || `#${targetConversationId}` : t('Original conversation unavailable', '原会话不可用'))
  return <TimelineRow title={title} detail={detail} icon={detail ? 'message-square' : undefined} stacked
    summary={[destination !== title && destination, draft.replace(/\s+/g, ' ').slice(0, 140)].filter(Boolean).join(' · ')} actions={<>
      <TimelineRowAction><Button size="xs" variant={canResume ? 'ghost' : 'secondary'} disabled={pending} pending={pendingKey === 'new'}
        onClick={() => open(false)}>{targetConversationId ? t('Start new', '另开会话') : t('Start discussion', '开始讨论')}</Button></TimelineRowAction>
      {canResume && <TimelineRowAction><Button size="xs" variant="secondary" disabled={pending} pending={pendingKey === 'resume'}
        onClick={() => open(true)}>{t('Continue', '继续讨论')}</Button></TimelineRowAction>}
    </>} />
}
