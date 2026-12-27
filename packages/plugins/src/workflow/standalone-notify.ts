/**
 * Standalone workflow run notifications (launch, settlement & pending human approval).
 */
import { isPlainObject, type AskSpec, type LocalizedText, type NotificationEvent } from '@helmx/protocol'
import { WORKFLOW_PLUGIN_ID, type WorkflowRunSummary } from '../contracts.js'
import { formatResultPreview, truncateText } from './runs/run-repository.js'

const NOTICE_PREVIEW_MAX_CHARS = 160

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

export function firstNonEmptyLine(text: string | undefined, maxChars = NOTICE_PREVIEW_MAX_CHARS): string | undefined {
  if (text === undefined) return undefined
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '')
  return line === undefined ? undefined : truncateText(line, maxChars)
}

export const resolveDisplayName = (run: Pick<WorkflowRunSummary, 'id' | 'name' | 'presetName'>): string =>
  run.presetName?.trim() || run.name.trim() || run.id

const buildStandaloneNotice = (
  runId: string,
  level: NotificationEvent['level'],
  title: LocalizedText,
  body: LocalizedText,
  browser = true,
): NotificationEvent => ({
  type: 'notification',
  level,
  title,
  body,
  view: standaloneRunViewTarget(runId),
  tag: standaloneRunNoticeTag(runId),
  browser,
  suppressWhenViewing: true,
})

export function buildStandaloneLaunchNotification(summary: WorkflowRunSummary): NotificationEvent | null {
  if (summary.kind !== 'workflow' || summary.conversationId !== undefined || summary.status !== 'running') return null
  if (summary.trigger !== undefined || summary.notify !== 'always') return null
  const name = resolveDisplayName(summary)
  return buildStandaloneNotice(
    summary.id,
    'info',
    { en: `Workflow started: ${name}`, 'zh-CN': `工作流已启动：${name}` },
    { en: `Run ${summary.id}`, 'zh-CN': `运行 ID：${summary.id}` },
    false,
  )
}

export function shouldNotifyStandaloneSettlement(summary: WorkflowRunSummary): boolean {
  const policy = summary.notify
  if (policy === 'never') return false
  return policy !== 'auto' || summary.status !== 'completed' ||
    (isPlainObject(summary.result) && summary.result['notify'] === true)
}

export function buildStandaloneSettlementNotification(summary: WorkflowRunSummary): NotificationEvent | null {
  if (summary.kind !== 'workflow' || summary.conversationId !== undefined || summary.status === 'running' || !shouldNotifyStandaloneSettlement(summary)) return null
  const name = resolveDisplayName(summary)
  const duration =
    summary.settledAt !== undefined && summary.settledAt >= summary.createdAt
      ? formatCompactDuration(summary.settledAt - summary.createdAt)
      : undefined

  if (summary.status === 'completed') {
    const message = isPlainObject(summary.result) && (summary.trigger !== undefined || summary.result['notify'] === true)
      ? summary.result['message'] : undefined
    const preview = (typeof message === 'string' ? firstNonEmptyLine(message) : undefined) ?? firstNonEmptyLine(
      summary.resultPreview ?? (summary.result !== undefined ? formatResultPreview(summary.result) : undefined),
    )
    const body: LocalizedText =
      preview !== undefined
        ? duration !== undefined ? `${preview} · ${duration}` : preview
        : duration !== undefined
          ? { en: `Finished in ${duration}`, 'zh-CN': `已结束 · 耗时 ${duration}` }
          : { en: 'Finished', 'zh-CN': '已完成' }
    return buildStandaloneNotice(summary.id, 'info', { en: `Workflow completed: ${name}`, 'zh-CN': `工作流已完成：${name}` }, body)
  }

  if (summary.status === 'failed') {
    return buildStandaloneNotice(
      summary.id,
      'error',
      { en: `Workflow failed: ${name}`, 'zh-CN': `工作流执行失败：${name}` },
      firstNonEmptyLine(summary.error) ?? { en: 'Execution failed', 'zh-CN': '执行失败' },
    )
  }

  const body: LocalizedText =
    firstNonEmptyLine(summary.error) ??
    (duration !== undefined
      ? { en: `Aborted after ${duration}`, 'zh-CN': `运行已中止 · 耗时 ${duration}` }
      : { en: 'Run aborted', 'zh-CN': '运行已中止' })
  return buildStandaloneNotice(summary.id, 'warning', { en: `Workflow aborted: ${name}`, 'zh-CN': `工作流已中止：${name}` }, body)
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

export function buildStandalonePendingAskNotification(
  run: Pick<WorkflowRunSummary, 'id' | 'name' | 'presetName'>,
  ask: Pick<AskSpec, 'id' | 'title'>,
): NotificationEvent {
  const name = resolveDisplayName(run)
  return buildStandaloneNotice(
    run.id,
    'warning',
    { en: `Workflow awaiting approval: ${name}`, 'zh-CN': `工作流等待审批：${name}` },
    ask.title,
  )
}
