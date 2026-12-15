import type { ConversationScope, PluginSlotContributionSpec } from '@helmx/protocol/browser'
import type { QualifiedUiSpec } from '../lib/types.js'

export type SlotContribution = QualifiedUiSpec<PluginSlotContributionSpec>

export function isValidSlotTarget(target: string): boolean {
  const slash = target.indexOf('/')
  if (slash <= 0 || slash >= target.length - 1 || target.indexOf('/', slash + 1) >= 0) return false
  return /^[A-Za-z0-9:_-]+$/.test(target.slice(0, slash)) && /^[A-Za-z0-9._-]+$/.test(target.slice(slash + 1))
}

export function collectSlotItems(
  contributions: ReadonlyArray<SlotContribution>,
  qualifiedName: string,
  scopeFilter: (scope: ConversationScope | undefined) => boolean,
): SlotContribution[] {
  if (!isValidSlotTarget(qualifiedName)) return []
  return contributions
    .filter((item) => item.spec.target === qualifiedName && scopeFilter(item.spec.scope))
    .map((item, index) => ({ item, index }))
    .sort((a, b) =>
      (b.item.spec.priority ?? 0) - (a.item.spec.priority ?? 0) ||
      (a.item.spec.order ?? 100) - (b.item.spec.order ?? 100) ||
      a.index - b.index,
    )
    .map((entry) => entry.item)
}
