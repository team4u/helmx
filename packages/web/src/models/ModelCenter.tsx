import type * as React from 'react'
import { useEffect, useMemo, useState } from 'react'
import type { ModelProviderSummary, ProviderConfig } from '@helmx/protocol/browser'
import { Badge, Button, HelmxIcon, SegmentedControl, usePersistedState } from '@helmx/ui'
import { useHostModels } from '@helmx/plugin-client'
import { resolveDefaultChainThinkingLevel } from '@helmx/plugin-client/pure'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { assetsApi, coreRpc } from '../lib/api.js'
import {
  useCredentials,
  useModelDefaults,
  useModels,
  useProviders,
  useStoreActions,
} from '../lib/store-context.js'
import type { ModelsCenterTab } from '../lib/types.js'
import { useSearchFocusAnchor } from '../lib/use-search-focus-anchor.js'
import { parseSearchQuery } from '../lib/persisted-view-state.js'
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
  buildProviderFilterTabs,
  filterProviders,
  isProviderFilterEligible,
  sortProvidersConfiguredFirst,
  type ProviderFilterTab,
  type ProviderItem,
} from './model-center-model.js'

const parseProviderFilterTab = createCategoryTabParser<ProviderFilterTab>(['all', 'configured'])

export interface ModelCenterProps {
  isSplit?: boolean
  inlineDrawer?: boolean
  providers?: ProviderItem[]
  onSaveProvider?: (
    providerId: string,
    data: ProviderSavePayload,
  ) => Promise<void> | void
  onTestConnection?: (
    providerId: string,
    baseUrl?: string,
  ) => Promise<{ success: boolean; latencyMs?: number; message?: string }>
}

/**
 * Full-screen Models & Credentials Center primary view container.
 */
export function ModelCenter({
  isSplit = false,
  inlineDrawer = false,
  providers: customProviders,
  onSaveProvider,
  onTestConnection,
}: ModelCenterProps): React.JSX.Element {
  const models = useModels()
  const hostModels = useHostModels()
  const modelDefaults = useModelDefaults()
  const storeProviders = useProviders()
  const credentials = useCredentials()
  const { refreshAssets, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  useSearchFocusAnchor()
  const scopeKey = isSplit ? 'split' : 'primary'
  const [query, setQuery] = usePersistedState<string>('models-query', '', {
    tier: 'session',
    scopeKey,
    parse: parseSearchQuery,
  })
  const [statusTab, setStatusTab] = usePersistedState<ProviderFilterTab>('models-status-tab', 'all', {
    tier: 'local',
    scopeKey,
    parse: parseProviderFilterTab,
  })
  const [catalog, setCatalog] = useState<ModelProviderSummary[]>([])
  const [savedDefaultOverride, setSavedDefaultOverride] = useState<DefaultModelInfo | null>(null)
  const [refreshingCatalog, setRefreshingCatalog] = useState(false)

  useEffect(() => {
    setSavedDefaultOverride(null)
  }, [modelDefaults])

  const defaultModelInfo: DefaultModelInfo | null = useMemo(() => {
    if (savedDefaultOverride !== null) return savedDefaultOverride
    if (
      modelDefaults.defaultModel === undefined &&
      modelDefaults.defaultThinkingLevel === undefined &&
      modelDefaults.defaultCompactionModel === undefined &&
      modelDefaults.defaultCompactionThinkingLevel === undefined &&
      modelDefaults.modelThinkingLevels === undefined
    ) {
      return null
    }
    return {
      defaultModel: modelDefaults.defaultModel ?? '',
      defaultThinkingLevel: modelDefaults.defaultThinkingLevel ?? '',
      ...(modelDefaults.modelThinkingLevels !== undefined ? { modelThinkingLevels: modelDefaults.modelThinkingLevels } : {}),
      ...(modelDefaults.defaultCompactionModel !== undefined ? { defaultCompactionModel: modelDefaults.defaultCompactionModel } : {}),
      ...(modelDefaults.defaultCompactionThinkingLevel !== undefined
        ? { defaultCompactionThinkingLevel: modelDefaults.defaultCompactionThinkingLevel }
        : {}),
    }
  }, [modelDefaults, savedDefaultOverride])

  // "Current:" facts mirror the kernel's chains, converged to the target model's supported levels.
  const defaultChainLevel = (
    modelRef: string | undefined,
    configuredLevel: string | undefined,
    chain: 'conversation' | 'compaction' = 'conversation',
  ): string => {
    const level = resolveDefaultChainThinkingLevel(hostModels, modelRef, configuredLevel, chain)
    return level !== '' && level !== 'off' ? level : ''
  }
  const defaultThinkingLevel = defaultModelInfo
    ? defaultChainLevel(defaultModelInfo.defaultModel, defaultModelInfo.defaultThinkingLevel)
    : ''
  const compactionThinkingLevel = defaultModelInfo
    ? defaultChainLevel(defaultModelInfo.defaultCompactionModel, defaultModelInfo.defaultCompactionThinkingLevel, 'compaction')
    : ''

  useEffect(() => {
    let cancelled = false
    void coreRpc
      .call('models.providers')
      .then((cat) => {
        if (!cancelled && Array.isArray(cat)) setCatalog(cat)
      })
      .catch(() => {
        // ignore transient catalog fetch errors
      })
    return () => {
      cancelled = true
    }
  }, [models, credentials])

  const providers = useMemo(() => {
    if (customProviders) return sortProvidersConfiguredFirst(customProviders)
    return buildMergedProviders(buildDefaultProviders(t), credentials, storeProviders, models, catalog, t)
  }, [customProviders, credentials, storeProviders, models, catalog, t])

  const statusCounts = useMemo(() => buildProviderCategoryCounts(providers), [providers])
  const pills = useMemo(
    () =>
      buildProviderFilterTabs(t).map((tab) => ({
        key: tab.key,
        label: tab.label,
        count: statusCounts[tab.key] ?? 0,
      })),
    [statusCounts, t],
  )
  const filteredProviders = useMemo(
    () => filterProviders(providers, { query, statusTab }),
    [providers, query, statusTab],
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

  const handleTabChange = (tab: string) => {
    if (tab === centerTab) return
    nav.navigate(tab === 'defaults' ? { kind: 'models', tab: 'defaults' } : { kind: 'models' })
  }

  const pushErrorNotice = (title: string, err: unknown) => {
    pushNotice?.({
      type: 'notification',
      level: 'error',
      title,
      body: err instanceof Error ? err.message : String(err),
    })
  }

  const handleRefreshAll = async () => {
    setRefreshingCatalog(true)
    try {
      await assetsApi.refreshModels()
      const cat = await coreRpc.call('models.providers').catch(() => [])
      if (Array.isArray(cat)) setCatalog(cat)
      if (refreshAssets) await refreshAssets()
      pushNotice?.({
        type: 'notification',
        level: 'info',
        title: t('models.notice.catalogRefreshed'),
        body: t('models.notice.catalogRefreshedBody'),
      })
    } catch (err) {
      pushErrorNotice(t('models.notice.catalogRefreshFailed'), err)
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
    const filterEligible = isProviderFilterEligible(provider, models)
    try {
      if (data.apiKey) await assetsApi.setCredential(providerId, data.apiKey)
      if (provider?.custom === true && data.baseUrl !== undefined && data.baseUrl !== '') {
        const gateways = storeProviders ?? []
        const gateway = gateways.find((g) => g.id === providerId)
        if (gateway === undefined) {
          throw new Error(`Custom gateway ${providerId} not found in providers.json; cannot update the endpoint`)
        }
        const nextGateway: ProviderConfig = {
          ...gateway,
          baseUrl: data.baseUrl,
          ...(data.protocol !== undefined ? { protocol: data.protocol } : {}),
          ...(data.label !== undefined ? { label: data.label || undefined } : {}),
          ...(data.customModelIds !== undefined ? { models: data.customModelIds } : {}),
        }
        await coreRpc.call('providers.set', { providers: gateways.map((g) => (g.id === providerId ? nextGateway : g)) })
      }
      if (data.models && filterEligible) {
        const disabledModels = data.models.filter((m) => !m.enabled).map((m) => m.id)
        await assetsApi.setModelFilter({ provider: providerId, disabledModels })
      }
      pushNotice?.({
        type: 'notification',
        level: 'info',
        title: t('models.notice.providerUpdated'),
        body: t('models.notice.providerUpdatedBody', { providerId }),
      })
      if (refreshAssets) await refreshAssets()
    } catch (err) {
      pushErrorNotice(t('models.notice.saveFailed'), err)
      throw err
    }
  }

  const handleCreateCustomGateway = async (input: CustomGatewayCreateInput) => {
    const gateways = storeProviders ?? []
    const nextConfig: ProviderConfig = {
      id: input.id,
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      models: input.models,
      ...(input.label ? { label: input.label } : {}),
      enabled: true,
    }
    try {
      await coreRpc.call('providers.set', { providers: [...gateways, nextConfig] })
      if (input.apiKey) await assetsApi.setCredential(input.id, input.apiKey)
      if (refreshAssets) await refreshAssets()
      pushNotice?.({
        type: 'notification',
        level: 'info',
        title: t('models.notice.customCreated'),
        body: t('models.notice.customCreatedBody', { name: input.label || input.id, id: input.id }),
      })
      nav.select(input.id)
    } catch (err) {
      pushErrorNotice(t('models.notice.saveFailed'), err)
      throw err
    }
  }

  const handleDeleteCustomGateway = async (providerId: string) => {
    const gateways = storeProviders ?? []
    const target = providers.find((p) => p.id === providerId)
    try {
      await coreRpc.call('providers.set', { providers: gateways.filter((g) => g.id !== providerId) })
      if (refreshAssets) await refreshAssets()
      pushNotice?.({
        type: 'notification',
        level: 'info',
        title: t('models.notice.customDeleted'),
        body: t('models.notice.customDeletedBody', { name: target?.name || providerId }),
      })
      nav.close()
    } catch (err) {
      pushErrorNotice(t('models.notice.saveFailed'), err)
      throw err
    }
  }

  return (
    <ResourceCenter
      dataView="model-center"
      className={isSplit ? 'is-split' : undefined}
      icon="cpu"
      title={t('models.title')}
      toolbarLabel={t('models.viewsAria')}
      categoriesAriaLabel={t('models.filterAria')}
      toolbarLeading={
        <SegmentedControl
          size="sm"
          aria-label={t('models.viewsAria')}
          value={centerTab}
          onValueChange={handleTabChange}
          items={[
            {
              value: 'providers',
              icon: <HelmxIcon name="layers" size={13} />,
              label: <span>{t('models.tab.providers')}</span>,
            },
            {
              value: 'defaults',
              icon: <HelmxIcon name="sliders" size={13} />,
              label: <span>{t('models.tab.defaults')}</span>,
            },
          ]}
        />
      }
      actions={
        <>
          <Button
            variant="secondary"
            size="sm"
            icon={<HelmxIcon name="refresh-cw" size={12} className={refreshingCatalog ? 'spin' : undefined} />}
            onClick={handleRefreshAll}
            disabled={refreshingCatalog}
            title={t('models.refreshCatalogTitle')}
          >
            <span className="pane-action-label">{t('models.refreshCatalog')}</span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="plus"
            onClick={nav.openCreate}
            title={t('models.addCustomGatewayTitle')}
          >
            <span className="pane-action-label">{t('models.addCustomGateway')}</span>
          </Button>
        </>
      }
      searchValue={isProvidersTab ? query : undefined}
      onSearchChange={isProvidersTab ? setQuery : undefined}
      searchPlaceholder={t('models.searchPlaceholder')}
      searchAriaLabel={t('models.searchAria')}
      clearSearchLabel={t('models.searchClear')}
      activeCategory={isProvidersTab ? statusTab : undefined}
      onCategoryChange={isProvidersTab ? setStatusTab : undefined}
      categories={isProvidersTab ? pills : undefined}
      banner={
        <div className="model-defaults-status flex-row-md flex-wrap shrink-0 text-sm">
          <HelmxIcon name="sliders" size={13} />
          <Badge tone={defaultModelInfo?.defaultModel ? 'ok' : 'neutral'}>
            {defaultModelInfo?.defaultModel ? t('models.configured') : t('models.defaults.notSet')}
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
          <GlobalDefaultsPanel defaultModelInfo={defaultModelInfo} onSaved={setSavedDefaultOverride} />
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
      emptyTitle={t('models.emptyTitle')}
      emptyHint={t('models.emptyHint')}
      canResetFilters={Boolean(query) || statusTab !== 'all'}
      resetFiltersLabel={t('models.resetFilters')}
      onResetFilters={() => {
        setQuery('')
        setStatusTab('all')
      }}
    />
  )
}
