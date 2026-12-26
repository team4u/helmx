import { useCallback, useSyncExternalStore } from 'react'
import type { DraftScope, TimelineRendererProps, ToolDetailProps } from '@helmx/protocol/browser'
import { asRecord, isPosInt as isConversationId, truncateText, usePluginClientHost, usePluginDocState, usePluginLocale } from '@helmx/plugin-client'
import { Button, CopyButton, LoadingState, resolveLocalizedText, ScreenSection, Stack, TimelineDetailRow, ToolDetailSection, ToolDetailText } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { ScopeDirectory } from '../discussion.ts'
import type { DispatchList } from '../dispatch-actions.ts'
import { useDispatchQuery } from './dispatch-query.ts'
import { useAttentionTarget } from './use-attention-target.ts'
import { monitorsRequest } from './topic-model.ts'
import { decodeActionResult, deliveryLabel, questionLabel, reportSummary, useConversationLink, useText } from './model.ts'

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
  const report = meta.renderer === 'collaboration:report'
  const requestId = report ? `collaboration:report:${meta.reportId}` : `collaboration:dispatch:${meta.dispatchId}`
  const valid = entry.kind === 'helmx.input' && data.id === requestId && data.origin === 'agent' && (report || meta.renderer === 'collaboration:dispatch')
  const text = typeof data.text === 'string' ? data.text : ''
  const title = report ? t('Report', '工作回报') : t('Request', '工作委托')
  return <WorkRecord key={`${conversationId}/${entry.id}/${requestId}`} conversationId={conversationId}
    meta={valid ? meta : {}} report={report} incoming title={title} text={text} />
}

export function CollaborationToolDetail(props: ToolDetailProps) {
  const t = useText()
  // The host renders the call status, errors and raw input/output even without a ledger record.
  if (props.status !== 'done' || props.isError) return null
  const input = record(props.input)
  const report = props.toolName.endsWith('collaboration_report') || input.actionId === 'builtin:collaboration.report'
  // Native tools supply routing metadata. Wrapped action results are only keys for a verified lookup.
  const meta = props.presentationMeta ?? record(decodeActionResult(props.result))
  const args = record(input.input ?? input)
  const matchesInput = report ? args.dispatchId === undefined || args.dispatchId === meta.dispatchId
    : args.targetConversationId === undefined || args.targetConversationId === meta.targetConversationId
  return <WorkRecord conversationId={props.conversationId} meta={matchesInput ? meta : {}} report={report} incoming={false}
    title={report ? t('Report', '汇报') : t('Delegate', '委托')} onClose={props.onClose} />
}

type RecordProps = {
  conversationId: number; title: string; report: boolean; meta: Readonly<Record<string, unknown>>
} & ({ incoming: true; text: string } | { incoming: false; onClose: () => void })
type Task = DispatchList['dispatches'][number]
type Verified = { task: Task; receipt?: Task['reports'][number]; members?: Record<string, string> }
type Issue = { error?: string; retry: () => void }
type Directory = { byConversation: Record<string, string>; groups: { id: string }[] }

function Unavailable({ row, issue }: { row: RecordProps; issue?: Issue }) {
  return row.incoming ? <IncomingMessage row={row} issue={issue} /> : <UnavailableDetail title={row.title} issue={issue} />
}

function UnavailableDetail({ title, issue }: { title: string; issue?: Issue }) {
  const t = useText()
  const summary = issue ? issue.error || t('Checking request…', '正在核对委托…') : t('Unavailable here', '当前会话不可用')
  const retry = issue?.error && <Button variant="inline" size="xs" onClick={issue.retry}>{t('Retry', '重试')}</Button>
  return issue && !issue.error ? <LoadingState label={summary} />
    : <ToolDetailSection title={title} actions={retry}><ToolDetailText text={summary} /></ToolDetailSection>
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

function WorkRecord(row: RecordProps) {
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

function Lookup({ row, id, revision }: { row: RecordProps; id: string; revision: CollaborationRevision }) {
  const query = useDispatchQuery(id, revision)
  // Direct receipts have no project membership to check and never monitor live questions.
  if (row.incoming && row.meta.scope === undefined) return <RecordView row={row} query={query} />
  return <DirectoryLookup row={row} query={query} />
}

type LookupProps = { row: RecordProps; query: ReturnType<typeof useDispatchQuery> }

function DirectoryLookup({ row, query }: LookupProps) {
  const binding = usePluginDocState<ScopeDirectory | null>('scope-directory')
  if (binding.status !== 'ready') return <Unavailable row={row} issue={binding} />
  if (isScope(row.meta.scope) && binding.data?.pluginId !== row.meta.scope.pluginId) return <Unavailable row={row} />
  return binding.data ? <ScopedRecord row={row} query={query} binding={binding.data} /> : <RecordView row={row} query={query} />
}

function ScopedRecord({ binding, ...props }: LookupProps & { binding: ScopeDirectory }) {
  const directory = usePluginDocState<Directory>(binding.doc, binding.pluginId)
  if (directory.status !== 'ready' || !directory.data) return <Unavailable row={props.row} issue={directory} />
  return <RecordView {...props} directory={directory.data} />
}

function verify(row: RecordProps, tasks: Task[], directory?: Directory): Verified | undefined {
  const task = tasks.find(d => matches(d, row.meta))
  if (!task) return
  const { scope, targetConversationId } = task
  const members = directory?.byConversation
  if (scope && (!directory?.groups.some(g => g.id === scope.id) || members?.[targetConversationId] !== scope.id
    || members[row.conversationId] !== scope.id)) return
  const receipt = row.report ? task.reports.find(r => r.reportId === row.meta.reportId && matches(task, r)
    && (!row.incoming || (r.delivery === 'delivered' && r.recipientConversationId === row.conversationId))) : undefined
  if (row.report && !receipt) return
  return { task, receipt, members }
}

function RecordView({ row, query, directory }: LookupProps & { directory?: Directory }) {
  const verified = query.ready && query.data ? verify(row, query.data.dispatches, directory) : undefined
  const issue = query.ready ? undefined : query
  // Keep the detail open across a retry, but revoke its links as soon as verification expires.
  if (row.incoming) return <IncomingMessage row={row} verified={verified} issue={issue} />
  return verified ? <VerifiedRecord {...row} {...verified} /> : <Unavailable row={row} issue={issue} />
}

function IncomingMessage({ row, verified, issue }: { row: RecordProps & { incoming: true }; verified?: Verified; issue?: Issue }) {
  const t = useText()
  const jump = useConversationLink()
  const { task, receipt, members } = verified ?? {}
  const peer = receipt ? task?.targetConversationId : task?.sourceConversationId
  const destination = useRootTitle(peer && (!task?.scope || members?.[peer] === task.scope.id) ? peer : undefined)
  const available = task && (!receipt || destination !== undefined)
  const title = !available || receipt?.kind !== 'blocked' ? row.title
    : receipt.automaticAsk ? t('Input requested', '待答回报') : t('Blocker reported', '阻塞回报')
  const name = destination?.trim() || `#${peer}`
  const summary = available ? `${truncateText(name, 24)} · ${truncateText(task.text.replace(/\s+/g, ' ').trim(), 60)}`
    : !issue ? t('Unavailable here', '当前会话不可用')
      : issue.error ? t('Verification failed', '核验失败') : t('Checking request…', '正在核对委托…')
  return <TimelineDetailRow title={title} icon={row.report ? 'message-square' : 'arrow-right'} summary={summary}>
    {close => {
      const open = (route: string) => { close(); jump(route) }
      const entry = receipt ? receipt.entryId : task?.sourceEntryId
      const text = available ? (receipt ? reportSummary(receipt, t) : task.text) : undefined
      const route = `#${peer} → #${row.conversationId}`
      return <Stack gap="md">
        {text === undefined ? <UnavailableDetail title={title} issue={issue} /> : (
          <ToolDetailSection title={destination ? `${destination} · ${route}` : route} actions={<>
            {destination !== undefined && <Button size="sm" onClick={() => open(`conversation:${peer}`)}>{t(`Open conversation #${peer}`, `打开会话 #${peer}`)}</Button>}
            {destination !== undefined && entry !== undefined && <Button size="sm" variant="inline" onClick={() => open(`conversation:${peer}?entry=${entry}`)}>{t('View source', '查看原文')}</Button>}
            <CopyButton text={text} ariaLabel={receipt ? t('Copy report', '复制回报') : t('Copy request', '复制委托')} />
          </>}><ToolDetailText text={text} /></ToolDetailSection>
        )}
        {text !== undefined && receipt && task && <ScreenSection title={t('Request', '委托内容')} collapsible defaultOpen={false}
          titleExtra={<CopyButton text={task.text} ariaLabel={t('Copy request', '复制委托')} />}>
          <ToolDetailText text={task.text} />
        </ScreenSection>}
        {row.text && row.text !== text && <ScreenSection title={t('Original message', '收到的原始消息')}
          collapsible defaultOpen={!text || !row.text.includes(text)} titleExtra={<CopyButton text={row.text} ariaLabel={t('Copy original message', '复制原始消息')} />}>
          <ToolDetailText text={row.text} />
        </ScreenSection>}
      </Stack>
    }}
  </TimelineDetailRow>
}

function VerifiedRecord(row: RecordProps & { incoming: false } & Verified) {
  const { task, report, members, receipt } = row
  const { sourceConversationId: source, targetConversationId: target } = task
  const t = useText()
  const jump = useConversationLink()
  const worker = useRootTitle(target)
  const recipient = receipt?.delivery === 'delivered' ? receipt.recipientConversationId : undefined
  const peer = report ? recipient : target
  const other = useRootTitle(peer !== target && peer && (!task.scope || members?.[peer] === task.scope.id) ? peer : undefined)
  if (worker === undefined) return <Unavailable row={row} />
  const destination = peer === target ? worker : other
  const name = destination || (peer ? t(`Conversation #${peer}`, `会话 #${peer}`) : worker) || row.title
  const open = (route: string, askId?: string) => {
    row.onClose()
    jump(route, askId ? { askId } : undefined)
  }
  const navigation = destination !== undefined && peer ? {
    label: t(`Open conversation #${peer}`, `打开会话 #${peer}`), onClick: () => open(`conversation:${peer}`),
  } : undefined
  const text = receipt ? reportSummary(receipt, t) : task.text
  const sourceAction = (entry?: number) => entry !== undefined && <Button size="sm" variant="inline"
    onClick={() => open(`conversation:${target}?entry=${entry}`)}>{t('View source', '查看原文')}</Button>

  const latest = task.status === 'result' || task.status === 'blocked' ? task.reports.at(-1) : undefined
  // A direct request can cross projects. Only independent peers or verified members share questions.
  const monitor = !report && members && (task.scope || task.independent) && !task.turnEnded && task.submissionId
    && (task.status === 'pending' || latest?.automaticAsk) && members[source] === task.scope?.id && members[target] === task.scope?.id
  const evidence = receipt ?? (latest && matches(task, latest) ? latest : undefined)
  const response = !report && evidence && !evidence.automaticAsk ? evidence : undefined
  const title = receipt ? [destination, deliveryLabel(receipt, t)].filter(Boolean).join(' · ') : name
  return <>
    <ToolDetailSection title={title} actions={<>
      {navigation && <Button size="sm" onClick={navigation.onClick}>{navigation.label}</Button>}
      {!evidence?.automaticAsk && sourceAction(evidence?.entryId)}
    </>}>
      <ToolDetailText text={text} />
    </ToolDetailSection>
    {response && <ToolDetailSection title={[
      response.kind === 'blocked' ? t('Blocked', '遇到阻塞') : t('Result', '工作结果'), deliveryLabel(response, t),
    ].join(' · ')}><ToolDetailText text={reportSummary(response, t)} /></ToolDetailSection>}
    {!report && task.status === 'closed' && <ToolDetailText text={t('Request closed', '委托已结束')} />}
    {!report && task.status === 'pending' && task.turnEnded && <ToolDetailText text={t('Turn ended · Awaiting report', '本轮结束 · 等待回报')} />}
    {monitor && <RequestProgress task={task} open={open} />}
  </>
}

function RequestProgress({ task, open }: { task: Task; open: (target: string, askId?: string) => void }) {
  const host = usePluginClientHost()
  const locale = usePluginLocale()
  const t = useText()
  const target = task.targetConversationId
  const subscribe = useCallback((notify: () => void) => host.subscribeConversationSummary(target, notify), [host, target])
  const subscribeAsks = useCallback((notify: () => void) => host.subscribeConversationPendingAsks(target, notify), [host, target])
  const readWorker = () => host.getConversationSummary(target)
  const worker = useSyncExternalStore(subscribe, readWorker, readWorker)
  const read = () => {
    if (!worker?.pendingAskCount || worker.runSubmissionId !== task.submissionId || worker.runStartedAt === undefined) return
    const start = worker.runStartedAt
    return host.getConversationPendingAsks(target).find(a => a.conversationId === target && a.status === 'pending'
      && a.kind === 'question' && a.ownerPluginId === 'core:ask_user' && a.createdAt >= start)
  }
  const ask = useSyncExternalStore(subscribeAsks, read, read)
  const attention = useAttentionTarget(worker, task)
  if (!worker || !monitorsRequest(task, worker) || attention === null) return null
  if (attention) {
    const { action, label, text } = attention
    return <ToolDetailSection title={label} actions={action &&
      <Button size="sm" onClick={() => open(action.route, action.askId)}>{action.label}</Button>}>
      {text && <ToolDetailText text={text} />}
    </ToolDetailSection>
  }
  if (!ask) {
    if (worker.pendingAskCount) return <ToolDetailText text={t('Waiting for input', '等待答复')} />
    if (worker.status !== 'working') return null
    const doing = worker.doing?.trim()
    return <ToolDetailText text={[t('Working', '进行中'), doing && doing !== 'thinking...' && truncateText(doing, 100)].filter(Boolean).join(' · ')} />
  }
  return <ToolDetailSection title={t('Question', '提问')} actions={
    <Button size="sm" onClick={() => open(`conversation:${target}`, ask.id)}>{t('Answer', '前往回答')}</Button>
  }>
    <ToolDetailText text={questionLabel(ask, locale) ?? resolveLocalizedText(ask.title, locale)} />
  </ToolDetailSection>
}
