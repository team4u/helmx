import type { ReactNode } from 'react'
import { useExecutionRevision } from './work-query.ts'
import { ExecutionRows, isConversationArchived, PluginQueryState, PluginSlot, useConversationPreview, usePluginAction, usePluginContext, usePluginQuery } from '@helmx/plugin-client'
import { Badge, Button, Callout, MonoId, ScreenSection, Stack, ToolDetailText, formatTime } from '@helmx/ui'
import type { WorkDetail, WorkSummary } from '../work-contracts.ts'
import { deliveryLabel, reportSummary, useRootSummary, useText } from './model.ts'
import { currentReport, phaseStatus, workMeta, workParticipants, type Report } from './work-model.ts'
import { WorkActions } from './work-actions.tsx'

type Navigation = { jump: (route: string) => void; close: () => void }
type DetailProps = Navigation & {
  conversationId: number; ready: boolean; refresh: () => void; showEntry?: (id: number) => void; showQuestion?: (id: number) => void
}

export function WorkWarning({ unavailable }: { unavailable: string[] }) {
  const t = useText()
  if (!unavailable.length) return null
  return <Callout tone="warn">{t('Some work information is unavailable.', '部分工作信息暂不可用。')}
    <ToolDetailText text={unavailable.join('\n')} />
  </Callout>
}

export function Evidence({ report, close }: { report: Report; close: () => void }) {
  const t = useText()
  const ctx = usePluginContext()
  const preview = useConversationPreview()
  if (!report.evidence?.length) return null
  return <Stack gap="xs">
    {report.evidence.map(({ conversationId: id, entryId, artifactId, runId }, i) => <Stack key={i} direction="horizontal" align="center" wrap gap="sm">
      {entryId && <Button size="sm" variant="inline" onClick={() => { close(); preview(id, entryId) }}>
        {t(`Evidence #${id} · Entry ${entryId}`, `证据 #${id} · 消息 ${entryId}`)}</Button>}
      {artifactId && <Button size="sm" variant="inline" icon="file" title={artifactId} onClick={() => {
        close(); ctx.openArtifact(artifactId, { conversationId: id, mode: 'modal' })
      }}>{t(`Artifact #${id} · ${i + 1}`, `产物 #${id} · ${i + 1}`)}</Button>}
      {runId && <><Button size="sm" variant="inline" onClick={() => { close(); preview(id) }}>{t(`Run in #${id}`, `运行会话 #${id}`)}</Button>
        <MonoId value={runId} /></>}
    </Stack>)}
  </Stack>
}

export function Changes({ task }: { task: WorkDetail }) {
  const t = useText()
  const decision = task.decision
  return <>
    {task.changes?.filter(c => c.operation !== 'accept').map((change, i) => <ScreenSection key={i} rule title={[
      t(`Rev ${change.revision}`, `第 ${change.revision} 版`), change.actor && `#${change.actor}`, formatTime(change.createdAt),
    ].filter(Boolean).join(' · ')}><ToolDetailText text={change.operation && change.text === change.operation ? {
      stop_waiting: t('Stopped waiting for report', '已停止等待回报'), pause: t('Paused', '暂停工作'), resume: t('Resumed', '继续工作'), cancel: t('Cancelled', '取消工作'), wait: t('Wait registered', '设置等待'),
      takeover: t('Ownership transferred', '接管工作'), amend: change.text, accept: t('Accepted', '验收通过'),
    }[change.operation] : change.text} /></ScreenSection>)}
    {decision && <ScreenSection rule title={t(`Accepted by #${decision.actor} · Rev ${decision.revision}`, `会话 #${decision.actor} 验收 · 第 ${decision.revision} 版`)}>
      <div className="text-muted tabular-nums">{formatTime(decision.at)} · {t('Report', '回报')} <MonoId value={decision.reportId} display={decision.reportId.slice(0, 8)} /></div>
      {decision.reason && <ToolDetailText text={decision.reason} />}
    </ScreenSection>}
  </>
}

function DeliveryDetails({ task, conversationId, ready, refresh }: Pick<DetailProps, 'conversationId' | 'ready' | 'refresh'> & { task: WorkDetail }) {
  const t = useText()
  const retry = usePluginAction<WorkSummary>({ onSuccess: refresh })
  const { notification, deliveryIssues, workId, revision: expectedRevision } = task
  const participant = !task.unavailable.includes(workId) && (conversationId === task.ownerConversationId || conversationId === task.targetConversationId)
  const outcomes = {
    queued: t('Queued', '已入队'), pending: t('Pending', '等待投递'), delivered: t('Delivered', '已送达'), acknowledged: t('Confirmed by worker', '执行方已确认'),
    withdrawn: t('Withdrawn', '已撤回'), stored: t('Stored', '已留存'),
  }
  const reasons = { amend: t('Amendment', '追加要求'), wait: t('Wake', '等待唤醒'), resume: t('Resume', '恢复工作'),
    nudge: t('Reminder', '补交提醒'), report: t('Report', '工作回报') }
  return <>
    {notification && <Callout title={t('Notification pending', '通知尚未送达')}>
      <div>{reasons[notification.reason]} · {notification.error}</div>
      <div>{t('Delivery resumes when the destination is available. Retrying only checks and sends this notification.', '目标恢复可用后自动补投。重试只核查并投递这条通知。')}</div>
      {participant && <Button size="sm" disabled={!ready} pending={retry.pending} onClick={() => void retry.run('work_retry_notification', {
        conversationId, workId, expectedRevision, expectedOwnerVersion: task.ownerVersion, notificationId: notification.id,
      }, { conversationId })}>{t('Retry notification', '重试通知')}</Button>}
      {retry.error && <div role="alert">{retry.error}</div>}
    </Callout>}
    {!!deliveryIssues?.length && <ScreenSection rule collapsible defaultOpen={false} title={t('Delivery history', '通知异常记录')} count={deliveryIssues.length}>
      {deliveryIssues.map((issue, i) => <Stack key={i} gap="xs">
        <strong>{[t(`Rev ${issue.revision}`, `第 ${issue.revision} 版`), reasons[issue.reason], outcomes[issue.outcome]].join(' · ')}</strong>
        <div className="text-muted tabular-nums">{formatTime(issue.firstAt)} – {formatTime(issue.lastAt)} · {t(`${issue.attempts} failures`, `失败 ${issue.attempts} 次`)}</div>
        <ToolDetailText text={issue.error} />
      </Stack>)}
    </ScreenSection>}
  </>
}

export function WorkExecutionDetails({ task, jump, close }: Navigation & { task: WorkDetail }) {
  const report = currentReport(task)
  return <>
    {!!task.executions?.length && <ExecutionRows revision={task.revision} executions={task.executions} jump={jump} close={close} />}
    {report && task.worktreeId && <PluginSlot name="result-changes" slotProps={{
      worktreeId: task.worktreeId, targetConversationId: task.targetConversationId, reportedAt: report.createdAt, jump,
    }} />}
  </>
}

export function WorkInfo({ task, receiptId, children, jump, close, ...props }: DetailProps & { task: WorkDetail; receiptId?: string; children?: ReactNode }) {
  const t = useText()
  const report = currentReport(task)
  const status = phaseStatus(task, t)
  const blocker = task.phase === 'blocked' && report?.kind === 'blocked' && !report.automaticAsk ? report : undefined
  const ownerId = task.ownerConversationId
  const owner = useRootSummary(ownerId, summary => summary)
  const ownerIssue = !ownerId ? undefined : !owner ? t('Owner unavailable', '负责人会话不可用')
    : isConversationArchived(owner) ? t('Owner archived', '负责人会话已归档') : undefined
  // Receipt headings name only the recorded recipient. The current owner may be different.
  const ownerTitle = receiptId ? undefined : owner?.title
  const current = !receiptId || receiptId === report?.reportId
  return <Stack direction="horizontal" align="center" wrap gap="sm">
    <Badge tone={status.tone}>{status.label}</Badge>
    <span className="text-muted tabular-nums">{workMeta(task, t, ownerTitle)}</span>
    {task.requiresUser && <Callout tone="warn">{t('Choose an active conversation to take responsibility for this work.', '请指定一个可用会话接管这项工作。')}</Callout>}
    {task.phase === 'waiting' && task.next === 'event' && <Callout title={t('Waiting for an event', '等待外部条件')}>
      <div>{task.summary}</div>{t('The worker will check again when the event occurs or the wait expires.', '条件触发或等待超时后，系统会唤醒执行方复核。')}
    </Callout>}
    {task.phase === 'blocked' && <Callout tone={task.executionFailed || task.admission === 'failed' ? 'err' : 'info'} title={t('What stopped progress', '受阻原因')}>
      <ToolDetailText text={task.error ?? blocker?.summary ?? task.summary ?? t('Check the worker’s latest message.', '请查看执行会话的最新消息。')} />
      {ownerId && <div>{t(`Owner #${ownerId} needs to check the cause and decide how to continue.`, `由负责人 #${ownerId} 核查原因，决定如何继续。`)}</div>}
    </Callout>}
    {ownerIssue && <Badge tone="warn">{ownerIssue}</Badge>}
    {task.phase === 'uncertain' && <Callout title={t('Needs verification', '待核实')}><div>{task.summary}</div>{task.operations.length === 1 && task.operations.includes('stop_waiting')
      ? t('Retry Stop waiting for report to check the original withdrawal.', '再次选择「停止等待回报」可核对原撤回请求。')
      : task.operations.includes('takeover')
      ? t('Stopping is unconfirmed. A new owner can retry the stop.', '停止结果待核实，交接后可由新负责人重试停止。')
      : t('Verify the last operation before a handoff. It may already have taken effect.', '上次操作可能已生效，请先核实结果再交接。')}</Callout>}
    <WorkWarning unavailable={task.unavailable} />
    {current && props.ready && !task.unavailable.includes(task.workId) && <WorkExecutionDetails task={task} jump={jump} close={close} />}
    {current && <DeliveryDetails task={task} {...props} />}
    {current ? <WorkActions {...props} item={task} ownerIssue={ownerIssue}>
      <Stack className="w-full" gap="md">
        <div className="text-muted tabular-nums">{workParticipants(task, t)}</div>
        {children}
      </Stack>
    </WorkActions> : children}
  </Stack>
}

export function WorkLookup({ revision, workId, ...props }: DetailProps & { workId: string; revision: string | number }) {
  const query = usePluginQuery<WorkDetail>('work_detail', { conversationId: props.conversationId, workId }, { revision: `${revision}/${useExecutionRevision(workId)}` })
  if (!query.data) return <PluginQueryState query={query} />
  return <WorkDetails {...props} task={query.data} ready={props.ready && query.ready} refresh={() => { query.retry(); props.refresh() }} />
}

export function WorkDetails({ task, showEntry, showQuestion, jump, close, ...props }: DetailProps & { task: WorkDetail }) {
  const t = useText()
  const target = task.targetConversationId
  const report = currentReport(task)
  const renderReport = (r: Report) => <ScreenSection key={r.reportId} rule title={[
    r.revision === task.revision ? t(`Rev ${r.revision}`, `第 ${r.revision} 版`) : t(`Earlier rev ${r.revision}`, `旧版 · 第 ${r.revision} 版`),
    r.kind === 'blocked' ? t('Blocker', '阻塞回报') : t('Result', '工作回报'), deliveryLabel(r, t), formatTime(r.createdAt),
  ].join(' · ')} titleExtra={task.decision?.reportId === r.reportId ? <Badge tone="ok">{t('Accepted', '已验收')}</Badge> : undefined}>
    {!(r === report && task.phase === 'blocked' && r.kind === 'blocked' && !r.automaticAsk) && <ToolDetailText text={reportSummary(r, t)} />}
    {r.error && task.notification?.id !== r.reportId && <Callout>{r.error}</Callout>}
    {r.entryId && <Button size="sm" variant="inline" onClick={() => showEntry ? showEntry(r.entryId!) : jump(`conversation:${target}?entry=${r.entryId}`)}>{t('View source', '查看原文')}</Button>}
    <Evidence report={r} close={close} />
  </ScreenSection>
  return <WorkInfo {...props} task={task} jump={jump} close={close}>
    {task.summary && !['blocked', 'uncertain', 'waiting'].includes(task.phase) && task.summary !== task.text && task.summary !== report?.summary && task.summary !== task.error &&
      <div className="text-muted">{task.summary}</div>}
    {task.error && task.phase !== 'blocked' && <Callout tone="err">{task.error}</Callout>}
    {report && renderReport(report)}
    <ScreenSection title={task.local ? t('Local work', '本地工作') : t('Request', '委托内容')} rule
      titleExtra={<MonoId value={task.workId} display={task.workId.slice(0, 8)} />}>
      <ToolDetailText text={task.text} />
      {showQuestion && task.sourceEntryId && <Button size="sm" variant="inline" onClick={() => showQuestion(task.sourceEntryId!)}>{t('Original question', '原问题')}</Button>}
      {task.parentWorkId && <div>{t('Parent work', '上级工作')} <MonoId value={task.parentWorkId} /></div>}
    </ScreenSection>
    <Changes task={task} />
    {task.reports.toReversed().filter(r => r !== report).map(renderReport)}
  </WorkInfo>
}
