/**
 * Pure prompt-template composition and filtering helpers shared across
 * standby chips, empty-timeline chips, Composer `+` menu, and `/` slash menu.
 * Exports only pure functions and TS types (Fast Refresh safe).
 */
import {
  PROFILE_STARTERS_EMPTY_PIN_LIMIT,
  formatModelShortName,
  type ProfileStarterPrompt,
  type PromptTemplate,
} from '@helmx/protocol/browser'

export interface PromptTemplateModelPreset {
  model?: string
  thinkingLevel?: string
}

export interface ResolvedPromptTemplate {
  key: string
  source: 'profile' | 'global'
  /** Template ID for global templates (omitted for profile starters). */
  templateId?: string
  label: string
  prompt: string
  model?: string
  thinkingLevel?: string
}

/** Extract a normalized one-turn model preset from a profile starter or global template. */
export function presetOfTemplate(
  item: Pick<ProfileStarterPrompt, 'model' | 'thinkingLevel'>,
): PromptTemplateModelPreset | undefined {
  const model = item.model?.trim() || undefined
  const thinkingLevel = item.thinkingLevel?.trim() || undefined
  if (model === undefined && thinkingLevel === undefined) return undefined
  return {
    ...(model !== undefined ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  }
}

/**
 * Filter profile starters for the empty standby / empty timeline shortcut chip strip:
 * keeps entries with `pinToEmpty !== false` and caps at `PROFILE_STARTERS_EMPTY_PIN_LIMIT` (6)
 * so empty states never turn into a button wall. `+` and `/` menus always list every template.
 */
export function selectEmptyPinnedStarters(
  starters: ReadonlyArray<ProfileStarterPrompt> | undefined,
): ProfileStarterPrompt[] {
  if (starters === undefined || starters.length === 0) return []
  return starters
    .filter((starter) => starter.pinToEmpty !== false)
    .slice(0, PROFILE_STARTERS_EMPTY_PIN_LIMIT)
}

/**
 * Merge profile starters (first) and cross-profile global templates (second)
 * with stable unique keys for `+` and `/` menus.
 */
export function mergePromptTemplates(
  profileStarters: ReadonlyArray<ProfileStarterPrompt> | undefined,
  globalTemplates: ReadonlyArray<PromptTemplate> | undefined,
): ResolvedPromptTemplate[] {
  const out: ResolvedPromptTemplate[] = []
  if (profileStarters !== undefined) {
    for (let i = 0; i < profileStarters.length; i += 1) {
      const s = profileStarters[i]!
      out.push({
        key: `profile:${i}:${s.label}`,
        source: 'profile',
        label: s.label,
        prompt: s.prompt,
        ...(s.model !== undefined ? { model: s.model } : {}),
        ...(s.thinkingLevel !== undefined ? { thinkingLevel: s.thinkingLevel } : {}),
      })
    }
  }
  if (globalTemplates !== undefined) {
    for (const tpl of globalTemplates) {
      out.push({
        key: `global:${tpl.id}`,
        source: 'global',
        templateId: tpl.id,
        label: tpl.label,
        prompt: tpl.prompt,
        ...(tpl.model !== undefined ? { model: tpl.model } : {}),
        ...(tpl.thinkingLevel !== undefined ? { thinkingLevel: tpl.thinkingLevel } : {}),
      })
    }
  }
  return out
}

/** Compact display label for a template's optional one-turn model preset (e.g. `claude-sonnet-4 · high`). */
export function formatTemplateModelBadge(
  item: Pick<ProfileStarterPrompt, 'model' | 'thinkingLevel'>,
): string | undefined {
  const model = item.model?.trim()
  const thinking = item.thinkingLevel?.trim()
  const shortModel = model !== undefined && model !== '' ? formatModelShortName(model) : ''
  if (shortModel !== '' && thinking !== undefined && thinking !== '') {
    return `${shortModel} · ${thinking}`
  }
  if (shortModel !== '') return shortModel
  if (thinking !== undefined && thinking !== '') return thinking
  return undefined
}
