/** Standalone workflow run notifications (launch, settlement & pending human approval). */
import { isPlainObject, type NotificationEvent } from '@helmx/protocol'
import { WORKFLOW_PLUGIN_ID, type WorkflowRunSummary } from '../contracts.js'

export const standaloneRunViewTarget = (runId: string): string =>
  `screen:${WORKFLOW_PLUGIN_ID}/library?run=${encodeURIComponent(runId)}`

export const standaloneRunNoticeTag = (runId: string): string => `helmx-wf-run-${runId}`

function formatCompactDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms))
  if (safe < 1_000) return `${safe}ms`
  if (safe < 60_000) {
    const secs = safe / 1_000
    return secs >= 10 ? `${Math.round(secs)}s` : `${secs.toFixed(1)}s`
  }
  const totalSeconds = Math.round(safe / 1_000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const remMinutes = minutes % 60
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`
}

const notices = {
  running: { level: 'info', title: { en: 'Workflow started', 'zh-CN': '工作流已启动' } },
  completed: { level: 'info', title: { en: 'Workflow completed', 'zh-CN': '工作流已完成' } },
  failed: { level: 'error', title: { en: 'Workflow failed', 'zh-CN': '工作流执行失败' } },
  aborted: { level: 'warning', title: { en: 'Workflow aborted', 'zh-CN': '工作流已中止' } },
  pending: { level: 'warning', title: { en: 'Workflow awaiting approval', 'zh-CN': '工作流等待审批' } },
} as const

// Global notifications can be replayed to other readers. Only the detail view checks run and receipt access.
function buildStandaloneNotice(runId: string, status: keyof typeof notices, elapsedMs?: number): NotificationEvent {
  const elapsed = elapsedMs === undefined ? '' : ` · ${formatCompactDuration(elapsedMs)}`
  return {
    type: 'notification',
    ...notices[status],
    body: { en: `Run ${runId}${elapsed}`, 'zh-CN': `运行 ID：${runId}${elapsed}` },
    view: standaloneRunViewTarget(runId),
    tag: standaloneRunNoticeTag(runId),
    browser: status !== 'running',
    suppressWhenViewing: true,
  }
}

export function buildStandaloneLaunchNotification(summary: WorkflowRunSummary): NotificationEvent | null {
  if (summary.kind !== 'workflow' || summary.conversationId !== undefined || summary.status !== 'running') return null
  if (summary.trigger !== undefined || summary.notify !== 'always') return null
  return buildStandaloneNotice(summary.id, summary.status)
}

export function shouldNotifyStandaloneSettlement(summary: WorkflowRunSummary): boolean {
  const policy = summary.notify
  if (policy === 'never') return false
  return policy !== 'auto' || summary.status !== 'completed' ||
    (isPlainObject(summary.result) && summary.result['notify'] === true)
}

export function buildStandaloneSettlementNotification(summary: WorkflowRunSummary): NotificationEvent | null {
  if (summary.kind !== 'workflow' || summary.conversationId !== undefined || summary.status === 'running' || !shouldNotifyStandaloneSettlement(summary)) return null
  const elapsed = summary.settledAt !== undefined && summary.settledAt >= summary.createdAt ? summary.settledAt - summary.createdAt : undefined
  return buildStandaloneNotice(summary.id, summary.status, elapsed)
}

export function findActiveStandaloneRunForConversation(
  runs: readonly WorkflowRunSummary[],
  conversationId: number,
): WorkflowRunSummary | undefined {
  return runs.find(
    (run) =>
      run.kind === 'workflow' &&
      run.conversationId === undefined &&
      run.status === 'running' &&
      (run.carrierConversationId === conversationId || run.nodes?.some((n) => n.conversationId === conversationId) === true),
  )
}

export function buildStandalonePendingAskNotification(runId: string): NotificationEvent {
  return buildStandaloneNotice(runId, 'pending')
}
