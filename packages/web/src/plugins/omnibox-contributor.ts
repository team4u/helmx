import { formatShortcutDisplay, resolveLocalizedText, type OmniboxSurfaceContext } from '@helmx/protocol/browser'
import { commandHint, type QualifiedCommand } from '../lib/commands-model.js'
import { resolveTargetString } from '../lib/types.js'
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext } from '../omnibox/domain-module.js'
import { defineOmniboxContributor, omniboxCommandItem, omniboxPageItem, omniboxSurfaceSpec } from '../omnibox/center-items.js'
import { extractLocalizedStrings, resolveOptionalLocalizedText } from '../omnibox/item-helpers.js'
import type { OmniboxIntent, OmniboxItem } from '../omnibox/types.js'
import { buildCoreCapabilityOwners, formatCoreCliCommand } from './core-capability-model.js'
import { pluginConfigAnchor } from './plugin-detail/plugin-config-form-model.js'

const PLUGINS_EMPTY_STATE_LIMIT = 6
const SCREEN_SECTION_ORDER = ['resources', 'commands', 'pages', 'files', 'conversations', 'messages'] as const

function pluginCommandMatchesActiveSurface(cmd: QualifiedCommand, s: OmniboxSurfaceContext): boolean {
  const { surfaces, screenIds } = cmd.spec
  if (surfaces?.length) {
    if (!surfaces.includes(s.kind)) return false
    return s.kind === 'screen' && screenIds?.length
      ? s.pluginId === cmd.pluginId && s.screenId !== undefined && screenIds.includes(s.screenId)
      : true
  }
  if (s.kind === 'screen' && s.pluginId === cmd.pluginId) {
    return !screenIds?.length || (s.screenId !== undefined && screenIds.includes(s.screenId))
  }
  return s.kind === 'plugins' && s.pluginId === cmd.pluginId
}

function buildPluginCommandItem(cmd: QualifiedCommand, ctx: OmniboxDomainBuildContext, asContext: boolean): OmniboxItem {
  const { conversations, locale, onInvokePluginCommand, openTargetRaw } = ctx
  const { spec } = cmd
  const shortcut = typeof spec.shortcut === 'string' && spec.shortcut.trim() ? formatShortcutDisplay(spec.shortcut.trim()) : ''
  const title = resolveLocalizedText(spec.title, locale) || spec.id
  const targetStr = typeof spec.target === 'string' ? spec.target.trim() : ''

  let intent: OmniboxIntent
  if (spec.client !== undefined) intent = { type: 'preview', pluginId: cmd.pluginId, spec }
  else if (targetStr.startsWith('command:')) intent = { type: 'run', skipCloseAutoFocus: true, run: () => onInvokePluginCommand(cmd) }
  else if (targetStr !== '') {
    const resolved = resolveTargetString(spec.target!, [...conversations])
    intent = resolved !== null ? { type: 'navigate', target: resolved } : { type: 'run', run: () => openTargetRaw(spec.target!) }
  } else {
    intent = { type: 'run', ...(spec.acceptsArgs === true ? { skipCloseAutoFocus: true } : {}), run: () => onInvokePluginCommand(cmd) }
  }

  const hasSurfaceScope = Boolean(spec.surfaces?.length || spec.screenIds?.length)
  return omniboxCommandItem({
    id: `plugin:${cmd.pluginId}/${spec.id}`,
    group: asContext ? 'context' : 'commands',
    title,
    subtitle: commandHint(spec, cmd.pluginId, locale),
    ...(shortcut ? { shortcut } : {}),
    icon: spec.icon ?? 'zap',
    emptyStateVisible: asContext || !hasSurfaceScope || pluginCommandMatchesActiveSurface(cmd, ctx.activeSurface),
    recentEligible: true,
    affinity: { ...(spec.surfaces?.length ? { surfaces: spec.surfaces } : {}), ...(spec.screenIds?.length ? { screenIds: spec.screenIds } : {}), pluginId: cmd.pluginId },
    search: {
      primary: [title, ...extractLocalizedStrings(spec.title)],
      breadcrumb: [cmd.pluginId],
      aliases: [...extractLocalizedStrings(spec.description), ...(spec.keywords ?? []), spec.id, ...(spec.slash !== undefined ? [spec.slash, `/${spec.slash}`] : []), spec.target, spec.actionId],
      exactTokens: spec.slash !== undefined ? [`/${spec.slash}`, spec.slash] : [],
    },
    intent,
  })
}

function buildPluginsPageItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { groupedUi: { screens, settingsPanels }, plugins, actions, skills, pluginConfigCatalog, locale, t } = ctx
  const pluginById = new Map(plugins.map((p) => [p.id, p] as const))
  const pluginLabel = (id: string) => { const p = pluginById.get(id); return p ? resolveLocalizedText(p.name, locale) || id : id }
  const pluginsCrumb = t('shell.center.plugins')
  const coreCrumb = t('modals.omnibox.page.pluginsCore')
  const settingsCrumb = t('modals.omnibox.crumb.pluginSettings')
  const configCrumb = t('modals.omnibox.crumb.pluginConfig')
  const screensByPlugin = new Map<string, number>()
  for (const s of screens) screensByPlugin.set(s.pluginId, (screensByPlugin.get(s.pluginId) ?? 0) + 1)

  return [
    omniboxPageItem({
      id: 'builtin:open-plugin-center', surface: 'plugins', title: t('modals.palette.cmd.openPlugins'), icon: 'boxes', emptyStateVisible: true,
      search: { primary: [t('modals.palette.cmd.openPlugins'), 'Plugin Center', '插件中心'], aliases: ['plugin', 'plugins', 'settings', 'extensions', '插件', '设置', '扩展'], exactTokens: ['plugins'] },
      target: { kind: 'plugins' },
    }),
    omniboxPageItem({
      id: 'builtin:open-plugins-core', surface: 'plugins', title: coreCrumb, breadcrumb: [pluginsCrumb], subtitle: t('modals.omnibox.subtitle.pluginsCore'), icon: 'shield',
      search: {
        primary: [coreCrumb, 'Core Capabilities', 'plugins/core', '内核能力'], breadcrumb: [pluginsCrumb, 'Plugins', '插件中心'],
        aliases: ['plugins:core', 'plugins/core', 'core', 'kernel', 'capabilities', 'actions', '内核', '核心能力'], exactTokens: ['plugins:core', 'plugins/core'],
      },
      target: { kind: 'plugins', tab: 'core' },
    }),
    ...screens.map(({ pluginId, spec }) => {
      const plugin = pluginById.get(pluginId)
      const pName = pluginLabel(pluginId)
      const label = resolveLocalizedText(spec.label, locale) || `${pluginId}/${spec.id}`
      const description = resolveOptionalLocalizedText(spec.description, locale) ?? resolveOptionalLocalizedText(plugin?.description, locale)
      const isSingle = screensByPlugin.get(pluginId) === 1
      return omniboxPageItem({
        id: `view:${pluginId}/${spec.id}`, surface: 'plugins', alsoSurfaces: ['screen'], kind: 'page', title: label, breadcrumb: [pName],
        ...(description !== undefined ? { subtitle: description } : {}), icon: spec.icon ?? 'panel-right', emptyStateVisible: true, affinity: { pluginId, screenId: spec.id },
        search: {
          primary: [label, ...extractLocalizedStrings(spec.label), ...(isSingle && plugin ? extractLocalizedStrings(plugin.name) : [])],
          breadcrumb: [pName, ...(plugin ? extractLocalizedStrings(plugin.name) : []), 'Views', '视图'],
          aliases: [pluginId, spec.id, `${pluginId}/${spec.id}`, ...extractLocalizedStrings(spec.description), ...(spec.keywords ?? []), ...(plugin ? extractLocalizedStrings(plugin.description) : []), 'view', 'screen', 'plugin', 'setting', 'settings', 'config', 'configuration', '视图', '插件', '设置', '配置'],
          exactTokens: [spec.id, `${pluginId}/${spec.id}`, ...(isSingle ? [pluginId] : [])],
        },
        target: { kind: 'screen', pluginId, screenId: spec.id },
        extra: {
          secondaryAction: { label: t('modals.omnibox.action.pluginSettings'), icon: 'settings', intent: { type: 'navigate', target: { kind: 'plugins', pluginId } } },
          settingIntentSwap: {
            swapInPagesScope: false, subtitle: t('modals.omnibox.subtitle.pluginSettings', { id: pluginId }),
            intent: { type: 'navigate', target: { kind: 'plugins', pluginId } },
            secondaryAction: { label: t('common.openView'), icon: spec.icon ?? 'panel-right', intent: { type: 'navigate', target: { kind: 'screen', pluginId, screenId: spec.id } } },
          },
        },
      })
    }),
    ...plugins.filter((p) => !screensByPlugin.has(p.id)).map((p) => {
      const pName = resolveLocalizedText(p.name, locale) || p.id
      const isFailed = p.error !== undefined || p.status === 'failed'
      return omniboxPageItem({
        id: `plugin-detail:${p.id}`, surface: 'plugins', title: pName, breadcrumb: [pluginsCrumb],
        subtitle: resolveOptionalLocalizedText(p.description, locale) ?? p.id, icon: p.icon ?? 'puzzle',
        statusBadge: isFailed ? { label: t('modals.omnibox.status.error'), tone: 'warn' } : { label: t(p.enabled ? 'status.enabled' : 'status.disabled'), tone: p.enabled ? 'ok' : 'neutral' },
        affinity: { pluginId: p.id },
        search: {
          primary: [pName, ...extractLocalizedStrings(p.name), p.id], breadcrumb: [pluginsCrumb, 'Plugins', 'Settings', '插件', '设置'],
          aliases: [...extractLocalizedStrings(p.description), ...(p.tools ?? []), ...(p.actions ?? []), p.enabled ? 'enabled 启用' : 'disabled 停用', 'plugin', '插件'],
          exactTokens: [p.id],
        },
        target: { kind: 'plugins', pluginId: p.id },
      })
    }),
    ...buildCoreCapabilityOwners(actions, skills, t).flatMap((owner) => owner.actions.map((action) => {
      const cliCmd = formatCoreCliCommand(action)
      const fullId = `${owner.id}.${action.id}`
      const entityKey = `${owner.id}/${action.id}`
      return omniboxPageItem({
        id: `core-action:${entityKey}`, surface: 'plugins', title: entityKey, breadcrumb: [coreCrumb, owner.name],
        subtitle: action.description || cliCmd || owner.description, icon: owner.icon, affinity: { entityId: entityKey },
        search: { primary: [entityKey, fullId, action.id], breadcrumb: [coreCrumb, owner.name, owner.id, owner.domain], aliases: [action.description, cliCmd, 'core', 'kernel', 'action', 'cli', '内核', '能力'], exactTokens: [fullId, entityKey] },
        target: { kind: 'plugins', tab: 'core', coreOwner: owner.id, coreAction: action.id },
      })
    })),
    ...settingsPanels.map(({ pluginId, spec }) => {
      const plugin = pluginById.get(pluginId)
      const pName = pluginLabel(pluginId)
      const label = resolveLocalizedText(spec.label, locale) || spec.id
      const description = resolveOptionalLocalizedText(spec.description, locale)
      return omniboxPageItem({
        id: `settings-panel:${pluginId}/${spec.id}`, surface: 'plugins', alsoSurfaces: ['screen'], title: label, breadcrumb: [settingsCrumb, pName],
        ...(description !== undefined ? { subtitle: description } : {}), icon: 'layout', affinity: { pluginId },
        search: {
          primary: [label, ...extractLocalizedStrings(spec.label), spec.id],
          breadcrumb: [settingsCrumb, pName, ...(plugin ? extractLocalizedStrings(plugin.name) : []), pluginId],
          aliases: [...extractLocalizedStrings(spec.description), ...(spec.keywords ?? []), `${pluginId}/${spec.id}`, 'settings', 'panel', 'config', '设置', '面板', '配置'],
          exactTokens: [`${pluginId}/${spec.id}`],
        },
        target: { kind: 'plugins', pluginId }, focusAnchor: `panel:${pluginId}/${spec.id}`,
      })
    }),
    ...pluginConfigCatalog.flatMap((entry) => {
      const pName = resolveLocalizedText(entry.pluginName, locale) || entry.pluginId
      return entry.fields.map((field) => {
        const label = resolveOptionalLocalizedText(field.label, locale) ?? field.key
        const modelField = !field.secret && field.type === 'string' ? entry.fields.find((model) =>
          model.format === 'model' && model.metadata?.thinkingLevelField === field.path.at(-1) &&
          model.path.length === field.path.length && model.path.slice(0, -1).every((part, index) => part === field.path[index]),
        ) : undefined
        return omniboxPageItem({
          id: `plugin-config:${entry.pluginId}/${field.key}`, surface: 'plugins', alsoSurfaces: ['screen'], title: label, breadcrumb: [configCrumb, pName],
          subtitle: resolveOptionalLocalizedText(field.description, locale) ?? field.key, icon: field.secret ? 'lock' : 'sliders',
          ...(!entry.enabled ? { statusBadge: { label: t('status.disabled'), tone: 'neutral' as const } } : {}),
          affinity: { pluginId: entry.pluginId },
          search: {
            primary: [label, ...extractLocalizedStrings(field.label), field.key],
            breadcrumb: [configCrumb, pName, ...extractLocalizedStrings(entry.pluginName), entry.pluginId],
            aliases: [...extractLocalizedStrings(field.description), `${entry.pluginId}.${field.key}`, `${entry.pluginId}/${field.key}`, field.format, field.type, 'config', 'setting', 'configuration', '配置', '设置'],
            exactTokens: [`${entry.pluginId}.${field.key}`, `${entry.pluginId}/${field.key}`],
          },
          target: { kind: 'plugins', pluginId: entry.pluginId }, focusAnchor: pluginConfigAnchor(entry.pluginId, modelField?.path ?? field.path),
        })
      })
    }),
  ]
}

function describePluginsOrScreenSurface(ctx: OmniboxDomainBuildContext, all = buildPluginsPageItems(ctx)): OmniboxActiveSurfaceSpec | null {
  const { activeSurface, groupedUi, plugins, locale, t } = ctx
  if (activeSurface.kind === 'screen') {
    const { pluginId, screenId } = activeSurface
    const screen = groupedUi.screens.find((e) => e.pluginId === pluginId && e.spec.id === screenId)
    const plugin = pluginId !== undefined ? plugins.find((p) => p.id === pluginId) : undefined
    const label = (screen ? resolveLocalizedText(screen.spec.label, locale).trim() : '') || (plugin ? resolveLocalizedText(plugin.name, locale).trim() : '') || screenId || pluginId || t('shell.center.plugins')
    const emptyStateItems = [
      ...all.filter((i) => i.id.startsWith(`view:${pluginId}/`) && i.id !== `view:${pluginId}/${screenId}`),
      ...all.filter((i) => i.id.startsWith(`settings-panel:${pluginId}/`)),
      ...all.filter((i) => i.id.startsWith(`plugin-config:${pluginId}/`)),
    ].slice(0, PLUGINS_EMPTY_STATE_LIMIT)
    return omniboxSurfaceSpec(ctx, 'screen', { label, icon: screen?.spec.icon ?? plugin?.icon ?? 'panel-right', sectionOrder: SCREEN_SECTION_ORDER, ...(emptyStateItems.length > 0 ? { emptyStateItems } : {}) })
  }
  if (activeSurface.kind !== 'plugins') return null
  if (activeSurface.pluginId !== undefined) {
    const pid = activeSurface.pluginId
    const plugin = plugins.find((p) => p.id === pid)
    const ownItems = all.filter((i) => i.affinity?.pluginId === pid && i.id !== `plugin-detail:${pid}`).slice(0, PLUGINS_EMPTY_STATE_LIMIT)
    return omniboxSurfaceSpec(ctx, 'plugins', { label: (plugin ? resolveLocalizedText(plugin.name, locale).trim() : '') || pid, icon: plugin?.icon ?? 'boxes', ...(ownItems.length > 0 ? { emptyStateItems: ownItems } : {}) })
  }
  const isCore = activeSurface.params?.tab === 'core'
  const jump = all.find((i) => i.id === (isCore ? 'builtin:open-plugin-center' : 'builtin:open-plugins-core'))
  const entries = all.filter((i) => (isCore ? i.id.startsWith('core-action:') : i.id.startsWith('view:') || i.id.startsWith('plugin-detail:')))
  const emptyStateItems = [...(jump ? [jump] : []), ...entries].slice(0, PLUGINS_EMPTY_STATE_LIMIT)
  return omniboxSurfaceSpec(ctx, 'plugins', { label: t(isCore ? 'modals.omnibox.page.pluginsCore' : 'shell.center.plugins'), icon: isCore ? 'shield' : 'boxes', ...(emptyStateItems.length > 0 ? { emptyStateItems } : {}) })
}

export const pluginsOmniboxModule = defineOmniboxContributor({
  id: 'plugins',
  buildPageItems: buildPluginsPageItems,
  buildContextCommands: (ctx) => ctx.scopedPluginCommands.filter((c) => pluginCommandMatchesActiveSurface(c, ctx.activeSurface)).map((c) => buildPluginCommandItem(c, ctx, true)),
  buildCommandItems: (ctx) => ctx.scopedPluginCommands.map((c) => buildPluginCommandItem(c, ctx, false)),
  describeActiveSurface: describePluginsOrScreenSurface,
})
