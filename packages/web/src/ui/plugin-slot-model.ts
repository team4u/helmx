import { slotTargetIssue, type ConversationScope, type PluginSlotContributionSpec } from '@helmx/protocol/browser'
import type { QualifiedUiSpec } from '../lib/types.js'

export type SlotContribution = QualifiedUiSpec<PluginSlotContributionSpec>

export function collectSlotItems(
  contributions: ReadonlyArray<SlotContribution>,
  qualifiedName: string,
  scopeFilter: (scope: ConversationScope | undefined) => boolean,
): SlotContribution[] {
  if (slotTargetIssue(qualifiedName) !== undefined) return []
  return contributions
    .filter((item) => item.spec.target === qualifiedName && scopeFilter(item.spec.scope))
    .sort((a, b) =>
      (b.spec.priority ?? 0) - (a.spec.priority ?? 0) ||
      (a.spec.order ?? 100) - (b.spec.order ?? 100),
    )
}
