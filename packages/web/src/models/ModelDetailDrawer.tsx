import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  MODEL_PROVIDER_DETAIL_SECTION_SLOT,
  type ModelProviderDetailSlotProps,
  type ModelProviderTestResult,
} from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import {
  Badge, Button, Card, ConfirmDialog, DetailDrawer, EmptyState, Field, HelperText,
  HelmxIcon, Input, MonoId, SearchBox, Select, Stack, Textarea, ToggleChip, ToggleChipGroup,
} from '@helmx/ui'
import { GuidedStepStrip, SectionTitle, StatusCallout } from '../centers/CenterPrimitives.js'
import { notify, useAsyncOps, useEscClearInput, useOptionalModelDefaults } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { assetsApi, coreRpc, type ModelDescriptor } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useOptionalModels, useOptionalStoreActions } from '../lib/store-context.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'
import {
  buildProviderSetupSteps,
  isProviderFilterEligible,
  listProviderDefaultCandidates,
  parseCustomModelIds,
  resolveKnownModelProviderId,
  resolveModelErrorRemediation,
  validateCustomGatewayInput,
  validateProviderDrawerDraft,
  type ProviderItem,
  type ProviderModelItem,
} from './model-center-model.js'

// Cap initial chip render before expanding so huge catalogs never flood the drawer in one frame.
const CHIP_RENDER_LIMIT = 80

export interface ProviderSavePayload {
  apiKey?: string; baseUrl?: string; label?: string; protocol?: 'openai' | 'anthropic'
  customModelIds?: string[]; models?: ProviderModelItem[]
}
export interface CustomGatewayCreateInput {
  id: string; label?: string; protocol: 'openai' | 'anthropic'; baseUrl: string; models: string[]; apiKey?: string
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

interface ProviderTestResult {
  success: boolean
  latencyMs?: number
  message?: string
  report?: ModelProviderTestResult
}
interface ProviderDraft {
  customId: string; customLabel: string; customProtocol: 'openai' | 'anthropic'
  customModelsText: string; apiKey: string; baseUrl: string; models: ProviderModelItem[]
}
type ProviderOpKind = 'test' | 'refresh' | 'del' | 'save' | 'default'
type ProviderBusyFlag = 'testing' | 'refreshingCatalog' | 'deleting' | 'saving' | 'settingDefault'
interface ProviderAsyncState {
  testing: boolean; refreshingCatalog: boolean; saving: boolean; deleting: boolean; settingDefault: boolean
  testResult: ProviderTestResult | null; saveError: string | null
}
const INITIAL_ASYNC: ProviderAsyncState = {
  testing: false,
  refreshingCatalog: false,
  saving: false,
  deleting: false,
  settingDefault: false,
  testResult: null,
  saveError: null,
}

const toInitialDraft = (provider: ProviderItem | null, isNewCustom: boolean): ProviderDraft =>
  isNewCustom || !provider
    ? {
        customId: '',
        customLabel: '',
        customProtocol: 'openai',
        customModelsText: '',
        apiKey: '',
        baseUrl: '',
        models: [],
      }
    : {
        customId: provider.id,
        customLabel: provider.name ?? '',
        customProtocol: provider.protocol ?? 'openai',
        customModelsText: (provider.gatewayModels ?? provider.models?.map((m) => m.id) ?? []).join('\n'),
        apiKey: '',
        baseUrl: provider.baseUrl ?? '',
        models: provider.models ? provider.models.map((m) => ({ ...m })) : [],
      }

export function ModelDetailDrawer({
  provider, isNewCustom = false, existingProviderIds = [], open, onClose, inline = false,
  availableModels, onSave, onCreateCustomGateway, onDeleteCustomGateway, onTestConnection,
}: ModelDetailDrawerProps): React.JSX.Element {
  const storeModels = useOptionalModels()
  const modelDefaults = useOptionalModelDefaults()
  const actions = useOptionalStoreActions()
  const { t } = useWebLocale()
  const ops = useAsyncOps<ProviderOpKind>()
  const catalogModels = availableModels ?? storeModels ?? []
  const providerRef = useRef(provider)
  providerRef.current = provider

  const [draft, setDraft] = useState<ProviderDraft>(() => toInitialDraft(provider, isNewCustom))
  const [asyncState, setAsyncState] = useState<ProviderAsyncState>(INITIAL_ASYNC)
  const [confirmDialog, setConfirmDialog] = useState<'none' | 'credential' | 'gateway'>('none')
  const [catalogView, setCatalogView] = useState({ filter: '', expanded: false })
  const [submitAttempted, setSubmitAttempted] = useState(false)
  const [selectedDefaultId, setSelectedDefaultId] = useState('')
  const modelFilterInputRef = useRef<HTMLInputElement | null>(null)

  const endpointEditable = isNewCustom || provider?.custom === true
  const canTestConnection = Boolean(
    !isNewCustom && provider && (onTestConnection || provider.dynamic || provider.configured || provider.custom === true),
  )
  const hasUnsavedConnectionEdits = Boolean(
    !isNewCustom &&
      provider &&
      (draft.apiKey !== '' || (provider.custom === true && draft.baseUrl.trim() !== (provider.baseUrl ?? '').trim())),
  )
  const filterEligible = isProviderFilterEligible(provider, catalogModels)

  // Keyed on provider?.id (not provider object) so background SSE refreshes never wipe unsaved edits.
  useEffect(() => {
    ops.invalidate()
    setConfirmDialog('none')
    setAsyncState(INITIAL_ASYNC)
    setSubmitAttempted(false)
    setSelectedDefaultId('')
    if (!open) return
    setDraft(toInitialDraft(providerRef.current, isNewCustom))
    setCatalogView({ filter: '', expanded: false })
  }, [open, provider?.id, isNewCustom, ops])

  // Guard state updates with isCurrent() so stale responses never clobber newer drawer state.
  const runOp = useCallback(
    async (
      kind: ProviderOpKind,
      busy: ProviderBusyFlag,
      task: (isCurrent: () => boolean) => Promise<void>,
      extra?: Partial<ProviderAsyncState>,
    ): Promise<boolean> => {
      const isCurrent = ops.begin(kind)
      setAsyncState((prev) => ({ ...prev, ...extra, [busy]: true, saveError: null }))
      let ok = false
      try {
        await task(isCurrent)
        ok = isCurrent()
      } catch (err) {
        if (isCurrent()) setAsyncState((prev) => ({ ...prev, saveError: errorText(err) }))
      } finally {
        if (isCurrent()) setAsyncState((prev) => ({ ...prev, [busy]: false }))
      }
      return ok
    },
    [ops],
  )

  const patchDraft = (p: Partial<ProviderDraft>) => setDraft((prev) => ({ ...prev, ...p }))
  const setModelsEnabled = (ids: ReadonlySet<string> | null, enabled: boolean) =>
    setDraft((prev) => ({
      ...prev,
      models: prev.models.map((m) => (ids === null || ids.has(m.id) ? { ...m, enabled } : m)),
    }))

  const handleTest = async () => {
    const targetProvider = provider
    if (!targetProvider) return
    const targetId = targetProvider.id
    await runOp(
      'test',
      'testing',
      async (isCurrent) => {
        let next: ProviderTestResult | null = null
        if (onTestConnection) {
          next = await onTestConnection(targetId, draft.baseUrl.trim() || undefined)
          if (!isCurrent() || providerRef.current?.id !== targetId) return
          if (next.success && targetProvider.dynamic) {
            await actions?.refreshAssets?.().catch(() => {})
            if (!isCurrent() || providerRef.current?.id !== targetId) return
            if (!next.message) {
              const availableCount = catalogModels.filter(
                (m) => m.provider.toLowerCase() === targetId.toLowerCase() && m.available,
              ).length
              next = {
                ...next,
                message: availableCount > 0 ? t('models.test.okWithCount', { count: availableCount }) : t('models.test.ok'),
              }
            }
          }
        } else {
          const report = await assetsApi.testProvider(targetId)
          if (!isCurrent() || providerRef.current?.id !== targetId) return
          if (report.ok && targetProvider.dynamic) {
            await actions?.refreshAssets?.().catch(() => {})
            if (!isCurrent() || providerRef.current?.id !== targetId) return
          }
          next = {
            success: report.ok,
            latencyMs: report.latencyMs,
            message: report.message,
            report,
          }
        }
        if (isCurrent() && providerRef.current?.id === targetId) {
          setAsyncState((prev) => ({ ...prev, testResult: next }))
        }
      },
      { testResult: null },
    )
  }

  const handleSaveAndTest = async () => {
    const targetId = provider?.id
    const saved = await handleSaveProvider()
    if (saved && targetId && providerRef.current?.id === targetId) await handleTest()
  }

  const handleSetAsDefault = async () => {
    const targetModel = resolvedSelectedDefaultId
    if (!targetModel) return
    await runOp('default', 'settingDefault', async (isCurrent) => {
      await assetsApi.setDefaultModel(targetModel)
      if (!isCurrent()) return
      await actions?.refreshAssets?.()
      if (!isCurrent()) return
      notify(
        actions?.pushNotice,
        'info',
        t('models.defaults.noticeUpdated'),
        t('models.defaults.noticeSetTo', { model: targetModel }),
      )
    })
  }

  const handleRefreshCatalog = async () => {
    if (!provider) return
    await runOp('refresh', 'refreshingCatalog', async (isCurrent) => {
      const res = await assetsApi.refreshModels([provider.id])
      if (!isCurrent()) return
      await actions?.refreshAssets?.()
      if (!isCurrent()) return
      const err = res.errors?.[provider.id]
      if (err || res.aborted) {
        setAsyncState((prev) => ({ ...prev, saveError: err || t('models.refresh.cancelled') }))
      } else {
        notify(
          actions?.pushNotice,
          'info',
          t('models.notice.catalogRefreshed'),
          t('models.notice.catalogResynced', { name: provider.name }),
        )
      }
    })
  }

  const handleDeleteCredential = async () => {
    if (!provider) return
    await runOp('del', 'deleting', async (isCurrent) => {
      await coreRpc.call('credentials.delete', { id: provider.id })
      if (!isCurrent()) return
      patchDraft({ apiKey: '' })
      await actions?.refreshAssets?.()
      if (!isCurrent()) return
      notify(
        actions?.pushNotice,
        'info',
        t('models.notice.secretDeleted'),
        t('models.notice.secretDeletedBody', { name: provider.name }),
      )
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

  const handleSaveProvider = async (): Promise<boolean> => {
    setSubmitAttempted(true)
    const draftValidation = validateProviderDrawerDraft(
      {
        isNewCustom,
        isCustom: provider?.custom === true,
        providerId: provider?.id,
        customId: draft.customId,
        baseUrl: draft.baseUrl,
        customModelsText: draft.customModelsText,
        apiKey: draft.apiKey,
        existingIds: existingProviderIds,
      },
      t,
    )
    if (draftValidation.firstError !== null) {
      setAsyncState((prev) => ({ ...prev, saveError: draftValidation.firstError }))
      return false
    }
    if (isNewCustom || provider?.custom === true) {
      const validationError = validateCustomGatewayInput(
        {
          id: isNewCustom ? draft.customId : provider!.id,
          baseUrl: draft.baseUrl,
          modelsText: draft.customModelsText,
          isNew: isNewCustom,
          existingIds: existingProviderIds,
        },
        t,
      )
      if (validationError !== null) {
        setAsyncState((prev) => ({ ...prev, saveError: validationError }))
        return false
      }
    }
    if (isNewCustom) {
      if (!onCreateCustomGateway) return false
      return runOp('save', 'saving', async () => {
        await onCreateCustomGateway({
          id: draft.customId.trim().toLowerCase(),
          label: draft.customLabel.trim() || undefined,
          protocol: draft.customProtocol,
          baseUrl: draft.baseUrl.trim(),
          models: parseCustomModelIds(draft.customModelsText),
          apiKey: draft.apiKey.trim() || undefined,
        })
      })
    }
    if (!provider) return false
    return runOp('save', 'saving', async (isCurrent) => {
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
        await actions?.refreshAssets?.()
        notify(
          actions?.pushNotice,
          'info',
          t('models.notice.providerUpdated'),
          t('models.notice.providerUpdatedBody', { providerId: provider.id }),
        )
      }
    })
  }

  const protocolOptions = useMemo(
    () => [
      { value: 'openai', label: t('models.custom.protocolOpenai') },
      { value: 'anthropic', label: t('models.custom.protocolAnthropic') },
    ],
    [t],
  )
  const endpointHint = endpointEditable
    ? t('models.endpoint.hintCustom')
    : provider?.pluginId
      ? t('models.endpoint.hintPlugin', { pluginId: provider.pluginId })
      : t('models.endpoint.hintBuiltIn')
  const enabledCount = useMemo(() => draft.models.reduce((s, m) => s + (m.enabled ? 1 : 0), 0), [draft.models])
  const filteredModels = useMemo(
    () => draft.models.filter((m) => matchesNormalizedQuery(catalogView.filter, [m.id, m.name, ...(m.tags ?? [])])),
    [draft.models, catalogView.filter],
  )
  const hasModelFilter = catalogView.filter.trim() !== ''
  const visibleModels =
    hasModelFilter || catalogView.expanded ? filteredModels : filteredModels.slice(0, CHIP_RENDER_LIMIT)
  const hiddenModelCount = filteredModels.length - visibleModels.length
  const matchedIds = useMemo(
    () => (hasModelFilter ? new Set(filteredModels.map((m) => m.id)) : null),
    [hasModelFilter, filteredModels],
  )
  const handleEscape = useEscClearInput(modelFilterInputRef, catalogView.filter, () =>
    setCatalogView((p) => ({ ...p, filter: '' })),
  )
  const isGatewayConfirm = confirmDialog === 'gateway'

  const draftValidation = useMemo(
    () =>
      validateProviderDrawerDraft(
        {
          isNewCustom,
          isCustom: provider?.custom === true,
          providerId: provider?.id,
          customId: draft.customId,
          baseUrl: draft.baseUrl,
          customModelsText: draft.customModelsText,
          apiKey: draft.apiKey,
          existingIds: existingProviderIds,
        },
        t,
      ),
    [isNewCustom, provider?.custom, provider?.id, draft.customId, draft.baseUrl, draft.customModelsText, draft.apiKey, existingProviderIds, t],
  )
  const visibleFieldErrors = submitAttempted ? draftValidation.fieldErrors : {}
  const apiKeyHasOuterWhitespace = draft.apiKey !== '' && draft.apiKey.trim() !== '' && draft.apiKey !== draft.apiKey.trim()

  const defaultCandidates = useMemo(
    () => listProviderDefaultCandidates(provider, draft.models, catalogModels),
    [provider, draft.models, catalogModels],
  )
  const currentDefaultProviderId = resolveKnownModelProviderId(
    modelDefaults?.defaultModel,
    catalogModels,
    modelDefaults?.modelTiers,
  )
  const currentDefaultBelongsHere =
    provider !== null && currentDefaultProviderId?.toLowerCase() === provider.id.toLowerCase()
  const resolvedSelectedDefaultId =
    selectedDefaultId !== '' && defaultCandidates.some((c) => c.id === selectedDefaultId)
      ? selectedDefaultId
      : (currentDefaultBelongsHere ? modelDefaults?.defaultModel : undefined) ?? defaultCandidates[0]?.id ?? ''
  const defaultSelectOptions = useMemo(
    () => defaultCandidates.map((c) => ({ value: c.id, label: c.label })),
    [defaultCandidates],
  )
  const setupSteps = useMemo(
    () =>
      buildProviderSetupSteps(
        {
          hasSelectedProvider: Boolean(provider || isNewCustom),
          providerConfigured: Boolean(provider?.configured),
          hasModelsSynced:
            Boolean(asyncState.testResult?.success) ||
            (Boolean(provider?.configured) && (draft.models.length > 0 || defaultCandidates.length > 0)),
          hasDefaultModel: currentDefaultBelongsHere,
        },
        t,
      ),
    [
      provider,
      isNewCustom,
      asyncState.testResult?.success,
      draft.models.length,
      defaultCandidates.length,
      currentDefaultBelongsHere,
      modelDefaults?.defaultModel,
      t,
    ],
  )
  const saveRemediation = asyncState.saveError ? resolveModelErrorRemediation(asyncState.saveError, t) : undefined
  const testRemediation =
    asyncState.testResult && !asyncState.testResult.success
      ? resolveModelErrorRemediation(asyncState.testResult.message ?? '', t)
      : undefined

  return (
    <>
      <DetailDrawer
        open={open}
        inline={inline}
        onClose={onClose}
        initialFocus="first-field"
        onEscapeKeyDown={handleEscape}
        onSubmit={() => {
          if (!asyncState.saving && (isNewCustom || provider !== null)) void handleSaveProvider()
        }}
        title={isNewCustom ? t('models.custom.drawerTitle') : provider?.name || t('models.drawer.titleFallback')}
        titleClassName="break-word"
        titleExtra={
          isNewCustom ? (
            <Badge tone="neutral">{t('models.customBadge')}</Badge>
          ) : (
            <>
              <Badge tone={provider?.configured ? 'ok' : 'neutral'}>
                {t(provider?.configured ? 'models.configured' : 'models.notConfigured')}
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
                <StatusCallout tone="err">
                  <Stack direction="vertical" gap="xs">
                    <span>{asyncState.saveError}</span>
                    {saveRemediation && <span className="text-xs text-muted">{saveRemediation}</span>}
                  </Stack>
                </StatusCallout>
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
              {t(
                asyncState.saving
                  ? 'models.saving'
                  : isNewCustom
                    ? 'models.custom.createAction'
                    : 'models.saveConfig',
              )}
            </Button>
          </Stack>
        }
      >
        {!isNewCustom && !provider ? (
          <EmptyState title={t('models.drawer.noSelection')} />
        ) : (
          <>
            <GuidedStepStrip steps={setupSteps} ariaLabel={t('models.guide.ariaLabel')} />
            <Card
              variant="subtle"
              title={<SectionTitle icon="key" size={14} label={t('models.drawer.credentialsSection')} />}
              actions={
                !isNewCustom && provider?.dynamic ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    icon={
                      <HelmxIcon
                        name="refresh-cw"
                        size={12}
                        className={asyncState.refreshingCatalog ? 'spin' : undefined}
                      />
                    }
                    onClick={() => void handleRefreshCatalog()}
                    disabled={asyncState.refreshingCatalog}
                    title={t('models.drawer.resyncTitle')}
                  >
                    {t(asyncState.refreshingCatalog ? 'models.refreshing' : 'models.refreshCatalog')}
                  </Button>
                ) : undefined
              }
            >
              <Stack direction="vertical" gap="md">
                {isNewCustom && (
                  <Field
                    label={t('models.custom.idLabel')}
                    htmlFor="model-drawer-custom-id"
                    required
                    error={visibleFieldErrors.customId}
                    layout="horizontal"
                  >
                    <Input
                      id="model-drawer-custom-id"
                      mono
                      invalid={Boolean(visibleFieldErrors.customId)}
                      value={draft.customId}
                      onChange={(e) => patchDraft({ customId: e.target.value })}
                      placeholder={t('models.custom.idPlaceholder')}
                      autoComplete="off"
                    />
                  </Field>
                )}
                {endpointEditable && (
                  <>
                    <Field
                      label={t('models.custom.labelLabel')}
                      htmlFor="model-drawer-custom-label"
                      layout="horizontal"
                    >
                      <Input
                        id="model-drawer-custom-label"
                        value={draft.customLabel}
                        onChange={(e) => patchDraft({ customLabel: e.target.value })}
                        placeholder={t('models.custom.labelPlaceholder')}
                        autoComplete="off"
                      />
                    </Field>
                    <Field
                      label={t('models.custom.protocolLabel')}
                      htmlFor="model-drawer-custom-protocol"
                      layout="horizontal"
                    >
                      <Select
                        value={draft.customProtocol}
                        options={protocolOptions}
                        inline={inline}
                        onChange={(e) =>
                          patchDraft({ customProtocol: e.target.value === 'anthropic' ? 'anthropic' : 'openai' })
                        }
                      />
                    </Field>
                  </>
                )}
                {!isNewCustom && provider?.pluginId ? (
                  <Field
                    label={t('models.apiKey')}
                    htmlFor={false}
                    hint={t('models.apiKey.pluginManagedHint')}
                    layout="horizontal"
                  >
                    <Stack direction="vertical" gap="xs">
                      <div className="provider-readonly-value" title={t('models.apiKey.pluginKeyTitle')}>
                        {t('models.apiKey.pluginManaged', { pluginId: provider.pluginId })}
                      </div>
                      {actions !== null && (
                        <div>
                          <Button
                            variant="secondary"
                            size="xs"
                            icon="puzzle"
                            onClick={() => actions.openTarget({ kind: 'plugins', pluginId: provider.pluginId! })}
                          >
                            {t('models.plugin.openSettings', { pluginId: provider.pluginId })}
                          </Button>
                        </div>
                      )}
                    </Stack>
                  </Field>
                ) : (
                  <Field
                    label={t('models.apiKey')}
                    htmlFor="model-drawer-api-key"
                    hint={
                      apiKeyHasOuterWhitespace
                        ? t('models.errors.apiKeyWhitespaceTrimHint')
                        : t('models.apiKey.secretHint')
                    }
                    error={visibleFieldErrors.apiKey}
                    layout="horizontal"
                  >
                    <Input
                      id="model-drawer-api-key"
                      type="password"
                      invalid={Boolean(visibleFieldErrors.apiKey)}
                      value={draft.apiKey}
                      onChange={(e) => patchDraft({ apiKey: e.target.value })}
                      autoComplete="off"
                      placeholder={t(
                        !isNewCustom && provider?.configured
                          ? 'models.apiKey.placeholderConfigured'
                          : 'models.apiKey.placeholderEnter',
                      )}
                    />
                  </Field>
                )}
                <Field
                  label={t('models.endpoint')}
                  htmlFor={endpointEditable ? 'model-drawer-base-url' : false}
                  hint={endpointHint}
                  error={visibleFieldErrors.baseUrl}
                  required={endpointEditable}
                  layout="horizontal"
                >
                  {endpointEditable ? (
                    <Input
                      id="model-drawer-base-url"
                      mono
                      invalid={Boolean(visibleFieldErrors.baseUrl)}
                      value={draft.baseUrl}
                      onChange={(e) => patchDraft({ baseUrl: e.target.value })}
                      placeholder={
                        provider?.baseUrl ||
                        (provider?.type === 'local'
                          ? 'http://127.0.0.1:11434'
                          : t('models.endpoint.defaultUrlPlaceholder'))
                      }
                    />
                  ) : (
                    <div
                      className="provider-readonly-value mono break-word selectable"
                      title={t('models.endpoint.readOnlyTitle')}
                    >
                      {provider?.baseUrl || '—'}
                    </div>
                  )}
                </Field>
                {endpointEditable && (
                  <Field
                    label={t('models.custom.modelsLabel')}
                    htmlFor="model-drawer-custom-models"
                    hint={t('models.custom.modelsHint')}
                    error={visibleFieldErrors.customModelsText}
                    required
                    layout="horizontal"
                  >
                    <Textarea
                      id="model-drawer-custom-models"
                      mono
                      invalid={Boolean(visibleFieldErrors.customModelsText)}
                      rows={4}
                      value={draft.customModelsText}
                      onChange={(e) => patchDraft({ customModelsText: e.target.value })}
                      placeholder={t('models.custom.modelsPlaceholder')}
                    />
                  </Field>
                )}
              </Stack>

              {!isNewCustom &&
                provider &&
                (canTestConnection ||
                  hasUnsavedConnectionEdits ||
                  provider.configured ||
                  (provider.custom === true && onDeleteCustomGateway !== undefined)) && (
                  <Stack direction="horizontal" gap="sm" align="center" justify="between" wrap>
                    <Stack direction="horizontal" gap="sm" align="center" wrap>
                      {canTestConnection && (
                        <Button
                          size="sm"
                          icon="activity"
                          pending={asyncState.testing}
                          onClick={() => void handleTest()}
                        >
                          {t(asyncState.testing ? 'models.test.testing' : 'models.test.action')}
                        </Button>
                      )}
                      {hasUnsavedConnectionEdits && !onTestConnection && (
                        <Button
                          size="sm"
                          variant="secondary"
                          icon="check"
                          disabled={asyncState.saving || asyncState.testing}
                          onClick={() => void handleSaveAndTest()}
                        >
                          {t('models.test.saveAndTest')}
                        </Button>
                      )}
                    </Stack>
                    <Stack direction="horizontal" gap="sm" align="center">
                      {provider.configured && !provider.pluginId && (
                        <Button
                          variant="danger"
                          size="sm"
                          icon="trash-2"
                          onClick={() => setConfirmDialog('credential')}
                          disabled={asyncState.deleting}
                        >
                          {t('models.credentials.delete')}
                        </Button>
                      )}
                      {provider.custom === true && onDeleteCustomGateway !== undefined && (
                        <Button
                          variant="danger"
                          size="sm"
                          icon="trash-2"
                          onClick={() => setConfirmDialog('gateway')}
                          disabled={asyncState.deleting}
                        >
                          {t('models.custom.deleteAction')}
                        </Button>
                      )}
                    </Stack>
                  </Stack>
                )}

              {!isNewCustom && provider && !canTestConnection && (
                <HelperText className="model-test-static-note">
                  {t('models.test.saveCredentialsToTest')}
                </HelperText>
              )}

              {asyncState.testResult && (
                <StatusCallout
                  tone={
                    asyncState.testResult.success
                      ? 'ok'
                      : asyncState.testResult.report?.status === 'unsupported' ||
                          asyncState.testResult.report?.status === 'model_unavailable'
                        ? 'warn'
                        : 'err'
                  }
                  role={asyncState.testResult.success ? 'status' : 'alert'}
                  selectable
                >
                  <Stack direction="vertical" gap="xs">
                    {asyncState.testResult.report && (
                      <Stack direction="horizontal" gap="xs" align="center" wrap>
                        <Badge tone={asyncState.testResult.report.reachable ? 'ok' : 'err'}>
                          {t(
                            asyncState.testResult.report.reachable
                              ? 'models.test.badgeReachable'
                              : 'models.test.badgeUnreachable',
                          )}
                        </Badge>
                        <Badge
                          tone={
                            asyncState.testResult.report.authenticated === true
                              ? 'ok'
                              : asyncState.testResult.report.authenticated === false
                                ? 'err'
                                : 'neutral'
                          }
                        >
                          {t(
                            asyncState.testResult.report.authenticated === true
                              ? 'models.test.badgeAuthOk'
                              : asyncState.testResult.report.authenticated === false
                                ? 'models.test.badgeAuthFailed'
                                : 'models.test.badgeAuthNone',
                          )}
                        </Badge>
                        {asyncState.testResult.report.status === 'unsupported' && (
                          <Badge tone="warn">{t('models.test.badgeUnsupported')}</Badge>
                        )}
                        {asyncState.testResult.report.modelCount !== undefined && (
                          <Badge tone={asyncState.testResult.report.modelCount > 0 ? 'neutral' : 'warn'}>
                            {asyncState.testResult.report.configuredModelCount !== undefined
                              ? t('models.test.badgeModelsMatched', {
                                  matched: asyncState.testResult.report.matchedConfiguredModels ?? 0,
                                  total: asyncState.testResult.report.configuredModelCount,
                                  remote: asyncState.testResult.report.modelCount,
                                })
                              : t('models.test.badgeModelsCount', {
                                  count: asyncState.testResult.report.modelCount,
                                })}
                          </Badge>
                        )}
                      </Stack>
                    )}
                    <span>
                      {asyncState.testResult.message}
                      {asyncState.testResult.latencyMs !== undefined &&
                        t('models.test.latency', { ms: asyncState.testResult.latencyMs })}
                    </span>
                    {testRemediation && <span className="text-xs text-muted">{testRemediation}</span>}
                  </Stack>
                </StatusCallout>
              )}
            </Card>

            {!isNewCustom && provider && (
              <>
                <PluginSlot
                  ownerPluginId="builtin:model"
                  name={MODEL_PROVIDER_DETAIL_SECTION_SLOT}
                  slotProps={
                    {
                      providerId: provider.id,
                      ...(provider.pluginId ? { pluginId: provider.pluginId } : {}),
                      isDynamic: provider.dynamic === true,
                      isNew: false,
                    } satisfies ModelProviderDetailSlotProps
                  }
                />
                <Card
                  variant="subtle"
                  title={<SectionTitle icon="cpu" size={14} label={t('models.models.section')} />}
                  actions={
                    <Badge tone="neutral" mono className="tabular-nums">
                      {t('models.models.countBadge', { enabled: enabledCount, total: draft.models.length })}
                    </Badge>
                  }
                >
                  <HelperText>
                    {t(filterEligible ? 'models.models.hint' : 'models.models.filterRequiresConfig')}
                  </HelperText>
                  {draft.models.length === 0 ? (
                    <HelperText>
                      {t(provider.dynamic ? 'models.models.emptyDynamic' : 'models.models.emptyStatic')}
                    </HelperText>
                  ) : (
                    <div className="models model-chips-container flex-col">
                      <div className="mbulk model-chips-toolbar flex-row flex-wrap">
                        <SearchBox
                          size="sm"
                          className="flex-1"
                          inputRef={modelFilterInputRef}
                          value={catalogView.filter}
                          onChange={(filter) => setCatalogView((p) => ({ ...p, filter }))}
                          clearOnEscape={catalogView.filter !== ''}
                          placeholder={t('models.models.filterPlaceholder')}
                          ariaLabel={t('models.models.filterAria')}
                        />
                        <div className="model-chips-actions flex-row">
                          {(
                            [
                              [
                                true,
                                'models.models.enableMatchesTitle',
                                'models.models.enableMatches',
                                'models.models.enableAll',
                              ],
                              [
                                false,
                                'models.models.disableMatchesTitle',
                                'models.models.disableMatches',
                                'models.models.disableAll',
                              ],
                            ] as const
                          ).map(([enabled, matchTitle, matchLabel, allLabel]) => (
                            <Button
                              key={String(enabled)}
                              variant="secondary"
                              size="sm"
                              disabled={!filterEligible}
                              onClick={() => setModelsEnabled(matchedIds, enabled)}
                              title={t(hasModelFilter ? matchTitle : allLabel)}
                            >
                              {hasModelFilter ? t(matchLabel, { count: filteredModels.length }) : t(allLabel)}
                            </Button>
                          ))}
                        </div>
                      </div>
                      <ToggleChipGroup
                        className={`mchips${catalogView.expanded ? ' is-expanded' : ''}`}
                        label={t('models.models.selectAria')}
                      >
                        {visibleModels.length === 0 ? (
                          <HelperText>{t('models.models.noMatches')}</HelperText>
                        ) : (
                          visibleModels.map((model) => (
                            <ToggleChip
                              key={model.id}
                              role="checkbox"
                              aria-checked={Boolean(model.enabled)}
                              size="xs"
                              selected={Boolean(model.enabled)}
                              disabled={!filterEligible}
                              onClick={() =>
                                setDraft((p) => ({
                                  ...p,
                                  models: p.models.map((m) => (m.id === model.id ? { ...m, enabled: !m.enabled } : m)),
                                }))
                              }
                              title={t(
                                model.enabled ? 'models.models.chipTitleDisable' : 'models.models.chipTitleEnable',
                                { name: model.name, id: model.id },
                              )}
                            >
                              <span>{model.name}</span>
                              {model.tags?.map((tag) => (
                                <Badge key={tag} tone="neutral">{tag}</Badge>
                              ))}
                            </ToggleChip>
                          ))
                        )}
                      </ToggleChipGroup>
                      {draft.models.length > 12 && (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="mchips-fold w-full"
                          aria-expanded={catalogView.expanded}
                          onClick={() => setCatalogView((p) => ({ ...p, expanded: !p.expanded }))}
                          title={t(catalogView.expanded ? 'models.models.collapseList' : 'models.models.expandAll')}
                        >
                          <span>
                            {catalogView.expanded
                              ? t('models.models.collapseList')
                              : hiddenModelCount > 0
                                ? t('models.models.expandAllHidden', { count: hiddenModelCount })
                                : t('models.models.expandAll')}
                          </span>
                          <HelmxIcon name={catalogView.expanded ? 'chevron-up' : 'chevron-down'} size={12} />
                        </Button>
                      )}
                    </div>
                  )}
                  {(defaultCandidates.length > 0 || currentDefaultBelongsHere || actions !== null) && (
                    <div className="model-drawer-default-bar">
                      <div className="model-drawer-default-bar-head">
                        <span className="model-drawer-default-bar-title">{t('models.drawer.defaultModelTitle')}</span>
                        {currentDefaultBelongsHere && modelDefaults?.defaultModel && (
                          <Badge tone="ok" mono>
                            {t('models.drawer.currentGlobalDefault', { model: modelDefaults.defaultModel })}
                          </Badge>
                        )}
                      </div>
                      {defaultCandidates.length > 0 && (
                        <Stack direction="horizontal" gap="sm" align="center" wrap>
                          <Select
                            className="flex-1 mono"
                            size="sm"
                            inline={inline}
                            aria-label={t('models.drawer.defaultSelectAria')}
                            value={resolvedSelectedDefaultId}
                            options={defaultSelectOptions}
                            onChange={(e) => setSelectedDefaultId(e.target.value)}
                          />
                          <Button
                            variant="secondary"
                            size="sm"
                            icon="check"
                            pending={asyncState.settingDefault}
                            disabled={
                              resolvedSelectedDefaultId === '' ||
                              resolvedSelectedDefaultId === modelDefaults?.defaultModel
                            }
                            onClick={() => void handleSetAsDefault()}
                          >
                            {t('models.drawer.setDefaultAction')}
                          </Button>
                        </Stack>
                      )}
                      {actions !== null && (
                        <div>
                          <Button
                            variant="inline"
                            size="xs"
                            icon="sliders"
                            onClick={() => actions.openTarget({ kind: 'models', tab: 'defaults' })}
                          >
                            {t('models.drawer.openDefaultsLink')}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </Card>
              </>
            )}
          </>
        )}
      </DetailDrawer>

      <ConfirmDialog
        open={confirmDialog !== 'none'}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmDialog('none')
        }}
        title={t(isGatewayConfirm ? 'models.custom.deleteConfirmTitle' : 'models.confirm.title')}
        description={t(isGatewayConfirm ? 'models.custom.deleteConfirmBody' : 'models.confirm.body', {
          name: provider?.name ?? provider?.id ?? t('models.confirm.thisProvider'),
        })}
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
