import { useEffect, useState } from 'react'
import type { DraftScope } from '@helmx/protocol/browser'
import { PluginQueryState, useConversation, usePluginAction, usePluginDocState, usePluginQuery } from '@helmx/plugin-client'
import { Button, Callout, ConfirmDialog, EmptyState, IconButton, List, ListRow, ModalDialog, MonoId, ScreenSection, Stack } from '@helmx/ui'
import type { DispatchList } from '../dispatch-actions.ts'
import { deliveryLabel, reportSummary, useConversationLink, useText } from './model.ts'

type HistoryProps = {
  targetConversationId: number; scope: DraftScope; directoryDoc: string; revision: string; jump: (target: string) => void; saved: () => void
}

export function DispatchHistory({ targetConversationId, scope, directoryDoc, jump, ...props }: HistoryProps) {
  // Embedded history retains the source number when a sender leaves the directory.
  const directory = usePluginDocState<{ byConversation: Record<string, string> }>(directoryDoc, scope.pluginId)
  if (directory.status !== 'ready') return <PluginQueryState query={directory} />
  return <Requests {...props} scope={scope} conversationId={targetConversationId} jump={jump} members={directory.data?.byConversation} />
}

export function DispatchDialog({ conversationId, close, onNavigate }: { conversationId: number; close: () => void; onNavigate?: () => void }) {
  const t = useText()
  const open = useConversationLink()
  const changes = usePluginDocState<{ revision: number }>('revision')
  const jump = (target: string) => { close(); open(target); onNavigate?.() }
  return <ModalDialog open fullscreenOnMobile title={t('Request history', '委托记录')} meta={<MonoId value={`#${conversationId}`} />} onClose={close}>
    {changes.status !== 'ready' ? <PluginQueryState query={changes} /> : <Stack gap="md">
      <Requests conversationId={conversationId} revision={changes.data?.revision} jump={jump} />
      <Requests conversationId={conversationId} revision={changes.data?.revision} jump={jump} outgoing />
    </Stack>}
  </ModalDialog>
}

type Request = DispatchList['dispatches'][number]
const canClose = (task: Request) => task.status === 'pending' || task.status === 'blocked'

function RequestRow({ task, outgoing, jump, close, pending, inScope }: {
  task: Request; outgoing: boolean; jump: HistoryProps['jump']; close: () => void; pending: boolean; inScope: boolean
}) {
  const t = useText()
  const peer = outgoing ? task.targetConversationId : task.sourceConversationId
  const { summary } = useConversation(peer, { includeDetail: false, includeLive: false })
  const available = inScope && summary?.id === peer && summary.parentConversationId === undefined
  const labels = {
    preparing: t('Preparing', '准备中'), sending: t('Sending', '投递中'), failed: t('Failed', '投递失败'),
    pending: t('Awaiting report', '等待回报'), blocked: t('Blocked', '遇到阻塞'), result: t('Reported', '已回报'), closed: t('Closed', '已结束'),
  }
  const report = task.status === 'pending' ? undefined : task.reports.at(-1)
  const delivery = report && deliveryLabel(report, t)
  const meta = [labels[task.status], delivery, !available && t('Conversation unavailable', '会话不可用')].filter(Boolean).join(' · ')
  return <ListRow title={task.text} meta={meta} description={task.error ?? report?.error ?? (report && reportSummary(report, t))}
    leading={<span className="mono">#{peer}</span>} onSelect={available ? () => jump(`conversation:${peer}`) : undefined}
    trailing={canClose(task) && <Button size="xs" disabled={pending} onClick={close}>{t('Close request', '结束委托')}</Button>} />
}

function Requests({ conversationId, scope, members, revision, jump, saved, outgoing = false }: {
  conversationId: number; scope?: DraftScope; members?: Record<string, string>; revision?: number | string; jump: HistoryProps['jump']; saved?: () => void; outgoing?: boolean
}) {
  const t = useText()
  const [offset, setOffset] = useState(0)
  const [closing, setClosing] = useState<string>()
  const limit = 10
  const filter = outgoing ? { sourceConversationId: conversationId } : { targetConversationId: conversationId }
  const history = usePluginQuery<DispatchList>('dispatches', { scope, ...filter, limit, offset }, { revision })
  const action = usePluginAction({ onSuccess: saved ?? history.retry })
  const total = history.data?.total
  useEffect(() => { if (offset && total !== undefined && offset >= total) setOffset(0) }, [offset, total])
  if (!history.data) return <PluginQueryState query={history} />
  if (!total && scope) return null
  const title = scope ? t('Requests', '委托记录') : outgoing ? t('Sent', '发出的委托') : t('Received', '收到的委托')
  const close = t('Close request', '结束委托')
  const more = offset + limit < history.data.total
  const selected = history.data.dispatches.find(d => d.dispatchId === closing && canClose(d))
  return <ScreenSection title={title} count={total} rule>
    {action.error && <Callout tone="err">{action.error}</Callout>}
    {!total ? <EmptyState compact title={t('No requests', '暂无委托')} /> : <List density="compact" label={title}>
      {history.data.dispatches.map(task => <RequestRow key={task.dispatchId} task={task} outgoing={outgoing} jump={jump}
        inScope={!scope || members?.[task.sourceConversationId] === scope.id} pending={action.pending || !history.ready} close={() => setClosing(task.dispatchId)} />)}
    </List>}
    <DispatchPager page={offset / limit} more={more} previous={() => setOffset(offset - limit)} next={() => setOffset(offset + limit)} />
    {selected && <ConfirmDialog open danger pending={!history.ready} title={close} confirmText={close} onOpenChange={open => { if (!open) setClosing(undefined) }}
      description={t('Stop waiting for a report and withdraw this request if still queued. Running work will continue.', '停止等待回报，并撤回仍在排队的委托。已经开始的工作会继续。')}
      onConfirm={() => { void action.run('close_dispatch', { dispatchId: selected.dispatchId }); setClosing(undefined) }} />}
  </ScreenSection>
}

export function DispatchPager({ page, more, previous, next }: {
  page: number; more: boolean; previous: () => void; next: () => void
}) {
  const t = useText()
  if (!page && !more) return null
  return <Stack direction="horizontal" justify="center" align="center">
    <IconButton size="sm" label={t('Previous page', '上一页')} icon="chevron-left" disabled={!page} onClick={previous} />
    <span className="tabular-nums">{page + 1}</span>
    <IconButton size="sm" label={t('Next page', '下一页')} icon="chevron-right" disabled={!more} onClick={next} />
  </Stack>
}
