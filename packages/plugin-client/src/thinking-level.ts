import { MODEL_THINKING_LEVELS, parseModelTierRef, type HostModelsSlice } from '@helmx/protocol/browser'

export type DefaultThinkingLevelChain = 'conversation' | 'compaction' | 'tier'

export function resolveEffectiveThinkingLevel(levels: ReadonlyArray<string>, activeLevel: string): string {
  if (!levels.length || !activeLevel) return ''
  if (levels.includes(activeLevel) || activeLevel === 'off') return activeLevel
  const requested = MODEL_THINKING_LEVELS.findIndex(level => level === activeLevel)
  if (requested < 0) return ''
  return MODEL_THINKING_LEVELS.find((level, index) => index > requested && levels.includes(level))
    ?? MODEL_THINKING_LEVELS.findLast((level, index) => index < requested && levels.includes(level)) ?? ''
}

export function resolveDefaultChainThinkingLevel(
  catalog: Pick<HostModelsSlice, 'models' | 'modelTiers' | 'modelThinkingLevels'> | undefined,
  modelRef: string | undefined,
  configuredLevel: string | undefined,
  chain: DefaultThinkingLevelChain = 'conversation',
): string {
  const ref = modelRef?.trim()
  if (!ref) return ''
  const tierId = parseModelTierRef(ref)
  const tier = tierId === undefined ? undefined : catalog?.modelTiers?.find(entry => entry.id === tierId)
  if (tierId !== undefined && !tier?.thinkingLevels) return ''
  const configured = configuredLevel?.trim() ?? ''
  const modelDefault = catalog?.modelThinkingLevels?.[tier?.model ?? ref]?.trim() ?? ''
  const level = chain === 'compaction' ? configured || tier?.thinkingLevel || modelDefault
    : chain === 'tier' ? configured || modelDefault : tier?.thinkingLevel || modelDefault || configured
  const levels = tier?.thinkingLevels ?? catalog?.models.find(model => model.id === ref)?.thinkingLevels
  return levels === undefined ? level : resolveEffectiveThinkingLevel(levels, level)
}
