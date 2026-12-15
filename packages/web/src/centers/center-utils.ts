import { MODEL_TIER_PREFIX, parseModelTierRef, type ConversationSummary, type HostModelsSlice } from '@helmx/protocol/browser'

export function formatVersionTag(version: string | undefined | null): string | null {
  const trimmed = version?.trim() ?? ''
  return trimmed === '' ? null : trimmed.startsWith('v') ? trimmed : `v${trimmed}`
}

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const parseBooleanState = (raw: unknown): boolean | undefined =>
  typeof raw === 'boolean' ? raw : undefined

export function resolveTierModelTarget(
  modelRef: string | undefined,
  catalog?: Pick<HostModelsSlice, 'modelTiers'>,
): string | undefined {
  if (!modelRef || parseModelTierRef(modelRef) === undefined) return undefined
  return catalog?.modelTiers?.find((item) => item.id === modelRef.slice(`${MODEL_TIER_PREFIX}/`.length))?.model || undefined
}

export function countConversationModelOverrides(
  conversations: ReadonlyArray<ConversationSummary>,
  profileId?: string,
): { sessionOverrideCount: number; tempOverrideCount: number } {
  let sessionOverrideCount = 0
  let tempOverrideCount = 0
  for (const c of conversations) {
    if (c.tags?.includes('archived')) continue
    if (profileId !== undefined && c.profileId !== profileId) continue
    if (c.runtimeModelOverride === true) tempOverrideCount += 1
    if (typeof c.modelOverride === 'string' && c.modelOverride.trim() !== '') sessionOverrideCount += 1
  }
  return { sessionOverrideCount, tempOverrideCount }
}
