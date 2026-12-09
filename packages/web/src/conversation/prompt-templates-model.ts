/**
 * Pure prompt-template composition and filtering helpers shared across
 * standby chips, empty-timeline chips, Composer `+` menu, and `/` slash menu.
 * Exports only pure functions and TS types (Fast Refresh safe).
 */
import {
  PROFILE_STARTERS_EMPTY_PIN_LIMIT,
  formatModelShortName,
  type ProfileStarterPrompt,
  type PromptModelScope,
  type PromptTemplate,
} from '@helmx/protocol/browser'

export interface PromptTemplateModelPreset {
  model?: string
  thinkingLevel?: string
  modelScope?: PromptModelScope
}

export interface ApplyStarterOptions {
  readonly onlyIfEmpty?: boolean
  readonly autoSend?: boolean
}

export interface ResolvedPromptTemplate {
  key: string
  source: 'profile' | 'global'
  /** Template ID for global templates (omitted for profile starters). */
  templateId?: string
  label: string
  prompt: string
  autoSend?: boolean
  model?: string
  thinkingLevel?: string
  modelScope?: PromptModelScope
}

/** Shared visual icon across template lists, chips, `+` menu, and `/` slash menu. */
export function templateActionIcon(
  hasSlots: boolean,
  autoSend?: boolean,
): 'sliders' | 'send' | 'corner-down-right' {
  if (hasSlots) return 'sliders'
  return autoSend === true ? 'send' : 'corner-down-right'
}

/** Extract a normalized model preset from a profile starter or global template. */
export function presetOfTemplate(
  item: Pick<ProfileStarterPrompt, 'model' | 'thinkingLevel' | 'modelScope'>,
): PromptTemplateModelPreset | undefined {
  const model = item.model?.trim() || undefined
  const thinkingLevel = item.thinkingLevel?.trim() || undefined
  if (model === undefined && thinkingLevel === undefined) return undefined
  return {
    ...(model !== undefined ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    modelScope: item.modelScope === 'session' ? 'session' : 'nextTurn',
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
        ...(s.autoSend === true ? { autoSend: true } : {}),
        ...(s.model !== undefined ? { model: s.model } : {}),
        ...(s.thinkingLevel !== undefined ? { thinkingLevel: s.thinkingLevel } : {}),
        ...(s.modelScope !== undefined ? { modelScope: s.modelScope } : {}),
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
        ...(tpl.autoSend === true ? { autoSend: true } : {}),
        ...(tpl.model !== undefined ? { model: tpl.model } : {}),
        ...(tpl.thinkingLevel !== undefined ? { thinkingLevel: tpl.thinkingLevel } : {}),
        ...(tpl.modelScope !== undefined ? { modelScope: tpl.modelScope } : {}),
      })
    }
  }
  return out
}

/** Compact display label for a template's optional model preset (e.g. `claude-sonnet-4 · high` or `claude-sonnet-4 · high · 会话`). */
export function formatTemplateModelBadge(
  item: Pick<ProfileStarterPrompt, 'model' | 'thinkingLevel' | 'modelScope'>,
  scopeLabels?: { session: string; nextTurn: string },
): string | undefined {
  const model = item.model?.trim()
  const thinking = item.thinkingLevel?.trim()
  const shortModel = model !== undefined && model !== '' ? formatModelShortName(model) : ''
  const base =
    shortModel !== '' && thinking !== undefined && thinking !== ''
      ? `${shortModel} · ${thinking}`
      : shortModel !== ''
        ? shortModel
        : thinking !== undefined && thinking !== ''
          ? thinking
          : undefined
  if (base === undefined) return undefined
  if (scopeLabels === undefined) return base
  const scopeLabel = item.modelScope === 'session' ? scopeLabels.session : scopeLabels.nextTurn
  return `${base} · ${scopeLabel}`
}
