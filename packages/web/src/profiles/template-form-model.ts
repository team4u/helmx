/**
 * Pure form, validation, filtering, and HTTP facade helpers for cross-profile
 * global prompt templates (`ProfileCenter` Templates tab & `TemplateDetailDrawer`).
 * Exports only pure functions and TS types (Fast Refresh safe).
 */
import {
  GLOBAL_TEMPLATES_MAX_ITEMS,
  isValidTemplateId,
  type PromptModelScope,
  type PromptTemplate,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { assetsApi } from '../lib/api.js'
import { validateStarterDraft } from './profile-center-model.js'

export interface TemplateFormState {
  id: string
  label: string
  prompt: string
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
      model: '',
      thinkingLevel: '',
      modelScope: 'nextTurn',
    }
  }
  return {
    id: template.id,
    label: template.label,
    prompt: template.prompt,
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
  return validateStarterDraft({ label: form.label, prompt: form.prompt }, t)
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
      form.model.trim() !== '' ||
      form.thinkingLevel.trim() !== '' ||
      form.modelScope !== 'nextTurn'
    )
  }
  return (
    form.id !== baseline.id ||
    form.label !== baseline.label ||
    form.prompt !== baseline.prompt ||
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
    ...(model !== '' ? { model } : {}),
    ...(thinkingLevel !== '' ? { thinkingLevel } : {}),
    ...(hasModelOrThinking ? { modelScope: form.modelScope } : {}),
  }
}

export function filterTemplates(
  templates: ReadonlyArray<PromptTemplate>,
  query: string,
): PromptTemplate[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...templates]
  return templates.filter(
    (tpl) =>
      tpl.id.toLowerCase().includes(q) ||
      tpl.label.toLowerCase().includes(q) ||
      tpl.prompt.toLowerCase().includes(q) ||
      (tpl.model !== undefined && tpl.model.toLowerCase().includes(q)),
  )
}

export function templatesAtLimit(templates: ReadonlyArray<PromptTemplate>): boolean {
  return templates.length >= GLOBAL_TEMPLATES_MAX_ITEMS
}

export const templatesApi = {
  list: () => assetsApi.listTemplates(),
  save: (id: string, template: Omit<PromptTemplate, 'id'> & { id?: string }) =>
    assetsApi.saveTemplate(id, template),
  delete: (id: string) => assetsApi.deleteTemplate(id),
}
