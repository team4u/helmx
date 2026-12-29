/**
 * Pure derivation for the builtin:swarm composer activity tray (Fast Refresh compliant).
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import { boardProgressOf, isMemberInFlight, type BoardStateDoc } from './board-model.ts'
import { boardExecutions } from './model-timing.ts'

export type SwarmTraySummary = ReturnType<typeof buildSwarmTraySummary>
export type SwarmTrayItem = SwarmTraySummary['items'][number]

export function buildSwarmTraySummary(
  view: Pick<BoardStateDoc, 'group' | 'members'>,
  conversations: ReadonlyArray<ConversationSummary>,
) {
  const members = boardExecutions(view, conversations)
  const items = members.filter(isMemberInFlight)
    .sort((a, b) => a.conversationId - b.conversationId || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(member => ({ ...member, key: member.name, isBlocked: member.liveState === 'blocked' }))
  const progress = boardProgressOf(members)
  return {
    members, items, workingCount: items.filter((i) => !i.isBlocked).length, blockedCount: items.filter((i) => i.isBlocked).length,
    ...(view.group.createdAt > 0 ? { groupStartedAt: view.group.createdAt } : {}), doneCount: progress.done, activeCount: progress.total,
  }
}
