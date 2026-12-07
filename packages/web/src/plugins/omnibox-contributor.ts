/**
 * Plugins & Plugin Screens domain contributor for Omnibox (pure, zero React/DOM deps).
 *
 * Strictly generic — ZERO plugin-ID `if/else` hardcoding!
 *
 * Owns:
 * - Plugin Center + Core Capabilities sub-tab (`plugins:core`)
 * - Plugin Screens (single-entity dedup with Plugin Settings + setting-intent swap)
 * - Non-screen Plugins (including disabled/failed plugins)
 * - `core:*` kernel actions
 * - Plugin `ctx.ui.settingsPanel` contributions & `/api/plugins/config-catalog` fields
 * - Plugin `ctx.ui.command` contributions respecting `surfaces`, `screenIds`, and `pluginId`
 * - Generic active-surface spec for BOTH `plugins` center AND ANY plugin `screen` target
 */
import { formatShortcutDisplay, resolveLocalizedText, type OmniboxSurfaceContext } from '@helmx/protocol/browser'
import { commandHint, type QualifiedCommand } from '../lib/commands-model.js'
import { resolveTargetString } from '../lib/types.js'
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { dedupeStrings, extractLocalizedStrings, resolveOptionalLocalizedText } from '../omnibox/item-helpers.js'
import type { OmniboxIntent, OmniboxItem, OmniboxItemAffinity } from '../omnibox/types.js'
import { buildCoreCapabilityOwners, formatCoreCliCommand } from './core-capability-model.js'

const PLUGINS_EMPTY_STATE_LIMIT = 6

function pluginCommandMatchesActiveSurface(
  cmd: QualifiedCommand,
  activeSurface: OmniboxSurfaceContext,
): boolean {
  const { spec } = cmd
  const surfaces = spec.surfaces
  const screenIds = spec.screenIds

  if (surfaces !== undefined && surfaces.length > 0) {
    if (!surfaces.includes(activeSurface.kind)) return false
    if (activeSurface.kind === 'screen' && screenIds !== undefined && screenIds.length > 0) {
      return (
        activeSurface.pluginId === cmd.pluginId &&
        activeSurface.screenId !== undefined &&
        screenIds.includes(activeSurface.screenId)
      )
    }
    return true
  }

  if (activeSurface.kind === 'screen' && activeSurface.pluginId === cmd.pluginId) {
    if (screenIds !== undefined && screenIds.length > 0) {
      return activeSurface.screenId !== undefined && screenIds.includes(activeSurface.screenId)
    }
    return true
  }

  if (activeSurface.kind === 'plugins' && activeSurface.pluginId === cmd.pluginId) {
    return true
  }

  return false
}

function buildPluginCommandAffinity(cmd: QualifiedCommand): OmniboxItemAffinity {
  const { spec } = cmd
  const surfaces = spec.surfaces
  const screenIds = spec.screenIds
  const hasExplicitSurfaces = surfaces !== undefined && surfaces.length > 0
  const hasScreenIds = screenIds !== undefined && screenIds.length > 0

  // Cross-surface plugin commands that explicitly declare `surfaces` without screenIds
  // (e.g. a models-center command declared by a plugin) attach `surfaces` alongside
  // `pluginId` so `computeItemSurfaceAffinity` matches the declared surfaces cleanly.
  return {
    ...(hasExplicitSurfaces ? { surfaces } : {}),
    ...(hasScreenIds ? { screenIds } : {}),
    // Keep `pluginId` attached whenever it is scoped to its own plugin or screenIds;
    // when a plugin declares `surfaces: ['screen']` without `screenIds`, omit `pluginId`
    // only if it isn't needed — wait: keeping `pluginId` always lets own-screen promote to `'primary'`.
    pluginId: cmd.pluginId,
  }
}

function buildPluginCommandItem(
  cmd: QualifiedCommand,
  ctx: OmniboxDomainBuildContext,
  asContext: boolean,
): OmniboxItem {
  const { conversations, locale, onInvokePluginCommand, openTargetRaw } = ctx
  const { spec } = cmd
  const rawShortcut = typeof spec.shortcut === 'string' ? spec.shortcut.trim() : ''
  const shortcut = rawShortcut !== '' ? formatShortcutDisplay(rawShortcut) : ''
  const title = resolveLocalizedText(spec.title, locale) || spec.id
  const hint = commandHint(spec, cmd.pluginId, locale)

  let intent: OmniboxIntent
  if (spec.client !== undefined) {
    intent = { type: 'preview', pluginId: cmd.pluginId, spec }
  } else if (typeof spec.target === 'string' && spec.target.trim() !== '') {
    const resolved = resolveTargetString(spec.target, [...conversations])
    intent =
      resolved !== null
        ? { type: 'navigate', target: resolved }
        : { type: 'run', run: () => openTargetRaw(spec.target!) }
  } else {
    intent = {
      type: 'run',
      ...(spec.acceptsArgs === true ? { skipCloseAutoFocus: true } : {}),
      run: () => onInvokePluginCommand(cmd),
    }
  }

  const hasExplicitSurfaces = spec.surfaces !== undefined && spec.surfaces.length > 0
  const hasExplicitScreenIds = spec.screenIds !== undefined && spec.screenIds.length > 0
  const hasSurfaceScope = hasExplicitSurfaces || hasExplicitScreenIds
  const matchesSurface = pluginCommandMatchesActiveSurface(cmd, ctx.activeSurface)

  return {
    id: `plugin:${cmd.pluginId}/${spec.id}`,
    kind: 'command',
    scope: 'commands',
    group: asContext ? 'context' : 'commands',
    title,
    subtitle: hint,
    ...(shortcut !== '' ? { shortcut } : {}),
    icon: spec.icon ?? 'zap',
    emptyStateVisible: asContext || !hasSurfaceScope || matchesSurface,
    affinity: buildPluginCommandAffinity(cmd),
    searchTerms: {
      primary: dedupeStrings([title, ...extractLocalizedStrings(spec.title)]),
      breadcrumb: dedupeStrings([cmd.pluginId]),
      aliases: dedupeStrings([
        ...extractLocalizedStrings(spec.description),
        ...(spec.keywords ?? []),
        spec.id,
        ...(spec.slash !== undefined ? [spec.slash, `/${spec.slash}`] : []),
        ...(spec.target !== undefined ? [spec.target] : []),
        ...(spec.actionId !== undefined ? [spec.actionId] : []),
      ]),
      exactTokens: dedupeStrings([
        ...(spec.slash !== undefined ? [`/${spec.slash}`, spec.slash] : []),
      ]),
    },
    intent,
  }
}

function buildPluginsPageItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { groupedUi, plugins, actions, skills, pluginConfigCatalog, locale, t } = ctx
  const { screens, settingsPanels } = groupedUi
  const items: OmniboxItem[] = []
  const pluginById = new Map(plugins.map((plugin) => [plugin.id, plugin] as const))
  const pluginsCrumb = t('shell.center.plugins')
  const coreCrumb = t('modals.omnibox.page.pluginsCore')
  const pluginSettingsLabel = t('modals.omnibox.action.pluginSettings')
  const openViewLabel = t('modals.omnibox.action.openView')
  const settingsCrumb = t('modals.omnibox.crumb.pluginSettings')
  const configCrumb = t('modals.omnibox.crumb.pluginConfig')

  // 1. Plugin Center & Core Capabilities sub-tab
  items.push(
    {
      id: 'builtin:open-plugin-center',
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: t('modals.palette.cmd.openPlugins'),
      icon: 'boxes',
      emptyStateVisible: true,
      recentEligible: true,
      affinity: { surfaces: ['plugins'] },
      searchTerms: {
        primary: dedupeStrings([t('modals.palette.cmd.openPlugins'), 'Plugin Center', '插件中心']),
        aliases: ['plugin', 'plugins', 'settings', 'extensions', '插件', '设置', '扩展'],
        exactTokens: ['plugins'],
      },
      intent: { type: 'navigate', target: { kind: 'plugins' } },
    },
    {
      id: 'builtin:open-plugins-core',
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: coreCrumb,
      breadcrumb: [pluginsCrumb],
      subtitle: t('modals.omnibox.subtitle.pluginsCore'),
      icon: 'shield',
      emptyStateVisible: false,
      recentEligible: true,
      affinity: { surfaces: ['plugins'] },
      searchTerms: {
        primary: dedupeStrings([coreCrumb, 'Core Capabilities', 'plugins/core', '内核能力']),
        breadcrumb: dedupeStrings([pluginsCrumb, 'Plugins', '插件中心']),
        aliases: ['plugins:core', 'plugins/core', 'core', 'kernel', 'capabilities', 'actions', '内核', '核心能力'],
        exactTokens: ['plugins:core', 'plugins/core'],
      },
      intent: { type: 'navigate', target: { kind: 'plugins', tab: 'core' } },
    },
  )

  // 2. Plugin Screens (single-entity dedup with Plugin Settings)
  const screensByPlugin = new Map<string, number>()
  for (const screen of screens) {
    screensByPlugin.set(screen.pluginId, (screensByPlugin.get(screen.pluginId) ?? 0) + 1)
  }

  for (const screen of screens) {
    const { spec } = screen
    const plugin = pluginById.get(screen.pluginId)
    const pluginName =
      plugin !== undefined ? resolveLocalizedText(plugin.name, locale) || screen.pluginId : screen.pluginId
    const label = resolveLocalizedText(spec.label, locale) || `${screen.pluginId}/${spec.id}`
    const description =
      resolveOptionalLocalizedText(spec.description, locale) ??
      resolveOptionalLocalizedText(plugin?.description, locale)
    const isSingleScreenPlugin = screensByPlugin.get(screen.pluginId) === 1

    const primaryTerms = dedupeStrings([
      label,
      ...extractLocalizedStrings(spec.label),
      ...(isSingleScreenPlugin && plugin !== undefined ? extractLocalizedStrings(plugin.name) : []),
    ])
    const aliasTerms = dedupeStrings([
      screen.pluginId,
      screen.spec.id,
      `${screen.pluginId}/${screen.spec.id}`,
      ...extractLocalizedStrings(spec.description),
      ...(spec.keywords ?? []),
      ...(plugin !== undefined ? extractLocalizedStrings(plugin.description) : []),
      'view',
      'screen',
      'plugin',
      'setting',
      'settings',
      'config',
      'configuration',
      '视图',
      '插件',
      '设置',
      '配置',
    ])

    items.push({
      id: `view:${screen.pluginId}/${screen.spec.id}`,
      kind: 'page',
      scope: 'pages',
      group: 'pages',
      title: label,
      breadcrumb: [pluginName],
      ...(description !== undefined ? { subtitle: description } : {}),
      icon: spec.icon ?? 'panel-right',
      emptyStateVisible: true,
      recentEligible: true,
      affinity: {
        surfaces: ['plugins', 'screen'],
        pluginId: screen.pluginId,
        screenId: screen.spec.id,
      },
      searchTerms: {
        primary: primaryTerms,
        breadcrumb: dedupeStrings([
          pluginName,
          ...(plugin !== undefined ? extractLocalizedStrings(plugin.name) : []),
          'Views',
          '视图',
        ]),
        aliases: aliasTerms,
        exactTokens: dedupeStrings([
          spec.id,
          `${screen.pluginId}/${spec.id}`,
          ...(isSingleScreenPlugin ? [screen.pluginId] : []),
        ]),
      },
      intent: { type: 'navigate', target: { kind: 'screen', pluginId: screen.pluginId, screenId: screen.spec.id } },
      secondaryAction: {
        label: pluginSettingsLabel,
        icon: 'settings',
        intent: { type: 'navigate', target: { kind: 'plugins', pluginId: screen.pluginId } },
      },
      settingIntentSwap: {
        swapInPagesScope: false,
        subtitle: t('modals.omnibox.subtitle.pluginSettings', { id: screen.pluginId }),
        intent: { type: 'navigate', target: { kind: 'plugins', pluginId: screen.pluginId } },
        secondaryAction: {
          label: openViewLabel,
          icon: spec.icon ?? 'panel-right',
          intent: { type: 'navigate', target: { kind: 'screen', pluginId: screen.pluginId, screenId: screen.spec.id } },
        },
      },
    })
  }

  // 3. Non-screen Plugins (and disabled plugins whose screens are absent)
  for (const plugin of plugins) {
    if (screensByPlugin.has(plugin.id)) continue
    const pluginName = resolveLocalizedText(plugin.name, locale) || plugin.id
    const pluginDesc = resolveOptionalLocalizedText(plugin.description, locale)
    const isFailed = plugin.error !== undefined || plugin.status === 'failed'
    items.push({
      id: `plugin-detail:${plugin.id}`,
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: pluginName,
      breadcrumb: [pluginsCrumb],
      subtitle: pluginDesc ?? plugin.id,
      icon: plugin.icon ?? 'puzzle',
      statusBadge: isFailed
        ? { label: t('modals.omnibox.status.error'), tone: 'warn' }
        : {
            label: plugin.enabled ? t('modals.omnibox.status.enabled') : t('modals.omnibox.status.disabled'),
            tone: plugin.enabled ? 'ok' : 'neutral',
          },
      emptyStateVisible: false,
      recentEligible: true,
      affinity: {
        surfaces: ['plugins'],
        pluginId: plugin.id,
      },
      searchTerms: {
        primary: dedupeStrings([pluginName, ...extractLocalizedStrings(plugin.name), plugin.id]),
        breadcrumb: dedupeStrings([pluginsCrumb, 'Plugins', 'Settings', '插件', '设置']),
        aliases: dedupeStrings([
          ...extractLocalizedStrings(plugin.description),
          ...(plugin.tools ?? []),
          ...(plugin.actions ?? []),
          plugin.enabled ? 'enabled 启用' : 'disabled 停用',
          'plugin',
          '插件',
        ]),
        exactTokens: dedupeStrings([plugin.id]),
      },
      intent: { type: 'navigate', target: { kind: 'plugins', pluginId: plugin.id } },
    })
  }

  // 4. `core:*` Kernel Actions (`#/settings/plugins/core/<owner>/<action>`)
  const coreOwners = buildCoreCapabilityOwners(actions, skills, t)
  for (const owner of coreOwners) {
    for (const action of owner.actions) {
      const cliCmd = formatCoreCliCommand(action)
      const fullId = `${owner.id}.${action.id}`
      const entityKey = `${owner.id}/${action.id}`
      items.push({
        id: `core-action:${entityKey}`,
        kind: 'setting',
        scope: 'pages',
        group: 'pages',
        title: entityKey,
        breadcrumb: [coreCrumb, owner.name],
        subtitle: action.description || cliCmd || owner.description,
        icon: owner.icon,
        emptyStateVisible: false,
        recentEligible: true,
        affinity: {
          surfaces: ['plugins'],
          entityId: entityKey,
        },
        searchTerms: {
          primary: dedupeStrings([entityKey, fullId, action.id]),
          breadcrumb: dedupeStrings([coreCrumb, owner.name, owner.id, owner.domain]),
          aliases: dedupeStrings([
            action.description,
            cliCmd,
            'core',
            'kernel',
            'action',
            'cli',
            '内核',
            '能力',
          ]),
          exactTokens: dedupeStrings([fullId, entityKey]),
        },
        intent: {
          type: 'navigate',
          target: { kind: 'plugins', tab: 'core', coreOwner: owner.id, coreAction: action.id },
        },
      })
    }
  }

  // 5. Plugin `ctx.ui.settingsPanel` contributions
  for (const panel of settingsPanels) {
    const { spec } = panel
    const plugin = pluginById.get(panel.pluginId)
    const pluginName =
      plugin !== undefined ? resolveLocalizedText(plugin.name, locale) || panel.pluginId : panel.pluginId
    const label = resolveLocalizedText(spec.label, locale) || spec.id
    const description = resolveOptionalLocalizedText(spec.description, locale)

    items.push({
      id: `settings-panel:${panel.pluginId}/${spec.id}`,
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: label,
      breadcrumb: [settingsCrumb, pluginName],
      ...(description !== undefined ? { subtitle: description } : {}),
      icon: 'layout',
      emptyStateVisible: false,
      recentEligible: true,
      affinity: {
        surfaces: ['plugins', 'screen'],
        pluginId: panel.pluginId,
      },
      searchTerms: {
        primary: dedupeStrings([label, ...extractLocalizedStrings(spec.label), spec.id]),
        breadcrumb: dedupeStrings([
          settingsCrumb,
          pluginName,
          ...(plugin !== undefined ? extractLocalizedStrings(plugin.name) : []),
          panel.pluginId,
        ]),
        aliases: dedupeStrings([
          ...extractLocalizedStrings(spec.description),
          ...(spec.keywords ?? []),
          `${panel.pluginId}/${spec.id}`,
          'settings',
          'panel',
          'config',
          '设置',
          '面板',
          '配置',
        ]),
        exactTokens: dedupeStrings([`${panel.pluginId}/${spec.id}`]),
      },
      intent: {
        type: 'navigate',
        target: { kind: 'plugins', pluginId: panel.pluginId },
        focusAnchor: `panel:${panel.pluginId}/${spec.id}`,
      },
    })
  }

  // 6. Plugin configuration schema fields from `/api/plugins/config-catalog`
  for (const entry of pluginConfigCatalog) {
    const pluginName = resolveLocalizedText(entry.pluginName, locale) || entry.pluginId
    for (const field of entry.fields) {
      const label = resolveOptionalLocalizedText(field.label, locale) ?? field.key
      const description = resolveOptionalLocalizedText(field.description, locale)

      items.push({
        id: `plugin-config:${entry.pluginId}/${field.key}`,
        kind: 'setting',
        scope: 'pages',
        group: 'pages',
        title: label,
        breadcrumb: [configCrumb, pluginName],
        subtitle: description ?? field.key,
        icon: field.secret ? 'lock' : 'sliders',
        ...(!entry.enabled
          ? { statusBadge: { label: t('modals.omnibox.status.disabled'), tone: 'neutral' as const } }
          : {}),
        emptyStateVisible: false,
        recentEligible: true,
        affinity: {
          surfaces: ['plugins', 'screen'],
          pluginId: entry.pluginId,
        },
        searchTerms: {
          primary: dedupeStrings([label, ...extractLocalizedStrings(field.label), field.key]),
          breadcrumb: dedupeStrings([
            configCrumb,
            pluginName,
            ...extractLocalizedStrings(entry.pluginName),
            entry.pluginId,
          ]),
          aliases: dedupeStrings([
            ...extractLocalizedStrings(field.description),
            `${entry.pluginId}.${field.key}`,
            `${entry.pluginId}/${field.key}`,
            field.format,
            field.type,
            'config',
            'setting',
            'configuration',
            '配置',
            '设置',
          ]),
          exactTokens: dedupeStrings([`${entry.pluginId}.${field.key}`, `${entry.pluginId}/${field.key}`]),
        },
        intent: {
          type: 'navigate',
          target: { kind: 'plugins', pluginId: entry.pluginId },
          focusAnchor: `config:${entry.pluginId}/${field.key}`,
        },
      })
    }
  }

  return items
}

function describePluginsOrScreenSurface(ctx: OmniboxDomainBuildContext): OmniboxActiveSurfaceSpec | null {
  const { activeSurface, groupedUi, plugins, locale, t } = ctx

  if (activeSurface.kind === 'screen') {
    const pluginId = activeSurface.pluginId
    const screenId = activeSurface.screenId
    const screen = groupedUi.screens.find(
      (entry) => entry.pluginId === pluginId && entry.spec.id === screenId,
    )
    const plugin = pluginId !== undefined ? plugins.find((p) => p.id === pluginId) : undefined
    const screenLabel =
      screen !== undefined ? resolveLocalizedText(screen.spec.label, locale).trim() : ''
    const pluginName =
      plugin !== undefined ? resolveLocalizedText(plugin.name, locale).trim() : ''
    const label = screenLabel || pluginName || screenId || pluginId || t('shell.center.plugins')

    const allPluginPages = buildPluginsPageItems(ctx)
    const siblingScreens = allPluginPages.filter(
      (item) =>
        item.id.startsWith(`view:${pluginId}/`) &&
        item.id !== `view:${pluginId}/${screenId}`,
    )
    const ownSettingsPanels = allPluginPages.filter((item) =>
      item.id.startsWith(`settings-panel:${pluginId}/`),
    )
    const ownConfigFields = allPluginPages.filter((item) =>
      item.id.startsWith(`plugin-config:${pluginId}/`),
    )
    const emptyStateItems = [...siblingScreens, ...ownSettingsPanels, ...ownConfigFields].slice(
      0,
      PLUGINS_EMPTY_STATE_LIMIT,
    )

    return {
      surface: activeSurface,
      label,
      icon: screen?.spec.icon ?? plugin?.icon ?? 'panel-right',
      sectionOrder: ['resources', 'commands', 'pages', 'conversations', 'messages'],
      ...(emptyStateItems.length > 0 ? { emptyStateItems } : {}),
    }
  }

  if (activeSurface.kind === 'plugins') {
    const allPluginPages = buildPluginsPageItems(ctx)
    const isCoreTab = activeSurface.params?.tab === 'core'

    if (activeSurface.pluginId !== undefined) {
      const pluginId = activeSurface.pluginId
      const plugin = plugins.find((p) => p.id === pluginId)
      const label =
        (plugin !== undefined ? resolveLocalizedText(plugin.name, locale).trim() : '') || pluginId
      const ownItems = allPluginPages.filter(
        (item) =>
          item.affinity?.pluginId === pluginId && item.id !== `plugin-detail:${pluginId}`,
      )
      return {
        surface: activeSurface,
        label,
        icon: plugin?.icon ?? 'boxes',
        sectionOrder: ['pages', 'commands', 'resources', 'conversations', 'messages'],
        ...(ownItems.length > 0 ? { emptyStateItems: ownItems.slice(0, PLUGINS_EMPTY_STATE_LIMIT) } : {}),
      }
    }

    if (isCoreTab) {
      const centerItem = allPluginPages.find((item) => item.id === 'builtin:open-plugin-center')
      const coreItems = allPluginPages.filter((item) => item.id.startsWith('core-action:'))
      const emptyStateItems = [
        ...(centerItem !== undefined ? [centerItem] : []),
        ...coreItems,
      ].slice(0, PLUGINS_EMPTY_STATE_LIMIT)
      return {
        surface: activeSurface,
        label: t('modals.omnibox.page.pluginsCore'),
        icon: 'shield',
        sectionOrder: ['pages', 'commands', 'resources', 'conversations', 'messages'],
        ...(emptyStateItems.length > 0 ? { emptyStateItems } : {}),
      }
    }

    const coreTabItem = allPluginPages.find((item) => item.id === 'builtin:open-plugins-core')
    const pluginEntries = allPluginPages.filter(
      (item) => item.id.startsWith('view:') || item.id.startsWith('plugin-detail:'),
    )
    const emptyStateItems = [
      ...(coreTabItem !== undefined ? [coreTabItem] : []),
      ...pluginEntries,
    ].slice(0, PLUGINS_EMPTY_STATE_LIMIT)

    return {
      surface: activeSurface,
      label: t('shell.center.plugins'),
      icon: 'boxes',
      sectionOrder: ['pages', 'commands', 'resources', 'conversations', 'messages'],
      ...(emptyStateItems.length > 0 ? { emptyStateItems } : {}),
    }
  }

  return null
}

export const pluginsOmniboxModule: OmniboxDomainModule = {
  id: 'plugins',
  buildPageItems: buildPluginsPageItems,
  buildContextCommands: (ctx) =>
    ctx.scopedPluginCommands
      .filter((cmd) => pluginCommandMatchesActiveSurface(cmd, ctx.activeSurface))
      .map((cmd) => buildPluginCommandItem(cmd, ctx, true)),
  buildCommandItems: (ctx) =>
    ctx.scopedPluginCommands.map((cmd) => buildPluginCommandItem(cmd, ctx, false)),
  describeActiveSurface: describePluginsOrScreenSurface,
}
