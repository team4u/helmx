import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PromptTemplate } from '@helmx/protocol/browser'
import {
  Button,
  Callout,
  Card,
  ConfirmDialog,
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
    if (!open) {
      setShowDeleteConfirm(false)
      setShowDiscardConfirm(false)
      setError(null)
      return
    }
    const next = createInitialTemplateForm(template, isNew)
    setForm(next)
    setBaseline(next)
    setError(null)
    setShowDeleteConfirm(false)
    setShowDiscardConfirm(false)
  }, [open, templateKey, template, isNew])

  const isDirty = useMemo(() => isTemplateFormDirty(form, baseline, isNew), [form, baseline, isNew])
  const disabled = isSaving || isDeleting
  const canDelete = !isNew && template !== null

  const handleRequestClose = useCallback(() => {
    if (isDirty) {
      setShowDiscardConfirm(true)
    } else {
      onClose()
    }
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
      if (!mountedRef.current) return
      setError(errorText(err))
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

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !isImeComposing(event)) {
        if (disabled || (isNew && !templateIdValid(form.id.trim()))) return
        event.preventDefault()
        void handleSave()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [disabled, form.id, handleSave, isNew, open])

  const titleText = isNew
    ? t('profiles.templates.drawer.newTitle')
    : form.label || template?.label || template?.id || t('profiles.templates.drawer.titleFallback')

  const saveDisabled = disabled || (isNew && !templateIdValid(form.id.trim()))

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
        <>
          <div className="drawer-footer-left">
            {canDelete ? (
              <Button
                variant="danger"
                size="sm"
                icon="trash-2"
                disabled={disabled}
                onClick={() => setShowDeleteConfirm(true)}
              >
                {t('profiles.templates.drawer.delete')}
              </Button>
            ) : null}
          </div>
          <div className="drawer-footer-right">
            <Button variant="secondary" size="sm" disabled={disabled} onClick={handleRequestClose}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon="check"
              pending={isSaving}
              disabled={saveDisabled}
              onClick={() => void handleSave()}
            >
              {isSaving ? t('profiles.drawer.saving') : t('profiles.templates.drawer.save')}
            </Button>
          </div>
        </>
      }
      aux={
        <>
          <ConfirmDialog
            open={showDeleteConfirm}
            inline={inline}
            danger
            title={t('profiles.templates.drawer.delete')}
            description={t('profiles.templates.drawer.deleteConfirm.body', {
              name: form.label || form.id,
            })}
            confirmText={isDeleting ? t('profiles.drawer.deleting') : t('profiles.drawer.deleteConfirm.confirm')}
            cancelText={t('common.cancel')}
            onOpenChange={setShowDeleteConfirm}
            onConfirm={() => void handleConfirmDelete()}
          />
          <ConfirmDialog
            open={showDiscardConfirm}
            inline={inline}
            danger
            title={t('profiles.drawer.discardConfirm.title')}
            description={t('profiles.drawer.discardConfirm.body')}
            confirmText={t('profiles.drawer.discardConfirm.confirm')}
            cancelText={t('profiles.drawer.discardConfirm.cancel')}
            onOpenChange={setShowDiscardConfirm}
            onConfirm={() => {
              setShowDiscardConfirm(false)
              onClose()
            }}
          />
        </>
      }
    >
      {error !== null ? (
        <Callout tone="err">
          <span className="callout-text" role="alert">{error}</span>
        </Callout>
      ) : null}

      <Card variant="subtle">
        <Stack direction="vertical" gap="md">
          <Field
            label={t('profiles.templates.drawer.field.id')}
            htmlFor="template-form-id"
            required={isNew}
            layout="horizontal"
          >
            {isNew ? (
              <Input
                id="template-form-id"
                mono
                placeholder={t('profiles.templates.drawer.field.idPlaceholder')}
                value={form.id}
                disabled={disabled}
                onChange={(e) =>
                  setForm((prev) => ({
                    ...prev,
                    id: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''),
                  }))
                }
              />
            ) : (
              <Input id="template-form-id" mono value={form.id} disabled readOnly />
            )}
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
          onChange={(prompt) => setForm((prev) => ({ ...prev, prompt }))}
          onSave={() => {
            if (!saveDisabled) void handleSave()
          }}
          onEditorKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !isImeComposing(event)) {
              if (saveDisabled) return false
              event.preventDefault()
              event.stopPropagation()
              void handleSave()
              return true
            }
            return false
          }}
        />
        <HelperText className="profile-starters-syntax-hint">
          {t('profiles.templates.drawer.syntaxHint')}
        </HelperText>
      </Card>
    </DetailDrawer>
  )
}
