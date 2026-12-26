import { useCallback, useState, useSyncExternalStore } from 'react'
import type { DraftScope, TimelineRendererProps, ToolViewProps } from '@helmx/protocol/browser'
import { asRecord, isPosInt as isConversationId, truncateText, useConversation, usePluginClientHost, usePluginDocState, usePluginLocale } from '@helmx/plugin-client'
import { Button, IconButton, resolveLocalizedText, StatusLight, TimelineDetail, TimelineRow, TimelineRowAction, ToolDetailText } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { ScopeDirectory } from '../discussion.ts'
import type { DispatchList } from '../dispatch-actions.ts'
import { useDispatchQuery } from './dispatch-query.ts'
import { monitorsRequest } from './topic-model.ts'
import { useAttentionTarget } from './use-attention-target.ts'
import { decodeActionResult, questionLabel, reportSummary, useConversationLink, useText } from './model.ts'

const record = (value: unknown): Record<string, unknown> => asRecord(value) ?? {}

function isRecordId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

function isScope(value: unknown): value is DraftScope {
  const { pluginId, id } = record(value)
  return typeof pluginId === 'string' && pluginId.length > 0 && pluginId.length <= 128
    && typeof id === 'string' && id.length > 0 && id.length <= 128
}

export function CollaborationMessage({ entry, conversationId }: TimelineRendererProps) {
  const t = useText()
  const data = record(entry.data), meta = record(data.meta)
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const report = meta.renderer === 'collaboration:report'
  const requestId = report ? `collaboration:report:${meta.reportId}` : `collaboration:dispatch:${meta.dispatchId}`
  const valid = entry.kind === 'helmx.input' && data.id === requestId && data.origin === 'agent' && (report || meta.renderer === 'collaboration:dispatch')
  const text = typeof data.text === 'string' ? data.text : ''
  const title = report ? t('Report', '工作回报') : t('Request', '工作委托')
  return <>
    <WorkCard conversationId={conversationId} meta={valid ? meta : {}} report={report} incoming title={title}
      detail={{ label: t('Message details', '消息详情'), onOpen: setTrigger }} />
    {trigger && <TimelineDetail trigger={trigger} title={title} onClose={() => setTrigger(null)}><ToolDetailText text={text} /></TimelineDetail>}
  </>
}

export function DispatchRow(props: ToolViewProps) {
  const t = useText()
  const failed = props.isError || props.status === 'error'
  const report = props.toolName.endsWith('collaboration_report') || record(props.input).actionId === 'builtin:collaboration.report'
  const title = report ? t('Report', '工作回报') : t('Request', '工作委托')
  if (failed) return <TimelineRow title={title} icon="x" error detail={props.detail}
    errorLabel={report ? t('Report failed', '回报失败') : t('Dispatch failed', '转交失败')}
    summary={typeof props.result === 'string' ? props.result.split('\n')[0] : undefined} />
  if (props.status === 'running') return <TimelineRow title={title} icon="loader" spinning detail={props.detail} />
  // Wrapped calls return the action's serialized output. Only use it to locate a record in the dispatch ledger.
  return <WorkCard conversationId={props.conversationId} title={title} detail={props.detail} incoming={false} report={report}
    meta={props.presentationMeta ?? record(decodeActionResult(props.result))} />
}

type RowProps = {
  conversationId: number; title: string; detail: ToolViewProps['detail']; incoming: boolean; report: boolean; meta: Readonly<Record<string, unknown>>
}
type Task = DispatchList['dispatches'][number]
type VerifiedProps = RowProps & { task: Task; receipt?: Task['reports'][number] }
type Directory = { byConversation: Record<string, string>; groups: { id: string }[] }

function Unavailable({ row, issue }: { row: RowProps; issue?: { error?: string; retry: () => void } }) {
  const t = useText()
  return <TimelineRow title={row.title} icon={row.report ? 'message-square' : 'arrow-right'} detail={row.detail}
    summary={issue ? issue.error || t('Checking request…', '正在核对委托…') : t('Unavailable here', '当前会话不可用')}
    actions={issue?.error && <TimelineRowAction><Button variant="inline" size="xs" onClick={issue.retry}>{t('Retry', '重试')}</Button></TimelineRowAction>} />
}

// useConversation also retains detail and pending questions even with includeDetail=false.
function useRootTitle(id?: number) {
  const host = usePluginClientHost()
  const subscribe = useCallback((notify: () => void) => id ? host.subscribeConversationSummary(id, notify) : () => {}, [host, id])
  const read = () => {
    const summary = id ? host.getConversationSummary(id) : undefined
    return summary && summary.id === id && summary.parentConversationId === undefined ? summary.title : undefined
  }
  return useSyncExternalStore(subscribe, read, read)
}

function WorkCard(row: RowProps) {
  const host = usePluginClientHost()
  const authenticated = useSyncExternalStore(host.subscribeAuthenticated, host.getAuthenticated, host.getAuthenticated)
  const changes = usePluginDocState<CollaborationRevision>('revision')
  const { scope, dispatchId, sourceConversationId: source, targetConversationId: target, reportId } = row.meta
  const owner = row.incoming ? (row.report ? row.meta.recipientConversationId : target) : (row.report ? target : source)
  const viewer = useRootTitle(row.conversationId)
  if (!authenticated || viewer === undefined || !isRecordId(dispatchId) || !isConversationId(source) || !isConversationId(target)
    || source === target || owner !== row.conversationId || (row.report && !isRecordId(reportId)) || (scope !== undefined && !isScope(scope))) {
    return <Unavailable row={row} />
  }
  if (changes.status !== 'ready' || !changes.data) return <Unavailable row={row} issue={changes} />
  return <Lookup row={row} id={dispatchId} revision={changes.data} />
}

function matches(task: Task, meta: Readonly<Record<string, unknown>>) {
  if (meta.scope !== undefined && !isScope(meta.scope)) return false
  const scope = meta.scope
  return task.dispatchId === meta.dispatchId && task.sourceConversationId === meta.sourceConversationId
    && task.targetConversationId === meta.targetConversationId && task.scope?.pluginId === scope?.pluginId && task.scope?.id === scope?.id
}

function Lookup({ row, id, revision }: { row: RowProps; id: string; revision: CollaborationRevision }) {
  const query = useDispatchQuery(id, revision)
  const binding = usePluginDocState<ScopeDirectory | null>('scope-directory')
  if (!query.ready) return <Unavailable row={row} issue={query} />
  const task = query.data?.dispatches.find(d => matches(d, row.meta))
  if (!task) return <Unavailable row={row} />
  const receipt = row.report ? task.reports.find(r => r.reportId === row.meta.reportId && matches(task, r)
    && (!row.incoming || (r.delivery === 'delivered' && r.recipientConversationId === row.conversationId))) : undefined
  if (row.report && !receipt) return <Unavailable row={row} />
  if (binding.status !== 'ready') return <Unavailable row={row} issue={binding} />
  if (task.scope && binding.data?.pluginId !== task.scope.pluginId) return <Unavailable row={row} />
  const props = { ...row, task, receipt }
  return binding.data ? <DirectoryCard {...props} binding={binding.data} /> : <VerifiedCard {...props} />
}

function DirectoryCard({ binding, ...row }: VerifiedProps & { binding: ScopeDirectory }) {
  const directory = usePluginDocState<Directory>(binding.doc, binding.pluginId)
  if (directory.status !== 'ready' || !directory.data) return <Unavailable row={row} issue={directory} />
  const { byConversation, groups } = directory.data
  const { scope, targetConversationId } = row.task
  if (scope && (!groups.some(g => g.id === scope.id) || byConversation[targetConversationId] !== scope.id
    || byConversation[row.conversationId] !== scope.id)) return <Unavailable row={row} />
  return <VerifiedCard {...row} members={byConversation} />
}

function useProgress(task: Task, enabled: boolean): {
  label: string; light: string; text?: string; askId?: string; action?: { label: string; open: () => void }
} | undefined {
  const t = useText()
  const locale = usePluginLocale()
  const { summary: worker, pendingAsks } = useConversation(enabled ? task.targetConversationId : undefined, {
    includeDetail: false, includeLive: false,
  })
  const attention = useAttentionTarget(worker, task)
  if (!worker || !monitorsRequest(task, worker)) return
  if (attention) return attention
  if (worker.pendingAskCount) {
    // Other actions may independently request approval in the same conversation during this run.
    const ask = pendingAsks.find(a => a.conversationId === worker.id && a.status === 'pending' && a.kind === 'question'
      && a.ownerPluginId === 'core:ask_user' && worker.runStartedAt !== undefined && a.createdAt >= worker.runStartedAt)
    if (!ask) return { label: t('Waiting for input', '等待答复'), light: 'blocked' }
    const text = truncateText(questionLabel(ask, locale) ?? resolveLocalizedText(ask.title, locale), 100)
    return { label: t('Answer', '前往回答'), text, light: 'blocked', askId: ask.id }
  }
  if (worker.status === 'working') {
    const doing = worker.doing?.trim()
    return { label: t('Working', '进行中'), text: doing && doing !== 'thinking...' ? truncateText(doing, 72) : undefined, light: 'working' }
  }
}

function rowStatus(row: VerifiedProps, progress: ReturnType<typeof useProgress>, t: ReturnType<typeof useText>) {
  const { report, incoming, task, receipt } = row
  if (incoming) {
    if (!report) return t('Request received', '收到委托')
    return receipt?.kind === 'blocked' ? t('Blocker reported', '阻塞回报') : t('Report received', '已收到回报')
  }
  if (receipt) {
    const blocked = receipt.kind === 'blocked'
    const deliveredHere = !report && receipt.recipientConversationId === task.sourceConversationId
    const delivery = receipt.delivery === 'pending' ? t('Pending delivery', '待投递')
      : receipt.delivery === 'stored' ? t('Saved', '已保存')
      : deliveredHere ? (!blocked && t('Report received', '已收到回报'))
      : t(`Delivered to #${receipt.recipientConversationId}`, `已送达 #${receipt.recipientConversationId}`)
    const issue = receipt.automaticAsk && progress ? progress.label : blocked && t('Blocked', '遇到阻塞')
    return [issue, delivery].filter(Boolean).join(' · ')
  }
  switch (task.status) {
    case 'closed': return t('Closed', '已结束')
    case 'failed': return t('Dispatch failed', '委托失败')
    case 'preparing': return t('Preparing', '准备中')
    case 'sending': return t('Sending', '投递中')
    default: return progress?.label ?? (task.turnEnded ? t('Turn ended · Awaiting report', '本轮结束 · 等待回报') : t('Awaiting report', '等待回报'))
  }
}

function VerifiedCard(row: VerifiedProps & { members?: Record<string, string> }) {
  const { task, incoming, report, members, detail } = row
  const { sourceConversationId: source, targetConversationId: target } = task
  const t = useText()
  const jump = useConversationLink()
  const worker = useRootTitle(target)
  const latest = task.status === 'result' || task.status === 'blocked' ? task.reports.at(-1) : undefined
  // A direct request may cross groups. Only independent peers or verified members share progress.
  const monitor = !!members && !report && !incoming && !task.turnEnded && (!!task.scope || !!task.independent) && (task.status === 'pending' || latest?.automaticAsk === true)
    && members[source] === task.scope?.id && members[target] === task.scope?.id
  const progress = useProgress(task, worker !== undefined && monitor)
  const inactiveAsk = latest?.automaticAsk && progress?.light !== 'blocked'
  const receipt = report ? row.receipt : incoming || inactiveAsk ? undefined : latest
  const recipient = receipt?.delivery === 'delivered' ? receipt.recipientConversationId : undefined
  const peer = report ? (incoming ? target : recipient) : (incoming ? source : target)
  const other = useRootTitle(peer !== target && peer && (!task.scope || members?.[peer] === task.scope.id) ? peer : undefined)
  if (worker === undefined) return <Unavailable row={row} />
  const destination = peer === target ? worker : other
  const name = destination || (peer ? t(`Conversation #${peer}`, `会话 #${peer}`) : worker) || row.title
  const status = rowStatus({ ...row, receipt }, progress, t)
  const delegated = ['pending', 'blocked', 'result', 'closed'].includes(task.status)
  const label = report ? t('Report', '工作回报') : !incoming && delegated ? t('Delegated', '已委托') : undefined
  // Delivered results have their own message and source action in this conversation.
  const separate = !report && receipt?.kind === 'result' && recipient === source
  const update = progress?.text || (!separate && !receipt?.automaticAsk && receipt?.summary)
  const text = report && receipt ? reportSummary(receipt, t) : [update && truncateText(update, 120), task.text].filter(Boolean).join(' · ')
  const entry = separate ? undefined : receipt?.entryId
  const route = report ? `#${target}${recipient ? ` → #${recipient}` : ''}` : `#${source} → #${target}`
  const navigation = destination !== undefined && peer ? {
    label: t(`Open conversation #${peer}`, `打开会话 #${peer}`), onClick: () => jump(`conversation:${peer}`, progress?.askId ? { askId: progress.askId } : undefined),
  } : undefined
  return <TimelineRow title={truncateText(name, 18)} icon={report ? 'message-square' : 'arrow-right'} stacked
    secondary={label} summary={truncateText(text.replace(/\s+/g, ' ').trim(), 240)} status={status}
    tooltip={`${name} · ${route}\n${truncateText(report ? text : task.text, 500)}`}
    statusLight={progress?.light && <StatusLight status={progress.light} label={progress.label} />}
    navigation={navigation} detail={navigation ? undefined : detail} actions={<>
      {progress?.action && <TimelineRowAction><Button size="xs" variant="inline" onClick={progress.action.open}>{progress.action.label}</Button></TimelineRowAction>}
      {entry !== undefined && <TimelineRowAction><Button size="xs" variant="inline" onClick={() => jump(`conversation:${target}?entry=${entry}`)}>{t('View source', '查看原文')}</Button></TimelineRowAction>}
      {navigation && detail && <TimelineRowAction><IconButton size="xs" icon="info" label={detail.label} aria-haspopup="dialog" onClick={event => detail.onOpen(event.currentTarget)} /></TimelineRowAction>}
    </>} />
}
