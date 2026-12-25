/** Pure prompt-template composition and filtering helpers. */
import { PROFILE_STARTERS_EMPTY_PIN_LIMIT, formatModelDisplay, type ModelDisplayResolver, type ProfileStarterPrompt, type PromptModelScope, type PromptTemplate } from '@helmx/protocol/browser'

export interface PromptTemplateModelPreset { model?: string; thinkingLevel?: string; modelScope?: PromptModelScope }
export interface ApplyStarterOptions { readonly onlyIfEmpty?: boolean; readonly autoSend?: boolean }
export interface ResolvedPromptTemplate {
  key: string; source: 'profile' | 'global'; templateId?: string; label: string; prompt: string
  autoSend?: boolean; model?: string; thinkingLevel?: string; modelScope?: PromptModelScope
}

export const templateActionIcon = (hasSlots: boolean, autoSend?: boolean): 'sliders' | 'send' | 'corner-down-right' =>
  hasSlots ? 'sliders' : autoSend === true ? 'send' : 'corner-down-right'

export function presetOfTemplate(item: Pick<ProfileStarterPrompt, 'model' | 'thinkingLevel' | 'modelScope'>): PromptTemplateModelPreset | undefined {
  const model = item.model?.trim() || undefined
  const thinkingLevel = item.thinkingLevel?.trim() || undefined
  if (model === undefined && thinkingLevel === undefined) return undefined
  return { ...(model !== undefined ? { model } : {}), ...(thinkingLevel !== undefined ? { thinkingLevel } : {}), modelScope: item.modelScope === 'session' ? 'session' : 'nextTurn' }
}

export const selectEmptyPinnedStarters = (starters: ReadonlyArray<ProfileStarterPrompt> | undefined): ProfileStarterPrompt[] =>
  starters ? starters.filter((s) => s.pinToEmpty !== false).slice(0, PROFILE_STARTERS_EMPTY_PIN_LIMIT) : []

const pickTemplateFields = (s: Pick<ProfileStarterPrompt, 'label' | 'prompt' | 'autoSend' | 'model' | 'thinkingLevel' | 'modelScope'>) => ({
  label: s.label, prompt: s.prompt,
  ...(s.autoSend === true ? { autoSend: true } : {}),
  ...(s.model !== undefined ? { model: s.model } : {}),
  ...(s.thinkingLevel !== undefined ? { thinkingLevel: s.thinkingLevel } : {}),
  ...(s.modelScope !== undefined ? { modelScope: s.modelScope } : {}),
})

export function mergePromptTemplates(
  profileStarters: ReadonlyArray<ProfileStarterPrompt> | undefined,
  globalTemplates: ReadonlyArray<PromptTemplate> | undefined,
): ResolvedPromptTemplate[] {
  return [
    ...(profileStarters ?? []).map((s, i): ResolvedPromptTemplate => ({ key: `profile:${i}:${s.label}`, source: 'profile', ...pickTemplateFields(s) })),
    ...(globalTemplates ?? []).map((tpl): ResolvedPromptTemplate => ({ key: `global:${tpl.id}`, source: 'global', templateId: tpl.id, ...pickTemplateFields(tpl) })),
  ]
}

export function formatTemplateModelBadge(
  item: Pick<ProfileStarterPrompt, 'model' | 'thinkingLevel' | 'modelScope'>,
  scopeLabels?: { session: string; nextTurn: string },
  displayModel: ModelDisplayResolver = formatModelDisplay,
): string | undefined {
  const shortModel = displayModel(item.model?.trim()).name
  const thinking = item.thinkingLevel?.trim() ?? ''
  const base = shortModel && thinking ? `${shortModel} · ${thinking}` : shortModel || thinking || undefined
  if (base === undefined || scopeLabels === undefined) return base
  return `${base} · ${item.modelScope === 'session' ? scopeLabels.session : scopeLabels.nextTurn}`
}
