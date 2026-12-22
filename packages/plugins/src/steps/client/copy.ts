/** Bilingual display copy dictionary for builtin:steps client surfaces (en / zh-CN). */
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import type { StepStatus, StepsSettledOutcome, StepsToolPresentationMeta } from './types.ts'
import type { StepsTraySummary, StepsTrayVisualPhase } from './models.ts'

const isZh = (locale: HelmxLocale): boolean => locale === 'zh-CN'

export const STEPS_COPY = {
  trayRegionAria: { en: 'Task checklist', 'zh-CN': '任务步骤清单' },
  trayTitle: { en: 'Steps', 'zh-CN': '步骤' },
  trayExpand: { en: 'Expand checklist', 'zh-CN': '展开步骤清单' },
  trayCollapse: { en: 'Collapse checklist', 'zh-CN': '收起步骤清单' },
  trayDismiss: { en: 'Dismiss checklist', 'zh-CN': '收起关闭清单' },
  actionDismiss: { en: 'Dismiss steps', 'zh-CN': '关闭步骤清单' },
  statusWorking: { en: 'In progress', 'zh-CN': '执行中' },
  statusCompleted: { en: 'Completed', 'zh-CN': '已完成' },
  statusPaused: { en: 'Paused', 'zh-CN': '已暂停' },
  statusInterrupted: { en: 'Stopped', 'zh-CN': '已中断' },
  statusPending: { en: 'Pending', 'zh-CN': '待开始' },
  statusDone: { en: 'Done', 'zh-CN': '已完成' },
  statusSkipped: { en: 'Skipped', 'zh-CN': '已跳过' },
  statusFailed: { en: 'Failed', 'zh-CN': '失败' },
  toolTitle: { en: 'Update steps', 'zh-CN': '更新步骤' },
  toolCleared: { en: 'Cleared checklist', 'zh-CN': '已清空清单' },
  toolStatusRunning: { en: 'Running', 'zh-CN': '运行中' },
  toolStatusDone: { en: 'Done', 'zh-CN': '已完成' },
  toolStatusError: { en: 'Failed', 'zh-CN': '失败' },
  toolFallbackUnavailable: { en: 'Details unavailable', 'zh-CN': '暂无结构化摘要' },
  detailChecklist: { en: 'Checklist', 'zh-CN': '步骤清单' },
  detailRunning: { en: 'Updating the checklist…', 'zh-CN': '正在更新步骤清单…' },
  detailNoSnapshot: { en: 'No checklist snapshot was recorded for this call.', 'zh-CN': '本次调用没有记录清单快照。' },
} as const satisfies Record<string, LocalizedText>

const PHASE_COPY: Readonly<Record<StepsTrayVisualPhase, LocalizedText>> = {
  completed: STEPS_COPY.statusCompleted, completed_with_failures: STEPS_COPY.statusFailed,
  working: STEPS_COPY.statusWorking, paused: STEPS_COPY.statusPaused,
  interrupted: STEPS_COPY.statusInterrupted, pending: STEPS_COPY.statusPending,
}

const STATIC_ITEM_COPY: Readonly<Record<Exclude<StepStatus, 'in_progress'>, LocalizedText>> = {
  done: STEPS_COPY.statusDone, failed: STEPS_COPY.statusFailed,
  skipped: STEPS_COPY.statusSkipped, pending: STEPS_COPY.statusPending,
}

export const stepsHeaderStatusLabel = (summary: StepsTraySummary, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  resolveLocalizedText(PHASE_COPY[summary.phase], locale)

export function stepsItemStatusLabel(
  status: StepStatus, isWorking: boolean, settledOutcome: StepsSettledOutcome | undefined, locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const key = status === 'in_progress'
    ? (isWorking ? STEPS_COPY.statusWorking : settledOutcome === 'aborted' ? STEPS_COPY.statusInterrupted : STEPS_COPY.statusPaused)
    : STATIC_ITEM_COPY[status]
  return resolveLocalizedText(key, locale)
}

/** Item label for a historical snapshot: the status exactly as that call recorded it (no live working/paused reinterpretation). */
export const stepSnapshotStatusLabel = (status: StepStatus, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  stepsItemStatusLabel(status, true, undefined, locale)

/** One-line statistics for a saved checklist snapshot: `2/4 done · 1 in progress · 1 failed · 1 skipped` (non-done parts only when non-zero). */
export function stepsDetailStatsLabel(meta: StepsToolPresentationMeta, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  if (meta.cleared) return resolveLocalizedText(STEPS_COPY.toolCleared, locale)
  const parts = [isZh(locale) ? `已完成 ${meta.done}/${meta.total}` : `${meta.done}/${meta.total} done`]
  if (meta.inProgressCount > 0) parts.push(isZh(locale) ? `${meta.inProgressCount} 项进行中` : `${meta.inProgressCount} in progress`)
  if (meta.failedCount > 0) parts.push(isZh(locale) ? `${meta.failedCount} 项失败` : `${meta.failedCount} failed`)
  if (meta.skippedCount > 0) parts.push(isZh(locale) ? `${meta.skippedCount} 项跳过` : `${meta.skippedCount} skipped`)
  return parts.join(' · ')
}

export function stepsTrayHeaderCount(summary: StepsTraySummary, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  if (summary.phase === 'completed') return isZh(locale) ? `已完成 ${summary.done}/${summary.total} 步` : `Completed ${summary.done}/${summary.total} steps`
  if (summary.phase === 'completed_with_failures') return isZh(locale) ? `${summary.done}/${summary.total} 完成 · ${summary.failed} 项失败` : `${summary.done}/${summary.total} done · ${summary.failed} failed`
  if (summary.phase === 'paused') return isZh(locale) ? '已暂停' : 'Paused'
  if (summary.phase === 'interrupted') return isZh(locale) ? '已中断' : 'Stopped'
  return isZh(locale) ? '步骤进度' : 'Steps'
}

export const stepsTrayFrontline = (summary: StepsTraySummary, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string | undefined =>
  summary.phase === 'completed' ? undefined : summary.activeTitle ?? (isZh(locale) ? `共 ${summary.total} 步` : `${summary.total} steps`)

export function stepsToolRowSummary(meta: StepsToolPresentationMeta, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  if (meta.cleared) return resolveLocalizedText(STEPS_COPY.toolCleared, locale)
  if (meta.allTerminal && meta.failedCount === 0) return isZh(locale) ? `已完成 ${meta.done}/${meta.total} 步` : `Completed ${meta.done}/${meta.total}`
  if (meta.inProgressTitle !== undefined) return meta.inProgressTitle
  if (meta.failedCount > 0) return isZh(locale) ? `${meta.failedCount} 项失败` : `${meta.failedCount} failed`
  return isZh(locale) ? `共 ${meta.total} 步` : `${meta.total} steps`
}

export function stepsDismissFailedNotice(message: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  const action = resolveLocalizedText(STEPS_COPY.actionDismiss, locale)
  return isZh(locale) ? `${action}失败：${message}` : `${action} failed: ${message}`
}
