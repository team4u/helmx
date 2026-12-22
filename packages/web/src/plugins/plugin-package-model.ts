import type {
  HelmxLocale, PluginDoctorReport, PluginPackageSource, PluginSummary, PluginUpdateResult,
} from '@helmx/protocol/browser'
import { CoreRpcError, isAbsoluteTargetPath } from '@helmx/protocol/browser'
import { isPlainRecord } from '../centers/center-utils.js'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { errorText } from '../lib/error-text.js'

export type PluginSourceKindHint = 'npm' | 'git' | 'local' | 'unknown'
export interface PluginSourceHint { kind: PluginSourceKindHint; label: string }
export interface PluginDoctorCheckItem { id: string; label: string; ok: boolean; errorText: string }

export const isNpmSource = (input: string): boolean => /^npm:[^\s]/.test(input.trim())
export const isGitSource = (input: string): boolean => /^(git:|https:\/\/)[^\s]+$/.test(input.trim())
export const isLocalSource = (input: string): boolean => {
  const v = input.trim()
  return isAbsoluteTargetPath(v) || v.startsWith('./') || v.startsWith('../')
}

function classifyPluginSourceKind(input: string): PluginSourceKindHint {
  const v = input.trim()
  if (!v) return 'unknown'
  if (isNpmSource(v)) return 'npm'
  if (isGitSource(v)) return 'git'
  if (isLocalSource(v)) return 'local'
  return 'unknown'
}

const SOURCE_KIND_KEYS: Record<Exclude<PluginSourceKindHint, 'unknown'>, WebMessageKey> = {
  npm: 'plugins.package.sourceKind.npm', git: 'plugins.package.sourceKind.git', local: 'plugins.package.sourceKind.local',
}

export function detectPluginSourceKind(input: string, t: WebMessageTranslator): PluginSourceHint {
  const kind = classifyPluginSourceKind(input)
  return kind !== 'unknown'
    ? { kind, label: t(SOURCE_KIND_KEYS[kind]) }
    : { kind: 'unknown', label: input.trim() === '' ? '' : t('plugins.package.sourceKind.unknown') }
}

export const isInstallSourceSubmittable = (input: string): boolean => classifyPluginSourceKind(input) !== 'unknown'
export const pluginSourceBadgeLabel = (source: PluginPackageSource, t: WebMessageTranslator): string =>
  source.kind === 'npm' || source.kind === 'git' ? source.kind : t('plugins.package.sourceBadge.local')
export const pluginSourceDisplayText = (source: PluginPackageSource): string => source.raw
export const listManagedPlugins = (plugins: readonly PluginSummary[]): PluginSummary[] => plugins.filter((p) => p.managed !== undefined)

export function formatInstalledAt(ms: number, locale?: HelmxLocale): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  try { return locale !== undefined ? new Date(ms).toLocaleString(locale) : new Date(ms).toLocaleString() } catch { return '' }
}

export const buildDoctorCheckItems = (report: PluginDoctorReport): PluginDoctorCheckItem[] =>
  (report.checks ?? []).map((c) => ({
    id: c.id, label: c.label, ok: c.error === undefined,
    errorText: c.error === undefined ? '' : `${c.error.code}: ${c.error.message}`,
  }))

export function isPluginConflict<Code extends 'plugin_in_use' | 'plugin_has_live_tasks'>(
  err: unknown, code: Code,
): err is CoreRpcError & { status: 409; code: Code } {
  return err instanceof CoreRpcError && err.status === 409 && err.code === code
}

function pluginRequestErrorText(err: unknown): string {
  return err instanceof CoreRpcError ? `${err.code}: ${err.message}` : errorText(err)
}

export function pluginToggleErrorText(err: unknown, t: WebMessageTranslator): string {
  return isPluginConflict(err, 'plugin_has_live_tasks') ? t('plugins.notice.liveTasksError') : pluginRequestErrorText(err)
}

export function pluginPackageErrorText(err: unknown, action: string, t: WebMessageTranslator): string {
  if (isPluginConflict(err, 'plugin_has_live_tasks')) return t('plugins.package.errorLiveTasks', { action, code: err.code })
  return err instanceof Error ? t('plugins.package.errorWithMessage', { action, message: pluginRequestErrorText(err) }) : t('plugins.package.errorGeneric', { action })
}

function isDoctorReportShape(v: unknown): v is PluginDoctorReport {
  return isPlainRecord(v) && typeof v.dir === 'string' && v.dir !== '' && typeof v.ok === 'boolean' && Array.isArray(v.checks) &&
    v.checks.every((c) => isPlainRecord(c) && typeof c.id === 'string' && typeof c.label === 'string' &&
      (c.error === undefined || (isPlainRecord(c.error) && typeof c.error.code === 'string' && typeof c.error.message === 'string')))
}

export function extractDoctorReport(err: unknown): PluginDoctorReport | null {
  return isPlainRecord(err) && isPlainRecord(err.details) && isDoctorReportShape(err.details.report) ? err.details.report : null
}

export function formatUpdateResultDetail(result: PluginUpdateResult, t: WebMessageTranslator): string {
  const version = result.record.version || t('plugins.package.unknownVersion')
  return result.changed
    ? t('plugins.package.updatedDetail', { version, previous: result.previousVersion || t('plugins.package.unknownVersion') })
    : t('plugins.package.unchangedDetail', { version })
}

export function formatBatchUpdateSummary(counts: { updated: number; unchanged: number; failed: number }, t: WebMessageTranslator): string {
  const parts: string[] = []
  if (counts.updated > 0) parts.push(t('plugins.package.batchUpdatedCount', { count: counts.updated }))
  if (counts.unchanged > 0) parts.push(t('plugins.package.batchUnchangedCount', { count: counts.unchanged }))
  if (counts.failed > 0) parts.push(t('plugins.package.batchFailedCount', { count: counts.failed }))
  return parts.length === 0 ? t('plugins.package.batchUnchangedCount', { count: 0 }) : parts.join(t('plugins.desc.listSeparator'))
}
