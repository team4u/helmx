import { truncateText } from '@helmx/plugin-client'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WorkDetail, WorkSummary } from '../work-contracts.ts'
import type { useText } from './model.ts'

export type { WorkSummary }
export type { WorkPage } from '../work-contracts.ts'
export type Report = WorkDetail['reports'][number]
type Text = ReturnType<typeof useText>

export function workSignal(work: WorkSummary, worker?: ConversationSummary, unread = false) {
  if (work.executionFailed || worker?.status === 'error') return 'failed'
  if (work.ask || work.requiresUser || worker?.status === 'blocked' || worker?.pendingAskCount) return 'blocked'
  if (unread) return 'done'
  if (worker?.status === 'working' && !worker.quiet || work.phase === 'active' && work.runIds?.length) return 'working'
}

export function phaseStatus(work: WorkSummary, t: Text) {
  const { phase } = work
  if (work.stoppedWaiting) return { label: t('Stopped waiting for report', '已停止等待回报'), tone: 'neutral' } as const
  if (work.admission === 'preparing') return { label: t('Preparing', '准备中'), tone: 'neutral' } as const
  if (work.admission === 'sending') return { label: t('Sending', '投递中'), tone: 'accent' } as const
  if (work.executionFailed) return { label: t('Execution failed', '执行失败'), tone: 'err' } as const
  if (work.requiresUser) return { label: t('Assign owner', '待指定负责人'), tone: 'warn' } as const
  if (workSignal(work) === 'working') return { label: t('In progress', '进行中'), tone: 'accent' } as const
  return ({
    active: { label: t('Open', '未完成'), tone: 'neutral' },
    waiting: { label: t('Waiting', '等待中'), tone: 'neutral' },
    blocked: { label: t('Blocked · Owner to act', '待负责人排障'), tone: 'neutral' },
    review: { label: t('Awaiting review', '待验收'), tone: 'neutral' },
    paused: { label: t('Paused', '已暂停'), tone: 'neutral' },
    completed: { label: t('Completed', '已完成'), tone: 'ok' },
    cancelled: { label: t('Cancelled', '已取消'), tone: 'neutral' },
    uncertain: { label: t('Needs verification', '待核实'), tone: 'neutral' },
  } as const)[phase]
}

export function workMeta(work: WorkSummary, t: Text, ownerTitle?: string) {
  const { revision, ownerConversationId: owner, targetConversationId: worker, next } = work
  const who = work.phase !== 'paused' && next && {
    user: t('Your turn', '等你处理'), event: t('Waiting for event', '等待外部条件'), none: '',
    worker: t(`With worker #${worker}`, `执行方 #${worker} 处理`), owner: t('Owner to act', '等负责人处理'),
  }[next]
  const responsible = owner ? t(`Owner #${owner}`, `负责人 #${owner}`) : t('No owner', '暂无负责人')
  return [t(`Rev ${revision}`, `第 ${revision} 版`), responsible, ownerTitle && truncateText(ownerTitle, 48), who].filter(Boolean).join(' · ')
}

export function workParticipants({ sourceConversationId, targetConversationId }: WorkSummary, t: Text) {
  return t(`Requested by #${sourceConversationId} · Worker #${targetConversationId}`, `发起人 #${sourceConversationId} · 执行方 #${targetConversationId}`)
}

export function currentReport(task: WorkDetail) {
  return task.reports.find(r => r.reportId === task.reportId && r.revision === task.revision && r.workId === task.workId
    && r.sourceConversationId === task.sourceConversationId && r.targetConversationId === task.targetConversationId)
}

// Withdrawal must be resumable from either view after reload, even if the first response was lost.
export function stopRequestId(item: WorkSummary) {
  return `stop-${item.workId}-${item.revision}-${item.ownerVersion}`
}

export function canReviewWork(item: WorkSummary, conversationId: number) {
  return item.ownerConversationId === conversationId && item.operations.includes('accept') && !!item.reportId && item.delivery !== 'pending'
}
