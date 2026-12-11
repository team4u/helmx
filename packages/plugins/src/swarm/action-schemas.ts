/**
 * builtin:swarm action & model-tool shared JSON Schemas (English machine descriptions only).
 */
import { NODE_ID_PATTERN, s, type Infer } from '@helmx/protocol'
import {
  BOARD_POST_KINDS,
  GROUP_ID_PATTERN,
  MAX_BOARD_POST_BODY_CHARS,
  MEMBER_LIVE_STATES,
  MEMBER_NAME_PATTERN,
  PROFILE_ID_PATTERN,
  boardPostSchema,
  memberStateSchema,
  retainedWorktreeSchema,
  uncleanedWorktreeSchema,
} from './contracts.js'

const groupIdSchema = s.string({ minLength: 1, maxLength: 64, pattern: GROUP_ID_PATTERN })
const memberNameSchema = s.string({ minLength: 1, maxLength: 32, pattern: MEMBER_NAME_PATTERN })
export const workerIdSchema = s.integer({ minimum: 1 })
const optionalWorkerRefProps = {
  workerConversationId: s.optional(workerIdSchema),
  groupId: s.optional(groupIdSchema),
  name: s.optional(memberNameSchema),
}

export const workerIdInputSchema = s.object(optionalWorkerRefProps)

export const dispatchInputSchema = s.object({
  prompt: s.string({
    minLength: 1,
    description:
      'Self-contained initial brief for this peer role (non-forked workers do not see coordinator chat or roster: state owned files, off-limits boundaries, key context, acceptance criteria, and next-hop @peer or coordinator; stored on the shared board—do not embed raw secrets)',
  }),
  groupId: s.optional(groupIdSchema),
  name: s.string({
    minLength: 1,
    maxLength: 32,
    pattern: MEMBER_NAME_PATTERN,
    description: 'Unique lowercase role name (e.g. author, verifier)',
  }),
  profileId: s.optional(
    s.string({
      minLength: 1,
      maxLength: 64,
      pattern: PROFILE_ID_PATTERN,
      description: 'Profile ID from <available_profiles> (lowercase a-z, 0-9, hyphen; never a model tier like tier/<id>)',
    }),
  ),
  agentType: s.optional(
    s.string({
      minLength: 1,
      maxLength: 128,
      description:
        'Optional non-ACP external runtime identifier in "<namespace>:<kind>" format; omit for native workers and for ACP coding agents (address ACP agents via model: "acp/<agentId>/<modelId>" or "tier/<id>")',
    }),
  ),
  access: s.optional(
    s.enum(['readwrite', 'readonly'] as const, {
      description:
        "Task convention (default 'readwrite'): 'readwrite' for code-editing or integration slices (pair with isolation: 'worktree'), 'readonly' for research or verification",
    }),
  ),
  isolation: s.optional(
    s.enum(['inherit', 'worktree'] as const, {
      description:
        "Workspace isolation (default 'inherit'). Use 'worktree' for code-editing or integration workers so builtin:worktree allocates a managed worktree, injects <worktree_context>, attaches a hold, and populates worktreeSnapshot—never pre-create a manual git worktree via cwd",
    }),
  ),
  forkFrom: s.optional(
    s.string({
      minLength: 1,
      maxLength: 32,
      description: "Optional fork source: 'coordinator' or an existing member name",
    }),
  ),
  forkEntryId: s.optional(
    s.integer({
      minimum: 1,
      description:
        'Optional entry id in forkFrom to fork from (omit to fork from the latest clean anchor; when specified, pass an integer entry id returned by core:conversations.get)',
    }),
  ),
  model: s.optional(
    s.string({
      minLength: 1,
      maxLength: 200,
      description:
        "Optional model override: semantic tier 'tier/<id>' (see <available_model_tiers>) or concrete 'provider/model' (inherits the tier's preset effort unless 'effort' is set)",
    }),
  ),
  effort: s.optional(
    s.string({
      minLength: 1,
      maxLength: 32,
      description: "Optional thinking/reasoning level override (overrides the tier's preset effort when 'model' is a 'tier/<id>')",
    }),
  ),
  title: s.optional(s.string({ minLength: 1, maxLength: 80 })),
  nodeId: s.optional(
    s.string({
      minLength: 1,
      maxLength: 128,
      pattern: NODE_ID_PATTERN,
      description:
        'Optional target compute node ID (omit to inherit current/Profile/coordinator node; explicit "local" refers to the Hub process host, not the Docker host if Hub runs in a container; requires cwd or a compatible Profile cwd on remote nodes)',
    }),
  ),
  cwd: s.optional(
    s.string({
      minLength: 1,
      description:
        'Optional source repository or working directory override (e.g. target repo path on a remote node); do not pass a manually created git worktree path to bypass isolation: "worktree"',
    }),
  ),
  wake: s.optional(
    s.boolean({
      description:
        "Whether to wake the worker immediately on dispatch (defaults to true). Set wake: false to recruit a standby member whose brief is recorded on the board and automatically bundled with its first peer handoff or coordinator wakeup—prefer wake: false with access: 'readonly', isolation: 'inherit' for pre-positioned reviewers/verifiers; avoid pre-allocating isolation: 'worktree' for later-stage writers that depend on prior branch merges",
    }),
  ),
})

export const createGroupInputSchema = s.object({
  title: s.string({ minLength: 1, maxLength: 120, description: 'Swarm collaboration group title' }),
  objective: s.optional(
    s.string({
      maxLength: 4000,
      description: 'Shared squad objective and global constraints injected into every wakeup and report header',
    }),
  ),
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Target top-level coordinator conversation ID' })),
})

export const updateGroupInputSchema = s.object({
  groupId: s.optional(groupIdSchema),
  title: s.optional(s.string({ minLength: 1, maxLength: 120 })),
  objective: s.optional(s.string({ maxLength: 4000 })),
})

export const boardPostInputSchema = s.object({
  groupId: s.optional(groupIdSchema),
  to: s.array(s.string({ minLength: 1, maxLength: 64 }), {
    minItems: 1,
    description:
      "Targets: 'coordinator', 'all' (coordinator/human only), or '<memberName>' (when wake is true, every listed target is woken—never include 'coordinator' or bystanders as a CC on a peer handoff)",
  }),
  kind: s.enum(['brief', 'handoff', 'review', 'comment', 'blocker', 'done'] as const, {
    description:
      "Message intent: 'brief' (task assignment), 'handoff' (peer delivery), 'review' (verification feedback), 'comment' (passive note, wake defaults false), 'blocker' (escalates to coordinator immediately), 'done' (final completion to coordinator)",
  }),
  body: s.string({ minLength: 1, maxLength: MAX_BOARD_POST_BODY_CHARS }),
  wake: s.optional(
    s.boolean({
      description:
        'Trigger a follow-up turn for target sessions (defaults to false for comment, true otherwise; busy recipients receive coalesced wakeups on settle; non-done wake posts to coordinator flush immediately even while the sender keeps working, and done posts to coordinator flush as soon as that sender settles without waiting for other workers)',
    }),
  ),
  refs: s.optional(s.array(s.integer({ minimum: 1 }))),
})

export const boardReadInputSchema = s.object({
  groupId: s.optional(groupIdSchema),
  sinceSeq: s.optional(s.integer({ minimum: 0 })),
  seqs: s.optional(s.array(s.integer({ minimum: 1 }))),
  q: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional case-insensitive whitespace-tokenized AND filter matching body, from, kind, or targets',
    }),
  ),
  from: s.optional(
    s.string({
      minLength: 1,
      maxLength: 64,
      description: 'Optional exact sender filter (e.g. coordinator, human, or member name)',
    }),
  ),
  kind: s.optional(
    s.enum(BOARD_POST_KINDS, {
      description: 'Optional post kind filter (brief, handoff, review, comment, blocker, done, stall)',
    }),
  ),
  limit: s.optional(s.integer({ minimum: 1, maximum: 200 })),
})

export const boardStatusInputSchema = s.object({ groupId: s.optional(groupIdSchema) })

export const listGroupsInputSchema = s.object({
  status: s.optional(s.enum(['active', 'closed'] as const, { description: 'Optional status filter: active or closed' })),
  coordinatorConversationId: s.optional(
    s.integer({ minimum: 1, description: 'Optional coordinator conversation ID filter' }),
  ),
})

export const switchModelInputSchema = s.object({
  ...optionalWorkerRefProps,
  model: s.string({
    minLength: 1,
    maxLength: 200,
    description: "Target model: semantic tier 'tier/<id>' or concrete 'provider/model'",
  }),
  effort: s.optional(
    s.string({
      minLength: 1,
      maxLength: 32,
      description: 'Optional thinking/reasoning level override applied alongside the model switch',
    }),
  ),
  restart: s.optional(
    s.boolean({
      description:
        'When true, abort an in-flight working/blocked worker turn, wait for settlement, switch model, and wake immediately on the new model; defaults to false (live hot-switch taking effect on the next LLM request without interrupting in-flight tools)',
    }),
  ),
  prompt: s.optional(
    s.string({
      minLength: 1,
      description:
        'Optional resume instruction posted to the board as a coordinator brief to wake the member after switching model',
    }),
  ),
})

export const archiveWorkerInputSchema = s.object({
  ...optionalWorkerRefProps,
  keepWorktree: s.optional(s.boolean()),
  force: s.optional(s.boolean()),
  allowUnverifiedUsage: s.optional(
    s.boolean({
      description:
        'Explicitly clean up the member worktree without a process-occupancy check when the target node does not support process usage scanning',
    }),
  ),
})

export const closeGroupInputSchema = s.object({
  groupId: s.optional(groupIdSchema),
  keepWorktree: s.optional(
    s.boolean({
      description:
        'Release holds and archive members while preserving modified worktree branches in retainedWorktrees for merging',
    }),
  ),
  abortRunning: s.optional(s.boolean({ description: 'Abort any running group members before closing' })),
  force: s.optional(
    s.boolean({
      description:
        'Force member worktree cleanup past the uncommitted/unmerged guard (occupancy by holds/running conversations/process scans, ownership and locked checks still refuse; never bypasses swarm_worker_busy)',
    }),
  ),
  allowUnverifiedUsage: s.optional(
    s.boolean({
      description:
        'Explicitly clean up eligible member worktrees without a process-occupancy check when the target node does not support process usage scanning',
    }),
  ),
  summary: s.optional(s.string({ maxLength: 2000 })),
})

export const completerInputSchema = s.object({
  query: s.optional(s.string()),
  conversationId: s.optional(s.integer({ minimum: 1 })),
})

const groupViewInfoSchema = s.object({
  id: s.string(),
  title: s.string(),
  objective: s.optional(s.string()),
  coordinatorConversationId: s.number(),
  status: s.enum(['active', 'closed'] as const),
  coordinatorDetached: s.optional(s.boolean()),
  activeWorkerCount: s.number(),
  maxWorkersPerGroup: s.optional(s.integer({ minimum: 1 })),
  headSeq: s.number(),
  retainedWorktrees: s.optional(s.array(retainedWorktreeSchema)),
  closeSummary: s.optional(s.string()),
  createdAt: s.number(),
  updatedAt: s.number(),
  closedAt: s.optional(s.number()),
})

const boardMemberViewSchema = s.extend(memberStateSchema, {
  liveState: s.enum(MEMBER_LIVE_STATES),
  model: s.optional(s.string()),
  thinkingLevel: s.optional(s.string()),
  doing: s.optional(s.nullable(s.string())),
  runStartedAt: s.optional(s.number({ minimum: 0 })),
  pendingAskSince: s.optional(s.number({ minimum: 0 })),
})

export const createGroupOutputSchema = s.object({
  groupId: s.string(),
  group: groupViewInfoSchema,
  maxWorkersPerGroup: s.integer({ minimum: 1 }),
})

export const dispatchWorkerOutputSchema = s.object({
  workerConversationId: s.optional(s.number()),
  driver: s.optional(s.enum(['native', 'external'] as const)),
  agentType: s.optional(s.string()),
  executionId: s.optional(s.string()),
  groupId: s.string(),
  name: s.string(),
  worktreeId: s.optional(s.string()),
  postSeq: s.number(),
  wake: s.boolean(),
  activeWorkerCount: s.integer({ minimum: 0 }),
  maxWorkersPerGroup: s.integer({ minimum: 1 }),
  remainingWorkerSlots: s.integer({ minimum: 0 }),
})

export const boardPostOutputSchema = s.object({ post: boardPostSchema })

export const boardReadOutputSchema = s.object({
  groupId: s.string(),
  headSeq: s.number(),
  posts: s.array(boardPostSchema),
})

export const boardStatusOutputSchema = s.object({
  group: groupViewInfoSchema,
  headline: s.object({
    kind: s.enum(['normal', 'stall', 'blocker', 'unmerged', 'closed'] as const),
    tone: s.enum(['info', 'ok', 'warn', 'err'] as const),
    text: s.string(),
    targetMember: s.optional(s.string()),
    refSeq: s.optional(s.number()),
  }),
  members: s.array(boardMemberViewSchema),
  posts: s.array(boardPostSchema),
  activeWorkingMembers: s.array(s.string()),
})

export const abortWorkerOutputSchema = s.object({
  aborted: s.boolean(),
  settled: s.boolean(),
  workerConversationId: s.optional(s.number()),
  executionId: s.optional(s.string()),
  name: s.string(),
  pausedWakeupCount: s.optional(s.integer({ minimum: 1 })),
})

export const switchModelOutputSchema = s.object({
  workerConversationId: s.optional(s.number()),
  executionId: s.optional(s.string()),
  model: s.string(),
  effort: s.optional(s.string()),
  name: s.string(),
  appliedMode: s.enum(['live', 'restarted', 'idle'] as const),
  postSeq: s.optional(s.number()),
})

const externalToolCallSchema = s.object({
  id: s.string(),
  name: s.string(),
  status: s.enum(['running', 'completed', 'failed'] as const),
  title: s.optional(s.string()),
  detail: s.optional(s.string()),
})

const externalUsageSchema = s.object({
  inputTokens: s.optional(s.number()),
  outputTokens: s.optional(s.number()),
  cacheReadTokens: s.optional(s.number()),
  cacheWriteTokens: s.optional(s.number()),
  totalTokens: s.optional(s.number()),
})

export const inspectWorkerOutputSchema = s.object({
  conversationId: s.optional(s.number()),
  driver: s.optional(s.enum(['native', 'external'] as const)),
  agentType: s.optional(s.string()),
  executionId: s.optional(s.string()),
  groupId: s.string(),
  name: s.string(),
  worktreeId: s.optional(s.string()),
  title: s.string(),
  profileId: s.string(),
  nodeId: s.optional(s.string()),
  cwd: s.optional(s.string()),
  model: s.optional(s.string()),
  thinkingLevel: s.optional(s.string()),
  status: s.string(),
  doing: s.nullable(s.string()),
  completionSeq: s.number(),
  artifacts: s.array(s.object({ id: s.string(), name: s.string(), size: s.number() })),
  recentEntries: s.array(s.object({ id: s.string(), kind: s.string(), text: s.string() })),
  toolCalls: s.optional(s.array(externalToolCallSchema)),
  thoughtSummary: s.optional(s.string()),
  outputPreview: s.optional(s.string()),
  usage: s.optional(externalUsageSchema),
  lastError: s.optional(s.string()),
  updatedAt: s.optional(s.number()),
})

export const archiveWorkerOutputSchema = s.object({
  archived: s.boolean(),
  workerConversationId: s.optional(s.number()),
  executionId: s.optional(s.string()),
  name: s.optional(s.string()),
  activeWorkerCount: s.integer({ minimum: 0 }),
  maxWorkersPerGroup: s.integer({ minimum: 1 }),
  remainingWorkerSlots: s.integer({ minimum: 0 }),
  uncleanedWorktree: s.optional(uncleanedWorktreeSchema),
})

export const closeGroupOutputSchema = s.object({
  closed: s.boolean(),
  groupId: s.string(),
  retainedWorktrees: s.array(retainedWorktreeSchema),
  uncleanedWorktrees: s.optional(s.array(uncleanedWorktreeSchema)),
})

const listGroupSummarySchema = s.object({
  groupId: s.string(),
  title: s.string(),
  objective: s.optional(s.string()),
  status: s.enum(['active', 'closed'] as const),
  coordinatorConversationId: s.integer({ minimum: 1 }),
  headSeq: s.integer({ minimum: 0 }),
  memberCount: s.integer({ minimum: 0 }),
  activeMemberCount: s.integer({ minimum: 0 }),
  activeWorkingMembers: s.array(s.string()),
  retainedWorktreeCount: s.integer({ minimum: 0 }),
  createdAt: s.number({ minimum: 0 }),
  closedAt: s.optional(s.number({ minimum: 0 })),
})

export const listGroupsOutputSchema = s.object({ groups: s.array(listGroupSummarySchema) })

export const completerOutputSchema = s.object({
  items: s.array(
    s.object({
      id: s.string(),
      label: s.string(),
      insertText: s.string(),
      hint: s.optional(s.string()),
      icon: s.optional(s.string()),
    }),
  ),
})

export const swarmToolPresentationMetaSchema = s.object({
  groupId: s.optional(s.string({ minLength: 1, maxLength: 64 })),
  groupTitle: s.optional(s.string({ minLength: 1, maxLength: 120 })),
  memberName: s.optional(s.string({ minLength: 1, maxLength: 32 })),
  workerConversationId: s.optional(s.integer({ minimum: 1 })),
  agentType: s.optional(s.string({ minLength: 1, maxLength: 128 })),
  executionId: s.optional(s.string({ minLength: 1, maxLength: 128 })),
  postKind: s.optional(s.enum(BOARD_POST_KINDS)),
  wake: s.optional(s.boolean()),
  seq: s.optional(s.integer({ minimum: 0 })),
  postCount: s.optional(s.integer({ minimum: 0 })),
  aborted: s.optional(s.boolean()),
  model: s.optional(s.string({ minLength: 1, maxLength: 200 })),
  effort: s.optional(s.string({ minLength: 1, maxLength: 32 })),
  appliedMode: s.optional(s.enum(['live', 'restarted', 'idle'] as const)),
  archived: s.optional(s.boolean()),
  retainedCount: s.optional(s.integer({ minimum: 0 })),
})

export type WorkerIdInput = Infer<typeof workerIdInputSchema>
export type DispatchInput = Infer<typeof dispatchInputSchema>
export type CreateGroupInput = Infer<typeof createGroupInputSchema>
export type UpdateGroupInput = Infer<typeof updateGroupInputSchema>
export type BoardPostInput = Infer<typeof boardPostInputSchema>
export type BoardReadInput = Infer<typeof boardReadInputSchema>
export type BoardStatusInput = Infer<typeof boardStatusInputSchema>
export type ListGroupsInput = Infer<typeof listGroupsInputSchema>
export type SwitchModelInput = Infer<typeof switchModelInputSchema>
export type ArchiveWorkerInput = Infer<typeof archiveWorkerInputSchema>
export type CloseGroupInput = Infer<typeof closeGroupInputSchema>
export type CompleterInput = Infer<typeof completerInputSchema>

export type DispatchWorkerResult = Infer<typeof dispatchWorkerOutputSchema>
export type ListGroupSummary = Infer<typeof listGroupSummarySchema>
export type InspectWorkerResult = Infer<typeof inspectWorkerOutputSchema>
export type AbortWorkerResult = Infer<typeof abortWorkerOutputSchema>
export type SwitchModelResult = Infer<typeof switchModelOutputSchema>
export type ArchiveWorkerResult = Infer<typeof archiveWorkerOutputSchema>
export type CompleterOutput = Infer<typeof completerOutputSchema>
