import type { HelmxLocale, PluginSummary, ScreenSpec } from '@helmx/protocol/browser'
import { resolveLocalizedText } from '@helmx/protocol/browser'
import { isPlainRecord } from '../centers/center-utils.js'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { isPluginSummaryActive, type PluginActivityLike } from '../lib/live-state.js'
import type { GroupedUiSpecs } from '../lib/types.js'

export interface PluginUsageItem { kind: string; id: string; label: string }
export interface PluginScreenRef { pluginId: string; screenId: string; spec: ScreenSpec }

export function getPluginDescription(plugin: PluginSummary, locale: HelmxLocale, t: WebMessageTranslator): string {
  const declared = plugin.description !== undefined ? resolveLocalizedText(plugin.description, locale) : ''
  if (declared.trim() !== '') return declared
  const parts: string[] = []
  if (plugin.tools?.length) parts.push(t('plugins.desc.toolsPart', { count: plugin.tools.length }))
  if (plugin.actions?.length) parts.push(t('plugins.desc.actionsPart', { count: plugin.actions.length }))
  if (plugin.hooks?.length) parts.push(t('plugins.desc.hooksPart', { count: plugin.hooks.length }))
  return parts.length > 0
    ? t('plugins.desc.providesCapabilities', { parts: parts.join(t('plugins.desc.listSeparator')) })
    : t('plugins.desc.default')
}

const ERROR_STAGE_KEYS: Record<string, WebMessageKey> = {
  scan: 'plugins.errorStage.scan', load: 'plugins.errorStage.load',
  define: 'plugins.errorStage.define', enable: 'plugins.errorStage.enable',
}
export const pluginErrorStageLabel = (stage: string | undefined, t: WebMessageTranslator): string =>
  t((stage !== undefined && ERROR_STAGE_KEYS[stage]) || 'plugins.errorStage.unknown')

export function extractPluginUsages(details?: Record<string, unknown>): PluginUsageItem[] {
  const raw = details?.['usages']
  if (!Array.isArray(raw)) return []
  return raw
    .filter((e): e is Record<string, unknown> => isPlainRecord(e) && typeof e['kind'] === 'string' && typeof e['id'] === 'string')
    .map((e) => ({ kind: e['kind'] as string, id: e['id'] as string, label: typeof e['label'] === 'string' ? e['label'] : (e['id'] as string) }))
}

export const listPluginScreens = (grouped: Pick<GroupedUiSpecs, 'screens'>, pluginId: string): PluginScreenRef[] =>
  grouped.screens.filter((i) => i.pluginId === pluginId).map((i) => ({ pluginId: i.pluginId, screenId: i.spec.id, spec: i.spec }))

export const pluginHasOpenableScreen = (grouped: Pick<GroupedUiSpecs, 'screens'>, plugin: { id: string } & PluginActivityLike): boolean =>
  isPluginSummaryActive(plugin) && listPluginScreens(grouped, plugin.id).length > 0
