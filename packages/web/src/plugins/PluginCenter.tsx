import type * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { resolveLocalizedText, type PluginSummary } from '@helmx/protocol/browser'
import { CenterTabSwitch, ToolbarAction } from '../centers/CenterPrimitives.js'
import { notify, useAsyncOps, useCenterFilters } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ApiClientError, pluginsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import {
  useCatalogActions,
  useOptionalGroupedUi,
  usePluginConfigCatalog,
  usePlugins,
  useSkills,
  useStoreActions,
} from '../lib/store-context.js'
import type { PluginsCenterTab, ResolvedTarget } from '../lib/types.js'
import { ResourceCenter } from '../ui/ResourceCenter.js'
import { createCategoryTabParser } from '../ui/resource-center-model.js'
import { useCenterDrawerNavigation } from '../ui/use-center-drawer-navigation.js'
import { CoreCapabilityCard, CoreCapabilityDetailDrawer } from './CoreCapabilityDetailDrawer.js'
import {
  buildCoreCapabilityOwners, coreCapabilityFilterLabel, filterCoreCapabilities, summarizeCoreCapabilities,
  type CoreCapabilityFilter, type CoreCapabilityOwner,
} from './core-capability-model.js'
import { PluginCard } from './PluginCard.js'
import { PluginDetailDrawer } from './PluginDetailDrawer.js'
import { PluginInstallModal } from './PluginInstallModal.js'
import {
  filterPlugins,
  pluginStatusTabLabel,
  pluginsCenterTab,
  summarizePlugins,
  type PluginStatusFilter,
} from './plugin-center-model.js'
import {
  formatBatchUpdateSummary,
  formatUpdateResultDetail,
  listManagedPlugins,
  pluginPackageErrorText,
} from './plugin-package-model.js'

const PLUGIN_STATUS_TABS: ReadonlyArray<PluginStatusFilter> = ['all', 'views', 'enabled', 'disabled']
const CORE_FILTER_TABS: ReadonlyArray<CoreCapabilityFilter> = ['all', 'actions', 'skills']
const parsePluginStatusFilter = createCategoryTabParser(PLUGIN_STATUS_TABS)
const parseCoreCapabilityFilter = createCategoryTabParser(CORE_FILTER_TABS)
type PluginsTarget = Extract<ResolvedTarget, { kind: 'plugins' }>
const coreTarget = (coreOwner?: string, coreAction?: string): PluginsTarget => ({
  kind: 'plugins',
  tab: 'core',
  ...(coreOwner !== undefined ? { coreOwner } : {}),
  ...(coreAction !== undefined ? { coreAction } : {}),
})

export interface PluginCenterProps { isSplit?: boolean; inlineDrawer?: boolean }

export function PluginCenter({ isSplit = false, inlineDrawer = false }: PluginCenterProps): React.JSX.Element {
  const plugins = usePlugins() ?? []
  const catalogActions = useCatalogActions()
  const pluginConfigCatalog = usePluginConfigCatalog()
  const skills = useSkills()
  const groupedUi = useOptionalGroupedUi()
  const { syncPlugins, pushNotice, refreshAssets } = useStoreActions()
  const { locale, t } = useWebLocale()
  const ops = useAsyncOps<'refresh'>()

  const [refreshingCore, setRefreshingCore] = useState(false)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [installOpen, setInstallOpen] = useState(false)
  const [updatingIds, setUpdatingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [batchUpdate, setBatchUpdate] = useState<{ current: number; total: number } | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const updatingRef = useRef<Set<string>>(new Set())
  const batchRunningRef = useRef(false)
  const refreshGenRef = useRef(0)

  const managedPlugins = useMemo(() => listManagedPlugins(plugins), [plugins])
  const statusSummary = useMemo(() => summarizePlugins(plugins, groupedUi), [plugins, groupedUi])
  const pluginCounts = useMemo(
    () => ({
      all: statusSummary.total,
      views: statusSummary.withViews,
      enabled: statusSummary.enabled,
      disabled: statusSummary.disabled,
    }),
    [statusSummary],
  )
  const getPluginLabel = useCallback((k: PluginStatusFilter) => pluginStatusTabLabel(k, t), [t])
  const pluginFilters = useCenterFilters({
    isSplit, queryKey: 'plugins-query', tabKey: 'plugins-status-filter', defaultTab: 'all',
    tabs: PLUGIN_STATUS_TABS, parseTab: parsePluginStatusFilter, counts: pluginCounts, getLabel: getPluginLabel,
  })
  const filteredPlugins = useMemo(
    () =>
      filterPlugins(
        plugins,
        { query: pluginFilters.query, status: pluginFilters.activeTab },
        locale,
        groupedUi,
        pluginConfigCatalog,
      ),
    [plugins, pluginFilters.query, pluginFilters.activeTab, locale, groupedUi, pluginConfigCatalog],
  )

  const pluginNav = useCenterDrawerNavigation({
    kind: 'plugins', isSplit, items: plugins,
    readSelectedId: (target) => (pluginsCenterTab(target) === 'plugins' ? target.pluginId : undefined),
    buildTarget: (pluginId) => (pluginId !== undefined ? { kind: 'plugins', pluginId } : { kind: 'plugins' }),
  })
  const centerTab: PluginsCenterTab = pluginNav.target !== null ? pluginsCenterTab(pluginNav.target) : 'plugins'

  const coreOwners = useMemo(() => buildCoreCapabilityOwners(catalogActions, skills, t), [catalogActions, skills, t])
  const coreNav = useCenterDrawerNavigation({
    kind: 'plugins', isSplit, items: coreOwners,
    readSelectedId: (target) => (pluginsCenterTab(target) === 'core' ? target.coreOwner : undefined),
    buildTarget: coreTarget,
  })
  const coreSummary = useMemo(() => summarizeCoreCapabilities(coreOwners), [coreOwners])
  const coreCounts = useMemo(
    () => ({ all: coreSummary.total, actions: coreSummary.withActions, skills: coreSummary.withSkills }),
    [coreSummary],
  )
  const getCoreLabel = useCallback((k: CoreCapabilityFilter) => coreCapabilityFilterLabel(k, t), [t])
  const coreFilters = useCenterFilters({
    isSplit, queryKey: 'plugins-core-query', tabKey: 'plugins-core-filter', defaultTab: 'all',
    tabs: CORE_FILTER_TABS, parseTab: parseCoreCapabilityFilter, counts: coreCounts, getLabel: getCoreLabel,
  })
  const filteredCoreOwners = useMemo(
    () => filterCoreCapabilities(coreOwners, { query: coreFilters.query, filter: coreFilters.activeTab }),
    [coreOwners, coreFilters.query, coreFilters.activeTab],
  )
  const selectedCoreActionId =
    coreNav.target && pluginsCenterTab(coreNav.target) === 'core' ? coreNav.target.coreAction : undefined

  // Generation-only guard (no unmount check): store plugin list still syncs even if user leaves PluginCenter mid-flight.
  useEffect(() => {
    if (refreshTick === 0) return
    const gen = ++refreshGenRef.current
    void pluginsApi
      .list()
      .then((list) => {
        if (refreshGenRef.current === gen) syncPlugins?.(list)
      })
      .catch(() => {})
  }, [refreshTick, syncPlugins])

  const handlePackageChanged = () => setRefreshTick((tick) => tick + 1)
  const withUpdatingId = async <T,>(id: string, task: () => Promise<T>): Promise<T> => {
    updatingRef.current.add(id)
    setUpdatingIds(new Set(updatingRef.current))
    try {
      return await task()
    } finally {
      updatingRef.current.delete(id)
      if (ops.isMounted()) setUpdatingIds(new Set(updatingRef.current))
    }
  }

  const handleTogglePlugin = async (
    plugin: PluginSummary,
    targetEnabled?: boolean,
    options?: { force?: boolean },
  ) => {
    if (togglingId === plugin.id) return
    setTogglingId(plugin.id)
    const nextEnabled = targetEnabled ?? !plugin.enabled
    const name = resolveLocalizedText(plugin.name, locale) || plugin.id
    try {
      if (nextEnabled) await pluginsApi.enable(plugin.id)
      else await pluginsApi.disable(plugin.id, options)
      notify(
        pushNotice,
        'info',
        t(nextEnabled ? 'plugins.notice.enabledTitle' : 'plugins.notice.disabledTitle'),
        t(nextEnabled ? 'plugins.notice.enabledBody' : 'plugins.notice.disabledBody', { name }),
      )
    } catch (err) {
      notify(
        pushNotice,
        'error',
        t(nextEnabled ? 'plugins.notice.enableFailedTitle' : 'plugins.notice.disableFailedTitle'),
        err instanceof ApiClientError && err.status === 409
          ? t('plugins.notice.liveTasksError', { code: err.code })
          : errorText(err),
      )
      throw err
    } finally {
      setTogglingId(null)
    }
  }

  const handleUpdateSingle = async (plugin: PluginSummary) => {
    if (!plugin.managed || batchRunningRef.current || updatingRef.current.has(plugin.id)) return
    const name = resolveLocalizedText(plugin.name, locale) || plugin.id
    await withUpdatingId(plugin.id, async () => {
      try {
        const result = await pluginsApi.update(plugin.id)
        if (!ops.isMounted()) return
        notify(
          pushNotice,
          'info',
          t('plugins.package.updateNoticeTitle'),
          t('plugins.package.updateNoticeBody', { name, detail: formatUpdateResultDetail(result, t) }),
        )
        handlePackageChanged()
      } catch (err) {
        if (!ops.isMounted()) return
        notify(
          pushNotice,
          'error',
          t('plugins.package.updateFailedNoticeTitle'),
          t('plugins.package.updateNoticeBody', {
            name,
            detail: pluginPackageErrorText(err, t('plugins.package.action.update'), t),
          }),
        )
      }
    })
  }

  const handleUpdateAll = async () => {
    if (batchRunningRef.current || updatingRef.current.size > 0) return
    const targets = listManagedPlugins(plugins)
    if (targets.length === 0) return
    batchRunningRef.current = true
    let updated = 0
    let unchanged = 0
    const failures: string[] = []
    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (!ops.isMounted()) break
        const target = targets[i]!
        setBatchUpdate({ current: i + 1, total: targets.length })
        await withUpdatingId(target.id, async () => {
          try {
            if ((await pluginsApi.update(target.id)).changed) updated += 1
            else unchanged += 1
          } catch (err) {
            const label = resolveLocalizedText(target.name, locale) || target.id
            failures.push(`${label}: ${pluginPackageErrorText(err, t('plugins.package.action.update'), t)}`)
          }
        })
      }
      if (!ops.isMounted()) return
      handlePackageChanged()
      const summary = formatBatchUpdateSummary({ updated, unchanged, failed: failures.length }, t)
      notify(
        pushNotice,
        failures.length > 0 ? 'error' : 'info',
        t(failures.length > 0 ? 'plugins.package.updateAllPartialTitle' : 'plugins.package.updateAllDoneTitle'),
        failures.length > 0 ? `${summary} (${failures.join('; ')})` : summary,
      )
    } finally {
      batchRunningRef.current = false
      if (ops.isMounted()) setBatchUpdate(null)
    }
  }

  const isCore = centerTab === 'core'
  const activeFilters = isCore ? coreFilters : pluginFilters

  return (
    <ResourceCenter<PluginSummary | CoreCapabilityOwner, string>
      dataView="plugin-center"
      className={isSplit ? 'is-split' : undefined}
      icon="puzzle"
      title={t('plugins.center.title')}
      toolbarLabel={t('plugins.center.viewsAria')}
      categoriesAriaLabel={t(isCore ? 'plugins.core.filterAria' : 'plugins.center.filterAria')}
      toolbarLeading={
        <CenterTabSwitch
          ariaLabel={t('plugins.center.viewsAria')}
          value={centerTab}
          onChange={(nextTab) => {
            if (nextTab !== centerTab) pluginNav.navigate(nextTab === 'core' ? coreTarget() : { kind: 'plugins' })
          }}
          items={[
            { value: 'plugins', icon: 'puzzle', label: t('plugins.center.tabPlugins') },
            { value: 'core', icon: 'shield', label: t('plugins.center.tabCore') },
          ]}
        />
      }
      actions={
        isCore ? (
          <ToolbarAction
            icon="refresh-cw"
            spin={refreshingCore}
            disabled={refreshingCore}
            title={t('plugins.center.refreshCoreTitle')}
            label={t('common.refresh')}
            onClick={async () => {
              if (refreshingCore) return
              setRefreshingCore(true)
              try {
                await refreshAssets?.()
              } finally {
                if (ops.isMounted()) setRefreshingCore(false)
              }
            }}
          />
        ) : (
          <>
            {managedPlugins.length > 0 && (
              <ToolbarAction
                icon="refresh-cw"
                spin={batchUpdate !== null}
                disabled={batchUpdate !== null || updatingIds.size > 0}
                title={t('plugins.center.updateAllTitle')}
                aria-label={t('plugins.center.updateAllAria')}
                onClick={() => void handleUpdateAll()}
                label={
                  batchUpdate
                    ? t('plugins.center.updatingAllProgress', batchUpdate)
                    : t('plugins.center.updateAll', { count: managedPlugins.length })
                }
              />
            )}
            <ToolbarAction
              variant="primary"
              icon="download"
              title={t('plugins.center.installTitle')}
              aria-label={t('plugins.installPlugin')}
              onClick={() => setInstallOpen(true)}
              label={t('plugins.installPlugin')}
            />
          </>
        )
      }
      searchValue={activeFilters.query}
      onSearchChange={activeFilters.setQuery}
      searchPlaceholder={t(isCore ? 'plugins.core.searchPlaceholder' : 'plugins.center.searchPlaceholder')}
      searchAriaLabel={t(isCore ? 'plugins.core.searchAria' : 'plugins.center.searchAria')}
      clearSearchLabel={t(isCore ? 'plugins.core.clearSearch' : 'plugins.center.clearSearch')}
      activeCategory={activeFilters.activeTab}
      onCategoryChange={(next) =>
        isCore
          ? coreFilters.setActiveTab(next as CoreCapabilityFilter)
          : pluginFilters.setActiveTab(next as PluginStatusFilter)
      }
      categories={activeFilters.pills}
      canResetFilters={activeFilters.canReset}
      resetFiltersLabel={t('plugins.center.resetSearch')}
      onResetFilters={activeFilters.reset}
      emptyTitle={t(isCore ? 'plugins.core.emptyTitle' : 'plugins.center.emptyTitle')}
      emptyHint={t(isCore ? 'plugins.core.emptyHint' : 'plugins.center.emptyHint')}
      items={isCore ? filteredCoreOwners : filteredPlugins}
      getItemKey={(item) => item.id}
      renderItem={(item) =>
        isCore ? (
          <CoreCapabilityCard
            owner={item as CoreCapabilityOwner}
            selected={coreNav.selectedId === item.id}
            onSelect={() => coreNav.select(item.id)}
          />
        ) : (
          <PluginCard
            plugin={item as PluginSummary}
            selected={pluginNav.selectedId === item.id}
            onSelect={() => pluginNav.select(item.id)}
            onToggle={(enabled) => handleTogglePlugin(item as PluginSummary, enabled)}
            toggling={togglingId === item.id}
            onUpdate={
              (item as PluginSummary).managed !== undefined
                ? () => handleUpdateSingle(item as PluginSummary)
                : undefined
            }
            updating={updatingIds.has(item.id)}
            updateDisabled={batchUpdate !== null || updatingIds.size > 0}
          />
        )
      }
      overlays={
        <>
          <PluginDetailDrawer
            plugin={pluginNav.selectedItem}
            open={pluginNav.isDrawerOpen}
            onClose={pluginNav.close}
            onToggleEnabled={handleTogglePlugin}
            toggling={togglingId === pluginNav.selectedItem?.id}
            externalUpdating={
              batchUpdate !== null || (pluginNav.selectedItem ? updatingIds.has(pluginNav.selectedItem.id) : false)
            }
            onPackageChanged={handlePackageChanged}
            onRemoved={pluginNav.close}
            inline={inlineDrawer}
            skills={skills}
            onOpenSkill={(skillId) => pluginNav.navigate({ kind: 'skills', skillId })}
          />
          <CoreCapabilityDetailDrawer
            owner={coreNav.selectedItem}
            open={coreNav.isDrawerOpen}
            selectedActionId={selectedCoreActionId}
            onClose={coreNav.close}
            onSelectAction={(actionId) => {
              if (coreNav.selectedItem) coreNav.navigate(coreTarget(coreNav.selectedItem.id, actionId))
            }}
            onOpenSkill={(skillId) => pluginNav.navigate({ kind: 'skills', skillId })}
            inline={inlineDrawer}
          />
          <PluginInstallModal
            open={installOpen}
            onClose={() => setInstallOpen(false)}
            inline={inlineDrawer}
            onInstalled={(pluginId, enableError) => {
              pluginNav.select(pluginId)
              handlePackageChanged()
              if (enableError) {
                notify(
                  pushNotice,
                  'error',
                  t('plugins.notice.installEnableFailedTitle'),
                  `${enableError.code}: ${enableError.message}`,
                )
              } else {
                notify(
                  pushNotice,
                  'info',
                  t('plugins.package.installNoticeTitle'),
                  t('plugins.package.installNoticeBody', { id: pluginId }),
                )
              }
            }}
          />
        </>
      }
    />
  )
}
