import React, { useEffect, useMemo, useState } from 'react'
import { Badge, Button, Card, EditorActions, EmptyState, Field, HelperText, IconButton, Select, Stack, useModelDisplay, usePersistedState } from '@helmx/ui'
import { useHostModels } from '@helmx/plugin-client'
import { resolveDefaultChainThinkingLevel } from '@helmx/plugin-client/pure'
import { CenterModelPicker, OverrideChainStrip, StatusCallout } from '../centers/CenterPrimitives.js'
import { notify, useDialogTasks, useOptionalProfiles } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { assetsApi } from '../lib/api.js'
import { useOptionalStoreActions } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import {
  buildGlobalDefaultsOverrideOverview, findInvalidModelThinkingRowIndices, matchGlobalDefaultsSections,
  modelThinkingLevelsFromRows, parseDefaultsEdits, reviewModelThinkingRows, rowsFromModelThinkingLevels,
  type DefaultsEdits, type ModelThinkingRow,
} from './global-defaults-model.js'
import { resolveModelErrorRemediation } from './model-center-model.js'
import { useModelOverrideCounts } from './use-model-override-counts.js'

export interface DefaultModelInfo {
  defaultModel: string; defaultThinkingLevel: string; modelThinkingLevels?: Record<string, string>
  defaultCompactionModel?: string; defaultCompactionThinkingLevel?: string
}
export interface GlobalDefaultsPanelProps {
  defaultModelInfo: DefaultModelInfo | null; onSaved: (info: DefaultModelInfo) => void
  searchQuery?: string; onResetSearch?: () => void; isSplit?: boolean
}

const choice = (model = '', level = '') => ({ model, level })
const sameChoice = (a: ModelThinkingRow, b: ModelThinkingRow) => a.model === b.model && a.level === b.level
const toDraft = (info: DefaultModelInfo | null) => ({
  conversation: choice(info?.defaultModel, info?.defaultThinkingLevel),
  compaction: choice(info?.defaultCompactionModel, info?.defaultCompactionThinkingLevel),
  rows: rowsFromModelThinkingLevels(info?.modelThinkingLevels).map((row, key) => ({ ...row, key })),
})

export function GlobalDefaultsPanel({ defaultModelInfo, onSaved, searchQuery = '', onResetSearch, isSplit }: GlobalDefaultsPanelProps): React.JSX.Element {
  const actions = useOptionalStoreActions()
  const displayModel = useModelDisplay()
  const hostModels = useHostModels()
  const profiles = useOptionalProfiles() ?? []
  const { t } = useWebLocale()
  const { pending, execute } = useDialogTasks<'save'>('defaults')
  const saving = pending.has('save')
  const [saveError, setSaveError] = useState<string | null>(null)
  const [previewProfileId, setPreviewProfileId] = useState('')

  // The center unmounts on navigation. Only edited groups should shadow future catalog updates.
  const [edits, setEdits, clearEdits] = usePersistedState<DefaultsEdits>('models-defaults-draft', {}, {
    tier: 'session', scopeKey: isSplit ? 'split' : 'primary', parse: parseDefaultsEdits,
  })
  const baseline = useMemo(() => toDraft(defaultModelInfo), [defaultModelInfo])
  const conversation = edits.conversation ?? baseline.conversation
  const compaction = edits.compaction ?? baseline.compaction
  const rowsBase = JSON.stringify(baseline.rows)
  // An empty Add row is a local placeholder. It must not freeze the server's list.
  const rows = useMemo(() => {
    if (!edits.rows) return baseline.rows
    if (edits.rowsBase !== undefined) return edits.rows
    return [...baseline.rows, ...edits.rows.map((row, index) => ({ ...row, key: baseline.rows.length + index }))]
  }, [baseline, edits])
  const invalidRowIndices = useMemo(() => findInvalidModelThinkingRowIndices(rows), [rows])
  const changedRows = useMemo(() => {
    const selected = rows.filter(row => row.model)
    return invalidRowIndices.size > 0 || selected.length !== baseline.rows.length ||
      selected.some(row => defaultModelInfo?.modelThinkingLevels?.[row.model] !== row.level)
  }, [rows, invalidRowIndices, baseline, defaultModelInfo])
  const changedConversation = !sameChoice(conversation, baseline.conversation)
  const changedCompaction = !sameChoice(compaction, baseline.compaction)
  const staleRows = changedRows && edits.rowsBase !== undefined && edits.rowsBase !== rowsBase
  const keepRows = changedRows || rows.some(row => !row.model)
  const dirty = changedRows || changedConversation || changedCompaction
  const hasDraft = dirty || keepRows
  const cancel = useStableCallback(() => { clearEdits(); setSaveError(null) })
  const patch = (next: DefaultsEdits) => {
    setSaveError(null)
    if (next.rows) {
      const filled = next.rows.filter(row => row.model)
      if (filled.length === baseline.rows.length && filled.every((row, i) => sameChoice(row, baseline.rows[i]!))) {
        next.rows = next.rows.filter(row => !row.model)
        next.rowsBase = undefined
      } else next.rowsBase = edits.rowsBase ?? rowsBase
    }
    setEdits({ ...edits, ...next })
  }
  const updateRow = (key: number, next: ModelThinkingRow) => patch({ rows: rows.map(row => row.key === key ? { key, ...next } : row) })

  useEffect(() => {
    if (saving) return
    if ((!edits.conversation || changedConversation) && (!edits.compaction || changedCompaction) && (!edits.rows || keepRows)) return
    if (!hasDraft) cancel()
    else setEdits({
      conversation: changedConversation ? edits.conversation : undefined,
      compaction: changedCompaction ? edits.compaction : undefined,
      rows: keepRows ? edits.rows : undefined,
      rowsBase: keepRows ? edits.rowsBase : undefined,
    })
  }, [saving, edits, changedConversation, changedCompaction, keepRows, hasDraft, cancel, setEdits])

  const matchClass = searchQuery.trim() ? 'center-setting-match' : undefined
  const sec = useMemo(() => matchGlobalDefaultsSections(searchQuery, t), [searchQuery, t])
  const { counts: overrideCounts, error: overridesError, retry: retryOverrides } = useModelOverrideCounts(sec.override)
  const previewCatalog = useMemo(() => hostModels && { ...hostModels, modelThinkingLevels: modelThinkingLevelsFromRows(rows) }, [hostModels, rows])
  const level = resolveDefaultChainThinkingLevel(previewCatalog, conversation.model, conversation.level, 'conversation')
  const overrideOverview = buildGlobalDefaultsOverrideOverview({
    globalModel: conversation.model, globalThinkingLevel: level === 'off' ? '' : level,
    profiles, overrideCounts, previewProfileId, catalog: previewCatalog, displayModel,
  }, t)

  const getSnapshot = useStableCallback(() => JSON.stringify(baseline))
  const handleSave = () => {
    if (!dirty || saving || staleRows) return
    const issue = reviewModelThinkingRows(rows)
    if (issue) {
      if (!sec.perModel) onResetSearch?.()
      setSaveError(t(issue.kind === 'duplicate' ? 'models.defaults.perModelDuplicate' : 'models.defaults.perModelMissingLevel', { model: displayModel(issue.model).title }))
      return
    }
    setSaveError(null)
    return execute('save', async (isCurrent) => {
      const snapshot = getSnapshot()
      const saved = await assetsApi.setDefaultModel(
        changedConversation ? conversation.model : undefined, changedConversation ? conversation.level : undefined,
        changedCompaction ? compaction.model : undefined, changedCompaction ? compaction.level : undefined,
        undefined, changedRows ? modelThinkingLevelsFromRows(rows) : undefined,
      )
      if (!isCurrent()) return
      const savedSnapshot = JSON.stringify(toDraft(saved))
      const superseded = () => ![snapshot, savedSnapshot].includes(getSnapshot())
      if (!superseded()) await actions?.refreshAssets?.()
      if (!isCurrent()) return
      if (superseded()) { setSaveError(t('models.defaults.changedExternally')); return }
      onSaved(saved)
      clearEdits()
      notify(actions?.pushNotice, 'success', t('models.defaults.noticeSaved'))
    }, setSaveError)
  }

  return (
    <>
      <Stack gap="md" className="model-defaults-panel" data-search-anchor="models:defaults">
        {!Object.values(sec).some(Boolean) && (
          <EmptyState compact icon="search" title={t('models.defaults.searchEmptyTitle')} hint={t('models.defaults.searchEmptyHint')}
            action={onResetSearch ? <Button size="sm" icon="rotate-ccw" onClick={onResetSearch}>{t('common.resetFilters')}</Button> : undefined} />
        )}
        {(sec.defaultModel || sec.compaction) && (
          <Card variant="subtle" className={matchClass} title={t('models.defaults.section')} subtitle={t('models.defaults.inheritanceHelp')}>
            <Stack gap="md">
              {sec.defaultModel && (
                <div data-search-anchor="models:defaults.model">
                  <Field label={t('models.defaults.modelLabel')} htmlFor="model-defaults-model" hint={t('models.defaults.modelHint')}>
                    <CenterModelPicker buttonId="model-defaults-model" ariaLabel={t('models.defaults.modelAria')} placeholder={t('models.defaults.optionUnset')} model={conversation.model} thinkingLevel={conversation.level} omitOpenModelsCenter disabled={saving}
                      onApply={(model, level) => patch({ conversation: choice(model, level) })} onReset={() => patch({ conversation: choice() })} />
                  </Field>
                </div>
              )}
              {sec.compaction && (
                <div data-search-anchor="models:defaults.compaction">
                  <Field label={t('models.defaults.compactionLabel')} htmlFor="model-defaults-compaction-model" hint={t('models.defaults.compactionHint')}>
                    <CenterModelPicker buttonId="model-defaults-compaction-model" ariaLabel={t('models.defaults.compactionAria')} placeholder={t('models.defaults.compactionOptionUnset')} model={compaction.model} thinkingLevel={compaction.level} chain="compaction" excludeAgentTurnModels omitOpenModelsCenter disabled={saving}
                      onApply={(model, level) => patch({ compaction: choice(model, level) })} onReset={() => patch({ compaction: choice() })} />
                  </Field>
                </div>
              )}
            </Stack>
          </Card>
        )}
        {sec.perModel && (
          <Card variant="subtle" className={matchClass} data-search-anchor="models:defaults.perModel" title={t('models.defaults.perModelTitle')} subtitle={t('models.defaults.perModelHelp')}
            actions={<Button variant="ghost" size="sm" icon="plus" aria-label={t('models.defaults.perModelAdd')} disabled={saving} onClick={() => patch({ rows: [...rows, { key: (rows.at(-1)?.key ?? -1) + 1, ...choice() }] })}>{t('common.add')}</Button>}>
            {rows.length === 0 && <HelperText>{t('models.defaults.perModelEmpty')}</HelperText>}
            {rows.map((row, index) => (
              <div className={`model-defaults-row flex-row-md${invalidRowIndices.has(index) ? ' is-invalid' : ''}`} key={row.key}>
                <CenterModelPicker buttonId={`model-defaults-permodel-${index}`} ariaLabel={t('models.defaults.perModelAria')} placeholder={t('models.defaults.perModelPick')} resetLabel={t('models.defaults.perModelClear')} model={row.model} thinkingLevel={row.level} chain="raw" allowTiers={false} omitOpenModelsCenter disabled={saving}
                  onApply={(model, level) => updateRow(row.key, choice(model, level))} onReset={() => updateRow(row.key, choice())} />
                <IconButton icon="x" variant="ghost" size="md" onClick={() => patch({ rows: rows.filter(r => r.key !== row.key) })} disabled={saving} label={t('models.defaults.perModelRemove')} />
              </div>
            ))}
          </Card>
        )}
        {sec.override && (
          <Card variant="subtle" className={matchClass} data-search-anchor="models:defaults.override" title={t('models.defaults.overrideTitle')}>
            <Stack gap="md">
              {profiles.length > 0 && (
                <Field label={t('models.defaults.previewProfileLabel')} htmlFor="model-defaults-preview-profile">
                  <Select id="model-defaults-preview-profile" value={previewProfileId}
                    options={[{ value: '', label: t('models.defaults.previewAllProfiles') }, ...profiles.map((p) => ({ value: p.id, label: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id }))]}
                    onChange={(e) => setPreviewProfileId(e.target.value)} />
                </Field>
              )}
              <OverrideChainStrip effectiveLabel={t('models.defaults.effectiveLabel')} effectiveValue={overrideOverview.effectiveModelLabel} effectiveSourceBadge={<Badge tone="neutral">{overrideOverview.effectiveSourceLabel}</Badge>} layers={overrideOverview.layers} />
              {overridesError && <StatusCallout tone="err" onRetry={retryOverrides} retryLabel={t('common.retry')}>{overridesError}</StatusCallout>}
            </Stack>
          </Card>
        )}
      </Stack>
      <EditorActions sticky saving={saving} saveDisabled={!dirty || staleRows} onSave={handleSave} saveLabel={t(saving ? 'ui.editor.saving' : 'common.save')}
        onCancel={hasDraft ? cancel : undefined} cancelLabel={t('common.cancel')}
        leading={staleRows ? <StatusCallout tone="warn">{t('models.defaults.changedExternally')}</StatusCallout> : saveError && <StatusCallout tone="err" breakWord remediation={resolveModelErrorRemediation(saveError, t)} onRetry={handleSave} retryLabel={t('common.retry')} retryDisabled={!dirty || saving}>{saveError}</StatusCallout>} />
    </>
  )
}
