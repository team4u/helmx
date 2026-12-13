import {
  GLOBAL_TEMPLATES_MAX_ITEMS,
  hasTemplateSlots,
  isValidTemplateId,
  type PromptModelScope,
  type PromptTemplate,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { assetsApi, coreRpc } from '../lib/api.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'
import { validateStarterDraft } from './profile-center-model.js'

export interface TemplateFormState {
  id: string
  label: string
  prompt: string
  autoSend: boolean
  model: string
  thinkingLevel: string
  modelScope: PromptModelScope
}

export const templateIdValid = (id: string): boolean => id !== 'new' && isValidTemplateId(id)

export function createInitialTemplateForm(template: PromptTemplate | null, isNew: boolean): TemplateFormState {
  if (isNew || template === null) {
    return { id: '', label: '', prompt: '', autoSend: false, model: '', thinkingLevel: '', modelScope: 'nextTurn' }
  }
  return {
    id: template.id,
    label: template.label,
    prompt: template.prompt,
    autoSend: template.autoSend === true,
    model: template.model ?? '',
    thinkingLevel: template.thinkingLevel ?? '',
    modelScope: template.modelScope ?? 'nextTurn',
  }
}

export function validateTemplateForm(
  form: TemplateFormState,
  isNew: boolean,
  t: WebMessageTranslator,
  existingTemplateIds?: ReadonlyArray<string>,
): string | null {
  if (isNew) {
    const id = form.id.trim()
    if (id === '') return t('profiles.templates.drawer.error.idRequired')
    if (!templateIdValid(id)) return t('profiles.templates.drawer.error.idInvalid')
    if (existingTemplateIds?.includes(id)) return t('profiles.templates.drawer.error.idDuplicate', { id })
  }
  return validateStarterDraft({ label: form.label, prompt: form.prompt, ...(form.autoSend ? { autoSend: true } : {}) }, t)
}

export function validateTemplateFieldHints(
  form: TemplateFormState,
  isNew: boolean,
  existingTemplateIds: ReadonlyArray<string>,
  t: WebMessageTranslator,
): { idError?: string; labelError?: string } {
  const out: { idError?: string; labelError?: string } = {}
  const id = form.id.trim()
  if (isNew && id !== '') {
    if (!templateIdValid(id)) out.idError = t('profiles.templates.drawer.error.idInvalid')
    else if (existingTemplateIds.includes(id)) out.idError = t('profiles.templates.drawer.error.idDuplicate', { id })
  }
  if (form.label !== '' && form.label.trim() === '') {
    out.labelError = t('profiles.starter.error.titleEmpty')
  }
  return out
}

export function isTemplateFormDirty(form: TemplateFormState, baseline: TemplateFormState, isNew: boolean): boolean {
  if (isNew) {
    return (
      form.id.trim() !== '' || form.label.trim() !== '' || form.prompt.trim() !== '' ||
      form.autoSend || form.model.trim() !== '' || form.thinkingLevel.trim() !== '' || form.modelScope !== 'nextTurn'
    )
  }
  return (['id', 'label', 'prompt', 'autoSend', 'model', 'thinkingLevel', 'modelScope'] as const).some(
    (k) => form[k] !== baseline[k],
  )
}

export function buildTemplateSavePayload(form: TemplateFormState): PromptTemplate {
  const model = form.model.trim()
  const thinkingLevel = form.thinkingLevel.trim()
  return {
    id: form.id.trim(),
    label: form.label.trim(),
    prompt: form.prompt,
    ...(form.autoSend && !hasTemplateSlots(form.prompt) ? { autoSend: true } : {}),
    ...(model !== '' ? { model } : {}),
    ...(thinkingLevel !== '' ? { thinkingLevel } : {}),
    ...(model !== '' || thinkingLevel !== '' ? { modelScope: form.modelScope } : {}),
  }
}

export const filterTemplates = (templates: ReadonlyArray<PromptTemplate>, query: string): PromptTemplate[] =>
  templates.filter((tpl) => matchesNormalizedQuery(query, [tpl.id, tpl.label, tpl.prompt, tpl.model]))

export const templatesAtLimit = (templates: ReadonlyArray<PromptTemplate>): boolean =>
  templates.length >= GLOBAL_TEMPLATES_MAX_ITEMS

export function saveTemplateForm(form: TemplateFormState): Promise<PromptTemplate> {
  const { id, ...body } = buildTemplateSavePayload(form)
  return templatesApi.save(id, body)
}

export const templatesApi = {
  save: (id: string, template: Omit<PromptTemplate, 'id'> & { id?: string }) => assetsApi.saveTemplate(id, template),
  delete: (id: string) => coreRpc.call('templates.delete', { id }),
}
