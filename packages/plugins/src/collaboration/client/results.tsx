import { useEffect, useState } from 'react'
import type { DraftScope } from '@helmx/protocol/browser'
import { PluginQueryState, useConversation, usePluginAction, usePluginDocState, usePluginQuery, usePlugins } from '@helmx/plugin-client'
import { Button, Callout, EmptyState, List, ListRow, ModalDialog, MonoId, ScreenSection, Stack, ToolDetailText, formatTime } from '@helmx/ui'
import type { DispatchList } from '../dispatch-actions.ts'
import type { ManagedWorktreeRecord } from '../../contracts.ts'
import { DispatchPager } from './history.tsx'
import { deliveryLabel, useText } from './model.ts'

type Props = { scope: DraftScope; directoryDoc: string; compact: boolean; jump: (target: string) => void }
type Directory = { revision: number; byConversation: Record<string, string> }
type Request = DispatchList['dispatches'][number]
type Selection = Pick<Request, 'dispatchId' | 'targetConversationId'>
type View = { offset?: number; selected?: Selection }
const pageSize = 10

function ResultsError({ query, compact }: { query: { error?: string; retry: () => void }; compact: boolean }) {
  const t = useText()
  return compact ? <Button variant="ghost" size="sm" title={query.error} onClick={query.retry}>
    {t('Retry recent results', '重试加载最近回报')}</Button> : <PluginQueryState query={query} />
}

export function RecentResults({ scope, directoryDoc, compact, jump }: Props) {
  const directory = usePluginDocState<Directory>(directoryDoc, scope.pluginId)
  const changes = usePluginDocState<{ revision: number }>('revision')
  const problem = directory.status !== 'ready' ? directory : changes.status !== 'ready' ? changes : undefined
  if (problem?.error) return <ResultsError query={problem} compact={compact} />
  if (problem || !directory.data || !changes.data) return null
  return <Results key={JSON.stringify([scope.pluginId, scope.id, directoryDoc])} scope={scope} compact={compact} jump={jump}
    members={directory.data.byConversation} revision={`${directory.data.revision}/${changes.data.revision}`} />
}

function Results({ scope, compact, jump, members, revision }: Omit<Props, 'directoryDoc'> & {
  members: Directory['byConversation']; revision: string
}) {
  const t = useText()
  const title = t('Recent results', '最近回报')
  const [view, setView] = useState<View>()
  const preview = usePluginQuery<DispatchList>('dispatches', { scope, orderBy: 'resultAt', limit: compact ? 1 : 3 }, { revision })
  const removed = view?.selected && members[view.selected.targetConversationId] !== scope.id
  const total = preview.data?.total
  useEffect(() => {
    if (removed || total === 0 || preview.error) setView(undefined)
  }, [removed, total, preview.error])
  if (preview.error) return <ResultsError query={preview} compact={compact} />
  if (!preview.data || !total) return null
  const visible = (task: Request) => task.scope?.pluginId === scope.pluginId && task.scope.id === scope.id
    && members[task.targetConversationId] === scope.id && task.reports.at(-1)?.kind === 'result'
  const open = () => setView({ offset: 0 })
  const close = () => setView(undefined)
  return <>
    {preview.data.dispatches.every(visible) && (compact ? <Button variant="ghost" size="sm" className="tabular-nums" onClick={open}>{title} {total}</Button>
      : <ScreenSection title={title} count={total} rule titleExtra={<Button variant="inline" size="sm" onClick={open}>{t('View all', '查看全部')}</Button>}>
        <ResultRows data={preview.data} select={selected => setView({ selected })} />
      </ScreenSection>)}
    {view && !removed && <ResultsDialog scope={scope} revision={revision} visible={visible} view={view} setView={setView}
      close={close} jump={target => { close(); jump(target) }} />}
  </>
}

function ResultRows({ data, select }: { data: DispatchList; select: (selection: Selection) => void }) {
  const t = useText()
  const title = t('Recent results', '最近回报')
  return <List density="compact" label={title}>
    {data.dispatches.map(task => {
      const { dispatchId, targetConversationId } = task
      const report = task.reports.at(-1)!
      return <ListRow key={dispatchId} title={report.summary.replace(/\s+/g, ' ').slice(0, 180)} leading={<span className="mono">#{targetConversationId}</span>}
        meta={<span className="tabular-nums">{formatTime(report.createdAt)}</span>} description={deliveryLabel(report, t)}
        onSelect={() => select({ dispatchId, targetConversationId })} />
    })}
  </List>
}

function ResultsDialog({ scope, revision, visible, view, setView, close, jump }: {
  scope: DraftScope; revision: string; visible: (task: Request) => boolean; view: View
  setView: (view: View) => void; close: () => void; jump: Props['jump']
}) {
  const t = useText()
  const { selected, offset = 0 } = view
  // Read by ID so a new report cannot replace the result being read on a moving page.
  const query = usePluginQuery<DispatchList>('dispatches', {
    scope, orderBy: 'resultAt', ...(selected ? { ...selected, limit: 1 } : { offset, limit: pageSize }),
  }, { revision })
  const { data } = query
  useEffect(() => {
    if (!selected && offset && data && offset >= data.total) setView({ offset: 0 })
  }, [selected, offset, data, setView])
  const task = selected && data?.dispatches.find(d => d.dispatchId === selected.dispatchId && d.targetConversationId === selected.targetConversationId && visible(d))
  return <ModalDialog open fullscreenOnMobile dockable title={selected ? t('Report', '工作回报') : t('Recent results', '最近回报')}
    onClose={close} meta={task && <MonoId value={`#${task.targetConversationId}`} />}>
    <Stack gap="md">
      {selected && view.offset !== undefined && <Button size="sm" variant="ghost" icon="arrow-left" onClick={() => setView({ offset })}>
        {t('Back to results', '返回回报列表')}</Button>}
      <PluginQueryState query={query} />
      {task && <ResultDetail key={task.dispatchId} task={task} jump={jump} />}
      {data && selected && !task && <EmptyState compact title={t('Result unavailable', '回报已不可用')} />}
      {data && !selected && data.dispatches.every(visible) && <>
        <ResultRows data={data} select={selected => setView({ offset, selected })} />
        <DispatchPager offset={offset} limit={pageSize} more={offset + pageSize < data.total} setOffset={offset => setView({ offset })} />
      </>}
    </Stack>
  </ModalDialog>
}

function ResultDetail({ task, jump }: { task: Request; jump: Props['jump'] }) {
  const t = useText()
  const id = task.targetConversationId
  const { summary } = useConversation(id, { includeDetail: false, includeLive: false })
  if (!summary || summary.parentConversationId !== undefined) return <EmptyState compact title={t('Conversation unavailable', '会话不可用')} />
  const report = task.reports.at(-1)!
  return <>
    <div className="text-muted tabular-nums">{formatTime(report.createdAt)} · {deliveryLabel(report, t)}</div>
    {report.error && <Callout tone="warn">{report.error}</Callout>}
    <ToolDetailText text={report.summary} />
    <Stack direction="horizontal" wrap gap="sm">
      <Button size="sm" onClick={() => jump(`conversation:${id}`)}>{t('Open conversation', '打开目标会话')}</Button>
      {report.entryId && <Button size="sm" onClick={() => jump(`conversation:${id}?entry=${report.entryId}`)}>{t('View source', '查看原文')}</Button>}
      {task.worktreeId && <ChangesLink task={task} jump={jump} />}
    </Stack>
    <ScreenSection title={t('Request', '委托内容')} rule><ToolDetailText text={task.text} /></ScreenSection>
  </>
}

function ChangesLink({ task, jump }: { task: Request; jump: Props['jump'] }) {
  const { plugins, screens } = usePlugins()
  const active = plugins.filter(p => p.enabled && !p.error && (!p.status || p.status === 'active'))
  if (!active.some(p => p.id === 'builtin:changes') || !screens.some(s => s.pluginId === 'builtin:changes' && s.spec.id === 'inspector')
    || !active.some(p => p.id === 'builtin:worktree' && p.actions.includes('inspect_worktree') && p.actions.includes('list_worktrees'))) return null
  return <VerifiedChanges task={task} jump={jump} />
}

function VerifiedChanges({ task, jump }: { task: Request; jump: Props['jump'] }) {
  const t = useText()
  const [verified, setVerified] = useState(false)
  const { worktreeId, targetConversationId } = task
  const reportedAt = task.reports.at(-1)!.createdAt
  // Only read registration metadata on demand. The conversation's current cwd is not evidence of this dispatch.
  const { run } = usePluginAction<{ worktrees: ManagedWorktreeRecord[] }>({ notifyError: true })
  useEffect(() => {
    void run('list_worktrees', {}, { pluginId: 'builtin:worktree', onSuccess: ({ worktrees }) => {
      setVerified(worktrees.some(w => w.id === worktreeId && w.status === 'active' && w.parentConversationId === targetConversationId && w.createdAt <= reportedAt))
    } })
  }, [run, worktreeId, targetConversationId, reportedAt])
  if (!verified || !worktreeId) return null
  return <Button size="sm" title={t('Current changes may include later work', '当前改动可能包含回报后的变更')}
    onClick={() => jump(`screen:builtin:changes/inspector?wt=${encodeURIComponent(worktreeId)}`)}>
    {t('View changes', '查看改动')}</Button>
}
