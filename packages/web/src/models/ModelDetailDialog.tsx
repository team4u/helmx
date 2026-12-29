import React, { useMemo, useRef, useState } from 'react'
import { useEditorSections } from '../ui/use-editor-sections.js'
import { MODEL_PROVIDER_DETAIL_SECTION_SLOT, type ModelProviderDetailSlotProps, type ModelProviderTestResult } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import {
  Badge, Button, Card, ConfirmDialog, EditorActions, ModalDialog, EmptyState, Field, HelperText,
  HelmxIcon, Input, MonoId, SearchBox, Select, Stack, Textarea, ToggleChip, ToggleChipGroup, useModelDisplay,
} from '@helmx/ui'
import { GuidedStepStrip, StatusCallout } from '../centers/CenterPrimitives.js'
import { notify, useDialogTasks, useEscClearInput, useOptionalModelDefaults } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { assetsApi, coreRpc, type ModelDescriptor } from '../lib/api.js'
import { useOptionalModels, useOptionalStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import { DiscardChangesDialog } from '../ui/ResourceEditorDialogs.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'
import { mergeUneditedFields } from '../ui/use-resource-editor.js'
import {
  buildProviderSetupSteps, isProviderFilterEligible, listProviderDefaultCandidates,
  parseCustomModelIds, resolveKnownModelProviderId, resolveModelErrorRemediation,
  validateProviderDialogDraft, type ProviderItem, type ProviderModelItem,
} from './model-center-model.js'

const CHIP_RENDER_LIMIT = 80

export interface ProviderSavePayload {
  apiKey?: string; baseUrl?: string; label?: string; protocol?: 'openai' | 'anthropic'
  customModelIds?: string[]; models?: ProviderModelItem[]
}
export interface CustomGatewayCreateInput {
  id: string; label?: string; protocol: 'openai' | 'anthropic'; baseUrl: string; models: string[]; apiKey?: string
}
export interface ModelDetailDialogProps {
  provider: ProviderItem | null; isNewCustom?: boolean; existingProviderIds?: ReadonlyArray<string>
  initialSuccess?: string; open: boolean; onClose: () => void; inline?: boolean; availableModels?: ModelDescriptor[]
  onSave?: (providerId: string, data: ProviderSavePayload) => Promise<void> | void
  onCreateCustomGateway?: (input: CustomGatewayCreateInput, isCurrent: () => boolean) => Promise<void> | void
  onDeleteCustomGateway?: (providerId: string, isCurrent: () => boolean) => Promise<void> | void
  onTestConnection?: (providerId: string, baseUrl?: string) => Promise<{ success: boolean; latencyMs?: number; message?: string }>
  /** Center-owned navigation (keeps split / right-stage panel semantics for in-center and cross-center jumps); falls back to raw `openTarget`. */
  navigate?: (target: ResolvedTarget) => void
}

interface ProviderTestResult { success: boolean; latencyMs?: number; message?: string; report?: ModelProviderTestResult }
interface ProviderDraft {
  customId: string; customLabel: string; customProtocol: 'openai' | 'anthropic'
  customModelsText: string; apiKey: string; baseUrl: string; models: ProviderModelItem[]
}
type ProviderBusyFlag = 'testing' | 'refreshingCatalog' | 'deleting' | 'saving' | 'settingDefault'
interface ProviderAsyncState {
  testResult: ProviderTestResult | null; saveError: string | null; success: string | null
}
const INITIAL_ASYNC: ProviderAsyncState = {
  testResult: null, saveError: null, success: null,
}

const toInitialDraft = (provider: ProviderItem | null, isNewCustom: boolean): ProviderDraft =>
  isNewCustom || !provider
    ? { customId: '', customLabel: '', customProtocol: 'openai', customModelsText: '', apiKey: '', baseUrl: '', models: [] }
    : {
        customId: provider.id, customLabel: provider.name ?? '', customProtocol: provider.protocol ?? 'openai',
        customModelsText: (provider.gatewayModels ?? provider.models?.map((m) => m.id) ?? []).join('\n'),
        apiKey: '', baseUrl: provider.baseUrl ?? '', models: provider.models ? provider.models.map((m) => ({ ...m })) : [],
      }

function refreshDraft(draft: ProviderDraft, baseline: ProviderDraft, next: ProviderDraft): ProviderDraft {
  const merged = mergeUneditedFields(draft, baseline, next)
  const changes = new Map(draft.models.filter((model, i) => model.enabled !== baseline.models[i]?.enabled).map(model => [model.id, model.enabled]))
  merged.models = next.models.map(model => ({ ...model, enabled: changes.get(model.id) ?? model.enabled }))
  return merged
}

export function ModelDetailDialog(props: ModelDetailDialogProps): React.JSX.Element {
  return <ProviderEditor key={JSON.stringify([props.open, props.isNewCustom ?? false, props.provider?.id])} {...props} />
}

function ProviderEditor({
  provider, isNewCustom = false, existingProviderIds = [], initialSuccess, open, onClose, inline = false,
  availableModels, onSave, onCreateCustomGateway, onDeleteCustomGateway, onTestConnection, navigate,
}: ModelDetailDialogProps): React.JSX.Element {
  const storeModels = useOptionalModels()
  const modelDefaults = useOptionalModelDefaults()
  const actions = useOptionalStoreActions()
  const { t } = useWebLocale()
  const { pending, execute } = useDialogTasks<ProviderBusyFlag>('provider')
  const sections = useEditorSections()
  const busy = pending.size > 0 || sections.busy
  const locked = pending.has('saving') || pending.has('deleting') || sections.busy
  const connectionLocked = locked || pending.has('testing')
  const displayModel = useModelDisplay()
  const catalogModels = availableModels ?? storeModels ?? []
  const [form, setForm] = useState(() => {
    const draft = toInitialDraft(provider, isNewCustom)
    return { provider, draft, baseline: draft }
  })
  const { draft, baseline } = form
  if (provider !== form.provider) {
    const next = toInitialDraft(provider, isNewCustom)
    setForm({ provider, draft: refreshDraft(draft, baseline, next), baseline: next })
  }
  const [asyncState, setAsyncState] = useState<ProviderAsyncState>({ ...INITIAL_ASYNC, success: initialSuccess ?? null })
  const [confirmDialog, setConfirmDialog] = useState<'none' | 'credential' | 'gateway' | { discardTo?: ResolvedTarget }>('none')
  const [catalogView, setCatalogView] = useState({ filter: '', expanded: false })
  const [submitAttempted, setSubmitAttempted] = useState(false)
  const [selectedDefaultId, setSelectedDefaultId] = useState('')
  const modelFilterInputRef = useRef<HTMLInputElement | null>(null)

  const endpointEditable = isNewCustom || provider?.custom === true
  const canTestConnection = Boolean(!isNewCustom && provider && (onTestConnection || provider.dynamic || provider.configured || provider.custom === true))
  const hasUnsavedConnectionEdits = !isNewCustom && provider && (draft.apiKey !== '' || (provider.custom && (
    draft.baseUrl !== baseline.baseUrl || draft.customProtocol !== baseline.customProtocol || draft.customModelsText !== baseline.customModelsText)))
  const filterEligible = isProviderFilterEligible(provider, catalogModels)

  const dirty = draft.apiKey !== baseline.apiKey || draft.baseUrl !== baseline.baseUrl || draft.customId !== baseline.customId ||
    draft.customLabel !== baseline.customLabel || draft.customProtocol !== baseline.customProtocol || draft.customModelsText !== baseline.customModelsText ||
    draft.models.some((model, index) => model.enabled !== baseline.models[index]?.enabled)
  const saveDisabled = !dirty || busy || confirmDialog !== 'none' || (isNewCustom ? !onCreateCustomGateway : !provider)
  const leave = (target?: ResolvedTarget) => {
    if (!target) onClose()
    else if (navigate) navigate(target)
    else actions?.openTarget(target)
  }
  const requestLeave = (target?: ResolvedTarget) => {
    if (locked) return
    if (dirty || sections.dirty) setConfirmDialog({ discardTo: target })
    else leave(target)
  }
  const requestClose = () => requestLeave()

  const runOp = (kind: ProviderBusyFlag, task: (current: () => boolean) => Promise<void>) =>
    execute(kind, async (current) => {
      setAsyncState((prev) => ({ testResult: kind === 'testing' ? null : prev.testResult, saveError: null, success: null }))
      await task(current)
    }, (saveError) => {
      if (kind === 'deleting') setConfirmDialog('none')
      setAsyncState((prev) => ({ ...prev, saveError }))
    })

  const reportSuccess = (isCurrent: () => boolean, message: string) => {
    if (isCurrent()) setAsyncState((p) => ({ ...p, success: message }))
    else notify(actions?.pushNotice, 'success', message)
  }

  const patchDraft = (p: Partial<ProviderDraft>) => {
    setAsyncState(prev => ({ ...INITIAL_ASYNC, testResult: p.models ? prev.testResult : null }))
    setForm(prev => ({ ...prev, draft: { ...prev.draft, ...p } }))
  }
  const setModelsEnabled = (ids: ReadonlySet<string> | null, enabled: boolean) =>
    patchDraft({ models: draft.models.map(m => ids === null || ids.has(m.id) ? { ...m, enabled } : m) })

  const handleTest = async () => {
    if (!provider) return
    const targetId = provider.id
    await runOp('testing', async (isCurrent) => {
      let next: ProviderTestResult
      if (onTestConnection) next = await onTestConnection(targetId, draft.baseUrl.trim() || undefined)
      else {
        const report = await assetsApi.testProvider(targetId)
        next = { success: report.ok, latencyMs: report.latencyMs, message: report.message, report }
      }
      if (!isCurrent()) return
      if (next.success && provider.dynamic) {
        await actions?.refreshAssets?.().catch(() => {})
        if (!isCurrent()) return
        if (onTestConnection && !next.message) {
          const count = catalogModels.filter((m) => m.provider.toLowerCase() === targetId.toLowerCase() && m.available).length
          next = { ...next, message: count > 0 ? t('models.test.okWithCount', { count }) : t('models.test.ok') }
        }
      }
      setAsyncState((p) => ({ ...p, testResult: next }))
    })
  }

  const draftValidation = useMemo(() => validateProviderDialogDraft({
    isNewCustom, isCustom: provider?.custom === true, providerId: provider?.id,
    customId: draft.customId, baseUrl: draft.baseUrl, customModelsText: draft.customModelsText,
    apiKey: draft.apiKey, existingIds: existingProviderIds,
  }, t), [isNewCustom, provider?.custom, provider?.id, draft.customId, draft.baseUrl, draft.customModelsText, draft.apiKey, existingProviderIds, t])

  const handleSaveProvider = async (): Promise<boolean> => {
    if (saveDisabled) return false
    setSubmitAttempted(true)
    if (draftValidation.firstError !== null) { setAsyncState((p) => ({ ...p, saveError: draftValidation.firstError })); return false }
    if (isNewCustom) {
      if (!onCreateCustomGateway) return false
      return runOp('saving', async (isCurrent) => {
        await onCreateCustomGateway({
          id: draft.customId.trim().toLowerCase(), label: draft.customLabel.trim() || undefined,
          protocol: draft.customProtocol, baseUrl: draft.baseUrl.trim(),
          models: parseCustomModelIds(draft.customModelsText), apiKey: draft.apiKey.trim() || undefined,
        }, isCurrent)
      })
    }
    if (!provider) return false
    return runOp('saving', async (isCurrent) => {
      if (onSave) {
        await onSave(provider.id, {
          apiKey: draft.apiKey.trim() || undefined, baseUrl: draft.baseUrl.trim() || undefined,
          ...(provider.custom === true ? { label: draft.customLabel.trim(), protocol: draft.customProtocol, customModelIds: parseCustomModelIds(draft.customModelsText) } : {}),
          ...(filterEligible ? { models: draft.models } : {}),
        })
      } else if (draft.apiKey.trim()) {
        await assetsApi.setCredential(provider.id, draft.apiKey.trim())
        await actions?.refreshAssets?.()
      } else return
      if (isCurrent()) {
        // The key is write-only. Do not keep it as a baseline or resend it on later model changes.
        setForm(current => {
          const saved = { ...current.draft, apiKey: '' }
          return { ...current, baseline: saved, draft: saved }
        })
        setSubmitAttempted(false)
      }
      reportSuccess(isCurrent, t('models.notice.providerUpdated', { name: (provider.custom && draft.customLabel.trim()) || provider.name || provider.id }))
    })
  }

  const handleConfirmDelete = async () => {
    if (!provider) return
    if (confirmDialog === 'gateway') {
      if (provider.custom !== true || !onDeleteCustomGateway) return
      await runOp('deleting', async (isCurrent) => { await onDeleteCustomGateway(provider.id, isCurrent); if (isCurrent()) setConfirmDialog('none') })
      return
    }
    if (confirmDialog !== 'credential') return
    await runOp('deleting', async (isCurrent) => {
      await coreRpc.call('credentials.delete', { id: provider.id })
      if (isCurrent()) patchDraft({ apiKey: '' })
      await actions?.refreshAssets?.()
      reportSuccess(isCurrent, t('models.notice.secretDeleted', { name: provider.name }))
      if (isCurrent()) setConfirmDialog('none')
    })
  }

  const handleRefreshCatalog = async () => {
    if (!provider) return
    await runOp('refreshingCatalog', async (isCurrent) => {
      const res = await assetsApi.refreshModels([provider.id])
      await actions?.refreshAssets?.()
      const err = res.errors?.[provider.id]
      if (err || res.aborted) {
        if (isCurrent()) setAsyncState((p) => ({ ...p, saveError: err || t('models.refresh.cancelled') }))
      } else reportSuccess(isCurrent, t('models.notice.catalogResynced', { name: provider.name }))
    })
  }

  const enabledCount = useMemo(() => draft.models.reduce((s, m) => s + (m.enabled ? 1 : 0), 0), [draft.models])
  const filteredModels = useMemo(() => draft.models.filter((m) => matchesNormalizedQuery(catalogView.filter, [m.id, m.name, ...(m.tags ?? [])])), [draft.models, catalogView.filter])
  const hasModelFilter = catalogView.filter.trim() !== ''
  const visibleModels = hasModelFilter || catalogView.expanded ? filteredModels : filteredModels.slice(0, CHIP_RENDER_LIMIT)
  const hiddenModelCount = filteredModels.length - visibleModels.length
  const matchedIds = useMemo(() => (hasModelFilter ? new Set(filteredModels.map((m) => m.id)) : null), [hasModelFilter, filteredModels])
  const handleEscape = useEscClearInput(modelFilterInputRef, catalogView.filter, () => setCatalogView((p) => ({ ...p, filter: '' })))
  const visibleFieldErrors = submitAttempted ? draftValidation.fieldErrors : {}
  const apiKeyHasOuterWhitespace = draft.apiKey !== '' && draft.apiKey.trim() !== '' && draft.apiKey !== draft.apiKey.trim()

  const defaultCandidates = useMemo(() => listProviderDefaultCandidates(provider, draft.models, catalogModels), [provider, draft.models, catalogModels])
  const currentDefaultBelongsHere = provider !== null && resolveKnownModelProviderId(modelDefaults?.defaultModel, catalogModels, modelDefaults?.modelTiers)?.toLowerCase() === provider.id.toLowerCase()
  const resolvedSelectedDefaultId = selectedDefaultId !== '' && defaultCandidates.some((c) => c.id === selectedDefaultId)
    ? selectedDefaultId : (currentDefaultBelongsHere ? modelDefaults?.defaultModel : undefined) ?? defaultCandidates[0]?.id ?? ''
  const setupSteps = useMemo(() => buildProviderSetupSteps({
    hasSelectedProvider: Boolean(provider || isNewCustom), providerConfigured: Boolean(provider?.configured),
    hasModelsSynced: Boolean(asyncState.testResult?.success) || (Boolean(provider?.configured) && (draft.models.length > 0 || defaultCandidates.length > 0)),
    hasDefaultModel: currentDefaultBelongsHere,
  }, t), [provider, isNewCustom, asyncState.testResult?.success, draft.models.length, defaultCandidates.length, currentDefaultBelongsHere, modelDefaults?.defaultModel, t])

  const canDeleteCredential = !isNewCustom && provider?.configured && !provider.pluginId
  const canDeleteGateway = !isNewCustom && provider?.custom && onDeleteCustomGateway !== undefined
  const report = asyncState.testResult?.report
  const testRemediation = asyncState.testResult && !asyncState.testResult.success ? resolveModelErrorRemediation(asyncState.testResult.message ?? '', t) : undefined

  return (
    <>
      <ModalDialog size="lg"
        open={open} inline={inline} closeWatcher={false} dirty={dirty || sections.dirty} closeDisabled={locked} onClose={requestClose} initialFocus="first-field" onEscapeKeyDown={handleEscape}
        onSubmit={() => { void handleSaveProvider() }}
        title={isNewCustom ? t('models.custom.drawerTitle') : provider?.name || t('models.drawer.titleFallback')}
        titleExtra={!isNewCustom && (
          <>
            <Badge tone={provider?.configured ? 'ok' : 'neutral'}>{t(provider?.configured ? 'status.configured' : 'status.notConfigured')}</Badge>
            {provider?.dynamic && <Badge tone="neutral">{t('models.dynamicSyncBadge')}</Badge>}
            {provider?.custom && <Badge tone="neutral">{t('models.customBadge')}</Badge>}
          </>
        )}
        meta={!isNewCustom && provider?.id ? <MonoId value={provider.id} /> : undefined}
        aria-label={isNewCustom ? t('models.custom.drawerTitle') : provider ? t('models.drawer.ariaSelected', { name: provider.name }) : t('models.drawer.ariaDefault')}
        closeLabel={t('common.close')}
        footer={
          <EditorActions busy={busy} saving={pending.has('saving')} onSave={handleSaveProvider} saveDisabled={saveDisabled}
            remove={canDeleteCredential || canDeleteGateway ? {
              label: t(canDeleteCredential ? 'models.credentials.delete' : 'models.custom.deleteAction'),
              onClick: () => setConfirmDialog(canDeleteCredential ? 'credential' : 'gateway'),
            } : undefined}
            saveLabel={t(pending.has('saving') ? 'models.saving' : isNewCustom ? 'models.custom.createAction' : 'common.save')}
            onCancel={requestClose} cancelLabel={t('common.cancel')}
            leading={<>
              {canDeleteCredential && canDeleteGateway && <Button variant="danger" size="sm" icon="trash-2" onClick={() => setConfirmDialog('gateway')} disabled={busy}>{t('models.custom.deleteAction')}</Button>}
              {asyncState.saveError
                ? <StatusCallout tone="err" breakWord remediation={resolveModelErrorRemediation(asyncState.saveError, t)}>{asyncState.saveError}</StatusCallout>
                : asyncState.success && <StatusCallout tone="ok" role="status">{asyncState.success}</StatusCallout>}
            </>} />
        }
      >
        {!isNewCustom && !provider ? <EmptyState title={t('models.drawer.noSelection')} /> : (
          <Stack gap="md">
            <GuidedStepStrip steps={setupSteps} ariaLabel={t('models.guide.ariaLabel')} />
            {endpointEditable && (
              <Card variant="subtle" title={t('models.custom.section')}>
                <Stack gap="md">
                  {isNewCustom && (
                    <Field label={t('models.custom.idLabel')} htmlFor="model-drawer-custom-id" required error={visibleFieldErrors.customId}>
                      <Input id="model-drawer-custom-id" mono disabled={locked} invalid={Boolean(visibleFieldErrors.customId)} value={draft.customId} onChange={(e) => patchDraft({ customId: e.target.value })} placeholder={t('models.custom.idPlaceholder')} autoComplete="off" />
                    </Field>
                  )}
                  <Field label={t('models.custom.labelLabel')} htmlFor="model-drawer-custom-label">
                    <Input id="model-drawer-custom-label" disabled={locked} value={draft.customLabel} onChange={(e) => patchDraft({ customLabel: e.target.value })} placeholder={t('models.custom.labelPlaceholder')} autoComplete="off" />
                  </Field>
                  <Field label={t('models.custom.protocolLabel')} htmlFor="model-drawer-custom-protocol">
                    <Select id="model-drawer-custom-protocol" disabled={connectionLocked} value={draft.customProtocol} inline={inline} options={[{ value: 'openai', label: t('models.custom.protocolOpenai') }, { value: 'anthropic', label: t('models.custom.protocolAnthropic') }]} onChange={(e) => patchDraft({ customProtocol: e.target.value === 'anthropic' ? 'anthropic' : 'openai' })} />
                  </Field>
                  <Field label={t('models.custom.modelsLabel')} htmlFor="model-drawer-custom-models" hint={t('models.custom.modelsHint')} error={visibleFieldErrors.customModelsText} required>
                    <Textarea id="model-drawer-custom-models" mono disabled={connectionLocked} invalid={Boolean(visibleFieldErrors.customModelsText)} rows={4} value={draft.customModelsText} onChange={(e) => patchDraft({ customModelsText: e.target.value })} placeholder={t('models.custom.modelsPlaceholder')} />
                  </Field>
                </Stack>
              </Card>
            )}
            <Card variant="subtle" title={t('models.drawer.credentialsSection')}>
              <Stack gap="md">
                {!isNewCustom && provider?.pluginId ? (
                  <Field label={t('models.apiKey')} htmlFor={false} hint={t('models.apiKey.pluginManagedHint')}>
                    <Stack direction="vertical" gap="xs">
                      <div className="provider-readonly-value" title={t('models.apiKey.pluginKeyTitle')}>{t('models.apiKey.pluginManaged', { pluginId: provider.pluginId })}</div>
                      {actions !== null && <div><Button variant="secondary" size="sm" disabled={locked} icon="puzzle" onClick={() => requestLeave({ kind: 'plugins', pluginId: provider.pluginId! })}>{t('models.plugin.openSettings', { pluginId: provider.pluginId })}</Button></div>}
                    </Stack>
                  </Field>
                ) : (
                  <Field label={t('models.apiKey')} htmlFor="model-drawer-api-key" hint={t(apiKeyHasOuterWhitespace ? 'models.errors.apiKeyWhitespaceTrimHint' : 'models.apiKey.secretHint')} error={visibleFieldErrors.apiKey}>
                    <Input id="model-drawer-api-key" type="password" disabled={connectionLocked} invalid={Boolean(visibleFieldErrors.apiKey)} value={draft.apiKey} onChange={(e) => patchDraft({ apiKey: e.target.value })} autoComplete="off" placeholder={t(!isNewCustom && provider?.configured ? 'models.apiKey.placeholderConfigured' : 'models.apiKey.placeholderEnter')} />
                  </Field>
                )}
                <Field label={t('models.endpoint')} htmlFor={endpointEditable ? 'model-drawer-base-url' : false} hint={endpointEditable ? t('models.endpoint.hintCustom') : provider?.pluginId ? t('models.endpoint.hintPlugin', { pluginId: provider.pluginId }) : t('models.endpoint.hintBuiltIn')} error={visibleFieldErrors.baseUrl} required={endpointEditable}>
                  {endpointEditable ? (
                    <Input id="model-drawer-base-url" mono disabled={connectionLocked} invalid={Boolean(visibleFieldErrors.baseUrl)} value={draft.baseUrl} onChange={(e) => patchDraft({ baseUrl: e.target.value })} placeholder={provider?.baseUrl || (provider?.type === 'local' ? 'http://127.0.0.1:11434' : t('models.endpoint.defaultUrlPlaceholder'))} />
                  ) : (
                    <div className="provider-readonly-value mono break-word selectable" title={t('models.endpoint.readOnlyTitle')}>{provider?.baseUrl || '—'}</div>
                  )}
                </Field>
                {!isNewCustom && !canTestConnection && <HelperText>{t('models.test.saveCredentialsToTest')}</HelperText>}
                {canTestConnection && hasUnsavedConnectionEdits && !onTestConnection && <HelperText>{t('models.test.savedHint')}</HelperText>}
                {(canTestConnection || hasUnsavedConnectionEdits) && (
                  <Stack direction="horizontal" gap="sm" align="center" wrap>
                    {canTestConnection && <Button size="sm" icon="activity" disabled={busy} pending={pending.has('testing')} onClick={() => void handleTest()}>{t(pending.has('testing') ? 'models.test.testing' : 'models.test.action')}</Button>}
                    {hasUnsavedConnectionEdits && !onTestConnection && (
                      <Button size="sm" icon="check" disabled={saveDisabled} onClick={async () => { if (await handleSaveProvider()) await handleTest() }}>
                        {t('models.test.saveAndTest')}
                      </Button>
                    )}
                  </Stack>
                )}
              </Stack>

              {asyncState.testResult && (
                <StatusCallout tone={asyncState.testResult.success ? 'ok' : report?.status === 'unsupported' || report?.status === 'model_unavailable' ? 'warn' : 'err'} role={asyncState.testResult.success ? 'status' : 'alert'} selectable>
                  <Stack direction="vertical" gap="xs">
                    {report && (
                      <Stack direction="horizontal" gap="xs" align="center" wrap>
                        <Badge tone={report.reachable ? 'ok' : 'err'}>{t(report.reachable ? 'models.test.badgeReachable' : 'models.test.badgeUnreachable')}</Badge>
                        <Badge tone={report.authenticated === true ? 'ok' : report.authenticated === false ? 'err' : 'neutral'}>{t(report.authenticated === true ? 'models.test.badgeAuthOk' : report.authenticated === false ? 'models.test.badgeAuthFailed' : 'models.test.badgeAuthNone')}</Badge>
                        {report.status === 'unsupported' && <Badge tone="warn">{t('models.test.badgeUnsupported')}</Badge>}
                        {report.modelCount !== undefined && (
                          <Badge tone={report.modelCount > 0 ? 'neutral' : 'warn'}>
                            {report.configuredModelCount !== undefined
                              ? t('models.test.badgeModelsMatched', { matched: report.matchedConfiguredModels ?? 0, total: report.configuredModelCount, remote: report.modelCount })
                              : t('models.test.badgeModelsCount', { count: report.modelCount })}
                          </Badge>
                        )}
                      </Stack>
                    )}
                    <span>{asyncState.testResult.message}{asyncState.testResult.latencyMs !== undefined && t('models.test.latency', { ms: asyncState.testResult.latencyMs })}</span>
                    {testRemediation && <span className="text-xs text-muted">{testRemediation}</span>}
                  </Stack>
                </StatusCallout>
              )}
            </Card>

            {!isNewCustom && provider && (
              <>
                <PluginSlot ownerPluginId="builtin:model" name={MODEL_PROVIDER_DETAIL_SECTION_SLOT} slotProps={{ providerId: provider.id, ...(provider.pluginId ? { pluginId: provider.pluginId } : {}), isDynamic: provider.dynamic === true, isNew: false, registerEditSection: sections.registerEditSection } satisfies ModelProviderDetailSlotProps} />
                <Card variant="subtle" title={t('models.models.section')} subtitle={t(filterEligible ? 'models.models.hint' : 'models.models.filterRequiresConfig')}
                  actions={provider.dynamic && (
                    <Button variant="ghost" size="sm" icon="refresh-cw" pending={pending.has('refreshingCatalog')} onClick={() => void handleRefreshCatalog()} disabled={busy} title={t('models.drawer.resyncTitle')}>
                      {t(pending.has('refreshingCatalog') ? 'models.refreshing' : 'models.refreshCatalog')}
                    </Button>
                  )}>
                  {draft.models.length === 0 ? <HelperText>{t(provider.dynamic ? 'models.models.emptyDynamic' : 'models.models.emptyStatic')}</HelperText> : (
                    <Stack gap="md">
                      <div className="mbulk model-chips-toolbar flex-row flex-wrap">
                        <Badge tone="neutral" mono className="tabular-nums">{t('models.models.countBadge', { enabled: enabledCount, total: draft.models.length })}</Badge>
                        <SearchBox size="sm" className="flex-1" inputRef={modelFilterInputRef} value={catalogView.filter} onChange={(filter) => setCatalogView((p) => ({ ...p, filter }))} clearOnEscape={catalogView.filter !== ''} placeholder={t('models.models.filterPlaceholder')} ariaLabel={t('models.models.filterAria')} />
                        <div className="model-chips-actions flex-row">
                          {([[true, 'models.models.enableMatchesTitle', 'models.models.enableMatches', 'models.models.enableAll'], [false, 'models.models.disableMatchesTitle', 'models.models.disableMatches', 'models.models.disableAll']] as const).map(([enabled, matchTitle, matchLabel, allLabel]) => (
                            <Button key={String(enabled)} variant="secondary" size="sm" disabled={locked || !filterEligible} onClick={() => setModelsEnabled(matchedIds, enabled)} title={t(hasModelFilter ? matchTitle : allLabel)}>
                              {hasModelFilter ? t(matchLabel, { count: filteredModels.length }) : t(allLabel)}
                            </Button>
                          ))}
                        </div>
                      </div>
                      <ToggleChipGroup className={`mchips${catalogView.expanded ? ' is-expanded' : ''}`} label={t('models.models.selectAria')}>
                        {visibleModels.length === 0 ? <HelperText>{t('models.models.noMatches')}</HelperText> : visibleModels.map((model) => (
                          <ToggleChip key={model.id} role="checkbox" aria-checked={Boolean(model.enabled)} size="xs" selected={Boolean(model.enabled)} disabled={locked || !filterEligible}
                            onClick={() => setModelsEnabled(new Set([model.id]), !model.enabled)}
                            title={t(model.enabled ? 'models.models.chipTitleDisable' : 'models.models.chipTitleEnable', { name: model.name, id: model.id })}>
                            <span>{model.name}</span>
                            {model.tags?.map((tag) => <Badge key={tag} tone="neutral">{tag}</Badge>)}
                          </ToggleChip>
                        ))}
                      </ToggleChipGroup>
                      {draft.models.length > 12 && (
                        <Button variant="secondary" size="sm" className="mchips-fold w-full" aria-expanded={catalogView.expanded} onClick={() => setCatalogView((p) => ({ ...p, expanded: !p.expanded }))} title={t(catalogView.expanded ? 'models.models.collapseList' : 'models.models.expandAll')}>
                          <span>{catalogView.expanded ? t('models.models.collapseList') : hiddenModelCount > 0 ? t('models.models.expandAllHidden', { count: hiddenModelCount }) : t('models.models.expandAll')}</span>
                          <HelmxIcon name={catalogView.expanded ? 'chevron-up' : 'chevron-down'} size={12} />
                        </Button>
                      )}
                    </Stack>
                  )}
                </Card>
                {(defaultCandidates.length > 0 || currentDefaultBelongsHere || actions !== null) && (
                  <Card variant="subtle" title={t('models.drawer.defaultModelTitle')} subtitle={defaultCandidates.length > 0 ? t('models.drawer.defaultHint') : undefined}>
                    <Stack gap="md">
                      {currentDefaultBelongsHere && modelDefaults?.defaultModel && <div><Badge tone="ok" mono>{t('models.drawer.currentGlobalDefault', { model: displayModel(modelDefaults.defaultModel).title })}</Badge></div>}
                      {defaultCandidates.length > 0 && (
                        <Stack direction="horizontal" gap="sm" align="center" wrap>
                          <Select className="flex-1 mono" size="sm" inline={inline} aria-label={t('models.drawer.defaultSelectAria')} value={resolvedSelectedDefaultId} options={defaultCandidates.map((c) => ({ value: c.id, label: c.label }))} onChange={(e) => setSelectedDefaultId(e.target.value)} />
                          <Button variant="secondary" size="sm" icon="check" pending={pending.has('settingDefault')} disabled={busy || !resolvedSelectedDefaultId || resolvedSelectedDefaultId === modelDefaults?.defaultModel}
                            onClick={() => void runOp('settingDefault', async (isCurrent) => {
                              await assetsApi.setDefaultModel(resolvedSelectedDefaultId)
                              await actions?.refreshAssets?.()
                              reportSuccess(isCurrent, t('models.defaults.noticeSetTo', { model: displayModel(resolvedSelectedDefaultId).title }))
                            })}>
                            {t('models.drawer.setDefaultAction')}
                          </Button>
                        </Stack>
                      )}
                      {actions !== null && <div><Button variant="inline" size="sm" icon="sliders" disabled={locked} onClick={() => requestLeave({ kind: 'models', tab: 'defaults' })}>{t('models.drawer.openDefaultsLink')}</Button></div>}
                    </Stack>
                  </Card>
                )}
              </>
            )}
          </Stack>
        )}
      </ModalDialog>

      <DiscardChangesDialog open={typeof confirmDialog === 'object'} inline={inline} onCancel={() => setConfirmDialog('none')}
        onDiscard={() => { if (typeof confirmDialog === 'object') leave(confirmDialog.discardTo) }} />
      <ConfirmDialog
        open={confirmDialog === 'gateway' || confirmDialog === 'credential'} onOpenChange={(next) => { if (!next) setConfirmDialog('none') }}
        title={t(confirmDialog === 'gateway' ? 'models.custom.deleteConfirmTitle' : 'models.confirm.title')}
        description={t(confirmDialog === 'gateway' ? 'models.custom.deleteConfirmBody' : 'models.confirm.body', { name: provider?.name ?? provider?.id ?? t('models.confirm.thisProvider') })}
        confirmText={t('common.confirmDeletion')} cancelText={t('common.cancel')} danger inline={inline} pending={pending.has('deleting')}
        onConfirm={handleConfirmDelete} onCancel={() => setConfirmDialog('none')}
      />
    </>
  )
}
