import { truncateText } from '@helmx/plugin-client'
import type { WorkPhase, WorkView } from '../work-view.ts'
import type { Request } from './topic-model.ts'
import { sameScope, type useText } from './model.ts'

export type { WorkView }
export type WorkPage = { items: WorkView[]; total: number; unavailable: string[] }
export type Report = Request['reports'][number]
type Text = ReturnType<typeof useText>

export function phaseStatus(work: WorkView | WorkPhase, t: Text) {
  const phase = typeof work === 'string' ? work : work.phase
  if (typeof work !== 'string' && work.executionFailed) return { label: t('Execution failed', '执行失败'), tone: 'err' } as const
  if (typeof work !== 'string' && work.requiresUser) return { label: t('Assign owner', '待指定负责人'), tone: 'warn' } as const
  if (phase === 'active' && typeof work !== 'string' && work.hasRunningExecution) return { label: t('In progress', '进行中'), tone: 'accent' } as const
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

export function workMeta(work: Pick<WorkView, 'revision' | 'ownerConversationId' | 'targetConversationId'> & { next?: WorkView['next']; phase?: WorkPhase }, t: Text, ownerTitle?: string) {
  const { revision, ownerConversationId: owner, targetConversationId: worker, next } = work
  const who = work.phase !== 'paused' && next && {
    user: t('Your turn', '等你处理'), event: t('Waiting for event', '等待外部条件'), none: '',
    worker: t(`With worker #${worker}`, `执行方 #${worker} 处理`), owner: t('Owner to act', '等负责人处理'),
  }[next]
  const responsible = owner ? t(`Owner #${owner}`, `负责人 #${owner}`) : t('No owner', '暂无负责人')
  return [t(`Rev ${revision}`, `第 ${revision} 版`), responsible, ownerTitle && truncateText(ownerTitle, 48), who].filter(Boolean).join(' · ')
}

export function workParticipants({ sourceConversationId, targetConversationId }: Request, t: Text) {
  return t(`Requested by #${sourceConversationId} · Worker #${targetConversationId}`, `发起人 #${sourceConversationId} · 执行方 #${targetConversationId}`)
}

export function matchesWork(task: Request, work: WorkView) {
  return task.dispatchId === work.workId && task.sourceConversationId === work.sourceConversationId
    && task.targetConversationId === work.targetConversationId && task.revision === work.revision
    // Ownership can change without a new revision.
    && task.ownerConversationId === work.ownerConversationId && task.ownerVersion === work.ownerVersion
    && sameScope(task.scope, work.scope) && sameScope(task.sourceScope, work.sourceScope) && sameScope(task.targetScope, work.targetScope)
}

export function currentReport(task: Request, work?: WorkView) {
  return task.reports.findLast(r => r.revision === task.revision && (!work?.reportId || r.reportId === work.reportId))
}

// A new owner only has the work summary until the detail lookup verifies the report.
export function canReviewWork(item: WorkView | Request, conversationId: number) {
  return item.ownerConversationId === conversationId && item.phase === 'review' && !!item.operations?.includes('accept')
    && (!('workId' in item) || (!!item.reportId && item.delivery !== 'pending' && !item.runIds?.length))
}

export function canAcceptWork(item: WorkView | Request, conversationId: number, report?: Report) {
  return canReviewWork(item, conversationId) && report?.kind === 'result' && !!report.reportId && report.delivery !== 'pending'
    && report.revision === item.revision && report.sourceConversationId === item.sourceConversationId
    && report.targetConversationId === item.targetConversationId && ('workId' in item
      ? report.dispatchId === item.workId && item.reportId === report.reportId : report.dispatchId === item.dispatchId)
}
