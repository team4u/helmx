/**
 * Pure, dependency-free utility helpers shared across Web management centers
 * (safe to import from pure model/API modules without pulling React, UI, or store).
 */

export function formatVersionTag(version: string | undefined | null): string | null {
  const trimmed = version?.trim() ?? ''
  if (trimmed === '') return null
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseBooleanState(raw: unknown): boolean | undefined {
  return typeof raw === 'boolean' ? raw : undefined
}
