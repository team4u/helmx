import type * as React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ModelProviderSummary, ProviderConfig } from '@helmx/protocol/browser'
import { Badge, HelmxIcon, Stack, usePersistedState } from '@helmx/ui'
import { useHostModels } from '@helmx/plugin-client'
import { resolveDefaultChainThinkingLevel } from '@helmx/plugin-client/pure'
import { CenterTabSwitch, GuidedStepStrip, ToolbarAction } from '../centers/CenterPrimitives.js'
import { notify, notifyError, useCenterFilters } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { assetsApi, coreRpc } from '../lib/api.js'
import { parseSearchQuery } from '../lib/persisted-view-state.js'
import { useCredentials, useModelDefaults, useModels, useProviders, useStoreActions } from '../lib/store-context.js'
import type { ModelsCenterTab } from '../lib/types.js'
import { useSearchFocusAnchor } from '../lib/use-search-focus-anchor.js'
import { ResourceCenter } from '../ui/ResourceCenter.js'
import { createCategoryTabParser } from '../ui/resource-center-model.js'
import { useCenterDrawerNavigation } from '../ui/use-center-drawer-navigation.js'
import { GlobalDefaultsPanel, type DefaultModelInfo } from './GlobalDefaultsPanel.js'
import { ModelCard } from './ModelCard.js'
import { ModelDetailDrawer, type CustomGatewayCreateInput, type ProviderSavePayload } from './ModelDetailDrawer.js'
import {
  buildDefaultProviders,
  buildMergedProviders,
  buildProviderCategoryCounts,
  buildProviderSetupSteps,
  filterProviders,
  isProviderFilterEligible,
  sortProvidersConfiguredFirst,
  type ProviderFilterTab,
  type ProviderItem,
} from './model-center-model.js'

const STATUS_TABS: ReadonlyArray<ProviderFilterTab> = ['all', 'configured']
const parseProviderFilterTab = createCategoryTabParser(STATUS_TABS)

export interface ModelCenterProps {
  isSplit?: boolean
  inlineDrawer?: boolean
  providers?: ProviderItem[]
  onSaveProvider?: (providerId: string, data: ProviderSavePayload) => Promise<void> | void
  onTestConnection?: (providerId: string, baseUrl?: string) => Promise<{ success: boolean; latencyMs?: number; message?: string }>
}

export function ModelCenter({
  isSplit = false, inlineDrawer = false, providers: customProviders, onSaveProvider, onTestConnection,
}: ModelCenterProps): React.JSX.Element {
  const models = useModels()
  const hostModels = useHostModels()
  const modelDefaults = useModelDefaults()
  const storeProviders = useProviders()
  const credentials = useCredentials()
  const { refreshAssets, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  useSearchFocusAnchor()

  const [catalog, setCatalog] = useState<ModelProviderSummary[]>([])
  const [savedDefaultOverride, setSavedDefaultOverride] = useState<DefaultModelInfo | null>(null)
  const [refreshingCatalog, setRefreshingCatalog] = useState(false)

  useEffect(() => { setSavedDefaultOverride(null) }, [modelDefaults])

  const defaultModelInfo: DefaultModelInfo | null = useMemo(() => {
    if (savedDefaultOverride !== null) return savedDefaultOverride
    const {
      defaultModel,
      defaultThinkingLevel,
      defaultCompactionModel,
      defaultCompactionThinkingLevel,
      modelThinkingLevels,
    } = modelDefaults
    if (
      defaultModel === undefined &&
      defaultThinkingLevel === undefined &&
      defaultCompactionModel === undefined &&
      defaultCompactionThinkingLevel === undefined &&
      modelThinkingLevels === undefined
    ) {
      return null
    }
    return {
      defaultModel: defaultModel ?? '',
      defaultThinkingLevel: defaultThinkingLevel ?? '',
      ...(modelThinkingLevels !== undefined ? { modelThinkingLevels } : {}),
      ...(defaultCompactionModel !== undefined ? { defaultCompactionModel } : {}),
      ...(defaultCompactionThinkingLevel !== undefined ? { defaultCompactionThinkingLevel } : {}),
    }
  }, [modelDefaults, savedDefaultOverride])

  const chainLevel = (
    ref: string | undefined,
    level: string | undefined,
    chain: 'conversation' | 'compaction' = 'conversation',
  ) => {
    const resolved = resolveDefaultChainThinkingLevel(hostModels, ref, level, chain)
    return resolved !== '' && resolved !== 'off' ? resolved : ''
  }
  const defaultThinkingLevel = defaultModelInfo
    ? chainLevel(defaultModelInfo.defaultModel, defaultModelInfo.defaultThinkingLevel)
    : ''
  const compactionThinkingLevel = defaultModelInfo
    ? chainLevel(defaultModelInfo.defaultCompactionModel, defaultModelInfo.defaultCompactionThinkingLevel, 'compaction')
    : ''

  useEffect(() => {
    let cancelled = false
    void coreRpc
      .call('models.providers')
      .then((cat) => {
        if (!cancelled && Array.isArray(cat)) setCatalog(cat)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [models, credentials])

  const providers = useMemo(
    () =>
      customProviders
        ? sortProvidersConfiguredFirst(customProviders)
        : buildMergedProviders(buildDefaultProviders(t), credentials, storeProviders, models, catalog, t),
    [customProviders, credentials, storeProviders, models, catalog, t],
  )
  const statusCounts = useMemo(() => buildProviderCategoryCounts(providers), [providers])
  const getStatusLabel = useCallback(
    (key: ProviderFilterTab) => t(key === 'all' ? 'common.all' : 'models.configured'),
    [t],
  )
  const filters = useCenterFilters({
    isSplit,
    queryKey: 'models-query',
    tabKey: 'models-status-tab',
    defaultTab: 'all',
    tabs: STATUS_TABS,
    parseTab: parseProviderFilterTab,
    counts: statusCounts,
    getLabel: getStatusLabel,
  })
  const [defaultsQuery, setDefaultsQuery] = usePersistedState<string>('models-defaults-query', '', {
    tier: 'session',
    scopeKey: isSplit ? 'split' : 'primary',
    parse: parseSearchQuery,
  })
  const filteredProviders = useMemo(
    () => filterProviders(providers, { query: filters.query, statusTab: filters.activeTab }),
    [providers, filters.query, filters.activeTab],
  )

  const nav = useCenterDrawerNavigation({
    kind: 'models',
    isSplit,
    items: providers,
    createId: 'new',
    readSelectedId: (target) => target.providerId,
    buildTarget: (providerId) => (providerId !== undefined ? { kind: 'models', providerId } : { kind: 'models' }),
  })
  const centerTab: ModelsCenterTab = nav.target?.tab ?? 'providers'
  const isProvidersTab = centerTab === 'providers'
  const hasConfiguredProvider = useMemo(() => providers.some((p) => p.configured), [providers])
  const hasAvailableModel = useMemo(() => models.some((m) => m.available && m.disabled !== true), [models])
  const centerGuideSteps = useMemo(
    () =>
      buildProviderSetupSteps(
        {
          hasSelectedProvider: nav.isDrawerOpen || hasConfiguredProvider,
          providerConfigured: hasConfiguredProvider,
          hasModelsSynced: hasAvailableModel,
          hasDefaultModel: Boolean(defaultModelInfo?.defaultModel),
        },
        t,
      ),
    [nav.isDrawerOpen, hasConfiguredProvider, hasAvailableModel, defaultModelInfo?.defaultModel, t],
  )

  const runMutation = async (
    failKey: 'models.notice.saveFailed' | 'models.notice.catalogRefreshFailed',
    task: () => Promise<void>,
  ) => {
    try {
      await task()
    } catch (err) {
      notifyError(pushNotice, t(failKey), err)
      throw err
    }
  }

  const handleRefreshAll = async () => {
    setRefreshingCatalog(true)
    try {
      await assetsApi.refreshModels()
      const cat = await coreRpc.call('models.providers').catch(() => [])
      if (Array.isArray(cat)) setCatalog(cat)
      await refreshAssets?.()
      notify(pushNotice, 'info', t('models.notice.catalogRefreshed'), t('models.notice.catalogRefreshedBody'))
    } catch (err) {
      notifyError(pushNotice, t('models.notice.catalogRefreshFailed'), err)
    } finally {
      setRefreshingCatalog(false)
    }
  }

  const handleSave = async (providerId: string, data: ProviderSavePayload) => {
    if (onSaveProvider) {
      await onSaveProvider(providerId, data)
      return
    }
    const provider = providers.find((p) => p.id === providerId)
    await runMutation('models.notice.saveFailed', async () => {
      if (data.apiKey) await assetsApi.setCredential(providerId, data.apiKey)
      if (provider?.custom === true && data.baseUrl) {
        const gateways = storeProviders ?? []
        const gateway = gateways.find((g) => g.id === providerId)
        if (!gateway) {
          throw new Error(`Custom gateway ${providerId} not found in providers.json; cannot update the endpoint`)
        }
        const next: ProviderConfig = {
          ...gateway,
          baseUrl: data.baseUrl,
          ...(data.protocol !== undefined ? { protocol: data.protocol } : {}),
          ...(data.label !== undefined ? { label: data.label || undefined } : {}),
          ...(data.customModelIds !== undefined ? { models: data.customModelIds } : {}),
        }
        await coreRpc.call('providers.set', { providers: gateways.map((g) => (g.id === providerId ? next : g)) })
      }
      if (data.models && isProviderFilterEligible(provider, models)) {
        await assetsApi.setModelFilter({
          provider: providerId,
          disabledModels: data.models.filter((m) => !m.enabled).map((m) => m.id),
        })
      }
      notify(
        pushNotice,
        'info',
        t('models.notice.providerUpdated'),
        t('models.notice.providerUpdatedBody', { providerId }),
      )
      await refreshAssets?.()
    })
  }

  const handleCreateCustomGateway = (input: CustomGatewayCreateInput) =>
    runMutation('models.notice.saveFailed', async () => {
      const next: ProviderConfig = {
        id: input.id,
        protocol: input.protocol,
        baseUrl: input.baseUrl,
        models: input.models,
        ...(input.label ? { label: input.label } : {}),
        enabled: true,
      }
      await coreRpc.call('providers.set', { providers: [...(storeProviders ?? []), next] })
      if (input.apiKey) await assetsApi.setCredential(input.id, input.apiKey)
      await refreshAssets?.()
      notify(
        pushNotice,
        'info',
        t('models.notice.customCreated'),
        t('models.notice.customCreatedBody', { name: input.label || input.id, id: input.id }),
      )
      nav.select(input.id)
    })

  const handleDeleteCustomGateway = (providerId: string) =>
    runMutation('models.notice.saveFailed', async () => {
      const target = providers.find((p) => p.id === providerId)
      await coreRpc.call('providers.set', { providers: (storeProviders ?? []).filter((g) => g.id !== providerId) })
      await refreshAssets?.()
      notify(
        pushNotice,
        'info',
        t('models.notice.customDeleted'),
        t('models.notice.customDeletedBody', { name: target?.name || providerId }),
      )
      nav.close()
    })

  return (
    <ResourceCenter
      dataView="model-center"
      className={isSplit ? 'is-split' : undefined}
      icon="cpu"
      title={t('models.title')}
      toolbarLabel={t('models.viewsAria')}
      categoriesAriaLabel={t('models.filterAria')}
      toolbarLeading={
        <CenterTabSwitch
          ariaLabel={t('models.viewsAria')}
          value={centerTab}
          onChange={(tab) => {
            if (tab !== centerTab) nav.navigate(tab === 'defaults' ? { kind: 'models', tab: 'defaults' } : { kind: 'models' })
          }}
          items={[
            { value: 'providers', icon: 'layers', label: t('models.tab.providers') },
            { value: 'defaults', icon: 'sliders', label: t('models.tab.defaults') },
          ]}
        />
      }
      actions={
        <>
          <ToolbarAction
            icon="refresh-cw"
            spin={refreshingCatalog}
            onClick={handleRefreshAll}
            disabled={refreshingCatalog}
            title={t('models.refreshCatalogTitle')}
            label={t('models.refreshCatalog')}
          />
          <ToolbarAction
            variant="primary"
            icon="plus"
            onClick={nav.openCreate}
            title={t('models.addCustomGatewayTitle')}
            label={t('models.addCustomGateway')}
          />
        </>
      }
      searchValue={isProvidersTab ? filters.query : defaultsQuery}
      onSearchChange={isProvidersTab ? filters.setQuery : setDefaultsQuery}
      activeCategory={isProvidersTab ? filters.activeTab : undefined}
      onCategoryChange={isProvidersTab ? filters.setActiveTab : undefined}
      categories={isProvidersTab ? filters.pills : undefined}
      canResetFilters={isProvidersTab ? filters.canReset : defaultsQuery !== ''}
      onResetFilters={isProvidersTab ? filters.reset : () => setDefaultsQuery('')}
      searchPlaceholder={t(isProvidersTab ? 'models.searchPlaceholder' : 'models.defaults.searchPlaceholder')}
      searchAriaLabel={t(isProvidersTab ? 'models.searchAria' : 'models.defaults.searchAria')}
      clearSearchLabel={t('models.searchClear')}
      resetFiltersLabel={t('models.resetFilters')}
      emptyTitle={t('models.emptyTitle')}
      emptyHint={t('models.emptyHint')}
      banner={
        <Stack direction="vertical" gap="xs" className="shrink-0">
          <div className="model-defaults-status flex-row-md flex-wrap shrink-0 text-sm">
            <HelmxIcon name="sliders" size={13} />
            <Badge tone={defaultModelInfo?.defaultModel ? 'ok' : 'neutral'}>
              {t(defaultModelInfo?.defaultModel ? 'models.configured' : 'models.defaults.notSet')}
            </Badge>
            {defaultModelInfo?.defaultModel ? (
              <span>
                {t('models.defaults.currentPrefix')} <strong className="mono">{defaultModelInfo.defaultModel}</strong>
                {defaultThinkingLevel !== '' && t('models.defaults.thinkingLevelSuffix', { level: defaultThinkingLevel })}
              </span>
            ) : (
              <span>{t('models.defaults.unsetHint')}</span>
            )}
            {defaultModelInfo?.defaultCompactionModel && (
              <span>
                {t('models.defaults.compactionCurrentPrefix')}{' '}
                <strong className="mono">{defaultModelInfo.defaultCompactionModel}</strong>
                {compactionThinkingLevel !== '' &&
                  t('models.defaults.thinkingLevelSuffix', { level: compactionThinkingLevel })}
              </span>
            )}
            <span className="text-subtle">{t('models.defaults.inheritanceChain')}</span>
          </div>
          {isProvidersTab && !defaultModelInfo?.defaultModel && (
            <GuidedStepStrip steps={centerGuideSteps} ariaLabel={t('models.guide.ariaLabel')} />
          )}
        </Stack>
      }
      overlays={
        <ModelDetailDrawer
          provider={nav.isCreating ? null : nav.selectedItem}
          isNewCustom={nav.isCreating}
          existingProviderIds={providers.map((p) => p.id)}
          open={nav.isDrawerOpen}
          onClose={nav.close}
          inline={inlineDrawer}
          onSave={handleSave}
          onCreateCustomGateway={handleCreateCustomGateway}
          onDeleteCustomGateway={handleDeleteCustomGateway}
          onTestConnection={onTestConnection}
        />
      }
      customBody={
        !isProvidersTab ? (
          <GlobalDefaultsPanel
            defaultModelInfo={defaultModelInfo}
            onSaved={setSavedDefaultOverride}
            searchQuery={defaultsQuery}
            onResetSearch={() => setDefaultsQuery('')}
          />
        ) : undefined
      }
      items={filteredProviders}
      getItemKey={(provider) => provider.id}
      renderItem={(provider) => (
        <ModelCard
          provider={provider}
          selected={nav.selectedId === provider.id}
          onSelect={() => nav.select(provider.id)}
        />
      )}
    />
  )
}
