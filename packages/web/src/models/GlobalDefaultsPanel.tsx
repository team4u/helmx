import React, { useEffect, useRef, useState } from 'react'
import { Button, Card, Field, HelperText, IconButton, Stack } from '@helmx/ui'
import { CenterModelPicker, SectionTitle, StatusCallout } from '../centers/CenterPrimitives.js'
import { notify, useAsyncOps } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { assetsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useOptionalStoreActions } from '../lib/store-context.js'
import {
  modelThinkingLevelsFromRows,
  reviewModelThinkingRows,
  rowsFromModelThinkingLevels,
  type ModelThinkingRow,
} from './global-defaults-model.js'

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

export function GlobalDefaultsPanel({ defaultModelInfo, onSaved }: GlobalDefaultsPanelProps): React.JSX.Element {
  const actions = useOptionalStoreActions()
  const { t } = useWebLocale()
  const ops = useAsyncOps<'save'>()
  const syncGenRef = useRef(0)
  const [draft, setDraft] = useState<DefaultsDraft>(() => toDraft(defaultModelInfo))
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  // Sync the local form when external state changes (deep-link navigation / catalog refresh);
  // only for passive property synchronization.
  useEffect(() => {
    if (!defaultModelInfo) return
    const gen = ++syncGenRef.current
    setDraft(toDraft(defaultModelInfo))
    return () => { syncGenRef.current = Math.max(syncGenRef.current, gen) }
  }, [defaultModelInfo])

  const patch = (next: Partial<DefaultsDraft>) => setDraft((prev) => ({ ...prev, ...next }))
  const updateRows = (updater: (rows: KeyedRow[]) => KeyedRow[]) =>
    setDraft((prev) => ({ ...prev, rows: updater(prev.rows) }))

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
      onSaved({
        defaultModel: res.defaultModel,
        defaultThinkingLevel: res.defaultThinkingLevel,
        modelThinkingLevels: res.modelThinkingLevels,
        defaultCompactionModel: res.defaultCompactionModel,
        defaultCompactionThinkingLevel: res.defaultCompactionThinkingLevel,
      })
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
      <Card
        variant="subtle"
        title={<SectionTitle icon="sliders" size={14} label={t('models.defaults.section')} />}
        subtitle={t('models.defaults.inheritanceHelp')}
      >
        <Stack direction="vertical" gap="md">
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
        </Stack>

        <div className="model-defaults-permodel flex-col gap-2">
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
            <div className="model-defaults-row flex-row-md" key={row.key}>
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
                  updateRows((rows) => rows.map((r) => (r.key === row.key ? { ...r, model, level: lvl ?? '' } : r)))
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
        {saveError && <StatusCallout tone="err">{saveError}</StatusCallout>}
      </Card>
    </div>
  )
}
