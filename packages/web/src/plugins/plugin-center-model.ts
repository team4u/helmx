import type { HelmxLocale, PluginConfigCatalogEntry, PluginSummary } from '@helmx/protocol/browser'
import { resolveLocalizedText } from '@helmx/protocol/browser'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { isPluginSummaryActive } from '../lib/live-state.js'
import type { GroupedUiSpecs, PluginsCenterTab, ResolvedTarget } from '../lib/types.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'
import { pluginHasOpenableScreen } from './plugin-card-model.js'

export type PluginStatusFilter = 'all' | 'views' | 'enabled' | 'disabled'
export interface PluginFilterState { query?: string; status?: PluginStatusFilter }
export interface PluginSummaryStats {
  total: number; withViews: number; enabled: number; disabled: number; failed: number; totalTools: number; totalActions: number
}

const STATUS_LABEL_KEYS: Record<PluginStatusFilter, WebMessageKey> = {
  all: 'common.all', views: 'plugins.center.tabViews', enabled: 'status.enabled', disabled: 'status.disabled',
}
export const pluginsCenterTab = (target: Extract<ResolvedTarget, { kind: 'plugins' }>): PluginsCenterTab =>
  target.tab === 'core' || target.coreOwner !== undefined ? 'core' : 'plugins'
export const pluginStatusTabLabel = (status: PluginStatusFilter, t: WebMessageTranslator): string => t(STATUS_LABEL_KEYS[status])
export const isPluginFailed = (plugin: PluginSummary): boolean => plugin.status === 'failed'

export function filterPlugins(
  plugins: PluginSummary[],
  filter: PluginFilterState,
  locale: HelmxLocale,
  groupedUi?: Pick<GroupedUiSpecs, 'screens'>,
  configCatalog?: ReadonlyArray<PluginConfigCatalogEntry>,
): PluginSummary[] {
  if (!Array.isArray(plugins)) return []
  const query = filter.query ?? ''
  const status = filter.status ?? 'all'
  const configByPlugin = new Map<string, string[]>()
  if (configCatalog && query.trim() !== '') {
    for (const entry of configCatalog) {
      configByPlugin.set(entry.pluginId, (entry.fields ?? []).flatMap((f) => [
        f.key,
        ...(f.label !== undefined ? [resolveLocalizedText(f.label, locale)] : []),
        ...(f.description !== undefined ? [resolveLocalizedText(f.description, locale)] : []),
      ]))
    }
  }
  return plugins.filter((plugin) => {
    const active = isPluginSummaryActive(plugin)
    if (status === 'views' && (groupedUi === undefined || !pluginHasOpenableScreen(groupedUi, plugin))) return false
    if (status === 'enabled' && !active) return false
    if (status === 'disabled' && active) return false
    return matchesNormalizedQuery(query, [
      resolveLocalizedText(plugin.name, locale), plugin.id,
      plugin.description !== undefined ? resolveLocalizedText(plugin.description, locale) : undefined,
      ...(plugin.dependencies ?? []), ...(plugin.tools ?? []), ...(plugin.actions ?? []),
      ...(configByPlugin.get(plugin.id) ?? []),
    ])
  })
}

export function summarizePlugins(plugins: PluginSummary[], groupedUi?: Pick<GroupedUiSpecs, 'screens'>): PluginSummaryStats {
  const list = Array.isArray(plugins) ? plugins : []
  let withViews = 0, enabled = 0, failed = 0, totalTools = 0, totalActions = 0
  for (const p of list) {
    if (groupedUi !== undefined && pluginHasOpenableScreen(groupedUi, p)) withViews++
    if (isPluginSummaryActive(p)) enabled++
    if (isPluginFailed(p)) failed++
    totalTools += p.tools?.length ?? 0
    totalActions += p.actions?.length ?? 0
  }
  return { total: list.length, withViews, enabled, disabled: list.length - enabled, failed, totalTools, totalActions }
}
