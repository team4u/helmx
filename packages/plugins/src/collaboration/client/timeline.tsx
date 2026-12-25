import { useState } from 'react'
import type { DraftScope, TimelineRendererProps, ToolViewProps } from '@helmx/protocol/browser'
import { useConversation, usePluginDocState, usePluginLocale, usePluginQuery } from '@helmx/plugin-client'
import { Button, IconButton, resolveLocalizedText, StatusLight, TimelineDetail, TimelineRow, TimelineRowAction, ToolDetailText } from '@helmx/ui'
import type { DispatchList } from '../dispatch-actions.ts'
import { questionLabel, useConversationLink, useText } from './model.ts'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

// Wrapped calls return the action's serialized output. Only use it to locate a record in the dispatch ledger.
function actionResult(result: unknown) {
  if (typeof result !== 'string') return record(result)
  try { return record(JSON.parse(result)) } catch { return {} }
}

function isConversationId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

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
  const text = typeof data.text === 'string' ? data.text : ''
  const title = report ? t('Report', '工作回报') : t('Request', '工作委托')
  return <>
    <WorkCard conversationId={conversationId} meta={data.id === requestId && data.origin === 'agent' ? meta : {}} report={report} incoming title={title}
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
  return <WorkCard conversationId={props.conversationId} title={title} detail={props.detail} incoming={false} report={report}
    meta={props.presentationMeta ?? actionResult(props.result)} />
}

function WorkCard({ conversationId, title, detail, incoming, report, meta }: {
  conversationId: number; title: string; detail: ToolViewProps['detail']; incoming: boolean; report: boolean; meta: Readonly<Record<string, unknown>>
}) {
  const t = useText()
  const locale = usePluginLocale()
  const jump = useConversationLink()
  const changes = usePluginDocState<{ revision: number }>('revision')
  const { scope, dispatchId, sourceConversationId: source, targetConversationId: target, reportId } = meta
  // The recipient can be a replacement main conversation. A fork must not inherit a live link.
  const owner = incoming ? (report ? meta.recipientConversationId : target) : (report ? target : source)
  const allowed = changes.status === 'ready' && isRecordId(dispatchId) && isConversationId(source) && isConversationId(target)
    && source !== target && owner === conversationId && (!report || isRecordId(reportId)) && (scope === undefined || isScope(scope))
  const query = usePluginQuery<DispatchList>('dispatches', { dispatchId, limit: 1 }, {
    enabled: allowed, revision: changes.data?.revision,
  })
  const task = allowed && query.ready ? query.data?.dispatches.find(d => d.dispatchId === dispatchId
    && d.sourceConversationId === source && d.targetConversationId === target
    && d.scope?.pluginId === scope?.pluginId && d.scope?.id === scope?.id) : undefined
  const receipt = report ? task?.reports.find(r => r.reportId === reportId
    && (!incoming || (r.delivery === 'delivered' && r.recipientConversationId === conversationId))) : incoming ? undefined : task?.reports.at(-1)
  const verified = task && (!report || receipt !== undefined)
  const recipient = receipt?.delivery === 'delivered' ? receipt.recipientConversationId : undefined
  const peer = report ? (incoming ? target : recipient) : (incoming ? source : target)
  const monitor = !!(verified && task.scope && !incoming && !report && !receipt && task.status === 'pending')
  const { summary: worker, pendingAsks, live, detail: history } = useConversation(verified ? task.targetConversationId : undefined, { includeDetail: false, includeLive: monitor })
  const { summary: other } = useConversation(verified && isConversationId(peer) && peer !== target ? peer : undefined, { includeDetail: false, includeLive: false })
  const icon = report ? 'message-square' : 'arrow-right'
  if (!verified || !worker || worker.parentConversationId !== undefined) {
    const error = changes.error || query.error
    const loading = changes.status === 'loading' || (allowed && !query.ready)
    return <TimelineRow title={title} icon={icon} detail={detail} summary={error || (loading ? t('Checking request…', '正在核对委托…') : t('Unavailable here', '当前会话不可用'))}
      actions={error && <TimelineRowAction><Button variant="inline" size="xs" onClick={changes.error ? changes.retry : query.retry}>{t('Retry', '重试')}</Button></TimelineRowAction>} />
  }

  // Never put a different turn’s live text, question or error into the sender's timeline.
  const latestInput = monitor && !history?.newerCursor && history?.entries.findLast(e => e.kind === 'helmx.input' || e.kind === 'pi.user')
  const current = latestInput && record(latestInput.data).id === `collaboration:dispatch:${dispatchId}` && history?.lastEntryId === worker.lastEntryId
  const ask = current && pendingAsks[0]
  const state = worker.pendingAskCount || ask ? 'blocked' : worker.status
  const status = state && ({
    blocked: t('Waiting for input', '等待答复'), working: t('Working', '进行中'), idle: t('Idle', '空闲'),
    done: t('Turn ended', '本轮结束'), error: t('Error', '异常'),
  })[state]
  const progress = !current ? undefined : ask ? questionLabel(ask, locale) ?? resolveLocalizedText(ask.title, locale) : state === 'error' ? worker.lastError
    : state === 'working' ? live?.text.trim().slice(-240) || worker.doing : undefined
  const closed = !report && task.status === 'closed'
  // A delivered report has its own timeline entry. Keep the original request visible alongside it.
  const delivered = !report && !closed && receipt?.delivery === 'delivered' && receipt.recipientConversationId === conversationId
  const label = delivered ? t('Delegated', '已委托') : closed ? t('Request closed', '委托已关闭') : receipt?.kind === 'blocked' ? t('Blocker', '遇到阻塞')
    : receipt ? t('Result', '工作回报') : incoming ? t('Request', '收到委托') : t('Progress', '工作进展')
  const route = report && recipient ? `#${target} → #${recipient}` : !report && incoming ? `#${source} → #${target}` : `#${target}`
  const delivery = receipt && (receipt.delivery === 'pending' ? t('Pending', '待投递')
    : receipt.delivery === 'stored' ? t('Saved', '已保存') : report ? t('Delivered', '已送达')
    : recipient && t(`Delivered to #${recipient}`, `已送达 #${recipient}`))
  const text = (incoming && !report) || delivered ? task.text : receipt?.summary || task.error || (!closed && progress) || task.text
  const destination = peer === target ? worker : other?.parentConversationId === undefined ? other : undefined
  const name = destination?.title
  const entry = delivered ? undefined : receipt?.entryId
  const navigation = destination ? {
    label: t(`Open conversation #${destination.id}`, `打开会话 #${destination.id}`), onClick: () => jump(`conversation:${destination.id}`),
  } : undefined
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
