import type {
  HelmxLocale,
  PluginDoctorReport,
  PluginPackageSource,
  PluginSummary,
  PluginUpdateResult,
} from '@helmx/protocol/browser'
import { isAbsoluteTargetPath } from '@helmx/protocol/browser'
import { isPlainRecord } from '../centers/center-utils.js'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'

export type PluginSourceKindHint = 'npm' | 'git' | 'local' | 'unknown'
export interface PluginSourceHint { kind: PluginSourceKindHint; label: string }
export interface PluginDoctorCheckItem { id: string; label: string; ok: boolean; errorText: string }

export const isNpmSource = (input: string): boolean => /^npm:[^\s]/.test(input.trim())
export const isGitSource = (input: string): boolean => {
  const v = input.trim()
  return /^git:[^\s]+$/.test(v) || /^https:\/\/[^\s]+$/.test(v)
}
/**
 * Reuses `@helmx/protocol`'s `isAbsoluteTargetPath` (same lexical rules as Hub `parsePluginSource`
 * and cwd validation so frontend/backend path classification never diverges) plus explicit `./` / `../`.
 */
export const isLocalSource = (input: string): boolean => {
  const v = input.trim()
  return isAbsoluteTargetPath(v) || v.startsWith('./') || v.startsWith('../')
}

/** Local classification is only for inline input hints; final validation is owned by the Hub installer. */
function classifyPluginSourceKind(input: string): PluginSourceKindHint {
  const v = input.trim()
  if (v === '') return 'unknown'
  if (isNpmSource(v)) return 'npm'
  if (isGitSource(v)) return 'git'
  if (isLocalSource(v)) return 'local'
  return 'unknown'
}

const SOURCE_KIND_KEYS: Record<Exclude<PluginSourceKindHint, 'unknown'>, WebMessageKey> = {
  npm: 'plugins.package.sourceKind.npm',
  git: 'plugins.package.sourceKind.git',
  local: 'plugins.package.sourceKind.local',
}

export function detectPluginSourceKind(input: string, t: WebMessageTranslator): PluginSourceHint {
  const kind = classifyPluginSourceKind(input)
  if (kind !== 'unknown') return { kind, label: t(SOURCE_KIND_KEYS[kind]) }
  return { kind: 'unknown', label: input.trim() === '' ? '' : t('plugins.package.sourceKind.unknown') }
}

/** Disallow submitting `unknown` sources so invalid raw input is not sent blindly to the Hub. */
export const isInstallSourceSubmittable = (input: string): boolean => classifyPluginSourceKind(input) !== 'unknown'

export const pluginSourceBadgeLabel = (source: PluginPackageSource, t: WebMessageTranslator): string =>
  source.kind === 'npm' || source.kind === 'git' ? source.kind : t('plugins.package.sourceBadge.local')

export const pluginSourceDisplayText = (source: PluginPackageSource): string => source.raw

export function formatInstalledAt(ms: number, locale?: HelmxLocale): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  try {
    return locale !== undefined ? new Date(ms).toLocaleString(locale) : new Date(ms).toLocaleString()
  } catch {
    return ''
  }
}

export function buildDoctorCheckItems(report: PluginDoctorReport): PluginDoctorCheckItem[] {
  return (report.checks ?? []).map((check) => ({
    id: check.id,
    label: check.label,
    ok: check.error === undefined,
    errorText: check.error === undefined ? '' : `${check.error.code}: ${check.error.message}`,
  }))
}

export function pluginPackageErrorText(err: unknown, action: string, t: WebMessageTranslator): string {
  if (err instanceof Error && 'status' in err && (err as { status?: number }).status === 409) {
    return t('plugins.package.errorLiveTasks', {
      action,
      code: (err as { code?: string }).code ?? 'plugin_has_live_tasks',
    })
  }
  return err instanceof Error
    ? t('plugins.package.errorWithMessage', { action, message: err.message })
    : t('plugins.package.errorGeneric', { action })
}

/** Reject any malformed report instead of fabricating partial checks. */
function isDoctorReportShape(value: unknown): value is PluginDoctorReport {
  if (!isPlainRecord(value)) return false
  if (
    typeof value.dir !== 'string' ||
    value.dir === '' ||
    typeof value.ok !== 'boolean' ||
    !Array.isArray(value.checks)
  ) {
    return false
  }
  return value.checks.every(
    (c) =>
      isPlainRecord(c) &&
      typeof c.id === 'string' &&
      typeof c.label === 'string' &&
      (c.error === undefined ||
        (isPlainRecord(c.error) && typeof c.error.code === 'string' && typeof c.error.message === 'string')),
  )
}

/**
 * Hub 422 `plugin_package_doctor_failed` places the structured report strictly at `err.details.report`;
 * return null if absent or invalid (never fabricate a report from other shapes).
 */
export function extractDoctorReport(err: unknown): PluginDoctorReport | null {
  if (!isPlainRecord(err) || !isPlainRecord(err.details)) return null
  return isDoctorReportShape(err.details.report) ? err.details.report : null
}

export const listManagedPlugins = (plugins: readonly PluginSummary[]): PluginSummary[] =>
  plugins.filter((plugin) => plugin.managed !== undefined)

export function formatUpdateResultDetail(result: PluginUpdateResult, t: WebMessageTranslator): string {
  const version = result.record.version || t('plugins.package.unknownVersion')
  return result.changed
    ? t('plugins.package.updatedBody', {
        version,
        previous: result.previousVersion || t('plugins.package.unknownVersion'),
      })
    : t('plugins.package.unchangedBody', { version })
}

export function formatBatchUpdateSummary(
  counts: { updated: number; unchanged: number; failed: number },
  t: WebMessageTranslator,
): string {
  const parts: string[] = []
  if (counts.updated > 0) parts.push(t('plugins.package.batchUpdatedCount', { count: counts.updated }))
  if (counts.unchanged > 0) parts.push(t('plugins.package.batchUnchangedCount', { count: counts.unchanged }))
  if (counts.failed > 0) parts.push(t('plugins.package.batchFailedCount', { count: counts.failed }))
  return parts.length === 0
    ? t('plugins.package.batchUnchangedCount', { count: 0 })
    : parts.join(t('plugins.desc.listSeparator'))
}
