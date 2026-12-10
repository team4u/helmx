/**
 * Standalone workflow run notifications (settlement & pending human approval).
 *
 * Scoped strictly to standalone runs (`kind === 'workflow'` without `conversationId`):
 * - Conversation-bound runs already deliver structured reports back to their parent
 *   conversation via `deliverAgentReport` and inherit root-tree completion/waiting alerts;
 * - Emits standard protocol `NotificationEvent` payloads with bilingual `LocalizedText`,
 *   deep-link `view`, dedupe `tag`, `browser: true` (background OS notification), and
 *   `suppressWhenViewing: true` (silent in-page when the user already has that run drawer open).
 */
import type { AskSpec, LocalizedText, NotificationEvent } from '@helmx/protocol'
import { WORKFLOW_PLUGIN_ID, type WorkflowRunSummary } from '../contracts.js'
import { formatResultPreview } from './runs/run-repository.js'

const NOTICE_PREVIEW_MAX_CHARS = 160

/** Declarative screen deep-link opening a workflow run drawer directly in Workflow Library. */
export function standaloneRunViewTarget(runId: string): string {
  return `screen:${WORKFLOW_PLUGIN_ID}/library?run=${encodeURIComponent(runId)}`
}

/** Stable notification tag shared across launch / waiting / settlement notices for one run. */
export function standaloneRunNoticeTag(runId: string): string {
  return `helmx-wf-run-${runId}`
}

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

function firstNonEmptyLine(text: string | undefined, maxChars = NOTICE_PREVIEW_MAX_CHARS): string | undefined {
  if (text === undefined) return undefined
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed !== '') {
      return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1)}…`
    }
  }
  return undefined
}

function resolveDisplayName(run: Pick<WorkflowRunSummary, 'id' | 'name' | 'presetName'>): string {
  const candidate = run.presetName?.trim() || run.name.trim()
  return candidate !== '' ? candidate : run.id
}

function resolveResultPreviewLine(summary: WorkflowRunSummary): string | undefined {
  const raw =
    summary.resultPreview ?? (summary.result !== undefined ? formatResultPreview(summary.result) : undefined)
  return firstNonEmptyLine(raw)
}

/** Build a localized `NotificationEvent` when a standalone workflow run starts, or `null` if ineligible. */
export function buildStandaloneLaunchNotification(summary: WorkflowRunSummary): NotificationEvent | null {
  if (summary.kind !== 'workflow' || summary.conversationId !== undefined) return null
  if (summary.status !== 'running') return null

  const displayName = resolveDisplayName(summary)
  return {
    type: 'notification',
    level: 'info',
    title: {
      en: `Workflow started: ${displayName}`,
      'zh-CN': `工作流已启动：${displayName}`,
    },
    body: {
      en: `Run ${summary.id}`,
      'zh-CN': `运行 ID：${summary.id}`,
    },
    view: standaloneRunViewTarget(summary.id),
    tag: standaloneRunNoticeTag(summary.id),
    browser: false,
    suppressWhenViewing: true,
  }
}

/** Build a localized `NotificationEvent` for a settled standalone workflow run, or `null` if ineligible. */
export function buildStandaloneSettlementNotification(summary: WorkflowRunSummary): NotificationEvent | null {
  if (summary.kind !== 'workflow' || summary.conversationId !== undefined) return null
  if (summary.status === 'running') return null

  const displayName = resolveDisplayName(summary)
  const duration =
    summary.settledAt !== undefined && summary.settledAt >= summary.createdAt
      ? formatCompactDuration(summary.settledAt - summary.createdAt)
      : undefined
  const view = standaloneRunViewTarget(summary.id)
  const tag = standaloneRunNoticeTag(summary.id)

  if (summary.status === 'completed') {
    const preview = resolveResultPreviewLine(summary)
    const body: LocalizedText =
      preview !== undefined
        ? duration !== undefined
          ? `${preview} · ${duration}`
          : preview
        : duration !== undefined
          ? { en: `Finished in ${duration}`, 'zh-CN': `已结束 · 耗时 ${duration}` }
          : { en: 'Finished', 'zh-CN': '已完成' }
    return {
      type: 'notification',
      level: 'info',
      title: {
        en: `Workflow completed: ${displayName}`,
        'zh-CN': `工作流已完成：${displayName}`,
      },
      body,
      view,
      tag,
      browser: true,
      suppressWhenViewing: true,
    }
  }

  if (summary.status === 'failed') {
    const errorLine = firstNonEmptyLine(summary.error)
    const body: LocalizedText = errorLine ?? { en: 'Execution failed', 'zh-CN': '执行失败' }
    return {
      type: 'notification',
      level: 'error',
      title: {
        en: `Workflow failed: ${displayName}`,
        'zh-CN': `工作流执行失败：${displayName}`,
      },
      body,
      view,
      tag,
      browser: true,
      suppressWhenViewing: true,
    }
  }

  // status === 'aborted'
  const reasonLine = firstNonEmptyLine(summary.error)
  const body: LocalizedText =
    reasonLine ??
    (duration !== undefined
      ? { en: `Aborted after ${duration}`, 'zh-CN': `运行已中止 · 耗时 ${duration}` }
      : { en: 'Run aborted', 'zh-CN': '运行已中止' })
  return {
    type: 'notification',
    level: 'warning',
    title: {
      en: `Workflow aborted: ${displayName}`,
      'zh-CN': `工作流已中止：${displayName}`,
    },
    body,
    view,
    tag,
    browser: true,
    suppressWhenViewing: true,
  }
}

/** Find the active standalone workflow run that owns `conversationId` (carrier or agent node). */
export function findActiveStandaloneRunForConversation(
  runs: readonly WorkflowRunSummary[],
  conversationId: number,
): WorkflowRunSummary | undefined {
  for (const run of runs) {
    if (run.kind !== 'workflow' || run.conversationId !== undefined || run.status !== 'running') continue
    if (run.carrierConversationId === conversationId) return run
    if (run.nodes?.some((node) => node.conversationId === conversationId)) return run
  }
  return undefined
}

/** Build a localized `NotificationEvent` when an active standalone workflow run awaits human approval. */
export function buildStandalonePendingAskNotification(
  run: Pick<WorkflowRunSummary, 'id' | 'name' | 'presetName'>,
  ask: Pick<AskSpec, 'id' | 'title'>,
): NotificationEvent {
  const displayName = resolveDisplayName(run)
  return {
    type: 'notification',
    level: 'warning',
    title: {
      en: `Workflow awaiting approval: ${displayName}`,
      'zh-CN': `工作流等待审批：${displayName}`,
    },
    body: ask.title,
    view: standaloneRunViewTarget(run.id),
    tag: standaloneRunNoticeTag(run.id),
    browser: true,
    suppressWhenViewing: true,
  }
}
