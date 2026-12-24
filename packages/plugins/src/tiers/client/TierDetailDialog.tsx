/** Detail dialog for creating or editing a single model tier (`builtin:tiers`). */
import { useEffect, useState, type ReactNode } from 'react'
import type { HostModelsSlice, UiNoticeLevel } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, ModalDialog, Field, Input, Stack, Textarea, ToggleChip, ToggleChipGroup,
  type BadgeTone, type LocalizedText,
} from '@helmx/ui'
import { ModelPickerControl, resolveDefaultChainThinkingLevel, type ModelPickerControlCopy } from '@helmx/plugin-client'
import type { StarterTierPreset, TierAvailabilityStatus, TierFormDraft, TierItemView } from './models.ts'
import { TIERS_COPY as C, tiersPickModelWithHint } from './copy.ts'

const STATUS_BADGE: Readonly<Record<TierAvailabilityStatus, { tone: BadgeTone; copy: LocalizedText }>> = {
  available: { tone: 'ok', copy: C.statusAvailable },
  disabled: { tone: 'warn', copy: C.statusDisabled },
  unavailable: { tone: 'warn', copy: C.statusUnavailable },
}

export interface TierDetailDialogProps {
  open: boolean; mode: 'create' | 'edit'; inline?: boolean; draft: TierFormDraft; editingItem?: TierItemView
  existingIds: ReadonlySet<string>; starterPresets: ReadonlyArray<StarterTierPreset>; hostModels: HostModelsSlice | undefined
  pickerCopy: Partial<ModelPickerControlCopy>; dirty: boolean; saving: boolean; busy: boolean; error: string | null
  locale: 'en' | 'zh-CN'; translate: (text: LocalizedText) => string
  onChange: (patch: Partial<TierFormDraft>) => void; onApplyPreset: (preset: StarterTierPreset) => void
  onSave: () => void; onRequestDelete: (item: TierItemView) => void; onClose: () => void
}

export function TierDetailDialog({
  open, mode, inline, draft, editingItem, existingIds, starterPresets, hostModels, pickerCopy,
  dirty, saving, busy, error, locale, translate: t, onChange, onApplyPreset, onSave, onRequestDelete, onClose,
}: TierDetailDialogProps): ReactNode {
  const [notice, setNotice] = useState<{ message: string; tone: UiNoticeLevel; body?: string } | null>(null)
  useEffect(() => { setNotice(null) }, [open, editingItem?.id])
  const missingTarget = mode === 'edit' && editingItem === undefined
  const availablePresets = mode === 'create' ? starterPresets.filter((p) => !existingIds.has(p.id)) : []
  const displayLevel = resolveDefaultChainThinkingLevel(hostModels, draft.model, draft.thinkingLevel, 'tier')
  const placeholder = !draft.model && draft.suggestedThinkingLevel ? tiersPickModelWithHint(draft.suggestedThinkingLevel, locale) : t(C.pickModel)
  const buttonTitle = draft.model ? (displayLevel && displayLevel !== 'off' ? `${draft.model} · ${displayLevel}` : draft.model) : placeholder
  const statusBadge = editingItem !== undefined ? STATUS_BADGE[editingItem.status] : undefined
  const canSave = !busy && (mode === 'create' || dirty)

  return (
    <ModalDialog size="lg" fullscreenOnMobile
      open={open} onClose={onClose} inline={inline} closeWatcher={false} initialFocus={missingTarget ? 'container' : 'first-field'}
      onSubmit={!missingTarget && canSave ? onSave : undefined}
      className="tiers-dialog-shell" bodyClassName="tiers-dialog"
      title={
        mode === 'create' ? t(C.drawerCreateTitle)
          : editingItem !== undefined ? <span className="mono"><span className="tiers-prefix">tier/</span>{editingItem.id}</span>
            : t(C.drawerNotFoundTitle)
      }
      titleExtra={mode === 'edit' && statusBadge !== undefined ? <Badge tone={statusBadge.tone}>{t(statusBadge.copy)}</Badge> : undefined}
      footer={
        missingTarget ? (
          <Button variant="ghost" size="sm" onClick={onClose}>{t(C.close)}</Button>
        ) : (
          <>
            {mode === 'edit' && editingItem !== undefined && (
              <Button variant="danger" size="sm" icon="trash-2" disabled={busy} onClick={() => onRequestDelete(editingItem)}>{t(C.deleteTier)}</Button>
            )}
            <div className="flex-1" />
            <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>{t(C.cancel)}</Button>
            <Button variant="primary" size="sm" icon="check" pending={saving} disabled={!canSave} onClick={onSave}>
              {saving ? t(C.saving) : mode === 'create' ? t(C.createTier) : t(C.saveTier)}
            </Button>
          </>
        )
      }
    >
      {missingTarget ? (
        <Callout tone="warn">{t(C.drawerNotFoundBody)}</Callout>
      ) : (
        <div className="tiers-dialog-form">
          <Stack gap="md">
            {error !== null && <Callout tone="err"><span role="alert">{error}</span></Callout>}
            {notice && <Callout tone={notice.tone === 'error' ? 'err' : notice.tone === 'warning' ? 'warn' : notice.tone === 'success' ? 'ok' : 'info'}>
              <span role={notice.tone === 'error' ? 'alert' : 'status'}>{notice.message}{notice.body ? ` ${notice.body}` : ''}</span>
            </Callout>}
            {availablePresets.length > 0 && (
              <div className="tiers-starter-chips flex-row gap-2 flex-wrap">
                <span className="tiers-starter-chips-label text-muted nowrap">{t(C.starterPresetsLabel)}</span>
                <ToggleChipGroup label={t(C.starterPresetsLabel)}>
                  {availablePresets.map((preset) => (
                    <ToggleChip key={preset.id} size="xs" mono selected={draft.id.trim() === preset.id} disabled={busy} onClick={() => onApplyPreset(preset)}>
                      {preset.id}
                    </ToggleChip>
                  ))}
                </ToggleChipGroup>
              </div>
            )}
            {mode === 'create' && (
              <Field label={t(C.fieldId)} required hint={t(C.fieldIdHint)}>
                <Input type="text" prefix="tier/" mono value={draft.id} disabled={busy} placeholder={t(C.fieldIdPlaceholder)} onChange={(e) => onChange({ id: e.target.value })} />
              </Field>
            )}
            <Field label={t(C.fieldModel)} required>
              <ModelPickerControl
                variant="field" size="md"
                buttonAriaLabel={`${t(C.fieldModel)}${draft.id.trim() ? ` · tier/${draft.id.trim()}` : ''}`}
                effectiveModel={draft.model || undefined} activeThinkingLevel={displayLevel}
                placeholderLabel={placeholder} buttonTitle={buttonTitle}
                resetLabel={t(C.clearModel)} resetTitle={t(C.clearModel)}
                enableShortcut={false} allowTiers={false} disabled={busy} copy={pickerCopy}
                onNotice={(message, tone, body) => setNotice({ message, tone, body })}
                onApply={(model, level) => onChange({ model, thinkingLevel: level ?? '' })}
                onResetDefault={() => onChange({ model: '', thinkingLevel: '' })}
              />
            </Field>
            <Field
              className="tiers-desc-field"
              label={
                <span className="tiers-desc-label-row flex-between gap-2 w-full">
                  <span>{t(C.fieldDescription)}</span>
                  {draft.description.length > 0 && <span className="tiers-char-count tabular-nums">{draft.description.length}/240</span>}
                </span>
              }
            >
              <Textarea rows={2} maxLength={240} className="tiers-desc-textarea" value={draft.description} disabled={busy} placeholder={t(C.fieldDescriptionPlaceholder)} onChange={(e) => onChange({ description: e.target.value })} />
            </Field>
          </Stack>
        </div>
      )}
    </ModalDialog>
  )
}
