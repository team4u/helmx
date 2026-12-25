import { useState } from 'react'
import type { TimelineRendererProps, ToolViewProps } from '@helmx/protocol/browser'
import { useConversation, usePluginDocState, usePluginLocale, usePluginQuery } from '@helmx/plugin-client'
import { Button, IconButton, resolveLocalizedText, StatusLight, TimelineDetail, TimelineRow, TimelineRowAction, ToolDetailText } from '@helmx/ui'
import type { ProjectDirectory } from '../contracts.ts'
import type { DispatchList } from '../dispatch-actions.ts'
import { questionLabel, useProjectConversationLink, useText } from './project-model.ts'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

// Wrapped calls return the action's serialized output. Only use it to locate a record in the project ledger.
function actionResult(result: unknown) {
  if (typeof result !== 'string') return record(result)
  try { return record(JSON.parse(result)) } catch { return {} }
}

function isConversationId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isProjectKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(value)
}

export function ProjectMessage({ entry, conversationId }: TimelineRendererProps) {
  const t = useText()
  const data = record(entry.data), meta = record(data.meta)
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const report = meta.renderer === 'projects:report'
  const text = typeof data.text === 'string' ? data.text : ''
  const title = report ? t('Project report', '项目回报') : t('Project request', '项目委托')
  return <>
    <WorkCard conversationId={conversationId} meta={meta} report={report} incoming title={title}
      detail={{ label: t('Message details', '消息详情'), onOpen: setTrigger }} />
    {trigger && <TimelineDetail trigger={trigger} title={title} onClose={() => setTrigger(null)}><ToolDetailText text={text} /></TimelineDetail>}
  </>
}

export function ProjectDispatchRow(props: ToolViewProps) {
  const t = useText()
  const failed = props.isError || props.status === 'error'
  const report = props.toolName.endsWith('projects_report') || record(props.input).actionId === 'builtin:projects.report'
  const title = report ? t('Project report', '项目回报') : t('Project request', '项目委托')
  if (failed) return <TimelineRow title={title} icon="x" error detail={props.detail}
    errorLabel={report ? t('Report failed', '回报失败') : t('Dispatch failed', '转交失败')}
    summary={typeof props.result === 'string' ? props.result.split('\n')[0] : undefined} />
  if (props.status === 'running') return <TimelineRow title={title} icon="loader" spinning detail={props.detail} />
  return <WorkCard conversationId={props.conversationId} title={title} detail={props.detail} incoming={false} report={report}
    meta={props.presentationMeta ?? actionResult(props.result)} />
}

function WorkCard({ conversationId, title, detail, incoming, report, meta }: {
  conversationId: number; title: string; detail: ToolViewProps['detail']; incoming: boolean; report: boolean; meta: Readonly<Record<string, unknown>>
}) {
  const t = useText()
  const locale = usePluginLocale()
  const jump = useProjectConversationLink()
  const directory = usePluginDocState<ProjectDirectory>('directory')
  const { projectId, dispatchId, sourceConversationId: source, targetConversationId: target, reportId } = meta
  const members = directory.data?.byConversation
  // A report may be routed to a replacement main conversation after the original sender has left.
  const owner = incoming ? (report ? meta.recipientConversationId : target) : (report ? target : source)
  const allowed = directory.status === 'ready' && isProjectKey(projectId) && isProjectKey(dispatchId) && isConversationId(source) && isConversationId(target)
    && owner === conversationId && members?.[conversationId] === projectId && members[target] === projectId
    && (report ? isProjectKey(reportId) : members[source] === projectId)
  const query = usePluginQuery<DispatchList>('dispatches', { projectId, dispatchId, limit: 1 }, {
    enabled: allowed, revision: directory.data?.revision,
  })
  const task = query.data?.dispatches.find(d => d.projectId === projectId && d.dispatchId === dispatchId
    && d.sourceConversationId === source && d.targetConversationId === target)
  const receipt = report ? task?.reports.find(r => r.reportId === reportId && (!incoming || r.recipientConversationId === conversationId))
    : task?.reports.at(-1)
  const verified = allowed && task && (!report || receipt !== undefined)
  const recipient = receipt?.delivery === 'delivered' ? receipt.recipientConversationId : undefined
  const peer = report ? (incoming ? target : recipient) : (incoming ? source : target)
  const destination = verified && isConversationId(peer) && members?.[peer] === projectId ? peer : undefined
  const { summary: worker, pendingAsks, live } = useConversation(verified ? task.targetConversationId : undefined, { includeDetail: false })
  const { summary: other } = useConversation(destination === target ? undefined : destination, { includeDetail: false, includeLive: false })
  const icon = report ? 'message-square' : 'arrow-right'
  if (!verified || query.error) {
    const error = directory.error || query.error
    const loading = directory.status === 'loading' || (allowed && !query.ready)
    return <TimelineRow title={title} icon={icon} detail={detail} summary={error || (loading ? t('Checking request…', '正在核对委托…') : t('Unavailable here', '当前会话不可用'))}
      actions={error && <TimelineRowAction><Button variant="inline" size="xs" onClick={directory.error ? directory.retry : query.retry}>{t('Retry', '重试')}</Button></TimelineRowAction>} />
  }

  const ask = pendingAsks[0]
  const state = worker?.pendingAskCount || ask ? 'blocked' : worker?.status
  const status = state && ({
    blocked: t('Waiting for input', '等待答复'), working: t('Working', '进行中'), idle: t('Idle', '空闲'),
    done: t('Turn ended', '本轮结束'), error: t('Error', '异常'),
  })[state]
  const progress = ask ? questionLabel(ask, locale) ?? resolveLocalizedText(ask.title, locale) : state === 'error' ? worker?.lastError
    : state === 'working' ? live?.text.trim().slice(-240) || worker?.doing : undefined
  const closed = !report && task.status === 'closed'
  // A delivered report has its own timeline entry. Keep the original request visible alongside it.
  const delivered = !report && receipt?.delivery === 'delivered' && receipt.recipientConversationId === conversationId
  const label = delivered ? t('Delegated', '已委托') : closed ? t('Request closed', '委托已关闭') : receipt?.kind === 'blocked' ? t('Blocker', '遇到阻塞')
    : receipt ? t('Result', '工作回报') : incoming ? t('Request', '收到委托') : t('Progress', '工作进展')
  const route = !destination || destination === target ? `#${target}`
    : report ? `#${target} → #${destination}` : `#${destination} → #${target}`
  const delivery = report && !incoming && receipt && (receipt.delivery === 'pending' ? t('Pending', '待投递')
    : receipt.delivery === 'stored' ? t('Saved', '已保存') : t('Delivered', '已送达'))
  const text = delivered ? task.text : receipt?.summary || task.error || (!closed && progress) || task.text
  const name = destination === target ? worker?.title : other?.title
  const entry = delivered ? undefined : receipt?.entryId
  const navigation = destination ? { label: t(`Open conversation #${destination}`, `打开会话 #${destination}`), onClick: () => jump(`conversation:${destination}`) } : undefined
  // Keep the row itself as the conversation link and the host's full detail dialog as a separate action.
  return <TimelineRow title={`${label} · ${route}`} icon={icon} stacked
    secondary={name && <span className="truncate">{name}</span>} summary={text.replace(/\s+/g, ' ').trim().slice(0, 240)}
    status={delivered ? undefined : [delivery, status].filter(Boolean).join(' · ') || undefined}
    statusLight={state && <StatusLight status={state} label={t(`Conversation #${target} · ${status}`, `会话 #${target} · ${status}`)} />}
    navigation={navigation} detail={navigation ? undefined : detail} actions={<>
      {entry !== undefined && <TimelineRowAction><Button size="xs" variant="inline" onClick={() => jump(`conversation:${target}?entry=${entry}`)}>{t('View source', '查看原文')}</Button></TimelineRowAction>}
      {navigation && detail && <TimelineRowAction><IconButton size="xs" icon="info" label={detail.label} aria-haspopup="dialog" onClick={event => detail.onOpen(event.currentTarget)} /></TimelineRowAction>}
    </>} />
}
