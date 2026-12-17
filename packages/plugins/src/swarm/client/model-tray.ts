/**
 * Pure derivation for the builtin:swarm composer activity tray (Fast Refresh compliant).
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import { boardProgressOf, isMemberInFlight, type BoardMemberView, type BoardStateDoc } from './board-model.ts'
import { extractMemberTimingFields } from './model-timing.ts'

export interface SwarmTrayItem {
  key: string; name: string; conversationId: number; liveState: BoardMemberView['liveState']; isBlocked: boolean
  runDurationMs?: number; runStartedAt?: number; pendingAskSince?: number; pendingAskCount?: number
  turnCount?: number; createdAt: number
}
export interface SwarmTraySummary {
  items: SwarmTrayItem[]; workingCount: number; blockedCount: number
  groupStartedAt?: number; doneCount: number; activeCount: number
}

export function buildSwarmTraySummary(
  view: Pick<BoardStateDoc, 'group' | 'members'>,
  conversations: ReadonlyArray<ConversationSummary>,
): SwarmTraySummary {
  const summaryById = new Map(conversations.map((c) => [c.id, c]))
  const items: SwarmTrayItem[] = [...view.members.filter(isMemberInFlight)]
    .sort((a, b) => a.conversationId - b.conversationId || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((member) => {
      const summary = summaryById.get(member.conversationId)
      return {
        key: member.name, name: member.name, conversationId: member.conversationId, liveState: member.liveState,
        isBlocked: member.liveState === 'blocked',
        ...extractMemberTimingFields(member, summary, view.group.status), createdAt: member.createdAt,
      }
    })
  const progress = boardProgressOf(view.members)
  return {
    items, workingCount: items.filter((i) => !i.isBlocked).length, blockedCount: items.filter((i) => i.isBlocked).length,
    ...(view.group.createdAt > 0 ? { groupStartedAt: view.group.createdAt } : {}), doneCount: progress.done, activeCount: progress.total,
  }
}
