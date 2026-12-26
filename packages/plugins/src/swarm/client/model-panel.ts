/**
 * Pure derivation for the builtin:swarm right workbench panel (single board, Fast Refresh compliant).
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  boardProgressOf, isMemberStandby, sortBoardMembersForDisplay,
  type BoardMemberActivitySummary, type BoardMemberView, type BoardPost, type BoardViewDoc, type WorktreeHandoffSnapshot,
} from './board-model.ts'
import { indexMemberPosts } from '../contracts-types.js'
import { extractMemberTimingFields } from './model-timing.ts'

export type SwarmPanelStatus = 'running' | 'attention' | 'completed'

export interface SwarmPanelMemberRow {
  name: string; conversationId: number; nodeId: string; profileId: string
  access: BoardMemberView['access']; liveState: BoardMemberView['liveState']; lifecycle: BoardMemberView['lifecycle']; standby: boolean
  model?: string; thinkingLevel?: string; worktreeId?: string
  latestActivity: BoardMemberActivitySummary | undefined; worktree: WorktreeHandoffSnapshot | undefined
  createdAt: number; archivedAt?: number
  runDurationMs?: number; runStartedAt?: number; pendingAskSince?: number; pendingAskCount?: number; turnCount?: number
}

export interface SwarmPanelModel {
  status: SwarmPanelStatus; headlineText: string; headlineTone: BoardViewDoc['headline']['tone']; objective: string | undefined
  rows: SwarmPanelMemberRow[]; recentPosts: BoardPost[]; progress: { done: number; total: number }
  retainedWorktrees: BoardViewDoc['group']['retainedWorktrees']
}

export function resolveSwarmPanelStatus(view: BoardViewDoc): SwarmPanelStatus {
  if (view.group.status === 'closed') return 'completed'
  const attention = view.headline.kind === 'blocker' || view.headline.kind === 'stall' || view.headline.kind === 'unmerged' ||
    view.members.some((m) => m.lifecycle === 'active' && (m.liveState === 'blocked' || m.liveState === 'error'))
  return attention ? 'attention' : 'running'
}

export function buildSwarmPanelModel(
  view: BoardViewDoc, conversations: ReadonlyArray<ConversationSummary>, options: { posts?: readonly BoardPost[]; recentLimit?: number | null } = {},
): SwarmPanelModel {
  const recentLimit = options.recentLimit === undefined ? 6 : options.recentLimit
  const posts = options.posts ?? []
  const byMember = indexMemberPosts(posts)
  const summaryById = new Map(conversations.map((c) => [c.id, c]))
  const rows: SwarmPanelMemberRow[] = sortBoardMembersForDisplay(view.members).map((member) => {
    const summary = summaryById.get(member.conversationId)
    const isSettled = view.group.status === 'closed' || member.lifecycle === 'archived'
    const model = (!isSettled && summary?.model?.trim()) || member.model?.trim() || undefined
    const trimmedThinking = (!isSettled && summary ? summary.thinkingLevel : member.thinkingLevel)?.trim()
    const thinkingLevel = trimmedThinking && trimmedThinking !== 'off' ? trimmedThinking : undefined
    const timingFields = extractMemberTimingFields(member, summary, view.group.status)
    return {
      name: member.name, conversationId: member.conversationId, nodeId: member.nodeId, profileId: member.profileId,
      access: member.access, liveState: member.liveState, lifecycle: member.lifecycle,
      standby: isMemberStandby({ ...member, ...(timingFields.turnCount !== undefined ? { turnCount: timingFields.turnCount } : {}) }),
      ...(model !== undefined ? { model } : {}), ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(member.worktreeId !== undefined ? { worktreeId: member.worktreeId } : {}),
      latestActivity: member.latestActivity ?? byMember.activity(member.name),
      worktree: member.worktree ?? (member.worktreeId !== undefined ? byMember.worktree(member.name) : undefined),
      createdAt: member.createdAt,
      ...(member.archivedAt !== undefined ? { archivedAt: member.archivedAt } : {}),
      ...timingFields,
    }
  })
  return {
    status: resolveSwarmPanelStatus(view), headlineText: view.headline.text, headlineTone: view.headline.tone,
    objective: view.group.objective, rows, recentPosts: recentLimit === null ? [...posts] : posts.slice(-recentLimit),
    progress: boardProgressOf(view.members), retainedWorktrees: view.group.retainedWorktrees,
  }
}
