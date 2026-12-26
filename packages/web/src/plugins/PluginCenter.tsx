import type * as React from 'react'
import { useMemo, useState } from 'react'
import { resolveLocalizedText, type PluginSummary } from '@helmx/protocol/browser'
import { ToolbarAction } from '../centers/CenterPrimitives.js'
import { notify, useAsyncOps, usePendingActions, useCenterFilters } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { pluginsApi } from '../lib/api.js'
import { useCatalogActions, useOptionalGroupedUi, usePluginConfigCatalog, usePlugins, useSkills, useStoreActions } from '../lib/store-context.js'
import type { PluginsCenterTab, ResolvedTarget } from '../lib/types.js'
import { ResourceCenter } from '../ui/ResourceCenter.js'
import { useCenterDialogNavigation } from '../ui/use-center-dialog-navigation.js'
import { CoreCapabilityCard, CoreCapabilityDetailDialog } from './CoreCapabilityDetailDialog.js'
import { buildCoreCapabilityOwners, coreCapabilityFilterLabel, filterCoreCapabilities, summarizeCoreCapabilities, type CoreCapabilityOwner } from './core-capability-model.js'
import { PluginCard } from './PluginCard.js'
import { PluginDetailDialog } from './PluginDetailDialog.js'
import { PluginInstallModal } from './PluginInstallModal.js'
import { filterPlugins, pluginStatusTabLabel, pluginsCenterTab, summarizePlugins } from './plugin-center-model.js'
import { formatBatchUpdateSummary, formatUpdateResultDetail, isPluginConflict, listManagedPlugins, pluginPackageErrorText, pluginToggleErrorText } from './plugin-package-model.js'

const coreTarget = (coreOwner?: string, coreAction?: string): Extract<ResolvedTarget, { kind: 'plugins' }> => ({
  kind: 'plugins', tab: 'core', ...(coreOwner !== undefined ? { coreOwner } : {}), ...(coreAction !== undefined ? { coreAction } : {}),
})

export interface PluginCenterProps { isSplit?: boolean; inlineDialog?: boolean }

export function PluginCenter({ isSplit = false, inlineDialog = false }: PluginCenterProps): React.JSX.Element {
  const plugins = usePlugins() ?? []
  const catalogActions = useCatalogActions()
  const pluginConfigCatalog = usePluginConfigCatalog()
  const skills = useSkills()
  const groupedUi = useOptionalGroupedUi()
  const { syncPlugins, pushNotice, refreshAssets } = useStoreActions()
  const { locale, t } = useWebLocale()
  const ops = useAsyncOps<'refresh'>()

  const coreRefresh = usePendingActions<'refresh'>()
  const refreshingCore = coreRefresh.pending.size > 0
  const { pending: togglingIds, run: toggle } = usePendingActions()
  const { pending: updatingIds, run: update, isBusy: updating } = usePendingActions()
  const [installOpen, setInstallOpen] = useState(false)
  const [batchUpdate, setBatchUpdate] = useState<{ current: number; total: number } | null>(null)
  const batch = usePendingActions<'batch'>()

  const managedPlugins = useMemo(() => listManagedPlugins(plugins), [plugins])
  const statusSummary = useMemo(() => summarizePlugins(plugins, groupedUi), [plugins, groupedUi])
  const pluginFilters = useCenterFilters(isSplit, 'plugins', 'status-filter', {
    all: statusSummary.total, views: statusSummary.withViews, enabled: statusSummary.enabled, disabled: statusSummary.disabled,
  }, (key) => pluginStatusTabLabel(key, t))
  const filteredPlugins = useMemo(() => filterPlugins(plugins, { query: pluginFilters.query, status: pluginFilters.categoryTab }, locale, groupedUi, pluginConfigCatalog), [plugins, pluginFilters.query, pluginFilters.categoryTab, locale, groupedUi, pluginConfigCatalog])

  const pluginNav = useCenterDialogNavigation({
    kind: 'plugins', isSplit, items: plugins,
    readSelectedId: (target) => (pluginsCenterTab(target) === 'plugins' ? target.pluginId : undefined),
    buildTarget: (pluginId) => (pluginId !== undefined ? { kind: 'plugins', pluginId } : { kind: 'plugins' }),
  })
  const centerTab: PluginsCenterTab = pluginNav.target !== null ? pluginsCenterTab(pluginNav.target) : 'plugins'

  const coreOwners = useMemo(() => buildCoreCapabilityOwners(catalogActions, skills, t), [catalogActions, skills, t])
  const coreNav = useCenterDialogNavigation({
    kind: 'plugins', isSplit, items: coreOwners,
    readSelectedId: (target) => (pluginsCenterTab(target) === 'core' ? target.coreOwner : undefined),
    buildTarget: coreTarget,
  })
  const coreSummary = useMemo(() => summarizeCoreCapabilities(coreOwners), [coreOwners])
  const coreFilters = useCenterFilters(isSplit, 'plugins-core', 'filter', {
    all: coreSummary.total, actions: coreSummary.withActions, skills: coreSummary.withSkills,
  }, (key) => coreCapabilityFilterLabel(key, t))
  const filteredCoreOwners = useMemo(() => filterCoreCapabilities(coreOwners, { query: coreFilters.query, filter: coreFilters.categoryTab }), [coreOwners, coreFilters.query, coreFilters.categoryTab])
  const selectedCoreActionId = centerTab === 'core' ? coreNav.target?.coreAction : undefined

  const handlePackageChanged = () => {
    if (!ops.mounted) return
    const current = ops.begin('refresh')
    void pluginsApi.list().then((list) => { if (current()) syncPlugins?.(list) }).catch(() => {})
  }
  const handleTogglePlugin = (plugin: PluginSummary, enabled = !plugin.enabled, options?: { force?: boolean }) =>
    toggle(plugin.id, 'toggle', () => enabled ? pluginsApi.enable(plugin.id) : pluginsApi.disable(plugin.id, options))

  const handleListToggle = async (plugin: PluginSummary, enabled: boolean) => {
    const name = resolveLocalizedText(plugin.name, locale) || plugin.id
    try {
      await handleTogglePlugin(plugin, enabled)
      notify(pushNotice, 'success', t(enabled ? 'plugins.notice.enabled' : 'plugins.notice.disabled', { name }))
    } catch (err) {
      const detail = pluginToggleErrorText(err, t)
      notify(pushNotice, 'error', t(enabled ? 'plugins.notice.enableFailed' : 'plugins.notice.disableFailed', { name }),
        !enabled && isPluginConflict(err, 'plugin_in_use') ? t('plugins.notice.inUseHint', { detail }) : detail)
    }
  }

  const handleUpdateSingle = async (plugin: PluginSummary) => {
    if (!plugin.managed || batch.isBusy()) return
    const name = resolveLocalizedText(plugin.name, locale) || plugin.id
    await update(plugin.id, 'update', async () => {
      try {
        const result = await pluginsApi.update(plugin.id)
        if (!ops.mounted) return
        notify(pushNotice, 'success', t('plugins.package.updateNotice', { name, detail: formatUpdateResultDetail(result, t) }))
        handlePackageChanged()
      } catch (err) {
        if (ops.mounted) notify(pushNotice, 'error', t('plugins.package.updateFailedNotice', { name }), pluginPackageErrorText(err, t('plugins.package.action.update'), t))
      }
    })
  }

  const handleUpdateAll = () => batch.run('plugins', 'batch', async (current) => {
    if (updating() || !managedPlugins.length) return
    const targets = managedPlugins
    let updated = 0, unchanged = 0
    const failures: string[] = []
    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (!current()) break
        const target = targets[i]!
        setBatchUpdate({ current: i + 1, total: targets.length })
        await update(target.id, 'update', async () => {
          try { if ((await pluginsApi.update(target.id)).changed) updated += 1; else unchanged += 1 }
          catch (err) { failures.push(`${resolveLocalizedText(target.name, locale) || target.id}: ${pluginPackageErrorText(err, t('plugins.package.action.update'), t)}`) }
        })
      }
      if (!current()) return
      handlePackageChanged()
      const failed = failures.length
      const summary = formatBatchUpdateSummary({ updated, unchanged, failed }, t)
      if (failed === 0) {
        notify(pushNotice, 'success', t('plugins.package.updateAllDone', { summary }))
      } else {
        const allFailed = failed === targets.length
        const title = allFailed ? t('plugins.package.updateAllFailed', { count: failed }) : t('plugins.package.updateAllPartial', { summary })
        notify(pushNotice, allFailed ? 'error' : 'warning', title, failures.join(' · '))
      }
    } finally { if (ops.mounted) setBatchUpdate(null) }
  })

  const openSkill = (skillId: string) => pluginNav.navigate({ kind: 'skills', skillId })
  const isCore = centerTab === 'core'
  const activeFilters = isCore ? coreFilters : pluginFilters

  return (
    <ResourceCenter<PluginSummary | CoreCapabilityOwner, string>
      dataView="plugin-center" className={isSplit ? 'is-split' : undefined} icon="puzzle" title={t('plugins.center.title')}
      toolbarLabel={t(isCore ? 'plugins.core.filterAria' : 'plugins.center.filterAria')}
      actions={isCore ? (
        // The read-only core catalog is a demoted sub-page (toolbar action / Omnibox / deep link), not a peer tab of the plugin roster.
        <>
          <ToolbarAction variant="ghost" icon="arrow-left" title={t('plugins.center.backToPluginsTitle')} aria-label={t('plugins.center.backToPluginsTitle')} label={t('plugins.center.tabPlugins')}
            onClick={() => pluginNav.navigate({ kind: 'plugins' })} />
          <ToolbarAction icon="refresh-cw" spin={refreshingCore} disabled={refreshingCore} title={t('plugins.center.refreshCoreTitle')} label={t('common.refresh')}
            onClick={() => coreRefresh.run('core', 'refresh', async () => refreshAssets?.())} />
        </>
      ) : (
        <>
          <ToolbarAction icon="shield" title={t('plugins.center.openCoreTitle')} aria-label={t('plugins.center.openCore')} label={t('plugins.center.openCore')}
            onClick={() => pluginNav.navigate(coreTarget())} />
          {managedPlugins.length > 0 && (
            <ToolbarAction icon="refresh-cw" spin={batchUpdate !== null} disabled={batchUpdate !== null || updatingIds.size > 0} title={t('plugins.center.updateAllTitle')} aria-label={t('plugins.center.updateAllAria')} onClick={() => void handleUpdateAll()}
              label={batchUpdate ? t('plugins.center.updatingAllProgress', batchUpdate) : t('plugins.center.updateAll', { count: managedPlugins.length })} />
          )}
          <ToolbarAction variant="primary" icon="download" title={t('plugins.center.installTitle')} aria-label={t('plugins.installPlugin')} onClick={() => setInstallOpen(true)} label={t('plugins.installPlugin')} />
        </>
      )}
      {...activeFilters.resourceProps}
      searchPlaceholder={t(isCore ? 'plugins.core.searchPlaceholder' : 'plugins.center.searchPlaceholder')}
      searchAriaLabel={t(isCore ? 'plugins.core.searchAria' : 'plugins.center.searchAria')}
      clearSearchLabel={t(isCore ? 'plugins.core.clearSearch' : 'common.clearSearch')}
      resetFiltersLabel={t('plugins.center.resetSearch')}
      emptyTitle={t(isCore ? 'plugins.core.emptyTitle' : 'plugins.center.emptyTitle')}
      emptyHint={t(isCore ? 'plugins.core.emptyHint' : 'plugins.center.emptyHint')}
      items={isCore ? filteredCoreOwners : filteredPlugins} getItemKey={(item) => item.id}
      renderItem={(item) => 'domain' in item ? (
        <CoreCapabilityCard owner={item} {...coreNav.card(item)} />
      ) : (
        <PluginCard plugin={item} {...pluginNav.card(item)}
          onToggle={(enabled) => handleListToggle(item, enabled)} toggling={togglingIds.has(item.id)}
          onUpdate={item.managed !== undefined ? () => handleUpdateSingle(item) : undefined}
          updating={updatingIds.has(item.id)} updateDisabled={batchUpdate !== null || updatingIds.size > 0} />
      )}
      overlays={
        <>
          <PluginDetailDialog plugin={pluginNav.selectedItem} {...pluginNav.dialog} onToggleEnabled={handleTogglePlugin} toggling={pluginNav.selectedItem !== null && togglingIds.has(pluginNav.selectedItem.id)}
            externalUpdating={batchUpdate !== null || (pluginNav.selectedItem ? updatingIds.has(pluginNav.selectedItem.id) : false)}
            onPackageChanged={handlePackageChanged} onRemoved={pluginNav.close} inline={inlineDialog} skills={skills} navigate={pluginNav.navigate} onOpenSkill={openSkill} />
          <CoreCapabilityDetailDialog owner={coreNav.selectedItem} open={coreNav.isDialogOpen} selectedActionId={selectedCoreActionId} onClose={coreNav.close}
            onSelectAction={(actionId) => { if (coreNav.selectedItem) coreNav.navigate(coreTarget(coreNav.selectedItem.id, actionId)) }}
            onOpenSkill={openSkill} inline={inlineDialog} />
          <PluginInstallModal open={installOpen} onClose={() => setInstallOpen(false)} inline={inlineDialog}
            onInstalled={(pluginId, enableError) => {
              pluginNav.select(pluginId); handlePackageChanged()
              if (enableError) notify(pushNotice, 'warning', t('plugins.notice.installEnableFailed', { id: pluginId }), `${enableError.code}: ${enableError.message}`)
              else notify(pushNotice, 'success', t('plugins.package.installNotice', { id: pluginId }))
            }} />
        </>
      }
    />
  )
}
