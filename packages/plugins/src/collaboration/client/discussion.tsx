import { useRef, useState } from 'react'
import type { ConversationSummary, DraftScope, ToolViewProps } from '@helmx/protocol/browser'
import { isPosInt, formatErrorMessage, useDirectoryMembership, type GroupMembershipLookup, useConversationSummaries, usePluginAction, usePluginContext, usePluginDocState } from '@helmx/plugin-client'
import { ActionCard, Button, HelmxIcon, TimelineRow, TimelineRowAction } from '@helmx/ui'
import type { DiscussionDestination, DiscussionProposal, DiscussionSuggestion, ScopeDirectory } from '../discussion.ts'
import { DiscussionDialog } from './project-discussion.tsx'
import type { Directory } from './topic-model.ts'
import { sameScope, useComparison, useConversationLink, useEnvironmentCheck, decodeActionResult, useText } from './model.ts'
import './discussion.css'

type Topic = DiscussionSuggestion['suggestions'][number]

function isSingleLine(value: unknown, maxLength: number) {
  return typeof value === 'string' && !!value.trim() && Array.from(value).length <= maxLength && !/[\x00-\x1f\x7f]/.test(value)
}

function isScope(value: unknown): value is DraftScope {
  if (!value || typeof value !== 'object') return false
  const scope = value as Partial<DraftScope>
  return Object.keys(value).length === 2 && isSingleLine(scope.pluginId, 128) && isSingleLine(scope.id, 128)
}

function isSuggestion(value: unknown): value is DiscussionSuggestion {
  if (!value || typeof value !== 'object') return false
  const meta = value as Partial<DiscussionProposal>
  return isPosInt(meta.conversationId)
    && Object.keys(meta).every(k => ['conversationId', 'suggestions', 'expectedScope'].includes(k))
    && (!('expectedScope' in meta) || meta.expectedScope === null || isScope(meta.expectedScope))
    && Array.isArray(meta.suggestions) && meta.suggestions.length >= 1 && meta.suggestions.length <= 5
    && meta.suggestions.every(item => item && typeof item === 'object'
      && Object.keys(item).every(k => ['title', 'description', 'draft', 'targetConversationId', 'targetScope'].includes(k))
      && (item.targetScope === undefined || isScope(item.targetScope))
      && isSingleLine(item.title, 120) && (item.description === undefined || isSingleLine(item.description, 240))
      && typeof item.draft === 'string' && !!item.draft.trim() && Array.from(item.draft).length <= 2000 && !item.draft.trimStart().startsWith('/')
      && (item.targetConversationId === undefined || (isPosInt(item.targetConversationId) && item.targetConversationId !== meta.conversationId)))
}

function sameTopic(item: Topic, choice: Topic) {
  return sameScope(item.targetScope, choice.targetScope) && item.targetConversationId === choice.targetConversationId && item.title === choice.title.trim()
    && item.description === choice.description?.trim() && item.draft === choice.draft.trim()
}

// Native tools persist metadata. MCP and run_action serialize the action result, including the original scope.
function readProposal({ conversationId, presentationMeta, input, result }: ToolViewProps): DiscussionProposal | undefined {
  const raw = decodeActionResult(presentationMeta ?? result)
  if (!raw || typeof raw !== 'object') return
  const { conversationId: source, suggestions, scope } = raw as Partial<DiscussionProposal>
  const proposal = { conversationId: source, suggestions }
  if (!isSuggestion(proposal) || source !== conversationId) return
  if (scope !== null && !isScope(scope)) return
  if (!presentationMeta || input !== undefined) {
    const args = input && typeof input === 'object' && 'input' in input ? input.input : input
    if (!isSuggestion(args) || args.conversationId !== source || args.suggestions.length !== proposal.suggestions.length
      || (args.expectedScope !== undefined && !sameScope(args.expectedScope, scope))
      || !args.suggestions.every((choice, i) => sameTopic(proposal.suggestions[i]!, choice))) return
  }
  return { ...proposal, scope }
}

type RowProps = { discuss: (topic: Topic) => void; entryId?: number; callId: string; proposal: DiscussionProposal; detail: ToolViewProps['detail'] }

export function DiscussionRow(props: ToolViewProps) {
  const { callId, detail, status, isError, inputEntryId: entryId } = props
  const t = useText()
  const label = t('Discussion suggestions', '讨论建议')
  if (isError || status === 'error') return <TimelineRow title={label} detail={detail} icon="x" error errorLabel={t('Suggestion failed', '建议生成失败')} />
  if (status === 'running') return <TimelineRow title={label} detail={detail} icon="loader" spinning />
  const proposal = readProposal(props)
  if (!proposal) return <TimelineRow title={label} detail={detail} icon="message-square" summary={t('Unavailable here', '当前会话不可用')} />
  return <ProposalRow key={callId} entryId={entryId} callId={callId} proposal={proposal} detail={detail} />
}

// Membership checks may replace the row. The open editor owns unsent text and local files until explicitly closed.
function ProposalRow(props: Omit<RowProps, 'discuss'>) {
  const [choice, select] = useState<Topic>()
  const { proposal, entryId, callId } = props
  return <>
    <SuggestionRow {...props} discuss={select} />
    {choice?.targetScope && <DiscussionDialog conversationId={proposal.conversationId} entryId={entryId} callId={callId}
      expectedScope={proposal.scope} text={choice.draft} targetScope={choice.targetScope} targetConversationId={choice.targetConversationId}
      close={() => select(undefined)} />}
  </>
}

function SuggestionRow(props: RowProps) {
  const { proposal, detail } = props
  const t = useText()
  const label = t('Discussion suggestions', '讨论建议')
  const binding = usePluginDocState<ScopeDirectory | null>('scope-directory')
  if (binding.status !== 'ready') return <TimelineRow title={label} detail={detail} icon="message-square" summary={binding.error ?? t('Checking membership…', '正在核对归属…')}
    actions={binding.error && <TimelineRowAction><Button variant="inline" size="xs" onClick={binding.retry}>{t('Retry', '重试')}</Button></TimelineRowAction>} />
  const directory = binding.data
  if (directory && (!proposal.scope || proposal.scope.pluginId === directory.pluginId)) return <DirectoryRow {...props} directory={directory} />
  if (!proposal.scope) return <StandaloneDiscussion {...props} />
  return <TimelineRow title={label} detail={detail} icon="message-square" summary={t('Unavailable here', '当前会话不可用')} />
}

function StandaloneDiscussion(props: RowProps) {
  const { conversationId, suggestions } = props.proposal
  const { byId } = useConversationSummaries([conversationId, ...suggestions.flatMap(item => item.targetConversationId ? [item.targetConversationId] : [])])
  const members: GroupMembershipLookup = id => {
    const state = byId.get(id)
    const summary = state?.summary
    return summary && !state?.loadError && summary.parentConversationId === undefined && !summary.hasGroupMembership ? null : undefined
  }
  const t = useText()
  if (members(conversationId) !== null) return <TimelineRow title={t('Discussion suggestions', '讨论建议')} icon="message-square" detail={props.detail}
    summary={t('Checking membership…', '正在核对归属…')} />
  return <DiscussionActions {...props} members={members} />
}

function DirectoryRow({ directory, ...props }: RowProps & { directory: ScopeDirectory }) {
  const t = useText()
  const { proposal, detail } = props
  const { data, error, retry, status } = usePluginDocState<Directory>(directory.doc, directory.pluginId)
  const { conversationId, scope } = proposal
  const membership = useDirectoryMembership(directory.pluginId, directory.doc, status === 'ready' ? data : undefined,
    [conversationId, ...proposal.suggestions.flatMap(item => item.targetConversationId ? [item.targetConversationId] : [])])
  const group = data?.groups.find(g => g.id === scope?.id)
  const problem = status === 'loading' || membership.pending ? t('Checking membership…', '正在核对归属…')
    : error || membership.error || (!data || membership.get(conversationId) !== (scope?.id ?? null) || (scope && !group) ? t('Membership changed', '会话归属已变更')
      : group?.archived ? t('Archived', '已归档') : undefined)
  if (problem) return <TimelineRow title={t('Discussion suggestions', '讨论建议')} icon="message-square" detail={detail} summary={problem} actions={(error || membership.error) && <TimelineRowAction>
    <Button variant="inline" size="xs" onClick={error ? retry : membership.retry}>{t('Retry', '重试')}</Button>
  </TimelineRowAction>} />
  return <DiscussionActions {...props} group={group} directory={data} binding={directory} members={membership.get} />
}

function DiscussionActions({ discuss, entryId, callId, proposal, detail, group, directory, binding, members }: RowProps & { group?: Directory['groups'][number]; directory?: Directory; binding?: ScopeDirectory; members?: GroupMembershipLookup }) {
  const t = useText()
  const ctx = usePluginContext()
  const split = useComparison()
  const jump = useConversationLink()
  const { conversationId, scope, suggestions } = proposal
  const targets = suggestions.map(item => {
    const id = item.targetConversationId
    const canResume = !item.targetScope && id !== undefined && members?.(id) === (scope?.id ?? null)
    return { item, canResume, summaryId: canResume && binding ? id : undefined }
  })
  const summaryIds = targets.flatMap(({ summaryId }) => summaryId === undefined ? [] : [summaryId])
  if (group?.profileId === undefined) summaryIds.push(conversationId)
  const { byId } = useConversationSummaries(summaryIds)
  const check = useEnvironmentCheck()
  const profileId = group?.profileId ?? byId.get(conversationId)?.summary?.profileId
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
      if (members?.(item.targetConversationId) === (scope?.id ?? null)) jump(`conversation:${item.targetConversationId}`)
      return
    }
    if (result.reference.provider !== ctx.pluginId || !new RegExp(`^conversation:${conversationId}(?:\\?entry=[1-9][0-9]*)?$`).test(result.reference.target ?? '')) {
      ctx.notify(t('Invalid source reference', '无法核实原会话引用'), 'error')
      return
    }
    if (!profileId || profileId !== result.profileId || group?.nodeId !== result.nodeId || group?.cwd !== result.cwd) {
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
  return <div className="collaboration-discussion" data-multiple={multiple || undefined} role="group" aria-label={label}>
    {multiple && <TimelineRow title={`${label} · ${suggestions.length}`} detail={detail} icon="message-square" summary={group?.label} />}
    {targets.map(({ item, canResume, summaryId }, index) => <TopicRow key={index} item={item} multiple={multiple} detail={multiple ? undefined : detail}
      target={summaryId === undefined ? undefined : byId.get(summaryId)?.summary}
      project={binding && binding.pluginId === item.targetScope?.pluginId ? directory?.groups.find(g => g.id === item.targetScope?.id && !g.archived)?.label : undefined}
      discuss={() => discuss(item)}
      canResume={canResume}
      pending={action.pending} pendingKey={pendingIndex === String(index) ? pendingMode : undefined}
      open={resume => {
        if (selected.current) return
        const choice = { ...item }
        if (!resume) delete choice.targetConversationId
        selected.current = choice
        void action.run('suggest_discussion', { conversationId, ...(!resume && { sourceCallId: callId, ...(entryId && { sourceEntryId: entryId }) }), suggestions: [choice] }, { key: `${index}/${resume ? 'resume' : 'new'}` })
          .finally(() => { selected.current = undefined })
      }} />)}
  </div>
}

function TopicRow({ item, project, discuss, multiple, detail, target, canResume, pending, pendingKey, open }: {
  item: Topic; project?: string; discuss: () => void; multiple: boolean; detail: ToolViewProps['detail']; target?: ConversationSummary; canResume: boolean; pending: boolean; pendingKey?: string; open: (resume: boolean) => void
}) {
  const t = useText()
  const { title, description, targetConversationId } = item
  const targetTitle = target?.title !== title && target?.title
  const destination = item.targetScope ? project || t('Project unavailable', '目标项目不可用') : targetConversationId !== undefined && (canResume
    ? `${t('Original conversation', '原会话')} · ${targetTitle || `#${targetConversationId}`}`
    : t('Original conversation unavailable', '原会话不可用'))
  return <ActionCard role="group" aria-label={title} title={title} detail={detail} icon={multiple ? undefined : 'message-square'}
    description={(description || destination) && <>
      {description && <span className="line-clamp-2">{description}</span>}
      {destination && <span className="text-muted truncate" title={destination}>{destination}</span>}
    </>}
    actions={item.targetScope ? <Button size="xs" variant="inline" aria-haspopup="dialog" disabled={pending || !project} onClick={discuss}>
      {t('Discuss separately', '单独讨论')}<HelmxIcon name="arrow-right" size={13} />
    </Button> : <>
      <Button size="xs" variant={canResume ? 'ghost' : 'inline'} disabled={pending} pending={pendingKey === 'new'} onClick={() => open(false)}>
        <span>{targetConversationId ? t('Start new', '另开会话') : t('Start discussion', '开始讨论')}</span>
        {!canResume && !pendingKey && <HelmxIcon name="arrow-right" size={13} />}
      </Button>
      {canResume && <Button size="xs" variant="inline" disabled={pending} pending={pendingKey === 'resume'} onClick={() => open(true)}>
        <span>{t('Continue', '继续讨论')}</span>
        {pendingKey !== 'resume' && <HelmxIcon name="arrow-right" size={13} />}
      </Button>}
    </>} />
}
