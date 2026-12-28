import { MODEL_TIER_PREFIX, parseModelTierRef, type HostModelsSlice } from '@helmx/protocol/browser'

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
