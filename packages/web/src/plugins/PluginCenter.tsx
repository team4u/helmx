import type * as React from 'react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { PluginSummary } from '@helmx/protocol/browser'
import { resolveLocalizedText } from '@helmx/protocol/browser'
import {
  Button,
  CardGrid,
  EmptyState,
  HelmxIcon,
  Screen,
  ScreenToolbar,
  SearchBox,
  SegmentedControl,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
  usePersistedState,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ApiClientError, pluginsApi } from '../lib/api.js'
import {
  useCatalogActions,
  useOptionalGroupedUi,
  usePlugins,
  useSkills,
  useStoreActions,
} from '../lib/store-context.js'
import type { PluginsCenterTab, ResolvedTarget } from '../lib/types.js'
import { useCenterDrawerNavigation } from '../ui/use-center-drawer-navigation.js'
import { CoreCapabilityCard } from './CoreCapabilityCard.js'
import { CoreCapabilityDetailDrawer } from './CoreCapabilityDetailDrawer.js'
import {
  buildCoreCapabilityOwners,
  coreCapabilityFilterLabel,
  filterCoreCapabilities,
  summarizeCoreCapabilities,
  type CoreCapabilityFilter,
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

const PLUGIN_STATUS_TABS: PluginStatusFilter[] = ['all', 'views', 'enabled', 'disabled']
const CORE_FILTER_TABS: CoreCapabilityFilter[] = ['all', 'actions', 'skills']
const PLUGIN_STATUS_TAB_SET: ReadonlySet<PluginStatusFilter> = new Set(PLUGIN_STATUS_TABS)
const CORE_FILTER_TAB_SET: ReadonlySet<CoreCapabilityFilter> = new Set(CORE_FILTER_TABS)

function parsePluginStatusFilter(raw: unknown): PluginStatusFilter | undefined {
  return typeof raw === 'string' && PLUGIN_STATUS_TAB_SET.has(raw as PluginStatusFilter)
    ? (raw as PluginStatusFilter)
    : undefined
}

function parseCoreCapabilityFilter(raw: unknown): CoreCapabilityFilter | undefined {
  return typeof raw === 'string' && CORE_FILTER_TAB_SET.has(raw as CoreCapabilityFilter)
    ? (raw as CoreCapabilityFilter)
    : undefined
}

function parseSearchQuery(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined
}

type PluginsTarget = Extract<ResolvedTarget, { kind: 'plugins' }>

/** Core-tab target: optional owner drawer plus optional action sub-detail. */
function coreTarget(coreOwner?: string, coreAction?: string): PluginsTarget {
  return {
    kind: 'plugins',
    tab: 'core',
    ...(coreOwner !== undefined ? { coreOwner } : {}),
    ...(coreAction !== undefined ? { coreAction } : {}),
  }
}

export interface PluginCenterProps {
  isSplit?: boolean
  /** 显式指定详情抽屉与弹窗是否内联渲染（便于测试与 SSR 统一断言） */
  inlineDrawer?: boolean
}

/**
 * 全屏插件中心（Plugin Center）主视图容器。
 */
export function PluginCenter({
  isSplit = false,
  inlineDrawer = false,
}: PluginCenterProps): React.JSX.Element {
  const plugins = usePlugins() ?? []
  const catalogActions = useCatalogActions()
  const skills = useSkills()
  const groupedUi = useOptionalGroupedUi()
  const { syncPlugins, pushNotice, refreshAssets } = useStoreActions()
  const { locale, t } = useWebLocale()
  const scopeKey = isSplit ? 'split' : 'primary'
  const [query, setQuery] = usePersistedState<string>('plugins-query', '', {
    tier: 'session',
    scopeKey,
    parse: parseSearchQuery,
  })
  const [statusFilter, setStatusFilter] = usePersistedState<PluginStatusFilter>('plugins-status-filter', 'all', {
    tier: 'local',
    scopeKey,
    parse: parsePluginStatusFilter,
  })
  const [coreQuery, setCoreQuery] = usePersistedState<string>('plugins-core-query', '', {
    tier: 'session',
    scopeKey,
    parse: parseSearchQuery,
  })
  const [coreFilter, setCoreFilter] = usePersistedState<CoreCapabilityFilter>('plugins-core-filter', 'all', {
    tier: 'local',
    scopeKey,
    parse: parseCoreCapabilityFilter,
  })
  const [refreshingCore, setRefreshingCore] = useState(false)
  const pluginsPanelId = useId()
  const corePanelId = useId()
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [installOpen, setInstallOpen] = useState(false)
  const [updatingIds, setUpdatingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [batchUpdate, setBatchUpdate] = useState<{ current: number; total: number } | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const refreshGeneration = useRef(0)
  const updatingRef = useRef<Set<string>>(new Set())
  const batchRunningRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const managedPlugins = useMemo(() => listManagedPlugins(plugins), [plugins])

  const statusSummary = useMemo(() => summarizePlugins(plugins, groupedUi), [plugins, groupedUi])
  const pills = useMemo(
    () =>
      PLUGIN_STATUS_TABS.map((statusKey) => ({
        key: statusKey,
        label: pluginStatusTabLabel(statusKey, t),
        count:
          statusKey === 'all'
            ? statusSummary.total
            : statusKey === 'views'
              ? statusSummary.withViews
              : statusKey === 'enabled'
                ? statusSummary.enabled
                : statusSummary.disabled,
      })),
    [statusSummary, t],
  )

  const filteredPlugins = useMemo(
    () => filterPlugins(plugins, { query, status: statusFilter }, locale, groupedUi),
    [plugins, query, statusFilter, locale, groupedUi],
  )

  // One drawer selection per tab; both address the same pane.
  const pluginNav = useCenterDrawerNavigation({
    kind: 'plugins',
    isSplit,
    items: plugins,
    readSelectedId: (target) => (pluginsCenterTab(target) === 'plugins' ? target.pluginId : undefined),
    buildTarget: (pluginId) => (pluginId !== undefined ? { kind: 'plugins', pluginId } : { kind: 'plugins' }),
  })
  const centerTab: PluginsCenterTab = pluginNav.target !== null ? pluginsCenterTab(pluginNav.target) : 'plugins'

  const coreOwners = useMemo(
    () => buildCoreCapabilityOwners(catalogActions, skills, t),
    [catalogActions, skills, t],
  )
  const coreNav = useCenterDrawerNavigation({
    kind: 'plugins',
    isSplit,
    items: coreOwners,
    readSelectedId: (target) => (pluginsCenterTab(target) === 'core' ? target.coreOwner : undefined),
    buildTarget: coreTarget,
  })
  const coreSummary = useMemo(() => summarizeCoreCapabilities(coreOwners), [coreOwners])
  const corePills = useMemo(
    () =>
      CORE_FILTER_TABS.map((filterKey) => ({
        key: filterKey,
        label: coreCapabilityFilterLabel(filterKey, t),
        count:
          filterKey === 'all'
            ? coreSummary.total
            : filterKey === 'actions'
              ? coreSummary.withActions
              : coreSummary.withSkills,
      })),
    [coreSummary, t],
  )
  const filteredCoreOwners = useMemo(
    () => filterCoreCapabilities(coreOwners, { query: coreQuery, filter: coreFilter }),
    [coreOwners, coreQuery, coreFilter],
  )
  const selectedCoreActionId =
    coreNav.target !== null && pluginsCenterTab(coreNav.target) === 'core' ? coreNav.target.coreAction : undefined

  useEffect(() => {
    if (refreshTick === 0) return
    const generation = ++refreshGeneration.current
    void pluginsApi
      .list()
      .then((list) => {
        if (generation !== refreshGeneration.current) return
        syncPlugins?.(list)
      })
      .catch(() => {
        // 静默失败：SSE 快照仍是权威数据源，无需打断用户
      })
  }, [refreshTick, syncPlugins])

  const handlePackageChanged = () => setRefreshTick((tick) => tick + 1)

  const handleTabChange = (nextTab: string) => {
    if (nextTab === centerTab) return
    pluginNav.navigate(nextTab === 'core' ? coreTarget() : { kind: 'plugins' })
  }

  const handleOpenSkill = (skillId: string) => {
    pluginNav.navigate({ kind: 'skills', skillId })
  }

  const handleSelectCoreAction = (actionId: string | undefined) => {
    const owner = coreNav.selectedItem
    if (owner !== null) coreNav.navigate(coreTarget(owner.id, actionId))
  }

  const handleRefreshCore = async () => {
    if (refreshingCore) return
    setRefreshingCore(true)
    try {
      await refreshAssets?.()
    } finally {
      if (mountedRef.current) setRefreshingCore(false)
    }
  }

  const handleInstalled = (pluginId: string, enableError?: { code: string; message: string }) => {
    pluginNav.select(pluginId)
    handlePackageChanged()
    if (enableError !== undefined) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('plugins.notice.installEnableFailedTitle'),
        body: `${enableError.code}: ${enableError.message}`,
      })
    } else {
      pushNotice({
        type: 'notification',
        level: 'info',
        title: t('plugins.package.installNoticeTitle'),
        body: t('plugins.package.installNoticeBody', { id: pluginId }),
      })
    }
  }

  const handleTogglePlugin = async (
    plugin: PluginSummary,
    targetEnabled?: boolean,
    options?: { force?: boolean },
  ) => {
    if (togglingId === plugin.id) return
    setTogglingId(plugin.id)
    const nextEnabled = targetEnabled !== undefined ? targetEnabled : !plugin.enabled
    const displayName = resolveLocalizedText(plugin.name, locale) || plugin.id
    try {
      if (nextEnabled) {
        await pluginsApi.enable(plugin.id)
        pushNotice({
          type: 'notification',
          level: 'info',
          title: t('plugins.notice.enabledTitle'),
          body: t('plugins.notice.enabledBody', { name: displayName }),
        })
      } else {
        await pluginsApi.disable(plugin.id, options)
        pushNotice({
          type: 'notification',
          level: 'info',
          title: t('plugins.notice.disabledTitle'),
          body: t('plugins.notice.disabledBody', { name: displayName }),
        })
      }
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: nextEnabled ? t('plugins.notice.enableFailedTitle') : t('plugins.notice.disableFailedTitle'),
        body:
          err instanceof ApiClientError && err.status === 409
            ? t('plugins.notice.liveTasksError', { code: err.code })
            : (err instanceof Error ? err.message : String(err)),
      })
      throw err
    } finally {
      setTogglingId(null)
    }
  }

  const handleUpdateSingle = async (plugin: PluginSummary): Promise<void> => {
    if (!plugin.managed || batchRunningRef.current || updatingRef.current.has(plugin.id)) return
    updatingRef.current.add(plugin.id)
    setUpdatingIds(new Set(updatingRef.current))
    const displayName = resolveLocalizedText(plugin.name, locale) || plugin.id
    try {
      const result = await pluginsApi.update(plugin.id)
      if (!mountedRef.current) return
      pushNotice({
        type: 'notification',
        level: 'info',
        title: t('plugins.package.updateNoticeTitle'),
        body: t('plugins.package.updateNoticeBody', {
          name: displayName,
          detail: formatUpdateResultDetail(result, t),
        }),
      })
      handlePackageChanged()
    } catch (err) {
      if (!mountedRef.current) return
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('plugins.package.updateFailedNoticeTitle'),
        body: t('plugins.package.updateNoticeBody', {
          name: displayName,
          detail: pluginPackageErrorText(err, t('plugins.package.action.update'), t),
        }),
      })
    } finally {
      updatingRef.current.delete(plugin.id)
      if (mountedRef.current) {
        setUpdatingIds(new Set(updatingRef.current))
      }
    }
  }

  const handleUpdateAll = async (): Promise<void> => {
    if (batchRunningRef.current || updatingRef.current.size > 0) return
    const targets = listManagedPlugins(plugins)
    if (targets.length === 0) return
    batchRunningRef.current = true
    let updated = 0
    let unchanged = 0
    const failures: string[] = []
    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (!mountedRef.current) break
        const target = targets[i]!
        updatingRef.current.add(target.id)
        setUpdatingIds(new Set(updatingRef.current))
        setBatchUpdate({ current: i + 1, total: targets.length })
        try {
          const result = await pluginsApi.update(target.id)
          if (result.changed) updated += 1
          else unchanged += 1
        } catch (err) {
          const displayName = resolveLocalizedText(target.name, locale) || target.id
          failures.push(`${displayName}: ${pluginPackageErrorText(err, t('plugins.package.action.update'), t)}`)
        } finally {
          updatingRef.current.delete(target.id)
          if (mountedRef.current) {
            setUpdatingIds(new Set(updatingRef.current))
          }
        }
      }
      if (!mountedRef.current) return
      handlePackageChanged()
      const summary = formatBatchUpdateSummary({ updated, unchanged, failed: failures.length }, t)
      pushNotice({
        type: 'notification',
        level: failures.length > 0 ? 'error' : 'info',
        title: failures.length > 0 ? t('plugins.package.updateAllPartialTitle') : t('plugins.package.updateAllDoneTitle'),
        body: failures.length > 0 ? `${summary} (${failures.join('; ')})` : summary,
      })
    } finally {
      batchRunningRef.current = false
      if (mountedRef.current) {
        setBatchUpdate(null)
      }
    }
  }

  return (
    <Screen
      topbar
      dataView="plugin-center"
      className={isSplit ? 'is-split' : undefined}
      icon="puzzle"
      title={t('plugins.center.title')}
      bodyId={centerTab === 'plugins' ? pluginsPanelId : corePanelId}
      bodyRole="tabpanel"
      actions={
        centerTab === 'plugins' ? (
          <>
            {managedPlugins.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                icon={<HelmxIcon name="refresh-cw" size={12} className={batchUpdate !== null ? 'spin' : undefined} />}
                disabled={batchUpdate !== null || updatingIds.size > 0}
                title={t('plugins.center.updateAllTitle')}
                aria-label={t('plugins.center.updateAllAria')}
                onClick={() => void handleUpdateAll()}
              >
                <span className="pane-action-label">
                  {batchUpdate !== null
                    ? t('plugins.center.updatingAllProgress', { current: batchUpdate.current, total: batchUpdate.total })
                    : t('plugins.center.updateAll', { count: managedPlugins.length })}
                </span>
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              icon="download"
              title={t('plugins.center.installTitle')}
              aria-label={t('plugins.installPlugin')}
              onClick={() => setInstallOpen(true)}
            >
              <span className="pane-action-label">{t('plugins.installPlugin')}</span>
            </Button>
          </>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            icon={<HelmxIcon name="refresh-cw" size={12} className={refreshingCore ? 'spin' : undefined} />}
            disabled={refreshingCore}
            title={t('plugins.center.refreshCoreTitle')}
            onClick={() => void handleRefreshCore()}
          >
            <span className="pane-action-label">{t('common.refresh')}</span>
          </Button>
        )
      }
      toolbar={
        <ScreenToolbar
          label={t('plugins.center.viewsAria')}
          actions={
            centerTab === 'plugins' ? (
              <SearchBox
                variant="toolbar"
                size="sm"
                value={query}
                onChange={setQuery}
                placeholder={t('plugins.center.searchPlaceholder')}
                ariaLabel={t('plugins.center.searchAria')}
                clearLabel={t('plugins.center.clearSearch')}
              />
            ) : (
              <SearchBox
                variant="toolbar"
                size="sm"
                value={coreQuery}
                onChange={setCoreQuery}
                placeholder={t('plugins.core.searchPlaceholder')}
                ariaLabel={t('plugins.core.searchAria')}
                clearLabel={t('plugins.core.clearSearch')}
              />
            )
          }
        >
          <SegmentedControl
            size="sm"
            aria-label={t('plugins.center.viewsAria')}
            value={centerTab}
            onValueChange={handleTabChange}
            items={[
              {
                value: 'plugins',
                icon: <HelmxIcon name="puzzle" size={13} />,
                label: <span>{t('plugins.center.tabPlugins')}</span>,
              },
              {
                value: 'core',
                icon: <HelmxIcon name="shield" size={13} />,
                label: <span>{t('plugins.center.tabCore')}</span>,
              },
            ]}
          />
          {centerTab === 'plugins' ? (
            <Tabs
              value={statusFilter}
              onValueChange={(nextValue) => setStatusFilter(nextValue as PluginStatusFilter)}
              variant="pills"
              size="sm"
            >
              <TabsList aria-label={t('plugins.center.filterAria')}>
                {pills.map((pill) => (
                  <TabsTrigger key={pill.key} value={pill.key} aria-controls={pluginsPanelId}>
                    <span>{pill.label}</span>
                    <TabCount>{pill.count}</TabCount>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          ) : (
            <Tabs
              value={coreFilter}
              onValueChange={(nextValue) => setCoreFilter(nextValue as CoreCapabilityFilter)}
              variant="pills"
              size="sm"
            >
              <TabsList aria-label={t('plugins.core.filterAria')}>
                {corePills.map((pill) => (
                  <TabsTrigger key={pill.key} value={pill.key} aria-controls={corePanelId}>
                    <span>{pill.label}</span>
                    <TabCount>{pill.count}</TabCount>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          )}
        </ScreenToolbar>
      }
      overlays={
        <>
          <PluginDetailDrawer
            plugin={pluginNav.selectedItem}
            open={pluginNav.isDrawerOpen}
            onClose={pluginNav.close}
            onToggleEnabled={(plugin: PluginSummary, targetEnabled?: boolean, options?: { force?: boolean }) =>
              handleTogglePlugin(plugin, targetEnabled, options)
            }
            toggling={togglingId === pluginNav.selectedItem?.id}
            externalUpdating={batchUpdate !== null || (pluginNav.selectedItem ? updatingIds.has(pluginNav.selectedItem.id) : false)}
            onPackageChanged={handlePackageChanged}
            onRemoved={pluginNav.close}
            inline={inlineDrawer}
            skills={skills}
            onOpenSkill={handleOpenSkill}
          />
          <CoreCapabilityDetailDrawer
            owner={coreNav.selectedItem}
            open={coreNav.isDrawerOpen}
            selectedActionId={selectedCoreActionId}
            onClose={coreNav.close}
            onSelectAction={handleSelectCoreAction}
            onOpenSkill={handleOpenSkill}
            inline={inlineDrawer}
          />
          <PluginInstallModal
            open={installOpen}
            onClose={() => setInstallOpen(false)}
            onInstalled={handleInstalled}
            inline={inlineDrawer}
          />
        </>
      }
    >
      {centerTab === 'plugins' ? (
        filteredPlugins.length > 0 ? (
          <CardGrid minWidth="md" gap="md">
            {filteredPlugins.map((plugin) => (
              <PluginCard
                key={plugin.id}
                plugin={plugin}
                selected={pluginNav.selectedId === plugin.id}
                onSelect={() => pluginNav.select(plugin.id)}
                onToggle={(enabled) => handleTogglePlugin(plugin, enabled)}
                toggling={togglingId === plugin.id}
                onUpdate={plugin.managed !== undefined ? () => handleUpdateSingle(plugin) : undefined}
                updating={updatingIds.has(plugin.id)}
                updateDisabled={batchUpdate !== null || updatingIds.size > 0}
              />
            ))}
          </CardGrid>
        ) : (
          <EmptyState
            prominent
            icon="search"
            title={t('plugins.center.emptyTitle')}
            hint={t('plugins.center.emptyHint')}
            hintSubtle
            action={
              Boolean(query) || statusFilter !== 'all' ? (
                <Button
                  size="sm"
                  icon="rotate-ccw"
                  onClick={() => {
                    setQuery('')
                    setStatusFilter('all')
                  }}
                >
                  {t('plugins.center.resetSearch')}
                </Button>
              ) : undefined
            }
          />
        )
      ) : filteredCoreOwners.length > 0 ? (
        <CardGrid minWidth="md" gap="md">
          {filteredCoreOwners.map((owner) => (
            <CoreCapabilityCard
              key={owner.id}
              owner={owner}
              selected={coreNav.selectedId === owner.id}
              onSelect={() => coreNav.select(owner.id)}
            />
          ))}
        </CardGrid>
      ) : (
        <EmptyState
          prominent
          icon="search"
          title={t('plugins.core.emptyTitle')}
          hint={t('plugins.core.emptyHint')}
          hintSubtle
          action={
            Boolean(coreQuery) || coreFilter !== 'all' ? (
              <Button
                size="sm"
                icon="rotate-ccw"
                onClick={() => {
                  setCoreQuery('')
                  setCoreFilter('all')
                }}
              >
                {t('plugins.center.resetSearch')}
              </Button>
            ) : undefined
          }
        />
      )}
    </Screen>
  )
}
