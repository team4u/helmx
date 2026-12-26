import type { TierTemplate } from './contracts.js'

export function sortTemplates(templates: readonly TierTemplate[] | Readonly<Record<string, TierTemplate>>): TierTemplate[] {
  return Object.values(templates).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
}
