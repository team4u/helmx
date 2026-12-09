import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hasTemplateSlots, type PromptTemplate } from '@helmx/protocol/browser'
import {
  Callout,
  Card,
  Checkbox,
  DetailDrawer,
  Field,
  HelperText,
  Input,
  MarkdownEditor,
  MonoId,
  Stack,
} from '@helmx/ui'
import { ModelPickerControl, useHostModels } from '@helmx/plugin-client'
import { resolveDefaultChainThinkingLevel } from '@helmx/plugin-client/pure'
import { useModelPickerControlAdapter } from '../conversation/model-picker-adapter.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { errorText } from '../lib/error-text.js'
import { isImeComposing } from '../lib/ime.js'
import { ProfileConfirmDialogs } from './profile-detail/ProfileConfirmDialogs.js'
import { ProfileDrawerFooter } from './profile-detail/ProfileDrawerFooter.js'
import {
  buildTemplateSavePayload,
  createInitialTemplateForm,
  isTemplateFormDirty,
  templateIdValid,
  templatesApi,
  validateTemplateForm,
  type TemplateFormState,
} from './template-form-model.js'

export interface TemplateDetailDrawerProps {
  template: PromptTemplate | null
  isNew?: boolean
  open: boolean
  onClose: () => void
  inline?: boolean
  onSaved?: (saved: PromptTemplate) => void
  onDeleted?: (id: string) => void
}

/**
 * Right slide-over drawer (520–560px) for creating, editing, and deleting
 * cross-profile global prompt templates.
 */
export function TemplateDetailDrawer({
  template,
  isNew = false,
  open,
  onClose,
  inline = false,
  onSaved,
  onDeleted,
}: TemplateDetailDrawerProps): React.JSX.Element {
  const { t } = useWebLocale()
  const hostModels = useHostModels()
  const pickerAdapter = useModelPickerControlAdapter()

  const initial = useMemo(() => createInitialTemplateForm(template, isNew), [template, isNew])
  const [form, setForm] = useState<TemplateFormState>(initial)
  const [baseline, setBaseline] = useState<TemplateFormState>(initial)
  const [isSaving, setIsSaving] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const templateKey = isNew ? '__new__' : (template?.id ?? '')
  useEffect(() => {
    setShowDeleteConfirm(false)
    setShowDiscardConfirm(false)
    setError(null)
    if (!open) return
    const next = createInitialTemplateForm(template, isNew)
    setForm(next)
    setBaseline(next)
  }, [open, templateKey, template, isNew])

  const isDirty = useMemo(() => isTemplateFormDirty(form, baseline, isNew), [form, baseline, isNew])
  const promptHasSlots = useMemo(() => hasTemplateSlots(form.prompt), [form.prompt])
  const disabled = isSaving || isDeleting
  const canDelete = !isNew && template !== null
  const saveDisabled = disabled || (isNew && !templateIdValid(form.id.trim()))

  const handleRequestClose = useCallback(() => {
    if (isDirty) setShowDiscardConfirm(true)
    else onClose()
  }, [isDirty, onClose])

  const handleSave = useCallback(async () => {
    const issue = validateTemplateForm(form, isNew, t)
    if (issue !== null) {
      setError(issue)
      return
    }
    const payload = buildTemplateSavePayload(form)
    setIsSaving(true)
    setError(null)
    try {
      const saved = await templatesApi.save(payload.id, {
        label: payload.label,
        prompt: payload.prompt,
        ...(payload.autoSend === true ? { autoSend: true } : {}),
        ...(payload.model !== undefined ? { model: payload.model } : {}),
        ...(payload.thinkingLevel !== undefined ? { thinkingLevel: payload.thinkingLevel } : {}),
        ...(payload.modelScope !== undefined ? { modelScope: payload.modelScope } : {}),
      })
      if (!mountedRef.current) return
      const savedForm = createInitialTemplateForm(saved, false)
      setForm(savedForm)
      setBaseline(savedForm)
      onSaved?.(saved)
    } catch (err) {
      if (mountedRef.current) setError(errorText(err))
    } finally {
      if (mountedRef.current) setIsSaving(false)
    }
  }, [form, isNew, onSaved, t])

  const handleConfirmDelete = useCallback(async () => {
    if (!canDelete || template === null) return
    setIsDeleting(true)
    setError(null)
    try {
      await templatesApi.delete(template.id)
      if (!mountedRef.current) return
      setShowDeleteConfirm(false)
      onDeleted?.(template.id)
    } catch (err) {
      if (!mountedRef.current) return
      setShowDeleteConfirm(false)
      setError(errorText(err))
    } finally {
      if (mountedRef.current) setIsDeleting(false)
    }
  }, [canDelete, onDeleted, template])

  const tryShortcutSave = useCallback(
    (event: KeyboardEvent, stopProp = false): boolean => {
      if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter' || isImeComposing(event)) {
        return false
      }
      if (saveDisabled) return false
      event.preventDefault()
      if (stopProp) event.stopPropagation()
      void handleSave()
      return true
    },
    [handleSave, saveDisabled],
  )

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.defaultPrevented) tryShortcutSave(event)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, tryShortcutSave])

  const titleText = isNew
    ? t('profiles.templates.drawer.newTitle')
    : form.label || template?.label || template?.id || t('profiles.templates.drawer.titleFallback')

  return (
    <DetailDrawer
      open={open}
      inline={inline}
      onClose={handleRequestClose}
      title={titleText}
      titleClassName="break-word"
      meta={!isNew && form.id ? <MonoId value={form.id} /> : undefined}
      metaClassName="text-subtle break-word"
      aria-label={titleText}
      closeLabel={t('common.close')}
      footer={
        <ProfileDrawerFooter
          canDelete={canDelete}
          isSaving={isSaving}
          isDeleting={isDeleting}
          saveDisabled={saveDisabled}
          deleteLabel={t('profiles.templates.drawer.delete')}
          saveLabel={t('profiles.templates.drawer.save')}
          onRequestDelete={() => setShowDeleteConfirm(true)}
          onRequestClose={handleRequestClose}
          onSave={() => void handleSave()}
        />
      }
      aux={
        <ProfileConfirmDialogs
          inline={inline}
          deleteTargetName={form.label || form.id}
          deleteTitle={t('profiles.templates.drawer.delete')}
          deleteDescription={t('profiles.templates.drawer.deleteConfirm.body', {
            name: form.label || form.id,
          })}
          showDeleteConfirm={showDeleteConfirm}
          onShowDeleteChange={setShowDeleteConfirm}
          isDeleting={isDeleting}
          onConfirmDelete={() => void handleConfirmDelete()}
          showDiscardConfirm={showDiscardConfirm}
          onShowDiscardChange={setShowDiscardConfirm}
          onDiscard={() => {
            setShowDiscardConfirm(false)
            onClose()
          }}
        />
      }
    >
      {error !== null && (
        <Callout tone="err">
          <span className="callout-text" role="alert">{error}</span>
        </Callout>
      )}

      <Card variant="subtle">
        <Stack direction="vertical" gap="md">
          <Field
            label={t('profiles.templates.drawer.field.id')}
            htmlFor="template-form-id"
            required={isNew}
            layout="horizontal"
          >
            <Input
              id="template-form-id"
              mono
              placeholder={isNew ? t('profiles.templates.drawer.field.idPlaceholder') : undefined}
              value={form.id}
              disabled={disabled || !isNew}
              readOnly={!isNew}
              onChange={
                isNew
                  ? (e) =>
                      setForm((prev) => ({
                        ...prev,
                        id: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''),
                      }))
                  : undefined
              }
            />
          </Field>

          <Field
            label={t('profiles.templates.drawer.field.label')}
            htmlFor="template-form-label"
            required
            layout="horizontal"
          >
            <Input
              id="template-form-label"
              placeholder={t('profiles.templates.drawer.field.labelPlaceholder')}
              value={form.label}
              disabled={disabled}
              onChange={(e) => setForm((prev) => ({ ...prev, label: e.target.value }))}
            />
          </Field>

          <Field
            label={t('profiles.templates.drawer.field.model')}
            htmlFor="template-form-model"
            hint={t('profiles.templates.drawer.field.modelHint')}
            layout="horizontal"
          >
            <ModelPickerControl
              variant="field"
              buttonId="template-form-model"
              buttonAriaLabel={t('profiles.templates.drawer.field.model')}
              buttonTitle={form.model || t('profiles.drawer.starters.modelDefault')}
              placeholderLabel={t('profiles.drawer.starters.modelDefault')}
              effectiveModel={form.model}
              activeThinkingLevel={resolveDefaultChainThinkingLevel(hostModels, form.model, form.thinkingLevel)}
              presetScopeMode={{
                scope: form.modelScope,
                onScopeChange: (scope) => setForm((prev) => ({ ...prev, modelScope: scope })),
              }}
              resetLabel={t('profiles.drawer.starters.modelDefault')}
              resetTitle={t('profiles.drawer.starters.modelDefault')}
              enableShortcut={false}
              disabled={disabled}
              {...pickerAdapter}
              onApply={(model, level) =>
                setForm((prev) => ({ ...prev, model, thinkingLevel: level ?? '' }))
              }
              onResetDefault={() =>
                setForm((prev) => ({ ...prev, model: '', thinkingLevel: '', modelScope: 'nextTurn' }))
              }
            />
          </Field>

          <Field
            label={t('profiles.templates.drawer.field.autoSend')}
            htmlFor={false}
            hint={
              promptHasSlots
                ? t('profiles.templates.drawer.field.autoSendDisabledSlots')
                : t('profiles.templates.drawer.field.autoSendHint')
            }
            layout="horizontal"
          >
            <Checkbox
              checked={!promptHasSlots && form.autoSend}
              disabled={disabled || promptHasSlots}
              label={t('profiles.templates.drawer.field.autoSendLabel')}
              onChange={(checked) => setForm((prev) => ({ ...prev, autoSend: checked }))}
            />
          </Field>
        </Stack>
      </Card>

      <Card variant="subtle" title={t('profiles.templates.drawer.field.prompt')}>
        <MarkdownEditor
          id="template-form-prompt"
          variant="field"
          promptSafe
          highlightTemplateSlots
          enableTemplateSlotInserter
          minRows={6}
          maxHeight={480}
          placeholder={t('profiles.templates.drawer.field.promptPlaceholder')}
          value={form.prompt}
          disabled={disabled}
          aria-label={t('profiles.templates.drawer.field.prompt')}
          onChange={(prompt) =>
            setForm((prev) => ({
              ...prev,
              prompt,
              ...(prev.autoSend && hasTemplateSlots(prompt) ? { autoSend: false } : {}),
            }))
          }
          onSave={() => {
            if (!saveDisabled) void handleSave()
          }}
          onEditorKeyDown={(event) => tryShortcutSave(event, true)}
        />
        <HelperText className="profile-starters-syntax-hint">
          {t('profiles.templates.drawer.syntaxHint')}
        </HelperText>
      </Card>
    </DetailDrawer>
  )
}
