import { useEffect, useState } from 'react'
import type { DraftScope } from '@helmx/protocol/browser'
import { type PluginQuery, PluginQueryState, useConversationPreview, useDirectoryMembership, usePluginAction, usePluginDocState, usePluginQuery } from '@helmx/plugin-client'
import { Button, Callout, ConfirmDialog, EmptyState, IconButton, List, ListRow, ModalDialog, MonoId, ScreenSection, SearchBox, SegmentedControl, Stack, StatusLight, formatTime } from '@helmx/ui'
import type { WorkDetail, WorkSummary } from '../work-contracts.ts'
import { deliveryLabel, useConversationLink, usePeerSummary, useRootSummary, useText } from './model.ts'
import { WorkDetails, WorkWarning } from './work-detail.tsx'
import { phaseStatus, workSignal, stopRequestId, workMeta, type WorkPage } from './work-model.ts'
import { useExecutionRevision, useSharedQuery, type QueryRevision } from './work-query.ts'
import { useAttentionTarget } from './use-attention-target.ts'
import type { Directory } from './topic-model.ts'

type HistoryProps = {
  targetConversationId: number; scope: DraftScope; directoryDoc: string; revision: string; jump: (target: string) => void; saved: () => void
}

export function WorkHistory({ targetConversationId, scope, directoryDoc, jump, ...props }: HistoryProps) {
  // Embedded history retains the source number when a sender leaves the directory.
  const directory = usePluginDocState<Directory>(directoryDoc, scope.pluginId)
  if (directory.status !== 'ready') return <PluginQueryState query={directory} />
  return <Requests {...props} scope={scope} conversationId={targetConversationId} jump={jump} directory={directory.data} directoryDoc={directoryDoc} />
}

export function WorkHistoryDialog({ conversationId, related, peer, revision: ledger, mobile, close, onNavigate }: {
  peer?: { id: number; items: WorkSummary[]; transfers: boolean; unread?: string }
  revision: QueryRevision
  conversationId: number; related: PluginQuery<WorkPage>; mobile: boolean; close: () => void; onNavigate?: () => void
}) {
  const t = useText()
  const open = useConversationLink()
  const changes = usePluginDocState<QueryRevision>('revision')
  const leave = () => { close(); onNavigate?.() }
  const jump = (target: string) => { leave(); open(target) }
  const [page, setPage] = useState(0)
  const [range, setRange] = useState<'related' | 'global'>('related')
  const [q, search] = useState('')
  const [workId, select] = useState<string>()
  const revision = `${changes.data?.revision}/${useExecutionRevision(workId)}`
  const limit = 10
  const term = q.trim()
  // Search the full requirements on the server, then intersect with the exact same verified IDs as the card.
  const searchPeer = peer && term && !workId
  const matches = useSharedQuery<WorkPage>('work', searchPeer ? { conversationId, includeClosed: true, q: term, limit: 100 } : null,
    ledger, undefined, 180)
  const shared = !workId && range === 'related' && (!term || !!peer)
  const history = usePluginQuery<WorkPage>('work', { conversationId, includeClosed: true, ...(range === 'global' && { range }),
    ...(term && { q: term }), limit, offset: page * limit }, { revision, enabled: !workId && !shared && changes.status === 'ready', delay: term ? 180 : 0 })
  const detail = usePluginQuery<WorkDetail>('work_detail', { conversationId, workId, ...(range === 'global' && { range }) },
    { revision, enabled: !!workId && changes.status === 'ready' })
  const list = shared ? searchPeer ? matches : related : history
  const data = list.data
  const found = searchPeer && data ? new Set(data.items.map(w => w.workId)) : undefined
  const items = shared && peer ? found ? peer.items.filter(w => found.has(w.workId)) : peer.items : data?.items
  const total = shared && peer ? items?.length : data?.total
  const rows = shared ? items?.slice(page * limit, (page + 1) * limit) : items
  const work = workId && (!peer || peer.items.some(w => w.workId === workId)) ? detail.data : undefined
  const source = useRootSummary(work?.sourceConversationId, summary => summary.id)
  const peers = new Set(work && [work.sourceConversationId, work.targetConversationId])
  if (work?.ownerConversationId) peers.add(work.ownerConversationId)
  peers.delete(conversationId)
  useEffect(() => { if (!workId && page && total !== undefined && page * limit >= total) setPage(0) }, [page, workId, total])
  const title = peer?.transfers ? t('Work taken over', '接手的工作') : t('Work history', '工作记录')
  return <ModalDialog open sheet={mobile} allowFullscreen title={work?.title || title} meta={<MonoId value={peer?.transfers ? `#${peer.id}` : peer && peer.id !== conversationId ? `#${conversationId} ↔ #${peer.id}` : `#${conversationId}`} />} onClose={close}>
    {changes.status !== 'ready' ? <PluginQueryState query={changes} /> : <Stack gap="md">
      {workId ? <Button size="sm" variant="ghost" icon="arrow-left" onClick={() => select(undefined)}>{t('Back to history', '返回工作记录')}</Button>
        : <Stack direction="horizontal" align="center" gap="sm" wrap>
          {!peer && <SegmentedControl<'related' | 'global'> size="sm" aria-label={t('Work scope', '工作范围')} value={range}
            onValueChange={next => { setRange(next); setPage(0) }} items={[
              { value: 'related', label: t('This conversation', '本会话') }, { value: 'global', label: t('All conversations', '全部会话') },
            ]} />}
          <SearchBox size="sm" className="flex-1" ariaLabel={t('Search work', '搜索工作')} placeholder={t('Work, conversation or #ID', '工作、会话或 #编号')} value={q}
            onChange={value => { search(value.slice(0, 500)); setPage(0) }} />
        </Stack>}
      <PluginQueryState query={workId ? detail : list} />
      {data && !peer && <WorkWarning unavailable={data.unavailable} />}
      {workId && work && <>
        <WorkDetails task={work} conversationId={conversationId} jump={jump} close={leave}
          showQuestion={source ? entry => jump(`conversation:${source}?entry=${entry}`) : undefined} ready={detail.ready} refresh={detail.retry} />
        <Stack direction="horizontal" wrap gap="sm">
          {[...peers].map(id =>
            <PeerLink key={id} id={id} jump={jump} />)}
        </Stack>
      </>}
      {data && !workId && <>
        <List label={title} density="compact">{rows?.map(w => <WorkRow key={w.workId} work={w} unread={w.workId === peer?.unread} select={select} leave={leave} />)}</List>
        <WorkPager page={page} more={(page + 1) * limit < (total ?? 0)} previous={() => setPage(page - 1)} next={() => setPage(page + 1)} />
      </>}
      {((workId && detail.data && !work) || (!workId && data && !total && (peer || !data.unavailable.length))) && <EmptyState compact title={workId ? t('Work unavailable', '工作不可用') : t('No work found', '暂无工作记录')} />}
    </Stack>}
  </ModalDialog>
}

function PeerLink({ id, jump }: { id: number; jump: HistoryProps['jump'] }) {
  const t = useText()
  const summary = usePeerSummary(id)
  if (summary?.id !== id || summary.parentConversationId !== undefined) return null
  return <Button size="sm" onClick={() => jump(`conversation:${id}`)}>{t(`Open conversation #${id}`, `打开会话 #${id}`)}</Button>
}

function WorkRequest({ work, leave }: { work: WorkSummary; leave: () => void }) {
  const open = useConversationLink()
  const worker = usePeerSummary(work.targetConversationId)
  return worker && <RequestLink worker={worker} work={work} leave={leave} open={open} />
}

function RequestLink({ worker, work, leave, open }: { worker: NonNullable<ReturnType<typeof usePeerSummary>>; work: WorkSummary; leave: () => void; open: ReturnType<typeof useConversationLink> }) {
  const { action } = useAttentionTarget(worker, work.ask, true) ?? {}
  return action?.askId && <Button size="xs" onClick={() => { leave(); open(action.route, { askId: action.askId }) }}>{action.label}</Button>
}

function WorkRow({ work, select, leave, unread }: { unread: boolean; work: WorkSummary; select: (id: string) => void; leave: () => void }) {
  const t = useText()
  const kind = work.local ? t('Local work', '本地工作') : `#${work.sourceConversationId} → #${work.targetConversationId}`
  const signal = work.ask ? 'blocked' : workSignal(work, undefined, unread)
  const label = phaseStatus(work, t).label
  const meta = [kind, label, unread && t('Unread', '未读'), workMeta(work, t)].filter(Boolean).join(' · ')
  return <ListRow title={work.title} meta={meta}
    status={signal && <StatusLight tone={signal} label={label} />}
    description={work.summary} trailing={work.ask ? <WorkRequest work={work} leave={leave} /> : <span className="tabular-nums">{formatTime(work.updatedAt)}</span>} onSelect={() => select(work.workId)} />
}

const canClose = (task: WorkSummary) => task.operations.includes('stop_waiting')

function RequestRow({ task, close, pending, inScope, show }: {
  task: WorkSummary; close: () => void; pending: boolean; inScope: boolean; show: () => void
}) {
  const t = useText()
  const preview = useConversationPreview()
  const peer = task.sourceConversationId
  const summary = usePeerSummary(peer)
  const available = !task.local && inScope && summary?.id === peer && summary.parentConversationId === undefined
  const delivery = task.delivery && deliveryLabel({ delivery: task.delivery, recipientConversationId: task.recipientConversationId }, t)
  const meta = [phaseStatus(task, t).label, workMeta(task, t), delivery, !available && !task.local && t('Conversation unavailable', '会话不可用')].filter(Boolean).join(' · ')
  return <ListRow title={task.title} meta={meta} description={task.summary}
    leading={task.local ? t('Local work', '本地工作') : <span className="mono">#{peer}</span>}
    onSelect={available ? () => preview(peer) : undefined}
    trailing={<Stack direction="horizontal" gap="xs">
      <Button size="xs" disabled={pending} onClick={show}>{t('Work details', '工作详情')}</Button>
      {canClose(task) && <Button size="xs" disabled={pending} onClick={close}>{t('Stop waiting for report', '停止等待回报')}</Button>}
    </Stack>} />
}

function Requests({ conversationId, scope, directory, directoryDoc, revision: projectRevision, jump, saved }: {
  conversationId: number; scope: DraftScope; directory?: Directory; directoryDoc: string; revision?: number | string; jump: HistoryProps['jump']; saved: () => void
}) {
  const t = useText()
  const [offset, setOffset] = useState(0)
  const [closing, setClosing] = useState<WorkSummary>()
  const [detail, select] = useState<string>()
  const revision = `${projectRevision}/${useExecutionRevision(detail)}`
  const limit = 10
  const history = usePluginQuery<WorkPage>('work', { scope, targetConversationId: conversationId, includeClosed: true, orderBy: 'createdAt', limit, offset }, { revision, enabled: !detail })
  const opened = usePluginQuery<WorkDetail>('work_detail', { scope, targetConversationId: conversationId, workId: detail }, { revision, enabled: !!detail })
  const action = usePluginAction({ onSuccess: saved })
  const total = history.data?.total
  const membership = useDirectoryMembership(scope.pluginId, directoryDoc, directory, history.data?.items.map(task => task.sourceConversationId) ?? [])
  useEffect(() => { if (offset && total !== undefined && offset >= total) setOffset(0) }, [offset, total])
  if (detail) return <ScreenSection title={t('Work details', '工作详情')} rule>
    <Stack gap="md">
      <Button size="sm" variant="ghost" icon="arrow-left" onClick={() => select(undefined)}>{t('Back to history', '返回工作记录')}</Button>
      <PluginQueryState query={opened} />
      {opened.data && <WorkDetails task={opened.data} conversationId={conversationId} jump={jump} close={() => select(undefined)} ready={opened.ready} refresh={() => { saved(); opened.retry() }} />}
    </Stack>
  </ScreenSection>
  if (!history.data) return <PluginQueryState query={history} />
  if (!total) return null
  const title = t('Requests', '委托记录')
  const close = t('Stop waiting for report', '停止等待回报')
  const more = offset + limit < history.data.total
  const selected = closing && history.data.items.find(d => d.workId === closing.workId && canClose(d)
    && d.ownerVersion === closing.ownerVersion && d.revision === closing.revision && d.ownerConversationId === closing.ownerConversationId)
  if (closing && !selected) setClosing(undefined)
  return <ScreenSection title={title} count={total} rule>
    {membership.error && <PluginQueryState query={membership} />}
    {action.error && <Callout tone="err">{action.error}</Callout>}
    <List density="compact" label={title}>
      {history.data.items.map(task => <RequestRow key={task.workId} task={task} show={() => select(task.workId)}
        inScope={membership.get(task.sourceConversationId) === scope.id} pending={action.pending || !history.ready} close={() => setClosing(task)} />)}
    </List>
    <WorkPager page={offset / limit} more={more} previous={() => setOffset(offset - limit)} next={() => setOffset(offset + limit)} />
    {selected && <ConfirmDialog open danger pending={!history.ready} title={close} confirmText={close} onOpenChange={open => { if (!open) setClosing(undefined) }}
      description={t('Stop waiting for a report and withdraw this request if still queued. Running work will continue.', '停止等待回报，并撤回仍在排队的委托。已经开始的工作会继续。')}
      onConfirm={() => { void action.run('work_update', {
        workId: selected.workId, conversationId: selected.ownerConversationId, expectedRevision: selected.revision, expectedOwnerVersion: selected.ownerVersion,
        operation: 'stop_waiting', requestId: stopRequestId(selected),
      }, { conversationId: selected.ownerConversationId }); setClosing(undefined) }}>
      {workMeta(selected, t)}
    </ConfirmDialog>}
  </ScreenSection>
}

export function WorkPager({ page, more, previous, next }: {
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
