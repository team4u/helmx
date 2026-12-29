/**
 * builtin:swarm action & model-tool shared JSON Schemas (English machine descriptions only).
 */
import { NODE_ID_PATTERN, s, type Infer } from '@helmx/protocol'
import {
  BOARD_POST_KINDS, groupExecutionFields, GROUP_ID_PATTERN, MAX_BOARD_POST_BODY_CHARS, MEMBER_LIVE_STATES, MEMBER_NAME_PATTERN,
  PROFILE_ID_PATTERN, boardPostSchema, boardMemberSchema, retainedWorktreeSchema, uncleanedWorktreeSchema,
} from './contracts.js'

const posInt = (description?: string) => s.integer(description ? { minimum: 1, description } : { minimum: 1 })
const nonNegInt = () => s.integer({ minimum: 0 })
const nonNegNum = () => s.number({ minimum: 0 })
const groupIdSchema = s.string({ minLength: 1, maxLength: 64, pattern: GROUP_ID_PATTERN, description: 'Group ID from list_groups' })
const memberNameSchema = s.string({ minLength: 1, maxLength: 32, pattern: MEMBER_NAME_PATTERN })
export const workerIdSchema = posInt()

const optionalWorkerRefProps = {
  workerConversationId: s.optional(workerIdSchema),
  groupId: s.optional(groupIdSchema),
  name: s.optional(memberNameSchema),
}

export const workerIdInputSchema = s.object(optionalWorkerRefProps)

export const dispatchInputSchema = s.object({
  prompt: s.string({ minLength: 1, description: 'Self-contained initial brief with context, files, limits, acceptance and next-hop @peer or coordinator. No secrets.' }),
  groupId: s.optional(groupIdSchema),
  name: memberNameSchema,
  profileId: s.optional(s.string({ minLength: 1, maxLength: 64, pattern: PROFILE_ID_PATTERN })),
  access: s.optional(s.enum(['readwrite', 'readonly'] as const, { description: 'Convention, default readwrite' })),
  isolation: s.optional(s.enum(['inherit', 'worktree'] as const, { description: 'Use worktree for isolated edits' })),
  forkFrom: s.optional(s.string({ minLength: 1, maxLength: 32, description: 'coordinator or peer name' })),
  forkEntryId: s.optional(posInt('ID from core:conversations.get, omit for latest clean anchor')),
  model: s.optional(s.string({ minLength: 1, maxLength: 200, description: 'tier/<id> or provider/model' })),
  effort: s.optional(s.string({ minLength: 1, maxLength: 32 })),
  title: s.optional(s.string({ minLength: 1, maxLength: 80 })),
  nodeId: s.optional(s.string({ minLength: 1, maxLength: 128, pattern: NODE_ID_PATTERN, description: 'omit to inherit. local = Hub process host, possibly inside the Docker host.' })),
  cwd: s.optional(s.string({ minLength: 1, description: 'Source directory' })),
  wake: s.optional(s.boolean({ description: 'False delivers brief on first wake' })),
})
export const createGroupInputSchema = s.object({
  workId: groupExecutionFields.workId,
  title: s.string({ minLength: 1, maxLength: 120, description: 'Swarm collaboration group title' }),
  objective: s.optional(s.string({ maxLength: 4000, description: 'Shared squad objective and global constraints injected into every wakeup and report header' })),
  conversationId: s.optional(posInt('Target top-level coordinator conversation ID')),
})

export const updateGroupInputSchema = s.object({
  groupId: s.optional(groupIdSchema),
  title: s.optional(s.string({ minLength: 1, maxLength: 120 })),
  objective: s.optional(s.string({ maxLength: 4000 })),
})

export const boardPostInputSchema = s.object({
  groupId: s.optional(groupIdSchema),
  to: s.array(s.string({ minLength: 1, maxLength: 64 }), { minItems: 1, maxItems: 200, description: "Member names, coordinator or all (non-workers). On handoff never include 'coordinator' or bystanders as a CC." }),
  kind: s.enum(['brief', 'handoff', 'review', 'comment', 'blocker', 'done'] as const, { description: 'Use done for final delivery' }),
  body: s.string({ minLength: 1, maxLength: MAX_BOARD_POST_BODY_CHARS }),
  wake: s.optional(s.boolean({ description: 'Wakes all targets. Defaults false for comments, true otherwise.' })),
  refs: s.optional(s.array(posInt(), { maxItems: 200 })),
})

export const boardReadInputSchema = s.object({
  groupId: s.optional(groupIdSchema),
  sinceSeq: s.optional(nonNegInt()),
  beforeSeq: s.optional(posInt('Exclusive, excludes sinceSeq')),
  seqs: s.optional(s.array(posInt(), { maxItems: 200 })),
  postOffset: s.optional(nonNegInt()),
  q: s.optional(s.string({ minLength: 1, maxLength: 1024 })),
  from: s.optional(s.string({ minLength: 1, maxLength: 64 })),
  kind: s.optional(s.enum(BOARD_POST_KINDS)),
  limit: s.optional(s.integer({ minimum: 1, maximum: 200 })),
})
export const boardStatusInputSchema = s.object({ groupId: s.optional(groupIdSchema), archivedBefore: s.optional(posInt()) })

export const listGroupsInputSchema = s.object({
  status: s.optional(s.enum(['active', 'closed'] as const, { description: 'Optional status filter: active or closed' })),
  coordinatorConversationId: s.optional(posInt('Optional coordinator conversation ID filter')),
  afterGroupId: s.optional(groupIdSchema), limit: s.optional(s.integer({ minimum: 1, maximum: 200 })),
})

export const switchModelInputSchema = s.object({
  ...optionalWorkerRefProps,
  model: s.string({ minLength: 1, maxLength: 200, description: "tier/<id> or provider/model" }),
  effort: s.optional(s.string({ minLength: 1, maxLength: 32 })),
  restart: s.optional(s.boolean({
    description: 'Abort, switch and wake immediately. Default live switch at next request.',
  })),
  prompt: s.optional(s.string({ minLength: 1, description: 'Wake with a new board brief' })),
})

export const archiveWorkerInputSchema = s.object({
  ...optionalWorkerRefProps,
  acknowledgeError: s.optional(s.boolean({ description: 'Failure handled or task unnecessary' })),
  keepWorktree: s.optional(s.boolean()),
  force: s.optional(s.boolean()),
  allowUnverifiedUsage: s.optional(s.boolean({
    description: 'Only when scanning is unsupported and usage verified manually',
  })),
})

export const closeGroupInputSchema = s.object({
  groupId: s.optional(groupIdSchema),
  acknowledgeWorkerErrors: s.optional(s.boolean({ description: 'Archived failures handled or tasks unnecessary' })),
  keepWorktree: s.optional(s.boolean({ description: 'Release holds and retain modified branches' })),
  abortRunning: s.optional(s.boolean({ description: 'Abort running members first' })),
  force: s.optional(s.boolean({
    description: 'Discard uncommitted or unmerged changes. Occupancy checks still apply.',
  })),
  allowUnverifiedUsage: s.optional(s.boolean({
    description: 'Only when scanning is unsupported and usage verified manually',
  })),
  summary: s.optional(s.string({ maxLength: 2000 })),
})

export const completerInputSchema = s.object({ query: s.optional(s.string()), conversationId: s.optional(posInt()) })

const groupViewInfoSchema = s.object({
  ...groupExecutionFields,
  id: s.string(), title: s.string(), objective: s.optional(s.string()), coordinatorConversationId: s.number(),
  status: s.enum(['active', 'closed'] as const), coordinatorDetached: s.optional(s.boolean()),
  activeWorkerCount: s.number(), maxWorkersPerGroup: s.optional(posInt()), headSeq: s.number(),
  retainedWorktrees: s.optional(s.array(retainedWorktreeSchema)), closeSummary: s.optional(s.string()),
  createdAt: s.number(), updatedAt: s.number(), closedAt: s.optional(s.number()),
})

const boardMemberViewSchema = s.extend(boardMemberSchema, {
  liveState: s.enum(MEMBER_LIVE_STATES), model: s.optional(s.string()), thinkingLevel: s.optional(s.string()),
  doing: s.optional(s.nullable(s.string())), pausedWakeupCount: s.optional(posInt()), runStartedAt: s.optional(nonNegNum()), pendingAskSince: s.optional(nonNegNum()),
})

const workerCapacityProps = { activeWorkerCount: nonNegInt(), maxWorkersPerGroup: posInt(), remainingWorkerSlots: nonNegInt() }

export const createGroupOutputSchema = s.object({ groupId: s.string(), group: groupViewInfoSchema, maxWorkersPerGroup: posInt() })

export const dispatchWorkerOutputSchema = s.object({
  workerConversationId: s.number(), groupId: s.string(), name: s.string(),
  model: s.optional(s.string()), effort: s.optional(s.string()),
  worktreeId: s.optional(s.string()), postSeq: s.number(), wake: s.boolean(), ...workerCapacityProps,
})

export const boardPostOutputSchema = s.object({ post: boardPostSchema })
export const boardReadOutputSchema = s.object({
  groupId: s.string(), headSeq: s.number(), posts: s.array(boardPostSchema),
  nextSinceSeq: s.optional(posInt()), nextBeforeSeq: s.optional(posInt()),
  excerptedSeqs: s.optional(s.array(posInt())),
  postChunk: s.optional(s.object({ seq: posInt(), text: s.string(), nextOffset: s.optional(posInt()) })),
})

export const boardStatusOutputSchema = s.object({
  archivedMemberCount: s.optional(nonNegInt()), nextArchivedBefore: s.optional(posInt()),
  group: groupViewInfoSchema,
  headline: s.object({
    kind: s.enum(['normal', 'stall', 'blocker', 'unmerged', 'closed'] as const),
    tone: s.enum(['info', 'ok', 'warn', 'err'] as const),
    text: s.string(), targetMember: s.optional(s.string()), refSeq: s.optional(s.number()),
  }),
  members: s.array(boardMemberViewSchema),
  activeWorkingMembers: s.array(s.string()),
})

export const abortWorkerOutputSchema = s.object({
  aborted: s.boolean(), settled: s.boolean(), workerConversationId: s.number(), name: s.string(),
  pausedWakeupCount: s.optional(posInt()),
})

export const switchModelOutputSchema = s.object({
  workerConversationId: s.number(), model: s.string(), effort: s.optional(s.string()), name: s.string(),
  appliedMode: s.enum(['live', 'restarted', 'idle'] as const), postSeq: s.optional(s.number()),
})

export const inspectWorkerOutputSchema = s.object({
  conversationId: s.number(), groupId: s.string(), name: s.string(), worktreeId: s.optional(s.string()),
  title: s.string(), profileId: s.string(), status: s.string(), doing: s.nullable(s.string()), completionSeq: s.number(),
  artifacts: s.array(s.object({ id: s.string(), name: s.string(), size: s.number() })),
  recentEntries: s.array(s.object({ id: s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), kind: s.string(), text: s.string() })),
})

export const archiveWorkerOutputSchema = s.object({
  archived: s.boolean(), workerConversationId: s.number(), name: s.optional(s.string()),
  ...workerCapacityProps, uncleanedWorktree: s.optional(uncleanedWorktreeSchema),
})

export const closeGroupOutputSchema = s.object({
  closed: s.boolean(), groupId: s.string(), retainedWorktrees: s.array(retainedWorktreeSchema),
  uncleanedWorktrees: s.optional(s.array(uncleanedWorktreeSchema)),
})

const listGroupSummarySchema = s.object({
  ...groupExecutionFields,
  groupId: s.string(), title: s.string(), objective: s.optional(s.string()), status: s.enum(['active', 'closed'] as const),
  coordinatorConversationId: posInt(), headSeq: nonNegInt(), memberCount: nonNegInt(), activeMemberCount: nonNegInt(),
  activeWorkingMembers: s.array(s.string()), retainedWorktreeCount: nonNegInt(),
  createdAt: nonNegNum(), closedAt: s.optional(nonNegNum()),
})

export const listGroupsOutputSchema = s.object({ groups: s.array(listGroupSummarySchema), nextAfterGroupId: s.optional(groupIdSchema) })

export const completerOutputSchema = s.object({
  items: s.array(s.object({
    id: s.string(), label: s.string(), insertText: s.string(), hint: s.optional(s.string()), icon: s.optional(s.string()),
    reference: s.object({ provider: s.string(), id: s.string(), label: s.string(), hint: s.string(), icon: s.string(), target: s.string() }),
  })),
})

export const TOOL_BOARD_POST_LIMIT = 12
export const TOOL_BOARD_BODY_BYTES = 384
export const TOOL_BOARD_AUDIENCE_LIMIT = 8
export const TOOL_WORKTREE_LIMIT = 4

const detailWorktreeSchema = s.object({
  memberName: s.string({ maxLength: 32 }), nodeId: s.string({ maxLength: 128 }),
  worktreeId: s.string({ maxLength: 384 }), branch: s.string({ maxLength: 128 }), path: s.string({ maxLength: 256 }),
  commitsAhead: s.optional(nonNegInt()),
})

const summaryText = s.string({ minLength: 1, maxLength: 128, pattern: '\\S' })
export const swarmToolPresentationMetaSchema = s.object({
  summary: s.union([summaryText, s.object({ en: summaryText, 'zh-CN': summaryText })]),
  groupId: s.optional(s.string({ minLength: 1, maxLength: 64 })),
  groupTitle: s.optional(s.string({ minLength: 1, maxLength: 120 })),
  memberName: s.optional(s.string({ minLength: 1, maxLength: 32 })),
  workerConversationId: s.optional(posInt()),
  postKind: s.optional(s.enum(BOARD_POST_KINDS)),
  wake: s.optional(s.boolean()), seq: s.optional(nonNegInt()), postCount: s.optional(nonNegInt()),
  aborted: s.optional(s.boolean()), model: s.optional(s.string({ minLength: 1, maxLength: 200 })),
  effort: s.optional(s.string({ minLength: 1, maxLength: 32 })),
  appliedMode: s.optional(s.enum(['live', 'restarted', 'idle'] as const)),
  activeWorkerCount: s.optional(nonNegInt()), maxWorkersPerGroup: s.optional(posInt()), remainingWorkerSlots: s.optional(nonNegInt()),
  worktreeId: s.optional(s.string({ maxLength: 512 })),
  postFrom: s.optional(s.string({ maxLength: 64 })),
  postAudience: s.optional(s.array(s.string({ maxLength: 32 }), { maxItems: 33 })),
  boardPosts: s.optional(s.array(s.object({
    seq: posInt(), kind: s.enum(BOARD_POST_KINDS), from: s.string({ maxLength: 64 }),
    to: s.array(s.string({ maxLength: 64 }), { maxItems: TOOL_BOARD_AUDIENCE_LIMIT }),
    audienceCount: nonNegInt(), body: s.string({ maxLength: TOOL_BOARD_BODY_BYTES }), bodyTruncated: s.boolean(),
  }), { maxItems: TOOL_BOARD_POST_LIMIT })),
  nextSinceSeq: s.optional(posInt()), nextBeforeSeq: s.optional(posInt()),
  chunkSeq: s.optional(posInt()), nextOffset: s.optional(posInt()),
  groupStatus: s.optional(s.enum(['active', 'closed'] as const)),
  headline: s.optional(s.string({ maxLength: 512 })),
  activeWorkingMembers: s.optional(s.array(s.string({ maxLength: 32 }), { maxItems: 32 })),
  nextArchivedBefore: s.optional(posInt()),
  settled: s.optional(s.boolean()), pausedWakeupCount: s.optional(posInt()),
  memberTitle: s.optional(s.string({ maxLength: 256 })), profileId: s.optional(s.string({ maxLength: 64 })),
  memberStatus: s.optional(s.string({ maxLength: 64 })), doing: s.optional(s.string({ maxLength: 1024 })),
  archived: s.optional(s.boolean()), closed: s.optional(s.boolean()), retainedCount: s.optional(nonNegInt()),
  uncleanedCount: s.optional(nonNegInt()),
  retainedWorktrees: s.optional(s.array(detailWorktreeSchema, { maxItems: TOOL_WORKTREE_LIMIT })),
  uncleanedWorktrees: s.optional(s.array(detailWorktreeSchema, { maxItems: TOOL_WORKTREE_LIMIT })),
})

export type WorkerIdInput = Infer<typeof workerIdInputSchema>
export type DispatchInput = Infer<typeof dispatchInputSchema>
export type CreateGroupInput = Infer<typeof createGroupInputSchema>
export type UpdateGroupInput = Infer<typeof updateGroupInputSchema>
export type BoardPostInput = Infer<typeof boardPostInputSchema>
export type BoardReadPage = Infer<typeof boardReadOutputSchema>
export type BoardReadInput = Infer<typeof boardReadInputSchema>
export type BoardStatusInput = Infer<typeof boardStatusInputSchema>
export type ListGroupsInput = Infer<typeof listGroupsInputSchema>
export type SwitchModelInput = Infer<typeof switchModelInputSchema>
export type ArchiveWorkerInput = Infer<typeof archiveWorkerInputSchema>
export type CloseGroupInput = Infer<typeof closeGroupInputSchema>
export type CompleterInput = Infer<typeof completerInputSchema>

export type GroupResult = Infer<typeof createGroupOutputSchema>
export type DispatchWorkerResult = Infer<typeof dispatchWorkerOutputSchema>
export type ListGroupSummary = Infer<typeof listGroupSummarySchema>
export type InspectWorkerResult = Infer<typeof inspectWorkerOutputSchema>
export type AbortWorkerResult = Infer<typeof abortWorkerOutputSchema>
export type SwitchModelResult = Infer<typeof switchModelOutputSchema>
export type ArchiveWorkerResult = Infer<typeof archiveWorkerOutputSchema>
export type CompleterOutput = Infer<typeof completerOutputSchema>
