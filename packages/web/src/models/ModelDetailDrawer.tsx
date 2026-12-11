import React, { useCallback, useEffect, useRef, useState } from 'react'
import { assetsApi, coreRpc, type ModelDescriptor } from '../lib/api.js'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  DetailDrawer,
  EmptyState,
  MonoId,
  Stack,
} from '@helmx/ui'
import { PluginSlot } from '@helmx/plugin-client'
import { MODEL_PROVIDER_DETAIL_SECTION_SLOT, type ModelProviderDetailSlotProps } from '@helmx/protocol/browser'
import { useOptionalModels, useOptionalStoreActions } from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  isProviderFilterEligible,
  parseCustomModelIds,
  validateCustomGatewayInput,
  type ProviderItem,
  type ProviderModelItem,
} from './model-center-model.js'
import {
  ProviderCredentialsSection,
  type ProviderCredentialsFormState,
  type ProviderTestResult,
} from './ProviderCredentialsSection.js'
import { ProviderModelChipsSection } from './ProviderModelChipsSection.js'

export interface ProviderSavePayload {
  apiKey?: string
  baseUrl?: string
  label?: string
  protocol?: 'openai' | 'anthropic'
  customModelIds?: string[]
  models?: ProviderModelItem[]
}

export interface CustomGatewayCreateInput {
  id: string
  label?: string
  protocol: 'openai' | 'anthropic'
  baseUrl: string
  models: string[]
  apiKey?: string
}

export interface ModelDetailDrawerProps {
  provider: ProviderItem | null
  isNewCustom?: boolean
  existingProviderIds?: ReadonlyArray<string>
  open: boolean
  onClose: () => void
  inline?: boolean
  availableModels?: ModelDescriptor[]
  onSave?: (providerId: string, data: ProviderSavePayload) => Promise<void> | void
  onCreateCustomGateway?: (input: CustomGatewayCreateInput) => Promise<void> | void
  onDeleteCustomGateway?: (providerId: string) => Promise<void> | void
  onTestConnection?: (
    providerId: string,
    baseUrl?: string,
  ) => Promise<{ success: boolean; latencyMs?: number; message?: string }>
}

interface ProviderDrawerDraft extends ProviderCredentialsFormState {
  models: ProviderModelItem[]
}

interface ProviderAsyncState {
  testing: boolean
  refreshingCatalog: boolean
  saving: boolean
  deleting: boolean
  testResult: ProviderTestResult | null
  saveError: string | null
}

type ProviderOpKind = 'test' | 'refresh' | 'del' | 'save'
type ProviderBusyFlag = 'testing' | 'refreshingCatalog' | 'deleting' | 'saving'

const INITIAL_ASYNC_STATE: ProviderAsyncState = {
  testing: false,
  refreshingCatalog: false,
  saving: false,
  deleting: false,
  testResult: null,
  saveError: null,
}

function createInitialProviderDraft(
  provider: ProviderItem | null,
  isNewCustom: boolean,
): ProviderDrawerDraft {
  if (isNewCustom || !provider) {
    return {
      customId: '',
      customLabel: '',
      customProtocol: 'openai',
      customModelsText: '',
      apiKey: '',
      baseUrl: '',
      models: [],
    }
  }
  return {
    customId: provider.id,
    customLabel: provider.name ?? '',
    customProtocol: provider.protocol ?? 'openai',
    customModelsText: (provider.gatewayModels ?? provider.models?.map((m) => m.id) ?? []).join('\n'),
    apiKey: '',
    baseUrl: provider.baseUrl ?? '',
    models: provider.models ? provider.models.map((m) => ({ ...m })) : [],
  }
}

/**
 * Provider details & credentials drawer of the Models & Credentials Center.
 */
export function ModelDetailDrawer({
  provider,
  isNewCustom = false,
  existingProviderIds = [],
  open,
  onClose,
  inline = false,
  availableModels,
  onSave,
  onCreateCustomGateway,
  onDeleteCustomGateway,
  onTestConnection,
}: ModelDetailDrawerProps): React.JSX.Element {
  const storeModels = useOptionalModels()
  const actions = useOptionalStoreActions()
  const { t } = useWebLocale()
  const catalogModels = availableModels ?? storeModels ?? []
  const providerId = provider?.id
  const providerRef = useRef(provider)
  providerRef.current = provider

  const [draft, setDraft] = useState<ProviderDrawerDraft>(() =>
    createInitialProviderDraft(provider, isNewCustom),
  )
  const [asyncState, setAsyncState] = useState<ProviderAsyncState>(INITIAL_ASYNC_STATE)
  const [confirmDialog, setConfirmDialog] = useState<'none' | 'credential' | 'gateway'>('none')
  const [catalogView, setCatalogView] = useState<{ filter: string; expanded: boolean }>({
    filter: '',
    expanded: false,
  })
  const modelFilterInputRef = useRef<HTMLInputElement | null>(null)

  const mountedRef = useRef(true)
  const scopeGenRef = useRef(0)
  const opGenRef = useRef<Record<ProviderOpKind, number>>({ test: 0, refresh: 0, del: 0, save: 0 })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const endpointEditable = isNewCustom || provider?.custom === true
  const canTestConnection = Boolean(!isNewCustom && provider && (onTestConnection || provider.dynamic))
  const filterEligible = isProviderFilterEligible(provider, catalogModels)

  // Reset form ONLY on open transition, provider ID switch, or create-mode switch
  // so background SSE refreshes of the same provider never wipe unsaved user edits.
  useEffect(() => {
    scopeGenRef.current += 1
    setConfirmDialog('none')
    setAsyncState(INITIAL_ASYNC_STATE)
    if (!open) return
    setDraft(createInitialProviderDraft(providerRef.current, isNewCustom))
    setCatalogView({ filter: '', expanded: false })
  }, [open, providerId, isNewCustom])

  const runOp = useCallback(
    async (
      kind: ProviderOpKind,
      busy: ProviderBusyFlag,
      task: (isCurrent: () => boolean) => Promise<void>,
      extraStart?: Partial<ProviderAsyncState>,
    ): Promise<void> => {
      const scopeGen = scopeGenRef.current
      const seq = ++opGenRef.current[kind]
      const isCurrent = () =>
        mountedRef.current && scopeGenRef.current === scopeGen && opGenRef.current[kind] === seq
      setAsyncState((prev) => ({ ...prev, ...extraStart, [busy]: true, saveError: null }))
      try {
        await task(isCurrent)
      } catch (err) {
        if (isCurrent()) {
          setAsyncState((prev) => ({
            ...prev,
            saveError: err instanceof Error ? err.message : String(err),
          }))
        }
      } finally {
        if (isCurrent()) setAsyncState((prev) => ({ ...prev, [busy]: false }))
      }
    },
    [],
  )

  const updateForm = useCallback((patch: Partial<ProviderCredentialsFormState>) => {
    setDraft((prev) => ({ ...prev, ...patch }))
  }, [])

  const handleToggleModel = (modelId: string) => {
    setDraft((prev) => ({
      ...prev,
      models: prev.models.map((item) => (item.id === modelId ? { ...item, enabled: !item.enabled } : item)),
    }))
  }

  const setModelsEnabled = (matchedIds: ReadonlySet<string> | null, enabled: boolean) => {
    setDraft((prev) => ({
      ...prev,
      models: prev.models.map((item) =>
        matchedIds === null || matchedIds.has(item.id) ? { ...item, enabled } : item,
      ),
    }))
  }

  const handleTest = async () => {
    if (!provider || !canTestConnection) return
    await runOp(
      'test',
      'testing',
      async (isCurrent) => {
        let nextResult: ProviderTestResult | null = null
        if (onTestConnection) {
          nextResult = await onTestConnection(provider.id, draft.baseUrl.trim() || undefined)
        } else if (provider.dynamic) {
          const start = Date.now()
          const res = await assetsApi.refreshModels([provider.id])
          const latencyMs = Date.now() - start
          const refreshError = res.errors?.[provider.id]
          nextResult = refreshError
            ? { success: false, latencyMs, message: t('models.test.failed', { error: refreshError }) }
            : { success: true, latencyMs, message: t('models.test.ok') }
        }
        if (isCurrent()) setAsyncState((prev) => ({ ...prev, testResult: nextResult }))
      },
      { testResult: null },
    )
  }

  const handleRefreshCatalog = async () => {
    if (!provider) return
    await runOp('refresh', 'refreshingCatalog', async (isCurrent) => {
      const res = await assetsApi.refreshModels([provider.id])
      if (!isCurrent()) return
      if (actions?.refreshAssets) await actions.refreshAssets()
      if (!isCurrent()) return
      const refreshError = res.errors?.[provider.id]
      if (refreshError) {
        setAsyncState((prev) => ({ ...prev, saveError: refreshError }))
      } else if (res.aborted) {
        setAsyncState((prev) => ({ ...prev, saveError: t('models.refresh.cancelled') }))
      } else {
        actions?.pushNotice?.({
          type: 'notification',
          level: 'info',
          title: t('models.notice.catalogRefreshed'),
          body: t('models.notice.catalogResynced', { name: provider.name }),
        })
      }
    })
  }

  const handleDeleteCredential = async () => {
    if (!provider) return
    await runOp('del', 'deleting', async (isCurrent) => {
      await coreRpc.call('credentials.delete', { id: provider.id })
      if (!isCurrent()) return
      setDraft((prev) => ({ ...prev, apiKey: '' }))
      if (actions?.refreshAssets) await actions.refreshAssets()
      if (!isCurrent()) return
      actions?.pushNotice?.({
        type: 'notification',
        level: 'info',
        title: t('models.notice.secretDeleted'),
        body: t('models.notice.secretDeletedBody', { name: provider.name }),
      })
      setConfirmDialog('none')
    })
  }

  const handleDeleteCustomGateway = async () => {
    if (!provider || provider.custom !== true || !onDeleteCustomGateway) return
    await runOp('del', 'deleting', async (isCurrent) => {
      await onDeleteCustomGateway(provider.id)
      if (isCurrent()) setConfirmDialog('none')
    })
  }

  const handleSaveProvider = async () => {
    if (isNewCustom) {
      const validationError = validateCustomGatewayInput(
        {
          id: draft.customId,
          baseUrl: draft.baseUrl,
          modelsText: draft.customModelsText,
          isNew: true,
          existingIds: existingProviderIds,
        },
        t,
      )
      if (validationError !== null) {
        setAsyncState((prev) => ({ ...prev, saveError: validationError }))
        return
      }
      if (!onCreateCustomGateway) return
      await runOp('save', 'saving', async () => {
        await onCreateCustomGateway({
          id: draft.customId.trim().toLowerCase(),
          label: draft.customLabel.trim() || undefined,
          protocol: draft.customProtocol,
          baseUrl: draft.baseUrl.trim(),
          models: parseCustomModelIds(draft.customModelsText),
          apiKey: draft.apiKey.trim() || undefined,
        })
      })
      return
    }

    if (!provider) return
    if (provider.custom === true) {
      const validationError = validateCustomGatewayInput(
        { id: provider.id, baseUrl: draft.baseUrl, modelsText: draft.customModelsText, isNew: false },
        t,
      )
      if (validationError !== null) {
        setAsyncState((prev) => ({ ...prev, saveError: validationError }))
        return
      }
    }

    await runOp('save', 'saving', async (isCurrent) => {
      if (onSave) {
        await onSave(provider.id, {
          apiKey: draft.apiKey.trim() || undefined,
          baseUrl: draft.baseUrl.trim() || undefined,
          ...(provider.custom === true
            ? {
                label: draft.customLabel.trim(),
                protocol: draft.customProtocol,
                customModelIds: parseCustomModelIds(draft.customModelsText),
              }
            : {}),
          ...(filterEligible ? { models: draft.models } : {}),
        })
      } else if (draft.apiKey.trim()) {
        await assetsApi.setCredential(provider.id, draft.apiKey.trim())
        if (!isCurrent()) return
        if (actions?.refreshAssets) await actions.refreshAssets()
        actions?.pushNotice?.({
          type: 'notification',
          level: 'info',
          title: t('models.notice.providerUpdated'),
          body: t('models.notice.providerUpdatedBody', { providerId: provider.id }),
        })
      }
    })
  }

  const isGatewayConfirm = confirmDialog === 'gateway'

  return (
    <>
      <DetailDrawer
        open={open}
        inline={inline}
        onClose={onClose}
        initialFocus="first-field"
        onEscapeKeyDown={(event) => {
          if (
            modelFilterInputRef.current !== null &&
            document.activeElement === modelFilterInputRef.current &&
            catalogView.filter !== ''
          ) {
            event.preventDefault()
            setCatalogView((prev) => ({ ...prev, filter: '' }))
          }
        }}
        onSubmit={() => {
          if (!asyncState.saving && (isNewCustom || provider !== null)) {
            void handleSaveProvider()
          }
        }}
        title={isNewCustom ? t('models.custom.drawerTitle') : provider?.name || t('models.drawer.titleFallback')}
        titleClassName="break-word"
        titleExtra={
          isNewCustom ? (
            <Badge tone="neutral">{t('models.customBadge')}</Badge>
          ) : (
            <>
              <Badge tone={provider?.configured ? 'ok' : 'neutral'}>
                {provider?.configured ? t('models.configured') : t('models.notConfigured')}
              </Badge>
              {provider?.dynamic && <Badge tone="neutral">{t('models.dynamicSyncBadge')}</Badge>}
              {provider?.custom && <Badge tone="neutral">{t('models.customBadge')}</Badge>}
            </>
          )
        }
        meta={!isNewCustom && provider?.id ? <MonoId value={provider.id} /> : undefined}
        metaClassName="text-subtle break-word"
        aria-label={
          isNewCustom
            ? t('models.custom.drawerTitle')
            : provider
              ? t('models.drawer.ariaSelected', { name: provider.name })
              : t('models.drawer.ariaDefault')
        }
        closeLabel={t('common.close')}
        footer={
          <Stack direction="horizontal" gap="sm" align="center" justify="between" className="flex-1">
            <div className="flex-1">
              {asyncState.saveError && (
                <Callout tone="err">
                  <span className="callout-text" role="alert">{asyncState.saveError}</span>
                </Callout>
              )}
            </div>
            <Button
              variant="primary"
              size="sm"
              icon="check"
              pending={asyncState.saving}
              onClick={handleSaveProvider}
              disabled={!isNewCustom && !provider}
            >
              {asyncState.saving
                ? t('models.saving')
                : isNewCustom
                  ? t('models.custom.createAction')
                  : t('models.saveConfig')}
            </Button>
          </Stack>
        }
      >
        {!isNewCustom && !provider ? (
          <EmptyState title={t('models.drawer.noSelection')} />
        ) : (
          <>
            <ProviderCredentialsSection
              provider={provider}
              isNewCustom={isNewCustom}
              endpointEditable={endpointEditable}
              canTestConnection={canTestConnection}
              inline={inline}
              hasDeleteCustomGateway={onDeleteCustomGateway !== undefined}
              form={draft}
              status={{
                testing: asyncState.testing,
                refreshingCatalog: asyncState.refreshingCatalog,
                deleting: asyncState.deleting,
                testResult: asyncState.testResult,
              }}
              actions={{
                onFormChange: updateForm,
                onRefreshCatalog: () => void handleRefreshCatalog(),
                onTest: () => void handleTest(),
                onRequestDeleteCredential: () => setConfirmDialog('credential'),
                onRequestDeleteGateway: () => setConfirmDialog('gateway'),
                onOpenPluginSettings:
                  actions !== null ? (pid) => actions.openTarget({ kind: 'plugins', pluginId: pid }) : undefined,
              }}
            />

            {!isNewCustom && provider && (
              <PluginSlot
                ownerPluginId="builtin:model"
                name={MODEL_PROVIDER_DETAIL_SECTION_SLOT}
                slotProps={{
                  providerId: provider.id,
                  ...(provider.pluginId ? { pluginId: provider.pluginId } : {}),
                  isDynamic: provider.dynamic === true,
                  isNew: false,
                } satisfies ModelProviderDetailSlotProps}
              />
            )}

            {!isNewCustom && provider && (
              <ProviderModelChipsSection
                provider={provider}
                models={draft.models}
                filterEligible={filterEligible}
                modelFilter={catalogView.filter}
                filterInputRef={modelFilterInputRef}
                isExpanded={catalogView.expanded}
                onModelFilterChange={(filter) => setCatalogView((prev) => ({ ...prev, filter }))}
                onToggleExpanded={() => setCatalogView((prev) => ({ ...prev, expanded: !prev.expanded }))}
                onToggleModel={handleToggleModel}
                onSelectAll={(ids) => setModelsEnabled(ids, true)}
                onClearAll={(ids) => setModelsEnabled(ids, false)}
              />
            )}
          </>
        )}
      </DetailDrawer>

      <ConfirmDialog
        open={confirmDialog !== 'none'}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmDialog('none')
        }}
        title={isGatewayConfirm ? t('models.custom.deleteConfirmTitle') : t('models.confirm.title')}
        description={
          isGatewayConfirm
            ? t('models.custom.deleteConfirmBody', {
                name: provider?.name ?? provider?.id ?? t('models.confirm.thisProvider'),
              })
            : t('models.confirm.body', {
                name: provider?.name ?? t('models.confirm.thisProvider'),
              })
        }
        confirmText={t('models.confirm.confirm')}
        cancelText={t('common.cancel')}
        danger
        inline={inline}
        onConfirm={isGatewayConfirm ? handleDeleteCustomGateway : handleDeleteCredential}
        onCancel={() => setConfirmDialog('none')}
      />
    </>
  )
}
