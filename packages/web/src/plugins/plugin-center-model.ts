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
  total: number
  withViews: number
  enabled: number
  disabled: number
  failed: number
  totalTools: number
  totalActions: number
}

const STATUS_LABEL_KEYS: Record<PluginStatusFilter, WebMessageKey> = {
  all: 'common.all',
  views: 'plugins.center.tabViews',
  enabled: 'common.enabled',
  disabled: 'common.disabled',
}

export const pluginsCenterTab = (target: Extract<ResolvedTarget, { kind: 'plugins' }>): PluginsCenterTab =>
  target.tab === 'core' || target.coreOwner !== undefined ? 'core' : 'plugins'

export const pluginStatusTabLabel = (status: PluginStatusFilter, t: WebMessageTranslator): string =>
  t(STATUS_LABEL_KEYS[status])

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
      const terms: string[] = []
      for (const field of entry.fields ?? []) {
        terms.push(field.key)
        if (field.label !== undefined) terms.push(resolveLocalizedText(field.label, locale))
        if (field.description !== undefined) terms.push(resolveLocalizedText(field.description, locale))
      }
      configByPlugin.set(entry.pluginId, terms)
    }
  }
  return plugins.filter((plugin) => {
    const active = isPluginSummaryActive(plugin)
    if (status === 'views' && (groupedUi === undefined || !pluginHasOpenableScreen(groupedUi, plugin))) return false
    if (status === 'enabled' && !active) return false
    if (status === 'disabled' && active) return false
    const desc = plugin.description !== undefined ? resolveLocalizedText(plugin.description, locale) : undefined
    return matchesNormalizedQuery(query, [
      resolveLocalizedText(plugin.name, locale),
      plugin.id,
      desc,
      ...(plugin.dependencies ?? []),
      ...(plugin.tools ?? []),
      ...(plugin.actions ?? []),
      ...(configByPlugin.get(plugin.id) ?? []),
    ])
  })
}

export function summarizePlugins(
  plugins: PluginSummary[],
  groupedUi?: Pick<GroupedUiSpecs, 'screens'>,
): PluginSummaryStats {
  const list = Array.isArray(plugins) ? plugins : []
  let withViews = 0
  let enabled = 0
  let failed = 0
  let totalTools = 0
  let totalActions = 0
  for (const plugin of list) {
    if (groupedUi !== undefined && pluginHasOpenableScreen(groupedUi, plugin)) withViews++
    if (isPluginSummaryActive(plugin)) enabled++
    if (isPluginFailed(plugin)) failed++
    totalTools += plugin.tools?.length ?? 0
    totalActions += plugin.actions?.length ?? 0
  }
  return { total: list.length, withViews, enabled, disabled: list.length - enabled, failed, totalTools, totalActions }
}
