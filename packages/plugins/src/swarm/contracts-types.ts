/** Pure browser-safe DTO types and enum constants shared by builtin:swarm client and server surfaces. */
import type { Infer } from '@helmx/protocol'
import type { boardMemberSchema, boardPostSchema, memberStateSchema, retainedWorktreeSchema, swarmIndexDocSchema, uncleanedWorktreeSchema, worktreeSnapshotSchema, CollabGroupRecord } from './contracts.js'
import type { LocalizedText } from '@helmx/protocol/browser'

export const BOARD_POST_KINDS = ['brief', 'handoff', 'review', 'comment', 'blocker', 'done', 'stall'] as const
export type BoardPostKind = (typeof BOARD_POST_KINDS)[number]
export const BOARD_POST_LABELS = {
  brief: { en: 'Assignment', 'zh-CN': '派工' }, handoff: { en: 'Handoff', 'zh-CN': '交接' },
  review: { en: 'Review', 'zh-CN': '审阅' }, comment: { en: 'Note', 'zh-CN': '留言' },
  blocker: { en: 'Blocked', 'zh-CN': '受阻' }, done: { en: 'Delivered', 'zh-CN': '已交付' },
  stall: { en: 'Stalled', 'zh-CN': '停滞' },
} satisfies Record<BoardPostKind, LocalizedText>
export const MEMBER_LIVE_STATES = ['idle', 'working', 'blocked', 'done', 'error', 'missing'] as const
export type MemberLiveState = (typeof MEMBER_LIVE_STATES)[number]

export const MAX_INDEX_CLOSED_GROUPS = 50
export interface SwarmIndexDoc extends Infer<typeof swarmIndexDocSchema> {}
export interface SwarmWorkerPointer extends NonNullable<SwarmIndexDoc['workers'][number]> {}
export interface CollabGroupSummary extends NonNullable<SwarmIndexDoc['groups'][number]> {}
export type CollabGroupStatus = CollabGroupSummary['status']
export interface GroupMemberState extends Infer<typeof memberStateSchema> {}
export type WorkerAccess = GroupMemberState['access']
export type WorkerIsolation = GroupMemberState['isolation']
export interface InflightWakeupIntent extends NonNullable<GroupMemberState['inflightWakeup']> {}
export interface InflightNudgeIntent extends NonNullable<GroupMemberState['inflightNudge']> {}
export interface InflightReportIntent extends NonNullable<CollabGroupRecord['inflightReport']> {}
export interface UnansweredRecoveryState extends NonNullable<GroupMemberState['wakeupRecovery']> {}
export interface RetainedWorktreeInfo extends Infer<typeof retainedWorktreeSchema> {}
export interface UncleanedWorktreeInfo extends Infer<typeof uncleanedWorktreeSchema> {}
export interface WorktreeHandoffSnapshot extends Infer<typeof worktreeSnapshotSchema> {}
export interface BoardPost extends Infer<typeof boardPostSchema> {}

export function externalConversationId(from: string): number | undefined {
  const id = Number(/^conversation:([1-9]\d*)$/.exec(from)?.[1])
  return Number.isSafeInteger(id) ? id : undefined
}

export const isExternalSender = (from: string) => from === 'external:unbound' || externalConversationId(from) !== undefined

export interface BoardReceiptPost extends Omit<BoardPost, 'groupId' | 'resolvedTargets' | 'idempotencyKey'> {
  bodyTruncated?: boolean
}

export type StandbyMember = Pick<GroupMemberState,
  'lifecycle' | 'briefPostSeq' | 'lastWakeTaskSeq' | 'pendingWakeupSeq' | 'readCursorSeq' | 'turnCount'
>
export function hasStandbyBrief(member: StandbyMember): boolean {
  return member.lifecycle === 'active' && member.briefPostSeq !== undefined && member.readCursorSeq < member.briefPostSeq &&
    member.lastWakeTaskSeq === undefined && member.pendingWakeupSeq <= member.readCursorSeq && (member.turnCount ?? 0) === 0
}

export interface BoardBadgeEntry { groupId: string; coordinatorConversationId: number; count: number; tone: 'accent' | 'warn' | 'neutral'; footerText?: LocalizedText }
export interface BoardBadgesDoc { byConversation: Record<string, BoardBadgeEntry> }
export interface BoardViewHeadline { text: string; tone: 'info' | 'warn' | 'err' | 'ok'; kind: 'normal' | 'stall' | 'blocker' | 'unmerged' | 'closed'; targetMember?: string; refSeq?: number }
export interface BoardMemberActivitySummary { seq: number; kind: BoardPostKind; digest: string; direction: 'authored' | 'received' }
export interface MemberLiveSnapshot { liveState: MemberLiveState; model?: string; thinkingLevel?: string; doing?: string | null; runDurationMs?: number; runStartedAt?: number; pendingAskSince?: number; turnCount?: number }
export type BoardStateMember = Infer<typeof boardMemberSchema> & {
  liveState: MemberLiveState
  latestActivity?: BoardMemberActivitySummary
  worktree?: WorktreeHandoffSnapshot
}
export type BoardViewMember = BoardStateMember & MemberLiveSnapshot & { pausedWakeupCount?: number }
export type BoardGroupSummaryView = CollabGroupSummary & { objective?: string; retainedWorktrees?: RetainedWorktreeInfo[]; closeSummary?: string; maxWorkersPerGroup?: number }
export interface BoardStateDoc {
  group: BoardGroupSummaryView
  headline: BoardViewHeadline
  members: BoardStateMember[]
  activeWorkingMembers: string[]
  archivedMemberCount?: number
  nextArchivedBefore?: number
}
export interface BoardViewDoc extends BoardStateDoc { members: BoardViewMember[] }

export function postDigestLine(body: string, maxChars = 120): string {
  const first = body.split(/\r?\n/).map(line => line.replaceAll(/\s+/g, ' ').trim()).find(Boolean) ?? ''
  return first.length <= maxChars ? first : `${first.slice(0, Math.max(1, maxChars - 1))}…`
}

/** Board snapshots and history pages can arrive in different orders. Prefer authored activity. */
export function indexMemberPosts(posts: readonly BoardPost[]) {
  const authored = new Map<string, BoardPost>()
  const received = new Map<string, BoardPost>()
  const snapshots = new Map<string, BoardPost>()
  function remember(index: Map<string, BoardPost>, name: string, post: BoardPost) {
    if ((index.get(name)?.seq ?? -1) < post.seq) index.set(name, post)
  }
  for (const post of posts) {
    remember(authored, post.from, post)
    if (post.worktreeSnapshot) remember(snapshots, post.from, post)
    for (const name of post.resolvedTargets) remember(received, name, post)
    for (const name of post.to) remember(received, name, post)
  }
  return {
    activity(name: string): BoardMemberActivitySummary | undefined {
      const post = authored.get(name) ?? received.get(name)
      if (!post) return undefined
      return { seq: post.seq, kind: post.kind, digest: postDigestLine(post.body, 90), direction: authored.has(name) ? 'authored' : 'received' }
    },
    worktree: (name: string) => snapshots.get(name)?.worktreeSnapshot,
  }
}
