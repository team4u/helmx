import {
  isPluginSummaryActive,
  resolveLocalizedText,
  type HelmxLocale,
  type PluginSummary,
  type SettingsPanelSpec,
  type SkillSummary,
} from '@helmx/protocol/browser'
import { formatVersionTag } from '../../centers/center-utils.js'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { GroupedUiSpecs, QualifiedUiSpec } from '../../lib/types.js'
import { listPluginScreens, type PluginScreenRef } from '../plugin-card-model.js'

export const pluginDrawerVersionLabel = (plugin: PluginSummary | null): string | null => formatVersionTag(plugin?.version)

export const pluginDrawerTitle = (plugin: PluginSummary | null, locale: HelmxLocale, t: WebMessageTranslator): string =>
  (plugin !== null ? resolveLocalizedText(plugin.name, locale) : '') || plugin?.id || t('plugins.drawer.titleFallback')

export const pluginDrawerSettingsPanels = (
  groupedUi: GroupedUiSpecs | undefined,
  plugin: PluginSummary | null,
): Array<QualifiedUiSpec<SettingsPanelSpec>> => groupedUi?.settingsPanels?.filter((p) => p.pluginId === plugin?.id) ?? []

export const pluginDrawerScreens = (
  plugin: PluginSummary | null,
  groupedUi: GroupedUiSpecs | undefined,
): PluginScreenRef[] =>
  plugin !== null && groupedUi !== undefined && isPluginSummaryActive(plugin) ? listPluginScreens(groupedUi, plugin.id) : []

export const pluginManagedSkills = (skills: SkillSummary[] | undefined, pluginId: string): SkillSummary[] =>
  (skills ?? []).filter((s) => s.source !== 'agents' && s.source !== 'node' && s.managedByPlugin === pluginId)
