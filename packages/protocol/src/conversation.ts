/** Generic conversation contract: five-state machine, monotonic seqs, input origins, scopes, and live views. */
import type { RequestBody } from './request-schemas.js'
import type { ConversationDto, ConversationRead } from './conversation-schemas.js'
import type { ConversationAttachmentRef } from './artifact.js'
import { CORE_CONVERSATION_REF_PROVIDER, type ContextReference } from './context-reference.js'
import type { ResourceRef } from './resource-contract.js'
import { isPlainObject } from './utils.js'
import { isConversationRunning } from './conversation-tree.js'

export type { ConversationAttachmentRef, ContextReference }

export const CONVERSATION_MEMBERSHIP_CAPABILITY_ID = 'helmx.conversation-membership' as const

/** Only the root initializer's provider can supply an inherited resource owner. */
export interface ConversationMembershipCapability {
  resolveMembership(conversationId: number): {
    readonly rootConversationId: number
    readonly generation: number
    readonly owner: ResourceRef
  }
}

export function conversationResource(id: number): ResourceRef {
  return { provider: CORE_CONVERSATION_REF_PROVIDER, kind: 'conversation', id: String(id) }
}

export const CONVERSATION_STATUSES = ['working', 'blocked', 'done', 'idle', 'error'] as const
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number]

const CONVERSATION_STATUS_SET: ReadonlySet<string> = new Set(CONVERSATION_STATUSES)

export function isConversationStatus(value: unknown): value is ConversationStatus {
  return typeof value === 'string' && CONVERSATION_STATUS_SET.has(value)
}

export type InputOrigin = ConversationInput['origin']

export function parseInputOrigin(value: unknown): InputOrigin | undefined {
  return value === 'human' || value === 'agent' || value === 'trigger' ? value : undefined
}

/** Agent cards can supply a public summary so previews do not quote routing instructions. */
export function agentInputSummary(data: unknown): string | undefined {
  if (!isPlainObject(data) || data.origin !== 'agent' || !isPlainObject(data.meta)) return
  const { renderer, summary } = data.meta
  if (typeof renderer === 'string' && typeof summary === 'string' && summary.trim()) return summary.trim()
}

/** Inputs sent directly by the user can be reused as local drafts. Human channels have their own sender identity. */
export function isDirectHumanInput(data: unknown): boolean {
  return isPlainObject(data) && data.origin === 'human' && data.channel === undefined && data.quiet !== true
}

export type WhenBusy = NonNullable<ConversationInput['whenBusy']>
export type WhenPendingAsk = NonNullable<ConversationInput['whenPendingAsk']>
export type ConversationOwnership = NonNullable<ConversationSummary['ownedBy']>
export type TurnOutcome = 'completed' | 'failed' | 'aborted'

export const TURN_FAILURE_ENTRY_KIND = 'helmx.turn_failure'

/** Target size of the uncompressed process tail of an active dialogue turn, in entries. */
export const RECENT_PROCESS_ENTRIES = 12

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

export interface ConversationContextUsage extends NonNullable<ConversationSummary['contextUsage']> {}

export interface ConversationForkSource extends NonNullable<ConversationSummary['forkedFrom']> {}

export interface ConversationSummary extends ConversationDto<'summary'> {}

type ConversationRecency = Pick<ConversationSummary, 'id' | 'createdAt' | 'touchedAt'>

/** Recent exchanges are independent of runtime updates and administrative edits. */
export function compareConversationRecency(a: ConversationRecency, b: ConversationRecency): number {
  return b.touchedAt - a.touchedAt || b.createdAt - a.createdAt || b.id - a.id
}

export interface ConversationInit extends RequestBody<'conversationInit'> {}

export interface ConversationForkOptions {
  entryId?: number
  title?: string
  parentConversationId?: number
  ownedBy?: ConversationOwnership
  inheritPromptPrefix?: boolean
}

export interface ConversationPatch extends Omit<RequestBody<'conversationPatch'>, 'thinkingLevel'> {
  thinkingLevel?: string | null
}

export const CONVERSATION_LIST_LEVELS = ['top', 'all'] as const
export const CONVERSATION_LIST_OWNERS = ['human', 'helmx', 'all'] as const
export const DEFAULT_CONVERSATION_LIST_LIMIT = 50
export const MAX_CONVERSATION_LIST_LIMIT = 500
export const MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH = 512

export interface ConversationListFilter extends Omit<ConversationListQuery, 'conversationIds' | 'cursor' | 'fuzzy' | 'withWatermark' | 'withRevision'> {}

export interface ConversationModelOverrideCounts {
  sessionOverrideCount: number
  tempOverrideCount: number
}

export interface ConversationListQuery extends RequestBody<'conversationListQuery'> {}

export interface ConversationListPage extends ConversationRead<'list'> {}

export interface ConversationInputChannel extends Readonly<NonNullable<ConversationDto<'input'>['channel']>> {}

export interface ConversationInput extends ConversationDto<'input'> {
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
  tags: readonly string[]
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

export interface ConversationEntry extends ConversationDto<'entry'> {}

export const CONVERSATION_DETAIL_VIEWS = ['summary', 'compact', 'full', 'dialogue', 'outline', 'process'] as const
export const DEFAULT_CONVERSATION_DETAIL_LIMIT = 30
export const MAX_CONVERSATION_DETAIL_LIMIT = 500
export const MAX_CONVERSATION_DETAIL_TURNS = 50
export const MAX_CONVERSATION_DETAIL_CURSOR_LENGTH = 256

export interface ConversationDetailOptions {
  limit?: number
  turns?: number
  cursor?: string
  aroundEntryId?: number
  view?: Exclude<(typeof CONVERSATION_DETAIL_VIEWS)[number], 'summary'>
  q?: string
  fromEntryId?: number
  throughEntryId?: number
}

export interface ConversationDetail extends Extract<ConversationRead<'get'>, { entries: ConversationEntry[] }> {}

export type ConversationOutlineItem = NonNullable<ConversationDetail['outline']>[number]

export type ConversationProcessData = NonNullable<ConversationEntry['process']>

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
export interface ConversationQueuedInput extends ConversationRead<'queuedInput'> {
  input: ConversationInput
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
  /** Skip user-facing notifications and replies. This settlement flag does not control timeline visibility. */
  quiet?: true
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

type ActivityMember = Pick<ConversationSummary, 'id' | 'status' | 'pendingAskCount' | 'updatedAt'>
const statusRank = { error: 4, blocked: 3, working: 2, done: 1, idle: 0 } as const

// Prefer an actionable request over a newer blocked status without a question.
function compareWaiting(a: ActivityMember, b: ActivityMember) {
  return Number(a.pendingAskCount > 0) - Number(b.pendingAskCount > 0) || a.updatedAt - b.updatedAt || a.id - b.id
}

/** One human-facing row for a conversation and its execution descendants. */
export function summarizeConversationActivity<T extends ActivityMember>(
  root: T, members: readonly T[], hasBackground: (id: number) => boolean,
) {
  let waiting: T | undefined, activeSource: T | undefined, representative = root
  let hasMachineActive = false, hasError = false, activeDescendantCount = 0, best = 0
  for (const member of members) {
    const { id, status, pendingAskCount } = member
    if ((statusRank[status] - statusRank[representative.status] || member.updatedAt - representative.updatedAt || id - representative.id) > 0) representative = member
    const background = hasBackground(id)
    const foreground = isConversationRunning(member)
    // Foreground wins, then the root. A stable ID breaks ties across sibling tool events.
    if (!pendingAskCount && (foreground || background)) {
      const rank = (foreground ? 4 : 2) + Number(id === root.id)
      if (!activeSource || rank > best || rank === best && id > activeSource.id) {
        activeSource = member
        best = rank
      }
    }
    if (status === 'error') hasError = true
    if (member.pendingAskCount > 0 || member.status === 'blocked') {
      if (!waiting || compareWaiting(member, waiting) > 0) waiting = member
    }
    const running = foreground || background
    if (running) hasMachineActive = true
    if (member.id !== root.id && (running || member.status === 'blocked')) activeDescendantCount++
  }
  return { representative, activeSource, hasWaiting: waiting !== undefined, hasError, hasMachineActive, activeDescendantCount, targetConversationId: waiting?.id ?? (hasError ? representative.id : root.id) }
}
