import type * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { resolveLocalizedText, type PluginSummary } from '@helmx/protocol/browser'
import { ToolbarAction } from '../centers/CenterPrimitives.js'
import { notify, useAsyncOps, useCenterFilters } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { pluginsApi } from '../lib/api.js'
import { useCatalogActions, useOptionalGroupedUi, usePluginConfigCatalog, usePlugins, useSkills, useStoreActions } from '../lib/store-context.js'
import type { PluginsCenterTab, ResolvedTarget } from '../lib/types.js'
import { ResourceCenter } from '../ui/ResourceCenter.js'
import { createCategoryTabParser } from '../ui/resource-center-model.js'
import { useCenterDialogNavigation } from '../ui/use-center-dialog-navigation.js'
import { CoreCapabilityCard, CoreCapabilityDetailDialog } from './CoreCapabilityDetailDialog.js'
import { buildCoreCapabilityOwners, coreCapabilityFilterLabel, filterCoreCapabilities, summarizeCoreCapabilities, type CoreCapabilityFilter, type CoreCapabilityOwner } from './core-capability-model.js'
import { PluginCard } from './PluginCard.js'
import { PluginDetailDialog } from './PluginDetailDialog.js'
import { PluginInstallModal } from './PluginInstallModal.js'
import { filterPlugins, pluginStatusTabLabel, pluginsCenterTab, summarizePlugins, type PluginStatusFilter } from './plugin-center-model.js'
import { formatBatchUpdateSummary, formatUpdateResultDetail, isPluginConflict, listManagedPlugins, pluginPackageErrorText, pluginToggleErrorText } from './plugin-package-model.js'

const PLUGIN_STATUS_TABS: ReadonlyArray<PluginStatusFilter> = ['all', 'views', 'enabled', 'disabled']
const CORE_FILTER_TABS: ReadonlyArray<CoreCapabilityFilter> = ['all', 'actions', 'skills']
const parsePluginStatusFilter = createCategoryTabParser(PLUGIN_STATUS_TABS)
const parseCoreCapabilityFilter = createCategoryTabParser(CORE_FILTER_TABS)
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

  const [refreshingCore, setRefreshingCore] = useState(false)
  const togglingRef = useRef(new Set<string>())
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [installOpen, setInstallOpen] = useState(false)
  const [updatingIds, setUpdatingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [batchUpdate, setBatchUpdate] = useState<{ current: number; total: number } | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const updatingRef = useRef<Set<string>>(new Set())
  const batchRunningRef = useRef(false)
  const refreshGenRef = useRef(0)

  const managedPlugins = useMemo(() => listManagedPlugins(plugins), [plugins])
  const statusSummary = useMemo(() => summarizePlugins(plugins, groupedUi), [plugins, groupedUi])
  const pluginCounts = useMemo(() => ({ all: statusSummary.total, views: statusSummary.withViews, enabled: statusSummary.enabled, disabled: statusSummary.disabled }), [statusSummary])
  const pluginFilters = useCenterFilters({
    isSplit, queryKey: 'plugins-query', tabKey: 'plugins-status-filter', defaultTab: 'all',
    tabs: PLUGIN_STATUS_TABS, parseTab: parsePluginStatusFilter, counts: pluginCounts, getLabel: useCallback((k: PluginStatusFilter) => pluginStatusTabLabel(k, t), [t]),
  })
  const filteredPlugins = useMemo(() => filterPlugins(plugins, { query: pluginFilters.query, status: pluginFilters.activeTab }, locale, groupedUi, pluginConfigCatalog), [plugins, pluginFilters.query, pluginFilters.activeTab, locale, groupedUi, pluginConfigCatalog])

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
  const coreCounts = useMemo(() => ({ all: coreSummary.total, actions: coreSummary.withActions, skills: coreSummary.withSkills }), [coreSummary])
  const coreFilters = useCenterFilters({
    isSplit, queryKey: 'plugins-core-query', tabKey: 'plugins-core-filter', defaultTab: 'all',
    tabs: CORE_FILTER_TABS, parseTab: parseCoreCapabilityFilter, counts: coreCounts, getLabel: useCallback((k: CoreCapabilityFilter) => coreCapabilityFilterLabel(k, t), [t]),
  })
  const filteredCoreOwners = useMemo(() => filterCoreCapabilities(coreOwners, { query: coreFilters.query, filter: coreFilters.activeTab }), [coreOwners, coreFilters.query, coreFilters.activeTab])
  const selectedCoreActionId = coreNav.target && pluginsCenterTab(coreNav.target) === 'core' ? coreNav.target.coreAction : undefined

  useEffect(() => {
    if (refreshTick === 0) return
    const gen = ++refreshGenRef.current
    void pluginsApi.list().then((list) => { if (refreshGenRef.current === gen) syncPlugins?.(list) }).catch(() => {})
  }, [refreshTick, syncPlugins])

  const handlePackageChanged = () => setRefreshTick((tick) => tick + 1)
  const withUpdatingId = async <T,>(id: string, task: () => Promise<T>): Promise<T> => {
    updatingRef.current.add(id); setUpdatingIds(new Set(updatingRef.current))
    try { return await task() } finally { updatingRef.current.delete(id); if (ops.isMounted()) setUpdatingIds(new Set(updatingRef.current)) }
  }

  const handleTogglePlugin = async (plugin: PluginSummary, targetEnabled?: boolean, options?: { force?: boolean }) => {
    if (togglingRef.current.has(plugin.id)) return
    togglingRef.current.add(plugin.id)
    setTogglingIds(new Set(togglingRef.current))
    const nextEnabled = targetEnabled ?? !plugin.enabled
    const name = resolveLocalizedText(plugin.name, locale) || plugin.id
    try {
      if (nextEnabled) await pluginsApi.enable(plugin.id)
      else await pluginsApi.disable(plugin.id, options)
      notify(pushNotice, 'success', t(nextEnabled ? 'plugins.notice.enabled' : 'plugins.notice.disabled', { name }))
    } finally {
      togglingRef.current.delete(plugin.id)
      if (ops.isMounted()) setTogglingIds(new Set(togglingRef.current))
    }
  }

  const handleListToggle = async (plugin: PluginSummary, enabled: boolean) => {
    try {
      await handleTogglePlugin(plugin, enabled)
    } catch (err) {
      const name = resolveLocalizedText(plugin.name, locale) || plugin.id
      const detail = pluginToggleErrorText(err, t)
      notify(pushNotice, 'error', t(enabled ? 'plugins.notice.enableFailed' : 'plugins.notice.disableFailed', { name }),
        !enabled && isPluginConflict(err, 'plugin_in_use') ? t('plugins.notice.inUseHint', { detail }) : detail)
    }
  }

  const handleUpdateSingle = async (plugin: PluginSummary) => {
    if (!plugin.managed || batchRunningRef.current || updatingRef.current.has(plugin.id)) return
    const name = resolveLocalizedText(plugin.name, locale) || plugin.id
    await withUpdatingId(plugin.id, async () => {
      try {
        const result = await pluginsApi.update(plugin.id)
        if (!ops.isMounted()) return
        notify(pushNotice, 'success', t('plugins.package.updateNotice', { name, detail: formatUpdateResultDetail(result, t) }))
        handlePackageChanged()
      } catch (err) {
        if (ops.isMounted()) notify(pushNotice, 'error', t('plugins.package.updateFailedNotice', { name }), pluginPackageErrorText(err, t('plugins.package.action.update'), t))
      }
    })
  }

  const handleUpdateAll = async () => {
    if (batchRunningRef.current || updatingRef.current.size > 0) return
    const targets = listManagedPlugins(plugins)
    if (targets.length === 0) return
    batchRunningRef.current = true
    let updated = 0, unchanged = 0
    const failures: string[] = []
    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (!ops.isMounted()) break
        const target = targets[i]!
        setBatchUpdate({ current: i + 1, total: targets.length })
        await withUpdatingId(target.id, async () => {
          try { if ((await pluginsApi.update(target.id)).changed) updated += 1; else unchanged += 1 }
          catch (err) { failures.push(`${resolveLocalizedText(target.name, locale) || target.id}: ${pluginPackageErrorText(err, t('plugins.package.action.update'), t)}`) }
        })
      }
      if (!ops.isMounted()) return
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
    } finally { batchRunningRef.current = false; if (ops.isMounted()) setBatchUpdate(null) }
  }

  const isCore = centerTab === 'core'
  const activeFilters = isCore ? coreFilters : pluginFilters

  return (
    <ResourceCenter<PluginSummary | CoreCapabilityOwner, string>
      dataView="plugin-center" className={isSplit ? 'is-split' : undefined} icon="puzzle" title={t('plugins.center.title')}
      toolbarLabel={t(isCore ? 'plugins.core.filterAria' : 'plugins.center.filterAria')} categoriesAriaLabel={t(isCore ? 'plugins.core.filterAria' : 'plugins.center.filterAria')}
      actions={isCore ? (
        // The read-only core catalog is a demoted sub-page (toolbar action / Omnibox / deep link), not a peer tab of the plugin roster.
        <>
          <ToolbarAction variant="ghost" icon="arrow-left" title={t('plugins.center.backToPluginsTitle')} aria-label={t('plugins.center.backToPluginsTitle')} label={t('plugins.center.tabPlugins')}
            onClick={() => pluginNav.navigate({ kind: 'plugins' })} />
          <ToolbarAction icon="refresh-cw" spin={refreshingCore} disabled={refreshingCore} title={t('plugins.center.refreshCoreTitle')} label={t('common.refresh')}
            onClick={async () => { if (refreshingCore) return; setRefreshingCore(true); try { await refreshAssets?.() } finally { if (ops.isMounted()) setRefreshingCore(false) } }} />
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
      searchValue={activeFilters.query} onSearchChange={activeFilters.setQuery}
      searchPlaceholder={t(isCore ? 'plugins.core.searchPlaceholder' : 'plugins.center.searchPlaceholder')}
      searchAriaLabel={t(isCore ? 'plugins.core.searchAria' : 'plugins.center.searchAria')}
      clearSearchLabel={t(isCore ? 'plugins.core.clearSearch' : 'common.clearSearch')}
      activeCategory={activeFilters.activeTab}
      onCategoryChange={(next) => (isCore ? coreFilters.setActiveTab(next as CoreCapabilityFilter) : pluginFilters.setActiveTab(next as PluginStatusFilter))}
      categories={activeFilters.pills} canResetFilters={activeFilters.canReset}
      resetFiltersLabel={t('plugins.center.resetSearch')} onResetFilters={activeFilters.reset}
      emptyTitle={t(isCore ? 'plugins.core.emptyTitle' : 'plugins.center.emptyTitle')}
      emptyHint={t(isCore ? 'plugins.core.emptyHint' : 'plugins.center.emptyHint')}
      items={isCore ? filteredCoreOwners : filteredPlugins} getItemKey={(item) => item.id}
      renderItem={(item) => isCore ? (
        <CoreCapabilityCard owner={item as CoreCapabilityOwner} selected={coreNav.selectedId === item.id} onSelect={() => coreNav.select(item.id)} />
      ) : (
        <PluginCard plugin={item as PluginSummary} selected={pluginNav.selectedId === item.id} onSelect={() => pluginNav.select(item.id)}
          onToggle={(enabled) => handleListToggle(item as PluginSummary, enabled)} toggling={togglingIds.has(item.id)}
          onUpdate={(item as PluginSummary).managed !== undefined ? () => handleUpdateSingle(item as PluginSummary) : undefined}
          updating={updatingIds.has(item.id)} updateDisabled={batchUpdate !== null || updatingIds.size > 0} />
      )}
      overlays={
        <>
          <PluginDetailDialog plugin={pluginNav.selectedItem} open={pluginNav.isDialogOpen} onClose={pluginNav.close} onToggleEnabled={handleTogglePlugin} toggling={pluginNav.selectedItem !== null && togglingIds.has(pluginNav.selectedItem.id)}
            externalUpdating={batchUpdate !== null || (pluginNav.selectedItem ? updatingIds.has(pluginNav.selectedItem.id) : false)}
            onPackageChanged={handlePackageChanged} onRemoved={pluginNav.close} inline={inlineDialog} skills={skills} navigate={pluginNav.navigate} onOpenSkill={(skillId) => pluginNav.navigate({ kind: 'skills', skillId })} />
          <CoreCapabilityDetailDialog owner={coreNav.selectedItem} open={coreNav.isDialogOpen} selectedActionId={selectedCoreActionId} onClose={coreNav.close}
            onSelectAction={(actionId) => { if (coreNav.selectedItem) coreNav.navigate(coreTarget(coreNav.selectedItem.id, actionId)) }}
            onOpenSkill={(skillId) => pluginNav.navigate({ kind: 'skills', skillId })} inline={inlineDialog} />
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
