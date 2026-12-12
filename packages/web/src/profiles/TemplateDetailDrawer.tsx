import React, { useMemo } from 'react'
import { hasTemplateSlots, type PromptTemplate } from '@helmx/protocol/browser'
import { Card, Checkbox, DetailDrawer, Field, HelperText, Input, MarkdownEditor, MonoId, Stack } from '@helmx/ui'
import { CenterModelPicker, StatusCallout } from '../centers/CenterPrimitives.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ResourceEditorDialogs } from '../ui/ResourceEditorDialogs.js'
import { ResourceEditorFooter } from '../ui/ResourceEditorFooter.js'
import { useModEnterSubmit } from '../ui/use-mod-enter-submit.js'
import { mergeUneditedFields, useResourceEditor } from '../ui/use-resource-editor.js'
import {
  createInitialTemplateForm, isTemplateFormDirty, saveTemplateForm,
  templateIdValid, templatesApi, validateTemplateForm, type TemplateFormState,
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

export function TemplateDetailDrawer({
  template, isNew = false, open, onClose, inline = false, onSaved, onDeleted,
}: TemplateDetailDrawerProps): React.JSX.Element {
  const { t } = useWebLocale()
  const editor = useResourceEditor<PromptTemplate, TemplateFormState>({
    item: template, isNew, open, scopeKey: template?.id ?? '', onClose,
    toDraft: (tpl) => createInitialTemplateForm(tpl, isNew),
    refresh: mergeUneditedFields,
    isDirty: isTemplateFormDirty,
    validate: (draft) => validateTemplateForm(draft, isNew, t),
    save: saveTemplateForm,
    settle: (submitted, saved, current) => mergeUneditedFields(current, submitted, createInitialTemplateForm(saved, false)),
    remove: template === null ? undefined : (tpl) => templatesApi.delete(tpl.id),
    onSaved,
    onDeleted: (tpl) => onDeleted?.(tpl.id),
  })
  const { draft: form, patch } = editor
  const disabled = editor.busy
  const saveDisabled = isNew && !templateIdValid(form.id.trim())
  const tryShortcutSave = useModEnterSubmit(open, () => !disabled && !saveDisabled, () => void editor.save())
  const promptHasSlots = useMemo(() => hasTemplateSlots(form.prompt), [form.prompt])
  const titleText = isNew
    ? t('profiles.templates.drawer.newTitle')
    : form.label || template?.label || template?.id || t('profiles.templates.drawer.titleFallback')

  return (
    <DetailDrawer
      open={open}
      inline={inline}
      onClose={editor.requestClose}
      initialFocus="first-field"
      title={titleText}
      titleClassName="break-word"
      meta={!isNew && form.id ? <MonoId value={form.id} /> : undefined}
      metaClassName="text-subtle break-word"
      aria-label={titleText}
      closeLabel={t('common.close')}
      footer={
        <ResourceEditorFooter
          editor={editor}
          saveDisabled={saveDisabled}
          deleteLabel={t('profiles.templates.drawer.delete')}
          saveLabel={t('profiles.templates.drawer.save')}
        />
      }
      aux={
        <ResourceEditorDialogs
          editor={editor}
          inline={inline}
          deleteTitle={t('profiles.templates.drawer.delete')}
          deleteDescription={t('profiles.templates.drawer.deleteConfirm.body', { name: form.label || form.id })}
        />
      }
    >
      {editor.error !== null && <StatusCallout tone="err">{editor.error}</StatusCallout>}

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
              value={form.id}
              disabled={disabled || !isNew}
              readOnly={!isNew}
              placeholder={isNew ? t('profiles.templates.drawer.field.idPlaceholder') : undefined}
              onChange={
                isNew
                  ? (e) => patch({ id: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') })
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
              onChange={(e) => patch({ label: e.target.value })}
            />
          </Field>
          <Field
            label={t('profiles.templates.drawer.field.model')}
            htmlFor="template-form-model"
            hint={t('profiles.templates.drawer.field.modelHint')}
            layout="horizontal"
          >
            <CenterModelPicker
              buttonId="template-form-model"
              ariaLabel={t('profiles.templates.drawer.field.model')}
              placeholder={t('profiles.drawer.starters.modelDefault')}
              model={form.model}
              thinkingLevel={form.thinkingLevel}
              presetScopeMode={{ scope: form.modelScope, onScopeChange: (modelScope) => patch({ modelScope }) }}
              disabled={disabled}
              onApply={(model, level) => patch({ model, thinkingLevel: level ?? '' })}
              onReset={() => patch({ model: '', thinkingLevel: '', modelScope: 'nextTurn' })}
            />
          </Field>
          <Field
            label={t('profiles.templates.drawer.field.autoSend')}
            htmlFor={false}
            layout="horizontal"
            hint={t(
              promptHasSlots
                ? 'profiles.templates.drawer.field.autoSendDisabledSlots'
                : 'profiles.templates.drawer.field.autoSendHint',
            )}
          >
            <Checkbox
              checked={!promptHasSlots && form.autoSend}
              disabled={disabled || promptHasSlots}
              label={t('profiles.templates.drawer.field.autoSendLabel')}
              onChange={(autoSend) => patch({ autoSend })}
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
            patch({ prompt, ...(form.autoSend && hasTemplateSlots(prompt) ? { autoSend: false } : {}) })
          }
          onSave={() => {
            if (!disabled && !saveDisabled) void editor.save()
          }}
          onEditorKeyDown={(event) => tryShortcutSave(event, true)}
        />
        <HelperText className="profile-starters-syntax-hint">{t('profiles.templates.drawer.syntaxHint')}</HelperText>
      </Card>
    </DetailDrawer>
  )
}
