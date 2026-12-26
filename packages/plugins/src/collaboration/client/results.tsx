import { useEffect, useState } from 'react'
import type { DraftScope } from '@helmx/protocol/browser'
import { PluginQueryState, PluginSlot, usePluginDocState, usePluginQuery } from '@helmx/plugin-client'
import { Button, Callout, EmptyState, List, ListRow, ModalDialog, MonoId, ScreenSection, Stack, ToolDetailText, formatTime } from '@helmx/ui'
import type { DispatchList } from '../work-view.ts'
import { Changes, Evidence } from './work-detail.tsx'
import { workMeta } from './work-model.ts'
import { requestStatus } from './topic-model.ts'
import { DispatchPager } from './history.tsx'
import { deliveryLabel, sameScope, usePeerSummary, useText } from './model.ts'

type Props = {
  scope: DraftScope; directoryDoc: string; compact: boolean; jump: (target: string) => void
  route?: { item?: string; open: (item: string) => void; close: () => void }
}
type Directory = { revision: number; byConversation: Record<string, string> }
type Request = DispatchList['dispatches'][number] & { ownerScope?: DraftScope }
type Selection = Pick<Request, 'dispatchId' | 'targetConversationId'>
type View = Selection | 'all'
type Cursor = { createdAt: number; dispatchId: string }
const pageSize = 10

function visibleResult(task: Request, scope: DraftScope, members: Directory['byConversation']) {
  if (task.reports.at(-1)?.kind !== 'result') return false
  if (task.scope && (task.sourceScope || task.targetScope)) return false
  const matches = (id: number, expected?: DraftScope) => expected
    ? expected.pluginId === scope.pluginId && members[id] === expected.id
    : members[id] === undefined
  const target = task.scope ?? task.targetScope
  const owner = task.ownerConversationId
  if (!matches(task.targetConversationId, target)) return false
  if (owner === undefined && task.ownerScope) return false
  if (owner !== undefined && !matches(owner, task.ownerScope)) return false
  // After a handoff the source is provenance only. Its move cannot revoke the worker's or new owner's result.
  return sameScope(target, scope)
    || sameScope(task.ownerScope, scope)
    || sameScope(task.sourceScope, scope) && matches(task.sourceConversationId, task.sourceScope)
}

function readView(item?: string): View | undefined {
  if (item === 'all') return item
  const match = item?.match(/^([1-9]\d*)-([a-f0-9]{32})$/)
  if (match && Number.isSafeInteger(Number(match[1]))) return { targetConversationId: Number(match[1]), dispatchId: match[2]! }
}

function ResultsError({ query, compact }: { query: { error?: string; retry: () => void }; compact: boolean }) {
  const t = useText()
  return compact ? <Button variant="ghost" size="sm" title={query.error} onClick={query.retry}>
    {t('Retry recent results', '重试加载最近回报')}</Button> : <PluginQueryState query={query} />
}

export function RecentResults({ scope, directoryDoc, compact, jump, route }: Props) {
  const directory = usePluginDocState<Directory>(directoryDoc, scope.pluginId)
  const changes = usePluginDocState<{ revision: number }>('revision')
  const problem = directory.status !== 'ready' ? directory : changes.status !== 'ready' ? changes : undefined
  if (problem?.error) return <ResultsError query={problem} compact={compact} />
  if (problem || !directory.data || !changes.data) return null
  return <Results key={JSON.stringify([scope.pluginId, scope.id, directoryDoc])} scope={scope} compact={compact} jump={jump} route={route}
    members={directory.data.byConversation} revision={`${directory.data.revision}/${changes.data.revision}`} />
}

function Results({ scope, compact, jump, route, members, revision }: Omit<Props, 'directoryDoc'> & {
  members: Directory['byConversation']; revision: string
}) {
  const t = useText()
  const title = t('Recent results', '最近回报')
  const [localView, setLocalView] = useState<View>()
  const view = route ? readView(route.item) : localView
  const setView = (next: View) => {
    if (route) route.open(next === 'all' ? next : `${next.targetConversationId}-${next.dispatchId}`)
    else setLocalView(next)
  }
  const close = route ? route.close : () => setLocalView(undefined)
  const preview = usePluginQuery<DispatchList>('dispatches', { scope, orderBy: 'resultAt', ...(compact ? { limit: 0 } : { preview: true, limit: 3 }) }, { revision })
  const total = preview.data?.total
  const dismiss = !!view && (total === 0 || !!preview.error)
  useEffect(() => { if (dismiss) close() }, [dismiss, close])
  if (preview.error) return <ResultsError query={preview} compact={compact} />
  if (!preview.data || !total) return null
  const visible = (task: Request) => visibleResult(task, scope, members)
  const rows = preview.data.dispatches.filter(visible)
  const more = total > preview.data.dispatches.length
  const count = rows.length === preview.data.dispatches.length ? total : more ? undefined : rows.length
  const open = () => setView('all')
  return <>
    {(rows.length > 0 || more) && (compact ? <Button variant="ghost" size="sm" className="tabular-nums" onClick={open}>{title} {total}</Button>
      : <ScreenSection title={title} count={count} rule titleExtra={<Button variant="inline" size="sm" onClick={open}>{t('View all', '查看全部')}</Button>}>
        <ResultRows rows={rows} select={setView} />
      </ScreenSection>)}
    {view && <ResultsDialog scope={scope} revision={revision} visible={visible} view={view} setView={setView}
      close={close} jump={target => { close(); jump(target) }} />}
  </>
}

function ResultRows({ rows, select }: { rows: Request[]; select: (selection: Selection) => void }) {
  const t = useText()
  if (!rows.length) return <EmptyState compact title={t('No results on this page', '本页暂无回报')} />
  return <List density="compact" label={t('Recent results', '最近回报')}>
    {rows.map(task => <ResultRow key={task.dispatchId} task={task} select={select} />)}
  </List>
}

function ResultRow({ task, select }: { task: Request; select: (selection: Selection) => void }) {
  const t = useText()
  const { dispatchId, targetConversationId } = task
  const summary = usePeerSummary(targetConversationId)
  const report = task.reports.at(-1)!
  return <ListRow title={summary?.title || `#${targetConversationId}`}
    meta={<span className="truncate">{report.summary}</span>}
    description={<span className="tabular-nums">{t(`Rev ${report.revision}`, `第 ${report.revision} 版`)} · {formatTime(report.createdAt)} · {deliveryLabel(report, t)}</span>}
    onSelect={() => select({ dispatchId, targetConversationId })} />
}

function ResultsDialog({ scope, revision, visible, view, setView, close, jump }: {
  scope: DraftScope; revision: string; visible: (task: Request) => boolean; view: View
  setView: (view: View) => void; close: () => void; jump: Props['jump']
}) {
  const t = useText()
  const [pages, setPages] = useState<Cursor[]>([])
  const selected = view === 'all' ? undefined : view
  // Read by ID so a new report cannot replace the result being read on a moving page.
  const query = usePluginQuery<DispatchList>('dispatches', {
    scope, orderBy: 'resultAt', ...(selected ? { ...selected, limit: 1 } : { afterResult: pages.at(-1), preview: true, limit: pageSize }),
  }, { revision })
  const { data } = query
  useEffect(() => {
    if (!selected && pages.length && data?.total === 0) setPages([])
  }, [selected, pages, data])
  const next = () => {
    // The cursor advances past every fetched row, including any hidden after a directory change.
    const last = data?.dispatches.at(-1)?.reports.at(-1)
    if (last) setPages([...pages, { createdAt: last.createdAt, dispatchId: last.dispatchId }])
  }
  const task = selected && data?.dispatches.find(d => d.dispatchId === selected.dispatchId && d.targetConversationId === selected.targetConversationId)
  const removed = !!task && !visible(task)
  useEffect(() => { if (removed) close() }, [removed, close])
  if (removed) return null
  return <ModalDialog open allowFullscreen mobilePreview title={selected ? t('Report', '工作回报') : t('Recent results', '最近回报')}
    onClose={close} meta={task && <MonoId value={`#${task.targetConversationId}`} />}>
    <Stack gap="md">
      {selected && <Button size="sm" variant="ghost" icon="arrow-left" onClick={() => setView('all')}>
        {t('Back to results', '返回回报列表')}</Button>}
      <PluginQueryState query={query} />
      {task && <ResultDetail key={task.dispatchId} task={task} jump={jump} close={close} />}
      {data && selected && !task && <EmptyState compact title={t('Result unavailable', '回报已不可用')} />}
      {data && !selected && <>
        <ResultRows rows={data.dispatches.filter(visible)} select={setView} />
        <DispatchPager page={pages.length} more={pageSize < data.total} previous={() => setPages(pages.slice(0, -1))} next={next} />
      </>}
    </Stack>
  </ModalDialog>
}

function ResultDetail({ task, jump, close }: { task: Request; jump: Props['jump']; close: () => void }) {
  const t = useText()
  const id = task.targetConversationId
  const summary = usePeerSummary(id)
  if (!summary || summary.parentConversationId !== undefined) return <EmptyState compact title={t('Conversation unavailable', '会话不可用')} />
  const report = task.reports.at(-1)!
  return <>
    <div className="text-muted tabular-nums">{summary.title && `${summary.title} · `}{requestStatus(task, undefined, t).label} · {workMeta(task, t)} · {formatTime(report.createdAt)} · {deliveryLabel(report, t)}</div>
    {report.error && <Callout tone="warn">{report.error}</Callout>}
    <ToolDetailText text={report.summary} />
    <Stack direction="horizontal" wrap gap="sm">
      <Button size="sm" onClick={() => jump(`conversation:${id}`)}>{t('Open conversation', '打开目标会话')}</Button>
      {report.entryId && <Button size="sm" onClick={() => jump(`conversation:${id}?entry=${report.entryId}`)}>{t('View source', '查看原文')}</Button>}
      {task.worktreeId && <PluginSlot name="result-changes" slotProps={{
        worktreeId: task.worktreeId, targetConversationId: id, reportedAt: report.createdAt, jump,
      }} />}
    </Stack>
    <Evidence report={report} jump={jump} close={close} />
    <Changes task={task} />
    <ScreenSection title={t('Request', '委托内容')} rule><ToolDetailText text={task.text} /></ScreenSection>
  </>
}
