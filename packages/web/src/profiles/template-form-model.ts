/**
 * Pure form, validation, filtering, and HTTP facade helpers for cross-profile
 * global prompt templates (`ProfileCenter` Templates tab & `TemplateDetailDrawer`).
 * Exports only pure functions and TS types (Fast Refresh safe).
 */
import {
  GLOBAL_TEMPLATES_MAX_ITEMS,
  hasTemplateSlots,
  isValidTemplateId,
  type PromptModelScope,
  type PromptTemplate,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { assetsApi } from '../lib/api.js'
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

/** Validate a global template ID (same regex as protocol; `'new'` is reserved for create route). */
export function templateIdValid(id: string): boolean {
  return id !== 'new' && isValidTemplateId(id)
}

export function createInitialTemplateForm(
  template: PromptTemplate | null,
  isNew: boolean,
): TemplateFormState {
  if (isNew || template === null) {
    return {
      id: '',
      label: '',
      prompt: '',
      autoSend: false,
      model: '',
      thinkingLevel: '',
      modelScope: 'nextTurn',
    }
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
): string | null {
  if (isNew) {
    const id = form.id.trim()
    if (id === '') return t('profiles.templates.drawer.error.idRequired')
    if (!templateIdValid(id)) return t('profiles.templates.drawer.error.idInvalid')
  }
  return validateStarterDraft(
    { label: form.label, prompt: form.prompt, ...(form.autoSend ? { autoSend: true } : {}) },
    t,
  )
}

export function isTemplateFormDirty(
  form: TemplateFormState,
  baseline: TemplateFormState,
  isNew: boolean,
): boolean {
  if (isNew) {
    return (
      form.id.trim() !== '' ||
      form.label.trim() !== '' ||
      form.prompt.trim() !== '' ||
      form.autoSend ||
      form.model.trim() !== '' ||
      form.thinkingLevel.trim() !== '' ||
      form.modelScope !== 'nextTurn'
    )
  }
  return (
    form.id !== baseline.id ||
    form.label !== baseline.label ||
    form.prompt !== baseline.prompt ||
    form.autoSend !== baseline.autoSend ||
    form.model !== baseline.model ||
    form.thinkingLevel !== baseline.thinkingLevel ||
    form.modelScope !== baseline.modelScope
  )
}

export function buildTemplateSavePayload(form: TemplateFormState): PromptTemplate {
  const model = form.model.trim()
  const thinkingLevel = form.thinkingLevel.trim()
  const hasModelOrThinking = model !== '' || thinkingLevel !== ''
  return {
    id: form.id.trim(),
    label: form.label.trim(),
    prompt: form.prompt,
    ...(form.autoSend && !hasTemplateSlots(form.prompt) ? { autoSend: true } : {}),
    ...(model !== '' ? { model } : {}),
    ...(thinkingLevel !== '' ? { thinkingLevel } : {}),
    ...(hasModelOrThinking ? { modelScope: form.modelScope } : {}),
  }
}

export function filterTemplates(
  templates: ReadonlyArray<PromptTemplate>,
  query: string,
): PromptTemplate[] {
  return templates.filter((tpl) => matchesNormalizedQuery(query, [tpl.id, tpl.label, tpl.prompt, tpl.model]))
}

export function templatesAtLimit(templates: ReadonlyArray<PromptTemplate>): boolean {
  return templates.length >= GLOBAL_TEMPLATES_MAX_ITEMS
}

/** Submits the draft: the trimmed `id` rides the request path for both create and update. */
export function saveTemplateForm(form: TemplateFormState): Promise<PromptTemplate> {
  const { id, ...body } = buildTemplateSavePayload(form)
  return templatesApi.save(id, body)
}

export const templatesApi = {
  list: () => assetsApi.listTemplates(),
  save: (id: string, template: Omit<PromptTemplate, 'id'> & { id?: string }) =>
    assetsApi.saveTemplate(id, template),
  delete: (id: string) => assetsApi.deleteTemplate(id),
}
