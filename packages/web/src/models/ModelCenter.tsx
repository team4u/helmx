import type * as React from 'react'
import { useEffect, useMemo, useState } from 'react'
import { omitUndefined, type ModelProviderSummary, type ProviderConfig } from '@helmx/protocol/browser'
import { Badge, HelmxIcon, Stack, useModelDisplay } from '@helmx/ui'
import { modelCatalogRefreshNotice, resolveModelPickerCopy, useHostModels } from '@helmx/plugin-client'
import { resolveDefaultChainThinkingLevel } from '@helmx/plugin-client/pure'
import { CenterTabSwitch, GuidedStepStrip, ToolbarAction } from '../centers/CenterPrimitives.js'
import { notify, notifyError, useAsyncOps, usePendingActions, useCenterFilters, useCenterSearch } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { assetsApi, coreRpc } from '../lib/api.js'
import { useCredentials, useModelDefaults, useModels, useProviders, useStoreActions } from '../lib/store-context.js'
import type { ModelsCenterTab } from '../lib/types.js'
import { useSearchFocusAnchor } from '../lib/use-search-focus-anchor.js'
import { ResourceCenter } from '../ui/ResourceCenter.js'
import { useCenterDialogNavigation } from '../ui/use-center-dialog-navigation.js'
import { GlobalDefaultsPanel, type DefaultModelInfo } from './GlobalDefaultsPanel.js'
import { ModelCard } from './ModelCard.js'
import { ModelDetailDialog, type CustomGatewayCreateInput, type ProviderSavePayload } from './ModelDetailDialog.js'
import {
  buildDefaultProviders, buildMergedProviders, buildProviderCategoryCounts, buildProviderSetupSteps,
  filterProviders, isProviderFilterEligible, sortProvidersConfiguredFirst, type ProviderItem,
} from './model-center-model.js'


export interface ModelCenterProps {
  isSplit?: boolean; inlineDialog?: boolean; providers?: ProviderItem[]
  onSaveProvider?: (providerId: string, data: ProviderSavePayload) => Promise<void> | void
  onTestConnection?: (providerId: string, baseUrl?: string) => Promise<{ success: boolean; latencyMs?: number; message?: string }>
}

export function ModelCenter({ isSplit = false, inlineDialog = false, providers: customProviders, onSaveProvider, onTestConnection }: ModelCenterProps): React.JSX.Element {
  const displayModel = useModelDisplay()
  const models = useModels()
  const hostModels = useHostModels()
  const modelDefaults = useModelDefaults()
  const storeProviders = useProviders()
  const credentials = useCredentials()
  const { refreshAssets, pushNotice } = useStoreActions()
  const { t, locale } = useWebLocale()
  useSearchFocusAnchor()

  const [catalog, setCatalog] = useState<ModelProviderSummary[]>([])
  const [savedDefaultOverride, setSavedDefaultOverride] = useState<DefaultModelInfo | null>(null)
  const [createdGateway, setCreatedGateway] = useState<{ id: string; message: string } | null>(null)
  const catalogOps = useAsyncOps<'catalog'>()
  const refresh = usePendingActions<'refresh'>()
  const refreshingCatalog = refresh.pending.size > 0
  useEffect(() => { setSavedDefaultOverride(null) }, [modelDefaults])

  const defaultModelInfo: DefaultModelInfo | null = useMemo(() => {
    if (savedDefaultOverride !== null) return savedDefaultOverride
    const { defaultModel, defaultThinkingLevel, defaultCompactionModel, defaultCompactionThinkingLevel, modelThinkingLevels } = modelDefaults
    if ([defaultModel, defaultThinkingLevel, defaultCompactionModel, defaultCompactionThinkingLevel, modelThinkingLevels].every((v) => v === undefined)) return null
    return {
      defaultModel: defaultModel ?? '', defaultThinkingLevel: defaultThinkingLevel ?? '',
      ...omitUndefined({ modelThinkingLevels, defaultCompactionModel, defaultCompactionThinkingLevel }),
    }
  }, [modelDefaults, savedDefaultOverride])

  const chainLevel = (ref: string | undefined, level: string | undefined, chain: 'conversation' | 'compaction' = 'conversation') => {
    const resolved = resolveDefaultChainThinkingLevel(hostModels, ref, level, chain)
    return resolved !== '' && resolved !== 'off' ? resolved : ''
  }
  const defaultThinkingLevel = defaultModelInfo ? chainLevel(defaultModelInfo.defaultModel, defaultModelInfo.defaultThinkingLevel) : ''
  const compactionThinkingLevel = defaultModelInfo ? chainLevel(defaultModelInfo.defaultCompactionModel, defaultModelInfo.defaultCompactionThinkingLevel, 'compaction') : ''

  useEffect(() => {
    const current = catalogOps.begin('catalog')
    void coreRpc.call('models.providers').then((cat) => { if (current() && Array.isArray(cat)) setCatalog(cat) }).catch(() => {})
  }, [models, credentials, catalogOps])

  const providers = useMemo(
    () => customProviders ? sortProvidersConfiguredFirst(customProviders) : buildMergedProviders(buildDefaultProviders(t), credentials, storeProviders, models, catalog, t),
    [customProviders, credentials, storeProviders, models, catalog, t],
  )
  const statusCounts = useMemo(() => buildProviderCategoryCounts(providers), [providers])
  const filters = useCenterFilters(isSplit, 'models', 'status-tab', statusCounts,
    (key) => t(key === 'all' ? 'common.all' : 'status.configured'))
  const defaultsSearch = useCenterSearch('models-defaults', isSplit)
  const filteredProviders = useMemo(() => filterProviders(providers, { query: filters.query, statusTab: filters.categoryTab }), [providers, filters.query, filters.categoryTab])

  const nav = useCenterDialogNavigation({
    kind: 'models', isSplit, items: providers, createId: 'new',
    readSelectedId: (target) => target.providerId,
    buildTarget: (providerId) => (providerId !== undefined ? { kind: 'models', providerId } : { kind: 'models' }),
  })
  const centerTab: ModelsCenterTab = nav.target?.tab ?? 'providers'
  const isProvidersTab = centerTab === 'providers'
  const hasConfiguredProvider = statusCounts.configured > 0
  const centerGuideSteps = useMemo(() => buildProviderSetupSteps({
    hasSelectedProvider: nav.isDialogOpen || hasConfiguredProvider, providerConfigured: hasConfiguredProvider,
    hasModelsSynced: models.some((m) => m.available && m.disabled !== true), hasDefaultModel: Boolean(defaultModelInfo?.defaultModel),
  }, t), [nav.isDialogOpen, hasConfiguredProvider, models, defaultModelInfo?.defaultModel, t])

  const handleRefreshAll = () => refresh.run('catalog', 'refresh', async (current) => {
    try {
      const result = await assetsApi.refreshModels()
      if (current()) {
        catalogOps.invalidate()
        setCatalog(result.providerCatalog)
      }
      await refreshAssets?.()
      const notice = modelCatalogRefreshNotice(result, resolveModelPickerCopy(locale))
      notify(pushNotice, notice.level, notice.title, notice.body)
    } catch (err) { notifyError(pushNotice, resolveModelPickerCopy(locale).catalogRefreshFailed, err) }
  })

  const handleSave = async (providerId: string, data: ProviderSavePayload) => {
    if (onSaveProvider) { await onSaveProvider(providerId, data); return }
    const provider = providers.find((p) => p.id === providerId)
    if (data.apiKey) await assetsApi.setCredential(providerId, data.apiKey)
    if (provider?.custom === true && data.baseUrl) {
      const gateways = storeProviders ?? []
      const gateway = gateways.find((g) => g.id === providerId)
      if (!gateway) throw new Error(`Custom gateway ${providerId} not found in providers.json; cannot update the endpoint`)
      const next: ProviderConfig = {
        ...gateway, baseUrl: data.baseUrl,
        ...(data.protocol !== undefined ? { protocol: data.protocol } : {}),
        ...(data.label !== undefined ? { label: data.label || undefined } : {}),
        ...(data.customModelIds !== undefined ? { models: data.customModelIds } : {}),
      }
      await coreRpc.call('providers.set', { providers: gateways.map((g) => (g.id === providerId ? next : g)) })
    }
    if (data.models && isProviderFilterEligible(provider, models)) {
      await assetsApi.setModelFilter({ provider: providerId, disabledModels: data.models.filter((m) => !m.enabled).map((m) => m.id) })
    }
    await refreshAssets?.()
  }

  const handleCreateCustomGateway = async (input: CustomGatewayCreateInput, isCurrent: () => boolean) => {
    const next: ProviderConfig = { id: input.id, protocol: input.protocol, baseUrl: input.baseUrl, models: input.models, ...(input.label ? { label: input.label } : {}), enabled: true }
    await coreRpc.call('providers.set', { providers: [...(storeProviders ?? []), next] })
    if (input.apiKey) await assetsApi.setCredential(input.id, input.apiKey)
    await refreshAssets?.()
    const message = t('models.notice.customCreated', { name: input.label || input.id })
    if (isCurrent()) {
      setCreatedGateway({ id: input.id, message })
      nav.select(input.id)
    } else {
      notify(pushNotice, 'success', message)
    }
  }

  const handleDeleteCustomGateway = async (providerId: string, isCurrent: () => boolean) => {
    const target = providers.find((p) => p.id === providerId)
    await coreRpc.call('providers.set', { providers: (storeProviders ?? []).filter((g) => g.id !== providerId) })
    await refreshAssets?.()
    notify(pushNotice, 'success', t('models.notice.customDeleted', { name: target?.name || providerId }))
    if (isCurrent()) nav.close()
  }

  return (
    <ResourceCenter
      dataView="model-center" className={isSplit ? 'is-split' : undefined} icon="cpu" title={t('models.title')}
      toolbarLabel={t('models.viewsAria')} categoriesAriaLabel={t('models.filterAria')}
      toolbarLeading={
        <CenterTabSwitch ariaLabel={t('models.viewsAria')} value={centerTab}
          onChange={(tab) => { if (tab !== centerTab) nav.navigate(tab === 'defaults' ? { kind: 'models', tab: 'defaults' } : { kind: 'models' }) }}
          items={[{ value: 'providers', icon: 'layers', label: t('models.tab.providers') }, { value: 'defaults', icon: 'sliders', label: t('models.tab.defaults') }]} />
      }
      actions={
        <>
          <ToolbarAction icon="refresh-cw" spin={refreshingCatalog} onClick={handleRefreshAll} disabled={refreshingCatalog} title={t('models.refreshCatalogTitle')} label={t('models.refreshCatalog')} />
          <ToolbarAction variant="primary" icon="plus" onClick={nav.openCreate} title={t('models.addCustomGatewayTitle')} label={t('models.addCustomGateway')} />
        </>
      }
      {...(isProvidersTab ? filters.resourceProps : defaultsSearch)}
      searchPlaceholder={t(isProvidersTab ? 'models.searchPlaceholder' : 'models.defaults.searchPlaceholder')}
      searchAriaLabel={t(isProvidersTab ? 'models.searchAria' : 'models.defaults.searchAria')}
      clearSearchLabel={t('common.clearSearch')} resetFiltersLabel={t('common.resetFilters')}
      emptyTitle={t('models.emptyTitle')} emptyHint={t('models.emptyHint')}
      banner={
        <Stack direction="vertical" gap="xs" className="shrink-0">
          <div className="model-defaults-status flex-row-md flex-wrap shrink-0 text-sm">
            <HelmxIcon name="sliders" size={13} />
            <Badge tone={defaultModelInfo?.defaultModel ? 'ok' : 'neutral'}>{t(defaultModelInfo?.defaultModel ? 'status.configured' : 'models.defaults.notSet')}</Badge>
            {defaultModelInfo?.defaultModel ? (
              <span>{t('models.defaults.currentPrefix')} <strong className="mono">{displayModel(defaultModelInfo.defaultModel).title}</strong>{defaultThinkingLevel !== '' && t('models.defaults.thinkingLevelSuffix', { level: defaultThinkingLevel })}</span>
            ) : <span>{t('models.defaults.unsetHint')}</span>}
            {defaultModelInfo?.defaultCompactionModel && (
              <span>{t('models.defaults.compactionCurrentPrefix')} <strong className="mono">{displayModel(defaultModelInfo.defaultCompactionModel).title}</strong>{compactionThinkingLevel !== '' && t('models.defaults.thinkingLevelSuffix', { level: compactionThinkingLevel })}</span>
            )}
            <span className="text-subtle">{t('models.defaults.inheritanceChain')}</span>
          </div>
          {isProvidersTab && !defaultModelInfo?.defaultModel && <GuidedStepStrip steps={centerGuideSteps} ariaLabel={t('models.guide.ariaLabel')} />}
        </Stack>
      }
      overlays={
        <ModelDetailDialog provider={nav.selectedItem} isNewCustom={nav.isCreating} existingProviderIds={providers.map((p) => p.id)} open={nav.isDialogOpen} initialSuccess={createdGateway?.id === nav.selectedId ? createdGateway?.message : undefined} onClose={() => { setCreatedGateway(null); nav.close() }} inline={inlineDialog} onSave={handleSave} onCreateCustomGateway={handleCreateCustomGateway} onDeleteCustomGateway={handleDeleteCustomGateway} onTestConnection={onTestConnection} navigate={nav.navigate} />
      }
      customBody={!isProvidersTab ? <GlobalDefaultsPanel isSplit={isSplit} defaultModelInfo={defaultModelInfo} onSaved={setSavedDefaultOverride} searchQuery={defaultsSearch.searchValue} onResetSearch={() => defaultsSearch.onSearchChange('')} /> : undefined}
      items={filteredProviders} getItemKey={(p) => p.id}
      renderItem={(p) => <ModelCard provider={p} {...nav.card(p)} />}
    />
  )
}
