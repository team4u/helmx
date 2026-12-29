/**
 * Pure derivation for the builtin:swarm right workbench panel (single board, Fast Refresh compliant).
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  boardProgressOf, isMemberInFlight, isMemberStandby, sortBoardMembersForDisplay,
  type BoardPost, type BoardViewDoc,
} from './board-model.ts'
import { indexMemberPosts } from '../contracts-types.js'
import { boardExecutions } from './model-timing.ts'

export type SwarmPanelStatus = 'running' | 'attention' | 'completed' | 'idle'

export type SwarmPanelModel = ReturnType<typeof buildSwarmPanelModel>

export function resolveSwarmPanelStatus(view: BoardViewDoc): SwarmPanelStatus {
  if (view.group.status === 'closed') return 'completed'
  const attention = view.headline.kind === 'blocker' || view.headline.kind === 'stall' || view.headline.kind === 'unmerged' ||
    view.members.some((m) => m.lifecycle === 'active' && (m.liveState === 'blocked' || m.liveState === 'error'))
  return attention ? 'attention' : view.members.some(isMemberInFlight) ? 'running' : 'idle'
}

export function buildSwarmPanelModel(
  view: BoardViewDoc, conversations: ReadonlyArray<ConversationSummary>, options: { posts?: readonly BoardPost[]; recentLimit?: number | null } = {},
) {
  const recentLimit = options.recentLimit === undefined ? 6 : options.recentLimit
  const posts = options.posts ?? []
  const byMember = indexMemberPosts(posts)
  const members = boardExecutions(view, conversations)
  const rows = sortBoardMembersForDisplay(members).map(member => ({
    ...member, standby: isMemberStandby(member),
    latestActivity: member.latestActivity ?? byMember.activity(member.name),
    worktree: member.worktree ?? (member.worktreeId !== undefined ? byMember.worktree(member.name) : undefined),
  }))
  return {
    status: resolveSwarmPanelStatus({ ...view, members }), headlineText: view.headline.text, headlineTone: view.headline.tone,
    objective: view.group.objective, rows, recentPosts: recentLimit === null ? [...posts] : posts.slice(-recentLimit),
    progress: boardProgressOf(members), retainedWorktrees: view.group.retainedWorktrees,
  }
}
