/** Generic conversation contract: five-state machine, monotonic seqs, input origins, scopes, and live views. */
import type { ConversationAttachmentRef } from './artifact.js'
import type { ContextReference } from './context-reference.js'

export type { ConversationAttachmentRef, ContextReference }

export const CONVERSATION_STATUSES = ['working', 'blocked', 'done', 'idle', 'error'] as const
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number]

const CONVERSATION_STATUS_SET: ReadonlySet<string> = new Set(CONVERSATION_STATUSES)

export function isConversationStatus(value: unknown): value is ConversationStatus {
  return typeof value === 'string' && CONVERSATION_STATUS_SET.has(value)
}

/** Input metadata key. { scopeId: null } requires independence from every group provider. */
export const CORE_CONVERSATION_GROUPS = 'core:conversationGroups'

export type InputOrigin = 'human' | 'agent' | 'trigger'
export type WhenBusy = 'steer' | 'followUp' | 'reject'
export type WhenPendingAsk = 'supersede' | 'reject'
export type ConversationOwnership = 'human' | 'helmx'
export type TurnOutcome = 'completed' | 'failed' | 'aborted'

export const TURN_FAILURE_ENTRY_KIND = 'helmx.turn_failure'

export interface TurnFailureEntryData {
  taskId: number
  reason: string
  detail?: string
  createdAt: number
}
export type ConversationSubmissionStatus = 'queued' | 'placed' | 'done' | 'unanswered'

export const MODEL_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ModelThinkingLevel = (typeof MODEL_THINKING_LEVELS)[number]

export const CONVERSATION_LIST_SORTS = ['id', 'updatedAt', 'createdAt'] as const
export type ConversationListSort = (typeof CONVERSATION_LIST_SORTS)[number]

export interface ConversationContextUsage {
  tokens: number | null
  contextWindow?: number
  compacting?: boolean
}

export interface ConversationForkSource {
  conversationId: number
  entryId?: number
}

export interface ConversationSummary {
  id: number
  title: string
  profileId: string
  /** A provider has a durable membership record, even if its directory is offline. */
  hasGroupMembership?: boolean
  tags: string[]
  parentConversationId?: number
  parentToolCallId?: string
  forkedFrom?: ConversationForkSource
  ownedBy?: ConversationOwnership
  nodeId?: string
  cwd: string
  model: string
  modelOverride?: string
  effectiveModelRef?: string
  runtimeModelOverride?: boolean
  thinkingLevel: string
  thinkingLevelOverride?: string
  status: ConversationStatus
  doing?: string
  lastError?: string
  /** Identity of the currently reported turn failure. */
  failureTaskId?: number
  stateChangeSeq: number
  completionSeq: number
  lastEntryId?: number
  contextUsage?: ConversationContextUsage
  unread: boolean
  pinned: boolean
  pendingAskCount: number
  runDurationMs?: number
  /** The sole submission of the current run. Omitted when there is no single active submission. */
  runSubmissionId?: number
  runStartedAt?: number
  pendingAskSince?: number
  createdAt: number
  updatedAt: number
}

export interface ConversationInit {
  title?: string
  profileId?: string
  tags?: string[]
  parentConversationId?: number
  ownedBy?: ConversationOwnership
  nodeId?: string
  cwd?: string
  model?: string
}

export interface ConversationForkOptions {
  entryId?: number
  title?: string
  parentConversationId?: number
  ownedBy?: ConversationOwnership
  inheritPromptPrefix?: boolean
}

export interface ConversationPatch {
  profileId?: string
  title?: string
  tags?: string[]
  nodeId?: string
  cwd?: string
  model?: string | null
  thinkingLevel?: string | null
  unread?: boolean
  pinned?: boolean
  clearError?: boolean
}

export const CONVERSATION_LIST_LEVELS = ['top', 'all'] as const
export const CONVERSATION_LIST_OWNERS = ['human', 'helmx', 'all'] as const
export const DEFAULT_CONVERSATION_LIST_LIMIT = 50
export const MAX_CONVERSATION_LIST_LIMIT = 500

export interface ConversationListFilter {
  profileId?: string
  tag?: string
  status?: ConversationStatus
  ownedBy?: (typeof CONVERSATION_LIST_OWNERS)[number]
  parentConversationId?: number
  level?: (typeof CONVERSATION_LIST_LEVELS)[number]
  q?: string
  nodeId?: string
  cwd?: string
  sort?: ConversationListSort
  limit?: number
}

export interface ConversationListQuery extends ConversationListFilter {
  conversationIds?: number[]
  cursor?: string
}

export interface ConversationListPage {
  conversations: ConversationSummary[]
  nextCursor?: string
}

export interface ConversationInputChannel {
  readonly pluginId: string
  readonly externalMessageId?: string
  readonly externalThreadId?: string
  readonly senderName?: string
}

export interface ConversationInput {
  id: string
  text: string
  origin: InputOrigin
  whenBusy?: WhenBusy
  whenPendingAsk?: WhenPendingAsk
  createdAt: number
  meta?: Record<string, unknown>
  attachments?: ConversationAttachmentRef[]
  references?: ContextReference[]
  channel?: ConversationInputChannel
}

export interface ConversationScope {
  conversationIds?: number[]
  tags?: string[]
  profileIds?: string[]
  modelProviders?: string[]
  ownedBy?: ConversationOwnership
  topLevelOnly?: boolean
}

export interface ConversationScopeTarget {
  id?: number
  profileId: string
  tags: string[]
  model?: string
  ownedBy?: ConversationOwnership
  parentConversationId?: number
}

/** Evaluate whether a conversation matches `scope` (AND across fields, OR within each array; empty array matches none). */
export function matchesConversationScope(scope: ConversationScope | undefined, conversation: ConversationScopeTarget): boolean {
  if (!scope) return true
  const { conversationIds, tags, profileIds, modelProviders, ownedBy, topLevelOnly } = scope
  if (modelProviders !== undefined && !modelProviders.includes(conversation.model?.split('/')[0] ?? '')) return false
  if (conversationIds !== undefined && (conversation.id === undefined || !conversationIds.includes(conversation.id))) return false
  if (profileIds !== undefined && !profileIds.includes(conversation.profileId)) return false
  if (ownedBy !== undefined && (conversation.ownedBy ?? 'human') !== ownedBy) return false
  if (topLevelOnly === true && conversation.parentConversationId !== undefined) return false
  if (tags !== undefined && !tags.some((t) => conversation.tags.includes(t))) return false
  return true
}

export interface ToolResultTruncation {
  truncated: true
  totalChars?: number
  totalLines?: number
}

export interface ConversationEntry {
  id: number
  kind: string
  data?: unknown
  model?: unknown[]
  taskId?: number
  createdAt?: number
}

export const CONVERSATION_DETAIL_VIEWS = ['summary', 'compact', 'full'] as const
export const DEFAULT_CONVERSATION_DETAIL_LIMIT = 30
export const MAX_CONVERSATION_DETAIL_LIMIT = 500
export const MAX_CONVERSATION_DETAIL_TURNS = 50
export const MAX_CONVERSATION_DETAIL_CURSOR_LENGTH = 256

export interface ConversationDetailOptions {
  limit?: number
  turns?: number
  cursor?: string
  aroundEntryId?: number
  view?: 'full' | 'compact'
}

export interface ConversationDetail extends ConversationSummary {
  entries: ConversationEntry[]
  nextCursor?: string
  newerCursor?: string
  latestResetEntryId?: number
}

export interface ConversationSubmissionAccepted {
  status: 'accepted'
  submissionId: number
}

export interface ConversationInputHandled {
  status: 'handled'
}

export type ConversationInputAdmission = ConversationSubmissionAccepted | ConversationInputHandled

export interface ConversationInputResult {
  status: 'completed'
  conversationId: number
  submissionId: number
  entryId: number
  text: string
}

export type ConversationSubmissionResult = ConversationInputAdmission | ConversationInputResult

export interface QueuedConversationInput extends Omit<ConversationInput, 'whenBusy' | 'whenPendingAsk'> {
  submissionId: number
  mode: 'steer' | 'followUp'
  /** 仅实时预览携带：整条输入超过传输预算，`text` 已裁剪且部分字段被省略；完整内容经 `conversations.queued_input` 按 `submissionId` 读取。 */
  truncated?: true
}

/** `conversations.queued_input` 返回的完整排队输入（未裁剪）。 */
export interface ConversationQueuedInput {
  conversationId: number
  submissionId: number
  input: ConversationInput
  mode: 'steer' | 'followUp'
}

export interface ConversationLive {
  conversationId: number
  text: string
  thinking?: string
  tools: Array<{
    callId: string
    toolName: string
    input?: unknown
    status: 'running' | 'done' | 'error'
    result?: unknown
    /** 本次连续观察到工具 running 的起点（Unix 毫秒）。中途接入时只能据此计算运行时长下界。 */
    startedAt?: number
    /** 最近观察到 pi 输出或截断计数变化的时间（Unix 毫秒）。首次接入已有输出时记接入时间。 */
    lastOutputAt?: number
  }>
  generation?: ConversationLiveGeneration
  queuedInputs?: QueuedConversationInput[]
  updatedAt: number
  rev?: number
}

export interface ConversationLiveModelIdentity {
  readonly provider: string
  readonly model: string
  readonly thinkingLevel?: string
}

export interface ConversationLiveGeneration {
  taskId: number
  attempt: number
  readonly model?: ConversationLiveModelIdentity
  message?: ConversationLiveMessage
}

export interface ConversationLiveMessage {
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'thinking'; thinking: string }
    | { type: 'toolCall'; name: string; arguments?: unknown }
  >
  usage?: { output: number }
}

export interface ConversationSubmissionInfo {
  readonly id: number
  readonly requestId: string
  readonly status: ConversationSubmissionStatus
  /** Terminal input never placed in history, e.g. a withdrawn queued message. */
  readonly unplaced?: true
}

export interface TurnSettledPayload {
  conversation: ConversationSummary
  inputs: ConversationInput[]
  outcome: TurnOutcome
  assistantText?: string
  error?: string
  settledAt: number
}

/** Derive initial fallback title from first input (strips fenced code, unwraps inline code, collapses whitespace, max 36 chars). */
export function deriveConversationTitle(text: string): string {
  return (
    text
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 36) || 'New conversation'
  )
}

// Prefer an actionable request over a newer blocked status without a question.
function compareWaiting(a: ConversationSummary, b: ConversationSummary) {
  return Number(a.pendingAskCount > 0) - Number(b.pendingAskCount > 0) || a.updatedAt - b.updatedAt || a.id - b.id
}

/** One human-facing row for a conversation and its execution descendants. */
export function summarizeConversationActivity(
  root: ConversationSummary, members: readonly ConversationSummary[], hasBackground: (id: number) => boolean,
) {
  let waiting: ConversationSummary | undefined
  let hasMachineActive = false, hasError = false, activeDescendantCount = 0
  for (const member of members) {
    if (member.status === 'error') hasError = true
    if (member.pendingAskCount > 0 || member.status === 'blocked') {
      if (!waiting || compareWaiting(member, waiting) > 0) waiting = member
    }
    const running = member.status === 'working' || hasBackground(member.id)
    if (running) hasMachineActive = true
    if (member.id !== root.id && (running || member.status === 'blocked')) activeDescendantCount++
  }
  return { hasWaiting: waiting !== undefined, hasError, hasMachineActive, activeDescendantCount, targetConversationId: waiting?.id ?? root.id }
}
