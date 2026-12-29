import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { ConversationSummary, ConversationTrackingDoc, DraftScope, TimelineRendererProps, ToolDetailProps } from '@helmx/protocol/browser'
import { asRecord, isPosInt as isConversationId, truncateText, useDirectoryMembership, type GroupMembershipLookup, useConversationAttention, usePluginClientHost, useConversationPreview, usePluginDocState, usePluginLocale } from '@helmx/plugin-client'
import { Button, CopyButton, LoadingState, resolveLocalizedText, ScreenSection, Stack, TimelineDetailRow, ToolDetailSection, ToolDetailText } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { ScopeDirectory } from '../discussion.ts'
import type { DispatchList } from '../work-view.ts'
import { useDispatchQuery, useSharedQuery } from './dispatch-query.ts'
import { useAttentionTarget } from './use-attention-target.ts'
import { Changes, Evidence, WorkInfo, WorkLookup } from './work-detail.tsx'
import { currentReport, phaseStatus, type WorkPage } from './work-model.ts'
import { monitorsRequest, type Directory } from './topic-model.ts'
import { submissionOwners, workTarget } from './related-work.ts'
import { decodeActionResult, deliveryLabel, questionLabel, reportSummary, useConversationLink, useRootSummary, useText } from './model.ts'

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
  if (meta.renderer === 'collaboration:work') {
    const valid = entry.kind === 'helmx.input' && data.origin === 'agent' && typeof data.id === 'string' && /^work:[a-f0-9]{32}$/.test(data.id)
      && isRecordId(meta.workId) && isConversationId(meta.revision)
    const title = t('Work update', '工作更新')
    return <TimelineDetailRow title={title} icon="history" summary={valid ? t(`Rev ${meta.revision}`, `第 ${meta.revision} 版`) : undefined}>
      {close => <WorkEvent conversationId={conversationId} workId={valid ? meta.workId : undefined} title={title} close={close} />}
    </TimelineDetailRow>
  }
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
  if (['builtin:collaboration.work_create', 'builtin:collaboration.work_update', 'builtin:collaboration.work_wait'].includes(String(input.actionId))) {
    const matches = (args.workId === undefined || args.workId === meta.workId)
      && (args.conversationId === undefined || args.conversationId === props.conversationId)
    return <WorkEvent workId={matches ? meta.workId : undefined} title={t('Work details', '工作详情')} conversationId={props.conversationId} close={props.onClose} />
  }
  const matchesInput = report ? args.dispatchId === undefined || args.dispatchId === meta.dispatchId
    : args.targetConversationId === undefined || args.targetConversationId === meta.targetConversationId
  return <WorkRecord conversationId={props.conversationId} meta={matchesInput ? meta : {}} report={report} incoming={false}
    title={report ? t('Report', '汇报') : t('Delegate', '委托')} onClose={props.onClose} />
}

type RecordProps = {
  conversationId: number; title: string; report: boolean; meta: Readonly<Record<string, unknown>>
} & ({ incoming: true; text: string } | { incoming: false; onClose: () => void })
type Task = DispatchList['dispatches'][number]
type Verified = { task: Task; refresh: () => void; receipt?: Task['reports'][number]; members?: GroupMembershipLookup }
type Issue = { error?: string; retry: () => void }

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

function useRootTitle(id?: number) {
  return useRootSummary(id, summary => summary.title)
}

function WorkEvent({ conversationId, workId, title, close }: { conversationId: number; workId: unknown; title: string; close: () => void }) {
  const host = usePluginClientHost()
  const authenticated = useSyncExternalStore(host.subscribeAuthenticated, host.getAuthenticated, host.getAuthenticated)
  const changes = usePluginDocState<CollaborationRevision>('revision')
  const viewer = useRootTitle(conversationId)
  if (!authenticated || viewer === undefined || !isRecordId(workId)) return <UnavailableDetail title={title} />
  if (changes.status !== 'ready' || !changes.data) return <UnavailableDetail title={title} issue={changes} />
  return <WorkEventDetail conversationId={conversationId} workId={workId} revision={changes.data} close={close} title={title} />
}

function WorkEventDetail({ conversationId, workId, revision, close, title }: {
  conversationId: number; workId: string; revision: CollaborationRevision; close: () => void; title: string
}) {
  const open = useConversationLink()
  const query = useSharedQuery<WorkPage>('work', { conversationId, workId, includeClosed: true, limit: 1 }, revision, workId)
  const work = query.ready && query.data?.items.find(w => w.workId === workId
    && [w.targetConversationId, w.sourceConversationId, w.ownerConversationId].includes(conversationId))
  if (!work) return <UnavailableDetail title={title} issue={query.ready ? undefined : query} />
  return <Stack gap="md">
    <strong>{work.title}</strong>
    <WorkLookup work={work} conversationId={conversationId} close={close} jump={route => { close(); open(route) }} ready refresh={query.retry}
      revision={`${revision.generation}/${revision.revision}`} />
  </Stack>
}

function WorkRecord(row: RecordProps) {
  const host = usePluginClientHost()
  const authenticated = useSyncExternalStore(host.subscribeAuthenticated, host.getAuthenticated, host.getAuthenticated)
  const changes = usePluginDocState<CollaborationRevision>('revision')
  const { scope, dispatchId, sourceConversationId: source, targetConversationId: target, reportId } = row.meta
  const owner = row.incoming ? (row.report ? row.meta.recipientConversationId : target) : (row.report ? target : source)
  const viewer = useRootTitle(row.conversationId)
  if (!authenticated || viewer === undefined || !isRecordId(dispatchId) || !isConversationId(source) || !isConversationId(target)
    || (source === target && !row.report) || owner !== row.conversationId || (row.report && !isRecordId(reportId)) || (scope !== undefined && !isScope(scope))) {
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
  const tasks = props.query.data?.dispatches.filter(task => matches(task, props.row.meta)) ?? []
  const membership = useDirectoryMembership(binding.pluginId, binding.doc, directory.status === 'ready' ? directory.data : undefined,
    [props.row.conversationId, ...tasks.flatMap(task => [task.sourceConversationId, task.targetConversationId])])
  if (directory.status !== 'ready' || !directory.data) return <Unavailable row={props.row} issue={directory} />
  if (membership.error || membership.pending) return <Unavailable row={props.row} issue={membership} />
  return <RecordView {...props} directory={directory.data} members={membership.get} />
}

function verify(row: RecordProps, tasks: Task[], refresh: () => void, directory?: Directory, members?: GroupMembershipLookup): Verified | undefined {
  const task = tasks.find(d => matches(d, row.meta))
  if (!task || (task.sourceConversationId === task.targetConversationId && !task.local)) return
  const { scope, targetConversationId } = task
  if (scope && (!directory?.groups.some(g => g.id === scope.id) || members?.(targetConversationId) !== scope.id
    || (row.conversationId === task.sourceConversationId && members(row.conversationId) !== scope.id))) return
  const receipt = row.report ? task.reports.find(r => r.reportId === row.meta.reportId && matches(task, r)
    && (!row.incoming || (r.delivery === 'delivered' && r.recipientConversationId === row.conversationId))) : undefined
  if (row.report && !receipt) return
  return { task, receipt, members, refresh }
}

function RecordView({ row, query, directory, members }: LookupProps & { directory?: Directory; members?: GroupMembershipLookup }) {
  const verified = query.ready && query.data ? verify(row, query.data.dispatches, query.retry, directory, members) : undefined
  const issue = query.ready ? undefined : query
  // Keep the detail open across a retry, but revoke its links as soon as verification expires.
  if (row.incoming) return <IncomingMessage row={row} verified={verified} issue={issue} />
  return verified ? <VerifiedRecord {...row} {...verified} /> : <Unavailable row={row} issue={issue} />
}

function IncomingMessage({ row, verified, issue }: { row: RecordProps & { incoming: true }; verified?: Verified; issue?: Issue }) {
  const t = useText()
  const preview = useConversationPreview()
  const jump = useConversationLink()
  const { task, receipt, members } = verified ?? {}
  const peer = receipt ? task?.targetConversationId : task?.sourceConversationId
  const destination = useRootTitle(peer && (!task?.scope || members?.(peer) === task.scope.id) ? peer : undefined)
  const available = task && (!receipt || destination !== undefined)
  const title = !available || receipt?.kind !== 'blocked' ? row.title
    : receipt.automaticAsk ? t('Input requested', '待答回报') : t('Blocker reported', '阻塞回报')
  const name = destination?.trim() || `#${peer}`
  const state = task && receipt && receipt.revision !== task.revision ? t(`Earlier rev ${receipt.revision} · `, `旧版 · 第 ${receipt.revision} 版 · `)
    : task?.phase ? `${phaseStatus(task.phase, t).label} · ` : ''
  const summary = available ? `${state}${truncateText(name, 24)} · ${truncateText(task.text.replace(/\s+/g, ' ').trim(), 60)}`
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
            {destination !== undefined && entry !== undefined && <Button size="sm" variant="inline" onClick={() => { close(); preview(peer!, entry) }}>{t('View source', '查看原文')}</Button>}
            <CopyButton text={text} ariaLabel={receipt ? t('Copy report', '复制回报') : t('Copy request', '复制委托')} />
          </>}><ToolDetailText text={text} /></ToolDetailSection>
        )}
        {available && verified && <>
          <WorkInfo task={task} conversationId={row.conversationId} receiptId={receipt?.reportId} ready refresh={verified.refresh} />
          {receipt && <Evidence report={receipt} close={close} />}
          <Changes task={task} />
        </>}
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
  const preview = useConversationPreview()
  const jump = useConversationLink()
  const worker = useRootTitle(target)
  const projection = usePluginDocState<ConversationTrackingDoc>('tracking-index')
  const monitor = !report && members && (task.scope || task.independent) && !task.sourceScope && !task.targetScope
    && members(source) === (task.scope?.id ?? null) && members(target) === (task.scope?.id ?? null)
  const unique = useMemo(() => monitor && submissionOwners([
    { workId: task.dispatchId, targetConversationId: target, submissionId: task.submissionId },
  ], projection.data?.work), [monitor, target, task.dispatchId, task.submissionId, projection.data?.work])
  const live = useRootSummary(monitor ? target : undefined, summary => {
    if (!monitorsRequest(task, summary) || (!task.scope && summary.hasGroupMembership)) return
    if (unique && unique(target, summary.runSubmissionId, task.dispatchId)) return summary
  })
  const facts = useConversationAttention(live?.id ?? null)
  const selected = facts === null ? undefined : live
  const recipient = receipt?.delivery === 'delivered' ? receipt.recipientConversationId : undefined
  const peer = report ? recipient : target
  const other = useRootTitle(peer !== target && peer && (peer !== source || !task.scope || members?.(peer) === task.scope.id) ? peer : undefined)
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
    onClick={() => { row.onClose(); preview(target, entry) }}>{t('View source', '查看原文')}</Button>

  const latest = task.status === 'result' || task.status === 'blocked' ? currentReport(task) : undefined
  const evidence = receipt ?? (latest && matches(task, latest) ? latest : undefined)
  const response = !report && evidence && !evidence.automaticAsk ? evidence : undefined
  const title = receipt ? [destination, deliveryLabel(receipt, t)].filter(Boolean).join(' · ') : name
  return <>
    <ToolDetailSection title={title} actions={<>
      {navigation && <Button size="sm" onClick={navigation.onClick}>{navigation.label}</Button>}
      {!evidence?.automaticAsk && sourceAction(evidence?.entryId)}
    </>}>
      {selected?.model && <span className="text-muted">{t('Current conversation model', '目标会话当前模型')} · {selected.model}</span>}
      <ToolDetailText text={text} />
    </ToolDetailSection>
    <WorkInfo task={task} conversationId={row.conversationId} receiptId={receipt?.reportId} ready refresh={row.refresh} />
    <Changes task={task} />
    {response && <ToolDetailSection title={[
      response.kind === 'blocked' ? t('Blocker reported', '阻塞回报') : t('Result', '工作结果'), deliveryLabel(response, t),
    ].join(' · ')}><ToolDetailText text={reportSummary(response, t)} /></ToolDetailSection>}
    {evidence && <Evidence report={evidence} close={row.onClose} />}
    {!report && task.status === 'closed' && !task.phase && <ToolDetailText text={t('Request closed', '委托已结束')} />}
    {!report && task.status === 'pending' && task.turnEnded && (!task.phase || task.phase === 'active') && <ToolDetailText text={t('Turn ended · Awaiting report', '本轮结束 · 等待回报')} />}
    {selected && <RequestProgress task={task} worker={selected} targetFact={workTarget(facts, selected)} open={open} />}
  </>
}

function RequestProgress({ task, worker, targetFact, open }: {
  task: Task; worker: ConversationSummary; targetFact: ReturnType<typeof workTarget>; open: (target: string, askId?: string) => void
}) {
  const host = usePluginClientHost()
  const locale = usePluginLocale()
  const t = useText()
  const target = task.targetConversationId
  const subscribeAsks = useCallback((notify: () => void) => host.subscribeConversationPendingAsks(target, notify), [host, target])
  const read = () => {
    if (!worker.pendingAskCount || worker.runStartedAt === undefined) return
    const start = worker.runStartedAt
    return host.getConversationPendingAsks(target).find(a => a.conversationId === target && a.status === 'pending'
      && a.kind === 'question' && a.ownerPluginId === 'core:ask_user' && a.createdAt >= start)
  }
  const ask = useSyncExternalStore(subscribeAsks, read, read)
  const attention = useAttentionTarget(worker, targetFact, true)
  if (attention) {
    const { action, label, text } = attention
    return <ToolDetailSection title={label} actions={action &&
      <Button size="sm" onClick={() => open(action.route, action.askId)}>{action.label}</Button>}>
      {text && <ToolDetailText text={text} />}
    </ToolDetailSection>
  }
  if (!ask) {
    if (worker.pendingAskCount) return <ToolDetailText text={t('Waiting for input', '等待答复')} />
    if (worker.status !== 'working' || (task.phase && task.phase !== 'active')) return null
    const doing = !worker.quiet && worker.doing?.trim()
    return <ToolDetailText text={[t('Working', '进行中'), doing && doing !== 'thinking...' && truncateText(doing, 100)].filter(Boolean).join(' · ')} />
  }
  return <ToolDetailSection title={t('Question', '提问')} actions={
    <Button size="sm" onClick={() => open(`conversation:${target}`, ask.id)}>{t('Answer', '前往回答')}</Button>
  }>
    <ToolDetailText text={questionLabel(ask, locale) ?? resolveLocalizedText(ask.title, locale)} />
  </ToolDetailSection>
}
