import {
  HelmxError,
  isJsonObject,
  s,
  validateOrThrow,
  type ConversationScope,
  type ConversationStatus,
  type ConversationSummary,
  type HelmxPluginContext,
  type MaybePromise,
  type PluginActionContext,
  type PluginDocHandle,
  type PluginSessionDocHandle,
  type TurnOutcome,
} from '@helmx/protocol'
import { SWARM_PLUGIN_ID } from '../contracts.js'
import type { SwarmDriverBridge } from './driver-bridge.js'
import {
  BOARD_POST_KINDS,
  type BoardBadgesDoc,
  type BoardPost,
  type BoardPostKind,
  type BoardViewDoc,
  type CollabGroupStatus,
  type CollabGroupSummary,
  type GroupMemberState,
  type InflightReportIntent,
  type RetainedWorktreeInfo,
  type SwarmIndexDoc,
  type UnansweredRecoveryState,
  type WorktreeHandoffSnapshot,
} from './contracts-types.js'

export * from './contracts-types.js'

export { SWARM_PLUGIN_ID }
export const SWARM_SKILL_ID = 'swarm'
export const COORDINATOR_TAG = 'swarm-coordinator'
export const WORKER_TAG = 'swarm-worker'
export const ARCHIVED_WORKER_TAG = 'swarm-worker-archived'
export const ARCHIVED_COORDINATOR_TAG = 'swarm-coordinator-archived'
export const BOARD_REPORT_RENDERER = 'swarm:board-report'
export const BOARD_WAKEUP_RENDERER = 'swarm:board-wakeup'
export const SILENT_EXIT_NUDGE_RENDERER = 'swarm:silent-exit-nudge'
export const INDEX_DOC_NAME = 'index'
export const BOARD_BADGES_DOC_NAME = 'board-badges'
export const BOARD_VIEW_DOC_NAME = 'board-view'
export const ACTIVE_SWARM_GROUP_SECTION_ID = 'swarm.active_group'

export const SWARM_TOOL_NAMES = [
  'swarm_create_group',
  'swarm_update_group',
  'swarm_dispatch_worker',
  'swarm_board_post',
  'swarm_board_read',
  'swarm_board_status',
  'swarm_abort_worker',
  'swarm_switch_worker_model',
  'swarm_inspect_worker',
  'swarm_archive_worker',
  'swarm_close_group',
] as const

export const RESERVED_MEMBER_NAMES = new Set(['coordinator', 'all', 'system'])
export const MEMBER_NAME_PATTERN = '^[a-z][a-z0-9_-]{0,31}$'
export const GROUP_ID_PATTERN = '^[A-Za-z0-9_-]{1,64}$'
export const PROFILE_ID_PATTERN = '^[a-z0-9][a-z0-9-]{0,63}$'
const MEMBER_NAME_RE = new RegExp(MEMBER_NAME_PATTERN)
const GROUP_ID_RE = new RegExp(GROUP_ID_PATTERN)

export const ACTIONABLE_WAKE_KINDS: ReadonlySet<BoardPostKind> = new Set(['brief', 'handoff', 'review'])
export const COORDINATOR_ESCALATION_KINDS: ReadonlySet<BoardPostKind> = new Set(['blocker', 'stall'])
export const COORDINATOR_BATCH_WINDOW_MS = 50
export const MAX_INDEX_CLOSED_GROUPS = 50
export const MAX_BOARD_POST_BODY_CHARS = 32_768
/** Maximum automatic recovery redelivery attempts after an inflight submission settles as 'unanswered'. */
export const MAX_UNANSWERED_RECOVERY_RETRIES = 1
/** Maximum immediate re-read-and-retry attempts when a board/member write loses the conversation `stateChangeSeq` CAS race. */
export const MAX_STATE_SEQ_CONFLICT_RETRIES = 2

export const COORDINATOR_SCOPE: ConversationScope = { tags: [COORDINATOR_TAG] }
export const PARTICIPANT_SCOPE: ConversationScope = { tags: [COORDINATOR_TAG, WORKER_TAG] }
export const HISTORY_PARTICIPANT_SCOPE: ConversationScope = {
  tags: [COORDINATOR_TAG, ARCHIVED_COORDINATOR_TAG, WORKER_TAG, ARCHIVED_WORKER_TAG],
}
export const DEFAULT_SWARM_CONFIG: SwarmConfig = {
  maxWorkersPerGroup: 12,
  boardPreviewLimit: 80,
  maxPeerHopsWithoutCoordinator: 16,
}

export interface SwarmConfig { maxWorkersPerGroup: number; boardPreviewLimit: number; maxPeerHopsWithoutCoordinator: number }
export interface CollabGroupRecord {
  id: string; title: string; objective?: string; coordinatorConversationId: number; createKey?: string
  status: CollabGroupStatus; members: GroupMemberState[]; headSeq: number
  coordinatorNotifiedSeq: number; coordinatorPendingSeq: number
  inflightReport?: InflightReportIntent; reportRecovery?: UnansweredRecoveryState
  lastReportHadActiveWorkers?: boolean; lastStallWatermark?: string
  peerHopsSinceCoordinator?: number; coordinatorDetached?: boolean; retainedWorktrees?: RetainedWorktreeInfo[]
  createdAt: number; updatedAt: number; closedAt?: number; closeSummary?: string
}
export interface SwarmDocs { index: PluginDocHandle<SwarmIndexDoc>; boardBadges: PluginDocHandle<BoardBadgesDoc>; boardView: PluginSessionDocHandle<BoardViewDoc | null> }
export interface AppendPostDraft {
  from: string; to: string[]; resolvedTargets: string[]; wake: boolean; kind: BoardPostKind; refs: number[]; body: string
  idempotencyKey?: string; worktreeSnapshot?: WorktreeHandoffSnapshot; lastStallWatermarkAfterPost?: string
  deferDelivery?: boolean
}
export type MemberRuntimeKey = string

export interface MemberRuntimeSummary {
  status: ConversationStatus
  stateChangeSeq?: number
  completionSeq: number
  model?: string
  thinkingLevel?: string
  doing?: string | null
  lastError?: string
  runDurationMs?: number
  runStartedAt?: number
  pendingAskSince?: number
  pendingAskCount?: number
}

export const isExternalMember = (m: Pick<GroupMemberState, 'driver' | 'executionId'>): boolean =>
  m.driver === 'external' || (m.driver === undefined && m.executionId !== undefined)

export const nativeRuntimeKey = (conversationId: number): MemberRuntimeKey => `conv:${conversationId}`
export const externalRuntimeKey = (executionId: string): MemberRuntimeKey => `ext:${executionId}`

export const memberRuntimeKeyOf = (
  member: Pick<GroupMemberState, 'driver' | 'conversationId' | 'executionId'>,
): MemberRuntimeKey =>
  isExternalMember(member) && member.executionId !== undefined
    ? externalRuntimeKey(member.executionId)
    : nativeRuntimeKey(member.conversationId ?? 0)

export const memberDisplayRef = (
  member: Pick<GroupMemberState, 'driver' | 'conversationId' | 'agentType' | 'executionId'>,
): string =>
  isExternalMember(member)
    ? `${member.agentType ?? 'external'}:${member.executionId ?? '?'}`
    : `#${member.conversationId ?? '?'}`

const SWARM_PRINCIPAL_PREFIX = `plugin:${SWARM_PLUGIN_ID}:`

export const formatSwarmMemberPrincipal = (groupId: string, memberName: string): string =>
  `${SWARM_PRINCIPAL_PREFIX}${groupId}:${memberName}`

export function parseSwarmMemberPrincipal(
  principal: string | undefined,
): { groupId: string; memberName: string } | undefined {
  if (!principal || !principal.startsWith(SWARM_PRINCIPAL_PREFIX)) return undefined
  const rest = principal.slice(SWARM_PRINCIPAL_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep <= 0 || sep === rest.length - 1) return undefined
  const groupId = rest.slice(0, sep)
  const memberName = rest.slice(sep + 1)
  if (memberName.includes(':')) return undefined
  return { groupId, memberName }
}

export function readCallerPrincipal(context: PluginActionContext): string | undefined {
  const principal = (context as PluginActionContext & { readonly callerPrincipal?: string }).callerPrincipal
  return typeof principal === 'string' && principal.trim() !== '' ? principal.trim() : undefined
}

export interface MemberTurnSettledInput {
  groupId: string; memberName: string; memberKey: MemberRuntimeKey
  conversationId?: number; executionId?: string; completionSeq: number
  outcome: TurnOutcome; error?: string; lastReplySummary: string
}

export interface CollabGroupRuntime {
  loadAllFromDisk(): Promise<void>
  reconcileOrphansOnBoot(): Promise<void>
  reconcileRecoveredGroups(): Promise<void>
  stopAndClear(): Promise<void>
  liveTaskLabels(): string[]
  inUseItems(): Array<{ kind: string; id: string; label: string }>
  listGroups(): CollabGroupRecord[]
  getGroup(groupId: string): CollabGroupRecord | undefined
  findActiveGroupByCoordinator(conversationId: number): CollabGroupRecord | undefined
  findGroupByParticipant(conversationId: number):
    | { group: CollabGroupRecord; role: 'coordinator' }
    | { group: CollabGroupRecord; role: 'worker'; member: GroupMemberState }
    | undefined
  findWorkerMember(conversationId: number): { group: CollabGroupRecord; member: GroupMemberState } | undefined
  findLatestGroupForConversation(conversationId: number): CollabGroupRecord | undefined
  getPosts(groupId: string): readonly BoardPost[]
  ensurePostsLoaded(groupId: string): Promise<readonly BoardPost[]>
  buildBoardView(groupId: string, posts?: readonly BoardPost[]): BoardViewDoc
  syncProjections(): void
  syncCoordinatorProjection(coordinatorConversationId: number): void
  onConversationUpsert(conversationId: number): void
  onExternalSnapshotChange(executionId: string): void
  onConversationDeleted(conversationId: number): Promise<void>
  createGroup(input: { coordinatorConversationId: number; title: string; objective?: string; createKey?: string }): Promise<CollabGroupRecord>
  updateGroup(groupId: string, patch: { title?: string; objective?: string }): Promise<CollabGroupRecord>
  addMemberWithBrief(
    groupId: string,
    member: Omit<GroupMemberState, 'readCursorSeq' | 'pendingWakeupSeq' | 'lastWakeTaskSeq'>,
    briefPrompt: string,
    options?: { wake?: boolean },
  ): Promise<{ group: CollabGroupRecord; member: GroupMemberState; post: BoardPost }>
  appendPost(groupId: string, draft: AppendPostDraft): Promise<BoardPost>
  mutateGroup<T>(
    groupId: string,
    fn: (group: CollabGroupRecord, posts: readonly BoardPost[]) => MaybePromise<{ group: CollabGroupRecord; result: T }>,
  ): Promise<T>
  onMemberTurnSettled(input: MemberTurnSettledInput): Promise<void>
  onCoordinatorTurnSettled(conversationId: number): Promise<void>
  hasInflightWakeup(groupId: string, memberName: string): boolean
  awaitInflightWakeup(groupId: string, memberName: string): Promise<void>
  afterMemberArchived(groupId: string): Promise<void>
}

export interface WaitForWorkerSettledInput {
  groupId: string
  memberName: string
  memberKey: MemberRuntimeKey
  conversationId?: number
  executionId?: string
  minCompletionSeq?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface SwarmCoordinator {
  isActive(): boolean
  isShutdown(): boolean
  getConfig(): SwarmConfig
  getDocs(): SwarmDocs
  readIndex(): SwarmIndexDoc
  writeIndex(next: SwarmIndexDoc): SwarmIndexDoc
  readConversationOrUndefined(id: number | undefined): ConversationSummary | undefined
  readMemberRuntime(member: Pick<GroupMemberState, 'driver' | 'conversationId' | 'agentType' | 'executionId'>): MemberRuntimeSummary | undefined
  drivers: SwarmDriverBridge
  reportError(title: string, detail: unknown): void
  enqueueDispatch<T>(key: string, task: () => Promise<T>): Promise<T>
  track<T>(label: string, task: () => MaybePromise<T>): Promise<T>
  noteTurnSettled?: (memberKey: MemberRuntimeKey, completionSeq: number) => void
  waitForWorkerSettled?: (input: WaitForWorkerSettledInput) => Promise<boolean>
  groups: CollabGroupRuntime
  settlingWorkers: Map<MemberRuntimeKey, number>
}

// ---------------------------------------------------------------------------
// Single-Source JSON Schema Primitives & Core Persistence Schemas
// ---------------------------------------------------------------------------

const nonEmptyStr = () => s.string({ minLength: 1, pattern: /\S/ })

export const retainedWorktreeSchema = s.object({
  memberName: s.string(),
  nodeId: nonEmptyStr(),
  worktreeId: s.string(),
  branch: s.string(),
  path: s.string(),
  commitsAhead: s.integer({ minimum: 0 }),
})

export const uncleanedWorktreeSchema = s.object({
  memberName: s.string(),
  nodeId: nonEmptyStr(),
  worktreeId: s.string(),
  branch: s.string(),
  path: s.string(),
  reason: s.enum(['usage_unverifiable'] as const),
})

export const worktreeSnapshotSchema = s.object({
  worktreeId: s.string({ minLength: 1 }),
  branch: s.optional(s.string()),
  commitsAhead: s.optional(s.integer({ minimum: 0 })),
  dirtyCount: s.integer({ minimum: 0 }),
  additions: s.optional(s.integer({ minimum: 0 })),
  deletions: s.optional(s.integer({ minimum: 0 })),
  changedFilesPreview: s.array(s.string()),
})

export const boardPostSchema = s.object({
  seq: s.integer({ minimum: 1 }),
  groupId: nonEmptyStr(),
  from: nonEmptyStr(),
  to: s.array(s.string({ minLength: 1 })),
  resolvedTargets: s.array(s.string({ minLength: 1 })),
  wake: s.boolean(),
  kind: s.enum(BOARD_POST_KINDS),
  refs: s.array(s.integer({ minimum: 1 })),
  body: s.string(),
  idempotencyKey: s.optional(nonEmptyStr()),
  worktreeSnapshot: s.optional(worktreeSnapshotSchema),
  createdAt: s.number({ minimum: 0 }),
})

const inflightWakeupSchema = s.object({
  requestId: nonEmptyStr(),
  fromSeq: s.integer({ minimum: 1 }),
  toSeq: s.integer({ minimum: 1 }),
  baseCompletionSeq: s.integer({ minimum: 0 }),
  attempt: s.optional(s.integer({ minimum: 0 })),
})

const inflightNudgeSchema = s.object({
  requestId: nonEmptyStr(),
  taskSeq: s.integer({ minimum: 1 }),
  baseCompletionSeq: s.integer({ minimum: 0 }),
  attempt: s.optional(s.integer({ minimum: 0 })),
})

const inflightReportSchema = s.object({
  requestId: nonEmptyStr(),
  fromSeq: s.integer({ minimum: 1 }),
  toSeq: s.integer({ minimum: 1 }),
  baseCompletionSeq: s.integer({ minimum: 0 }),
  hadActiveWorkers: s.boolean(),
  attempt: s.optional(s.integer({ minimum: 0 })),
})

const unansweredRecoverySchema = s.object({
  toSeq: s.integer({ minimum: 1 }),
  nextAttempt: s.integer({ minimum: 1 }),
  exhausted: s.optional(s.boolean()),
})

export function normalizeThinkingLevel(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === 'off') return undefined
  return trimmed
}

export const memberStateSchema = s.object({
  name: nonEmptyStr(),
  driver: s.optional(s.enum(['native', 'external'] as const)),
  conversationId: s.optional(s.integer({ minimum: 1 })),
  agentType: s.optional(nonEmptyStr()),
  executionId: s.optional(nonEmptyStr()),
  profileId: nonEmptyStr(),
  access: s.enum(['readwrite', 'readonly'] as const),
  isolation: s.enum(['inherit', 'worktree'] as const),
  nodeId: nonEmptyStr(),
  cwd: nonEmptyStr(),
  model: s.optional(s.string()),
  thinkingLevel: s.optional(s.string()),
  worktreeId: s.optional(s.string({ minLength: 1 })),
  forked: s.optional(s.boolean()),
  lifecycle: s.enum(['active', 'archived'] as const),
  readCursorSeq: s.integer({ minimum: 0 }),
  pendingWakeupSeq: s.integer({ minimum: 0 }),
  lastPostSeq: s.optional(s.integer({ minimum: 1 })),
  lastWakeTaskSeq: s.optional(s.integer({ minimum: 1 })),
  silentExitNudgeSeq: s.optional(s.integer({ minimum: 1 })),
  lastWakeCompletionSeq: s.optional(s.integer({ minimum: 0 })),
  lastOutboundEdge: s.optional(
    s.object({
      seq: s.integer({ minimum: 1 }),
      to: s.array(s.string()),
      kind: s.enum(BOARD_POST_KINDS),
    }),
  ),
  dispatchKey: s.optional(nonEmptyStr()),
  briefPostSeq: s.optional(s.integer({ minimum: 1 })),
  inflightWakeup: s.optional(inflightWakeupSchema),
  inflightNudge: s.optional(inflightNudgeSchema),
  wakeupRecovery: s.optional(unansweredRecoverySchema),
  nudgeRecovery: s.optional(unansweredRecoverySchema),
  runDurationMs: s.optional(s.number({ minimum: 0 })),
  turnCount: s.optional(s.integer({ minimum: 0 })),
  createdAt: s.number({ minimum: 0 }),
  archivedAt: s.optional(s.number({ minimum: 0 })),
})

const collabGroupRecordSchema = s.object({
  id: s.string({ minLength: 1, maxLength: 64, pattern: GROUP_ID_PATTERN }),
  title: nonEmptyStr(),
  objective: s.optional(s.string()),
  coordinatorConversationId: s.integer({ minimum: 1 }),
  createKey: s.optional(nonEmptyStr()),
  status: s.enum(['active', 'closed'] as const),
  members: s.array(memberStateSchema),
  headSeq: s.integer({ minimum: 0 }),
  coordinatorNotifiedSeq: s.integer({ minimum: 0 }),
  coordinatorPendingSeq: s.integer({ minimum: 0 }),
  inflightReport: s.optional(inflightReportSchema),
  reportRecovery: s.optional(unansweredRecoverySchema),
  lastReportHadActiveWorkers: s.optional(s.boolean()),
  lastStallWatermark: s.optional(s.string()),
  peerHopsSinceCoordinator: s.optional(s.integer({ minimum: 0 })),
  coordinatorDetached: s.optional(s.boolean()),
  retainedWorktrees: s.optional(s.array(retainedWorktreeSchema)),
  createdAt: s.number({ minimum: 0 }),
  updatedAt: s.number({ minimum: 0 }),
  closedAt: s.optional(s.number({ minimum: 0 })),
  closeSummary: s.optional(s.string()),
})

const swarmIndexDocSchema = s.object({
  workers: s.array(
    s.object({
      conversationId: s.integer({ minimum: 1 }),
      coordinatorConversationId: s.integer({ minimum: 1 }),
      profileId: nonEmptyStr(),
      groupId: nonEmptyStr(),
      name: nonEmptyStr(),
      createdAt: s.number({ minimum: 0 }),
    }),
  ),
  groups: s.array(
    s.object({
      id: nonEmptyStr(),
      title: nonEmptyStr(),
      coordinatorConversationId: s.integer({ minimum: 1 }),
      status: s.enum(['active', 'closed'] as const),
      coordinatorDetached: s.optional(s.boolean()),
      activeWorkerCount: s.integer({ minimum: 0 }),
      headSeq: s.integer({ minimum: 0 }),
      createdAt: s.number({ minimum: 0 }),
      updatedAt: s.number({ minimum: 0 }),
      closedAt: s.optional(s.number({ minimum: 0 })),
    }),
  ),
})

// ---------------------------------------------------------------------------
// Guards, Error Factories & Shared Helpers
// ---------------------------------------------------------------------------

export const isPosIntId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0
export const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
export const isFiniteTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
export const isBoardPostKind = (v: unknown): v is BoardPostKind => typeof v === 'string' && (BOARD_POST_KINDS as readonly string[]).includes(v)
export const isStandbyBriefPost = (post: Pick<BoardPost, 'from' | 'kind' | 'wake'>): boolean =>
  post.from === 'coordinator' && post.kind === 'brief' && !post.wake
export function isMemberStandby(
  member: Pick<GroupMemberState, 'lifecycle' | 'briefPostSeq' | 'lastWakeTaskSeq' | 'pendingWakeupSeq' | 'readCursorSeq' | 'turnCount'> & {
    liveState?: 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'missing'
  },
): boolean {
  if (member.lifecycle !== 'active') return false
  if (member.liveState !== undefined && member.liveState !== 'idle') return false
  return (
    member.briefPostSeq !== undefined &&
    member.readCursorSeq < member.briefPostSeq &&
    member.lastWakeTaskSeq === undefined &&
    member.pendingWakeupSeq <= member.readCursorSeq &&
    (member.turnCount ?? 0) === 0
  )
}
export const isEnoent = (err: unknown): boolean => typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT'
export const isLifecycleTeardownError = (err: unknown): boolean =>
  err instanceof HelmxError && (err.code === 'plugin_disabled' || err.code === 'plugin_context_expired' || err.code === 'plugin_host_disposed')
/** Conversation `stateChangeSeq` moved between read and write: the caller re-reads fresh state and retries (bounded by MAX_STATE_SEQ_CONFLICT_RETRIES). */
export const isStateSeqConflictError = (err: unknown): boolean =>
  err instanceof HelmxError && err.code === 'state_seq_conflict'

export function hasPendingDeliverableWakeup(
  member: Pick<GroupMemberState, 'pendingWakeupSeq' | 'readCursorSeq' | 'wakeupRecovery'>,
): boolean {
  if (member.pendingWakeupSeq <= member.readCursorSeq) return false
  return !(member.wakeupRecovery?.exhausted === true && member.pendingWakeupSeq <= member.wakeupRecovery.toSeq)
}

export function isPendingReportExhausted(
  group: Pick<CollabGroupRecord, 'coordinatorPendingSeq' | 'reportRecovery'>,
): boolean {
  return group.reportRecovery?.exhausted === true && group.coordinatorPendingSeq <= group.reportRecovery.toSeq
}

export function isIdleCatchupExhausted(
  group: Pick<CollabGroupRecord, 'headSeq' | 'reportRecovery'>,
): boolean {
  return group.reportRecovery?.exhausted === true && group.headSeq <= group.reportRecovery.toSeq
}

export function withRetryAttemptSuffix(baseRequestId: string, attempt: number): string {
  return attempt > 0 ? `${baseRequestId}:r${attempt}` : baseRequestId
}

export const swarmError = (code: string, message: string, status: number, details?: Record<string, unknown>): HelmxError =>
  new HelmxError(code, message, status, { pluginId: SWARM_PLUGIN_ID, ...details })
export const groupNotFoundError = (groupId: string): HelmxError =>
  swarmError('swarm_group_not_found', `协作组 '${groupId}' 不存在`, 404, { groupId })
export const groupClosedError = (groupId: string, detail = '已结单'): HelmxError =>
  swarmError('swarm_group_closed', `协作组 '${groupId}' ${detail}`, 409, { groupId })
export const coordinatorActiveSpawnError = (conversationId: number, groupId: string): HelmxError =>
  swarmError(
    'swarm_coordinator_active',
    `会话 #${conversationId} 已有活跃 Swarm 协作组 '${groupId}'，请通过 swarm_dispatch_worker 在看板内派工，或先调用 swarm_close_group 结单后再使用 subagent / SubagentWorkflow`,
    409,
    { groupId, conversationId },
  )

export async function setConversationTags(
  ctx: HelmxPluginContext,
  conv: Pick<ConversationSummary, 'id' | 'tags'>,
  addTag: string,
  removeTags: readonly string[],
): Promise<void> {
  await ctx.host.updateConversation(conv.id, { tags: [...conv.tags.filter((t) => t !== addTag && !removeTags.includes(t)), addTag] })
}

export function snapshotMemberTiming(
  summary: Pick<MemberRuntimeSummary, 'status' | 'runDurationMs' | 'runStartedAt' | 'completionSeq'> | undefined,
  now: number,
): { runDurationMs?: number; turnCount?: number } {
  if (summary === undefined) return {}
  const settledMs = isFiniteTime(summary.runDurationMs) ? Math.trunc(summary.runDurationMs) : undefined
  const activeDeltaMs =
    (summary.status === 'working' || summary.status === 'blocked') &&
    isFiniteTime(summary.runStartedAt) && isFiniteTime(now) && now >= summary.runStartedAt
      ? Math.trunc(now - summary.runStartedAt)
      : 0
  const runDurationMs = settledMs !== undefined || activeDeltaMs > 0 ? (settledMs ?? 0) + activeDeltaMs : undefined
  const turnCount = isNonNegInt(summary.completionSeq) ? summary.completionSeq : undefined
  return { ...(runDurationMs !== undefined ? { runDurationMs } : {}), ...(turnCount !== undefined ? { turnCount } : {}) }
}

export function resolveSwarmConfig(raw: Record<string, unknown>): SwarmConfig {
  const readBounded = (key: keyof SwarmConfig, min: number, max: number): number => {
    if (!(key in raw) || raw[key] === undefined) return DEFAULT_SWARM_CONFIG[key]
    const v = raw[key]
    if (typeof v !== 'number' || !Number.isInteger(v) || !Number.isFinite(v) || v < min || v > max) {
      throw swarmError('swarm_config_invalid', `${SWARM_PLUGIN_ID} 配置非法：字段 ${key} 必须是 ${min}..${max} 整数（实际：${String(v)}）`, 500)
    }
    return v
  }
  return {
    maxWorkersPerGroup: readBounded('maxWorkersPerGroup', 2, 32),
    boardPreviewLimit: readBounded('boardPreviewLimit', 20, 200),
    maxPeerHopsWithoutCoordinator: readBounded('maxPeerHopsWithoutCoordinator', 2, 100),
  }
}

export function asConversationUpsertEvent(payload: unknown): { id: number; status: string; updatedAt: number } | undefined {
  if (!isJsonObject(payload) || payload['type'] !== 'conversation.upsert') return undefined
  const c = payload['conversation']
  if (!isJsonObject(c) || !isPosIntId(c['id']) || typeof c['status'] !== 'string' || !isFiniteTime(c['updatedAt'])) return undefined
  return { id: c['id'], status: c['status'], updatedAt: c['updatedAt'] }
}

export function assertMemberName(value: unknown): string {
  if (typeof value !== 'string') throw new HelmxError('validation_error', `成员名必须是字符串（收到：${String(value)}）`, 400, {})
  const trimmed = value.trim()
  if (!MEMBER_NAME_RE.test(trimmed)) {
    throw new HelmxError('validation_error', `成员名 '${value}' 非法（需 1..32 位小写字母开头，仅含 [a-z0-9_-]）`, 400, { name: value })
  }
  if (RESERVED_MEMBER_NAMES.has(trimmed)) {
    throw new HelmxError('validation_error', `成员名 '${trimmed}' 是系统保留字（禁止使用 coordinator / all / system）`, 400, { name: trimmed })
  }
  return trimmed
}

export function assertGroupId(value: unknown): string {
  if (typeof value !== 'string') throw new HelmxError('validation_error', `groupId 必须是字符串（收到：${String(value)}）`, 400, {})
  const trimmed = value.trim()
  if (!GROUP_ID_RE.test(trimmed)) {
    throw new HelmxError('validation_error', `groupId '${value}' 非法（需 1..64 位 [A-Za-z0-9_-]）`, 400, { groupId: value })
  }
  return trimmed
}

export function assertBoardPostKind(value: unknown): BoardPostKind {
  if (!isBoardPostKind(value)) {
    throw new HelmxError('validation_error', `kind 非法（期望 ${BOARD_POST_KINDS.join(' | ')}，收到：${String(value)}）`, 400, {})
  }
  return value
}

export function toGroupSummary(r: CollabGroupRecord): CollabGroupSummary {
  return {
    id: r.id, title: r.title, coordinatorConversationId: r.coordinatorConversationId, status: r.status,
    ...(r.coordinatorDetached !== undefined ? { coordinatorDetached: r.coordinatorDetached } : {}),
    activeWorkerCount: r.members.filter((m) => m.lifecycle === 'active').length,
    headSeq: r.headSeq, createdAt: r.createdAt, updatedAt: r.updatedAt,
    ...(r.closedAt !== undefined ? { closedAt: r.closedAt } : {}),
  }
}

function assertUnique<T, K>(items: readonly T[], keyOf: (item: T) => K, errorMessage: (key: K) => string): void {
  const seen = new Set<K>()
  for (const item of items) {
    const key = keyOf(item)
    if (seen.has(key)) throw swarmError('swarm_doc_corrupt', errorMessage(key), 500)
    seen.add(key)
  }
}

export function assertIndexDoc(value: unknown): SwarmIndexDoc {
  validateOrThrow(swarmIndexDocSchema, value, `插件 doc ${INDEX_DOC_NAME} 结构非法`, 'swarm_doc_corrupt', 500, { pluginId: SWARM_PLUGIN_ID })
  const doc = value as SwarmIndexDoc
  assertUnique(doc.workers, (w) => w.conversationId, (id) => `插件 doc ${INDEX_DOC_NAME} workers 重复登记会话 #${id}`)
  assertUnique(doc.groups, (g) => g.id, (id) => `插件 doc ${INDEX_DOC_NAME} groups 重复登记协作组 '${id}'`)
  return doc
}

export function assertCollabGroupRecord(value: unknown): CollabGroupRecord {
  validateOrThrow(collabGroupRecordSchema, value, '协作组 meta.json 损坏或非法', 'swarm_doc_corrupt', 500, { pluginId: SWARM_PLUGIN_ID })
  const rec = value as CollabGroupRecord
  if (rec.inflightReport && rec.inflightReport.fromSeq > rec.inflightReport.toSeq) {
    throw swarmError('swarm_doc_corrupt', '协作组 meta.json 损坏：inflightReport seq 范围非法', 500)
  }
  assertUnique(rec.members, (m) => m.name, (name) => `协作组 meta.json 损坏：重复成员名 '${name}'`)
  for (const m of rec.members) {
    if (isExternalMember(m)) {
      if (!m.agentType || !m.executionId) {
        throw swarmError('swarm_doc_corrupt', `协作组 meta.json 损坏：外部成员 '${m.name}' 缺少 agentType 或 executionId`, 500)
      }
      if (m.conversationId !== undefined) {
        throw swarmError('swarm_doc_corrupt', `协作组 meta.json 损坏：外部成员 '${m.name}' 不得携带 conversationId`, 500)
      }
    } else if (!isPosIntId(m.conversationId)) {
      throw swarmError('swarm_doc_corrupt', `协作组 meta.json 损坏：原生成员 '${m.name}' 缺少合法 conversationId`, 500)
    }
    if (m.inflightWakeup && m.inflightWakeup.fromSeq > m.inflightWakeup.toSeq) {
      throw swarmError('swarm_doc_corrupt', `协作组 meta.json 损坏：成员 '${m.name}' inflightWakeup seq 范围非法`, 500)
    }
  }
  return rec
}

export function assertBoardPost(value: unknown): BoardPost {
  validateOrThrow(boardPostSchema, value, '协作组 board.jsonl 记录损坏或非法', 'swarm_doc_corrupt', 500, { pluginId: SWARM_PLUGIN_ID })
  return value as BoardPost
}
