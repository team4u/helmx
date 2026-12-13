import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Badge, Button, Card, EmptyState, Field, HelperText, IconButton, Select, Stack } from '@helmx/ui'
import { useHostModels } from '@helmx/plugin-client'
import { resolveDefaultChainThinkingLevel } from '@helmx/plugin-client/pure'
import {
  CenterModelPicker,
  CollapsibleSettingsGroup,
  OverrideChainStrip,
  SectionTitle,
  StatusCallout,
} from '../centers/CenterPrimitives.js'
import { notify, useAsyncOps, useOptionalProfiles } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { assetsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useOptionalConversations, useOptionalStoreActions } from '../lib/store-context.js'
import {
  buildGlobalDefaultsOverrideOverview,
  findInvalidModelThinkingRowIndices,
  matchGlobalDefaultsSections,
  modelThinkingLevelsFromRows,
  reviewModelThinkingRows,
  rowsFromModelThinkingLevels,
  type ModelThinkingRow,
} from './global-defaults-model.js'
import { resolveModelErrorRemediation } from './model-center-model.js'

export interface DefaultModelInfo {
  defaultModel: string
  defaultThinkingLevel: string
  modelThinkingLevels?: Record<string, string>
  defaultCompactionModel?: string
  defaultCompactionThinkingLevel?: string
}

export interface GlobalDefaultsPanelProps {
  defaultModelInfo: DefaultModelInfo | null
  onSaved: (info: DefaultModelInfo) => void
  searchQuery?: string
  onResetSearch?: () => void
}

interface KeyedRow extends ModelThinkingRow { key: number }
interface DefaultsDraft {
  model: string
  level: string
  compactionModel: string
  compactionLevel: string
  rows: KeyedRow[]
}

let nextRowKey = 1
const toKeyed = (rows: ReadonlyArray<ModelThinkingRow>): KeyedRow[] => rows.map((r) => ({ ...r, key: nextRowKey++ }))
const toDraft = (info: DefaultModelInfo | null): DefaultsDraft => ({
  model: info?.defaultModel ?? '',
  level: info?.defaultThinkingLevel ?? '',
  compactionModel: info?.defaultCompactionModel ?? '',
  compactionLevel: info?.defaultCompactionThinkingLevel ?? '',
  rows: toKeyed(rowsFromModelThinkingLevels(info?.modelThinkingLevels)),
})

const serializeDefaults = (info: DefaultModelInfo | null): string =>
  info === null
    ? ''
    : JSON.stringify({
        m: info.defaultModel ?? '',
        l: info.defaultThinkingLevel ?? '',
        cm: info.defaultCompactionModel ?? '',
        cl: info.defaultCompactionThinkingLevel ?? '',
        mt: rowsFromModelThinkingLevels(info.modelThinkingLevels),
      })

const serializeDraft = (d: DefaultsDraft): string =>
  JSON.stringify({
    m: d.model,
    l: d.level,
    cm: d.compactionModel,
    cl: d.compactionLevel,
    mt: d.rows.map(({ model, level }) => ({ model, level })),
  })

export function GlobalDefaultsPanel({
  defaultModelInfo,
  onSaved,
  searchQuery = '',
  onResetSearch,
}: GlobalDefaultsPanelProps): React.JSX.Element {
  const actions = useOptionalStoreActions()
  const hostModels = useHostModels()
  const profiles = useOptionalProfiles() ?? []
  const conversations = useOptionalConversations() ?? []
  const { t } = useWebLocale()
  const ops = useAsyncOps<'save'>()
  const syncGenRef = useRef(0)
  const [draft, setDraft] = useState<DefaultsDraft>(() => toDraft(defaultModelInfo))
  const draftRef = useRef(draft)
  draftRef.current = draft
  const syncedSnapRef = useRef<string>(serializeDefaults(defaultModelInfo))
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [previewProfileId, setPreviewProfileId] = useState<string>('')

  // Sync the local form when external values actually change and user has no unsaved local edits.
  // Background SSE / catalog reloads producing fresh references must never wipe in-progress drafts.
  useEffect(() => {
    if (!defaultModelInfo) return
    const nextSnap = serializeDefaults(defaultModelInfo)
    if (nextSnap === syncedSnapRef.current) return
    const wasClean = serializeDraft(draftRef.current) === syncedSnapRef.current
    syncedSnapRef.current = nextSnap
    if (!wasClean) return
    const gen = ++syncGenRef.current
    setDraft(toDraft(defaultModelInfo))
    return () => { syncGenRef.current = Math.max(syncGenRef.current, gen) }
  }, [defaultModelInfo])

  const patch = (next: Partial<DefaultsDraft>) => setDraft((prev) => ({ ...prev, ...next }))
  const updateRows = (updater: (rows: KeyedRow[]) => KeyedRow[]) =>
    setDraft((prev) => ({ ...prev, rows: updater(prev.rows) }))

  const trimmedQuery = searchQuery.trim()
  const isSearching = trimmedQuery !== ''
  const sectionMatches = useMemo(() => matchGlobalDefaultsSections(searchQuery, t), [searchQuery, t])
  const anySettingMatches =
    sectionMatches.override || sectionMatches.defaultModel || sectionMatches.compaction || sectionMatches.perModel
  const invalidRowIndices = useMemo(() => findInvalidModelThinkingRowIndices(draft.rows), [draft.rows])
  const hasAdvancedConfigured =
    Boolean(defaultModelInfo?.defaultCompactionModel) ||
    Object.keys(defaultModelInfo?.modelThinkingLevels ?? {}).length > 0 ||
    draft.compactionModel !== '' ||
    draft.rows.length > 0
  const advancedSummary = useMemo(() => {
    const parts: string[] = []
    if (draft.compactionModel !== '') parts.push(t('models.defaults.advancedSummaryCompaction'))
    const ruleCount = draft.rows.filter((r) => r.model !== '').length
    if (ruleCount > 0) parts.push(t('models.defaults.advancedSummaryRules', { count: ruleCount }))
    return parts.length > 0 ? parts.join(' · ') : t('models.defaults.advancedSummaryDefault')
  }, [draft.compactionModel, draft.rows, t])

  const resolvedGlobalLevel = useMemo(() => {
    const lvl = resolveDefaultChainThinkingLevel(hostModels, draft.model, draft.level, 'conversation')
    return lvl !== '' && lvl !== 'off' ? lvl : ''
  }, [hostModels, draft.model, draft.level])

  const overrideOverview = useMemo(
    () =>
      buildGlobalDefaultsOverrideOverview(
        {
          globalModel: draft.model,
          globalThinkingLevel: resolvedGlobalLevel,
          profiles,
          conversations,
          previewProfileId,
          catalog: hostModels,
        },
        t,
      ),
    [draft.model, resolvedGlobalLevel, profiles, conversations, previewProfileId, hostModels, t],
  )

  const profilePreviewOptions = useMemo(
    () => [
      { value: '', label: t('models.defaults.previewAllProfiles') },
      ...profiles.map((p) => ({
        value: p.id,
        label: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id,
      })),
    ],
    [profiles, t],
  )

  const saveRemediation = saveError ? resolveModelErrorRemediation(saveError, t) : undefined

  const handleSave = async () => {
    const isCurrent = ops.begin('save')
    const requestSyncGen = syncGenRef.current
    setSaving(true)
    setSaveError(null)
    try {
      const issue = reviewModelThinkingRows(draft.rows)
      if (issue !== null) {
        setSaveError(
          t(
            issue.kind === 'duplicate' ? 'models.defaults.perModelDuplicate' : 'models.defaults.perModelMissingLevel',
            { model: issue.model },
          ),
        )
        return
      }
      const res = await assetsApi.setDefaultModel(
        draft.model,
        draft.level,
        draft.compactionModel,
        draft.compactionLevel,
        undefined,
        modelThinkingLevelsFromRows(draft.rows),
      )
      if (!isCurrent() || requestSyncGen !== syncGenRef.current) return
      await actions?.refreshAssets?.()
      if (!isCurrent()) return
      const savedInfo: DefaultModelInfo = {
        defaultModel: res.defaultModel,
        defaultThinkingLevel: res.defaultThinkingLevel,
        modelThinkingLevels: res.modelThinkingLevels,
        defaultCompactionModel: res.defaultCompactionModel,
        defaultCompactionThinkingLevel: res.defaultCompactionThinkingLevel,
      }
      syncedSnapRef.current = serializeDefaults(savedInfo)
      setDraft(toDraft(savedInfo))
      onSaved(savedInfo)
      notify(
        actions?.pushNotice,
        'info',
        t('models.defaults.noticeUpdated'),
        res.defaultModel
          ? t('models.defaults.noticeSetTo', { model: res.defaultModel })
          : res.defaultCompactionModel
            ? t('models.defaults.noticeCompactionSetTo', { model: res.defaultCompactionModel })
            : t('models.defaults.noticeCleared'),
      )
    } catch (err) {
      if (isCurrent()) setSaveError(errorText(err))
    } finally {
      if (isCurrent()) setSaving(false)
    }
  }

  return (
    <div className="model-defaults-panel flex-col gap-2" data-search-anchor="models:defaults">
      {isSearching && !anySettingMatches ? (
        <EmptyState
          compact
          icon="search"
          title={t('models.defaults.searchEmptyTitle')}
          hint={t('models.defaults.searchEmptyHint')}
          action={
            onResetSearch ? (
              <Button size="sm" icon="rotate-ccw" onClick={onResetSearch}>
                {t('models.resetFilters')}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <Card
          variant="subtle"
          title={<SectionTitle icon="sliders" size={14} label={t('models.defaults.section')} />}
          subtitle={t('models.defaults.inheritanceHelp')}
        >
          <Stack direction="vertical" gap="md">
            {sectionMatches.override && (
              <div
                className={isSearching ? 'center-setting-match' : undefined}
                data-search-anchor="models:defaults.override"
              >
                <OverrideChainStrip
                  title={t('models.defaults.overrideTitle')}
                  effectiveLabel={t('models.defaults.effectiveLabel')}
                  effectiveValue={overrideOverview.effectiveModelLabel}
                  effectiveSourceBadge={<Badge tone="neutral">{overrideOverview.effectiveSourceLabel}</Badge>}
                  layers={overrideOverview.layers}
                />
                {profiles.length > 0 && (
                  <div className="model-defaults-preview-row">
                    <Field
                      label={t('models.defaults.previewProfileLabel')}
                      htmlFor="model-defaults-preview-profile"
                      layout="horizontal"
                    >
                      <Select
                        id="model-defaults-preview-profile"
                        size="sm"
                        value={previewProfileId}
                        options={profilePreviewOptions}
                        onChange={(e) => setPreviewProfileId(e.target.value)}
                      />
                    </Field>
                  </div>
                )}
              </div>
            )}

            {sectionMatches.defaultModel && (
              <div
                className={isSearching ? 'center-setting-match' : undefined}
                data-search-anchor="models:defaults.model"
              >
                <Field
                  label={t('models.defaults.modelLabel')}
                  htmlFor="model-defaults-model"
                  hint={t('models.defaults.modelHint')}
                  layout="horizontal"
                >
                  {/* Triggers display the level each reference actually runs at per the kernel chain. */}
                  <CenterModelPicker
                    buttonId="model-defaults-model"
                    ariaLabel={t('models.defaults.modelAria')}
                    placeholder={t('models.defaults.optionUnset')}
                    model={draft.model}
                    thinkingLevel={draft.level}
                    omitOpenModelsCenter
                    disabled={saving}
                    onApply={(model, lvl) => patch({ model, level: lvl ?? '' })}
                    onReset={() => patch({ model: '', level: '' })}
                  />
                </Field>
              </div>
            )}

            {(sectionMatches.compaction || sectionMatches.perModel) && (
              <CollapsibleSettingsGroup
                title={t('models.defaults.advancedTitle')}
                summary={<Badge tone={hasAdvancedConfigured ? 'accent' : 'neutral'}>{advancedSummary}</Badge>}
                icon="sliders"
                persistKey="models-defaults-advanced"
                defaultOpen={hasAdvancedConfigured}
                forceOpen={
                  (isSearching && (sectionMatches.compaction || sectionMatches.perModel)) ||
                  invalidRowIndices.size > 0
                }
                keepMounted
              >
                {sectionMatches.compaction && (
                  <div
                    className={isSearching ? 'center-setting-match' : undefined}
                    data-search-anchor="models:defaults.compaction"
                  >
                    <Field
                      label={t('models.defaults.compactionLabel')}
                      htmlFor="model-defaults-compaction-model"
                      hint={t('models.defaults.compactionHint')}
                      layout="horizontal"
                    >
                      <CenterModelPicker
                        buttonId="model-defaults-compaction-model"
                        ariaLabel={t('models.defaults.compactionAria')}
                        placeholder={t('models.defaults.compactionOptionUnset')}
                        model={draft.compactionModel}
                        thinkingLevel={draft.compactionLevel}
                        chain="compaction"
                        excludeAgentTurnModels
                        omitOpenModelsCenter
                        disabled={saving}
                        onApply={(compactionModel, lvl) => patch({ compactionModel, compactionLevel: lvl ?? '' })}
                        onReset={() => patch({ compactionModel: '', compactionLevel: '' })}
                      />
                    </Field>
                  </div>
                )}

                {sectionMatches.perModel && (
                  <div
                    className={`model-defaults-permodel flex-col gap-2${isSearching ? ' center-setting-match' : ''}`}
                    data-search-anchor="models:defaults.perModel"
                  >
                    <div className="model-defaults-permodel-head flex-between">
                      <span className="model-defaults-permodel-title">{t('models.defaults.perModelTitle')}</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        icon="plus"
                        disabled={saving}
                        onClick={() => updateRows((rows) => [...rows, { key: nextRowKey++, model: '', level: '' }])}
                      >
                        {t('models.defaults.perModelAdd')}
                      </Button>
                    </div>
                    <HelperText>{t('models.defaults.perModelHelp')}</HelperText>
                    {draft.rows.length === 0 && <HelperText>{t('models.defaults.perModelEmpty')}</HelperText>}
                    {draft.rows.map((row, index) => (
                      <div
                        className={`model-defaults-row flex-row-md${invalidRowIndices.has(index) ? ' is-invalid' : ''}`}
                        key={row.key}
                      >
                        <CenterModelPicker
                          buttonId={`model-defaults-permodel-${index}`}
                          ariaLabel={t('models.defaults.perModelAria')}
                          placeholder={t('models.defaults.perModelPick')}
                          resetLabel={t('models.defaults.perModelClear')}
                          model={row.model}
                          thinkingLevel={row.level}
                          chain="raw"
                          allowTiers={false}
                          omitOpenModelsCenter
                          disabled={saving}
                          onApply={(model, lvl) =>
                            updateRows((rows) =>
                              rows.map((r) => (r.key === row.key ? { ...r, model, level: lvl ?? '' } : r)),
                            )
                          }
                          onReset={() =>
                            updateRows((rows) => rows.map((r) => (r.key === row.key ? { ...r, model: '', level: '' } : r)))
                          }
                        />
                        <IconButton
                          icon="x"
                          variant="ghost"
                          size="md"
                          onClick={() => updateRows((rows) => rows.filter((r) => r.key !== row.key))}
                          disabled={saving}
                          label={t('models.defaults.perModelRemove')}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </CollapsibleSettingsGroup>
            )}
          </Stack>

          <Stack direction="horizontal" gap="sm" align="center" className="model-defaults-form-actions">
            <Button variant="primary" icon="check" pending={saving} onClick={handleSave}>
              {t(saving ? 'models.saving' : 'models.defaults.save')}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setDraft(toDraft(defaultModelInfo))
                setSaveError(null)
              }}
              disabled={saving}
            >
              {t('models.defaults.reset')}
            </Button>
          </Stack>
          {saveError && (
            <StatusCallout
              tone="err"
              action={
                <Button size="xs" variant="secondary" icon="rotate-ccw" onClick={handleSave} disabled={saving}>
                  {t('models.retryAction')}
                </Button>
              }
            >
              <Stack direction="vertical" gap="xs">
                <span>{saveError}</span>
                {saveRemediation && <span className="text-xs text-muted">{saveRemediation}</span>}
              </Stack>
            </StatusCallout>
          )}
        </Card>
      )}
    </div>
  )
}
