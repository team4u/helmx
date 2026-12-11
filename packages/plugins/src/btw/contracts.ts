/**
 * builtin:btw shared contracts, constants, JSON schemas, and pure validation helpers.
 */
import {
  HelmxError,
  assertProfileId,
  s,
  type ConversationScope,
  type Infer,
  type LocalizedText,
} from '@helmx/protocol/browser'
import type { PluginClientAssets } from '../asset-paths.js'

export const BTW_PLUGIN_ID = 'builtin:btw' as const
export const BTW_SESSION_DOC = 'btw' as const
export const BTW_KV_NAMESPACE = 'btw' as const
export const BTW_COMMAND_ID = 'btw' as const
export const BTW_COMMAND_SLASH = 'btw' as const
export const BTW_COMMAND_SHORTCUT = 'Ctrl+Shift+/' as const
export const BTW_SLOT_ID = 'btw-dock' as const
export const BTW_JOIN_RENDERER_ID = 'btw-join-report' as const
export const BTW_JOIN_REPORT_RENDERER = 'btw:join-report' as const

export const BTW_ACTION_ASK = 'ask' as const
export const BTW_ACTION_STOP = 'stop' as const
export const BTW_ACTION_DISMISS = 'dismiss' as const
export const BTW_ACTION_KEEP = 'keep' as const
export const BTW_ACTION_JOIN = 'join' as const

export const BTW_DEFAULT_TIMEOUT_MS = 120_000 as const
export const BTW_MIN_TIMEOUT_MS = 5_000 as const
export const BTW_MAX_TIMEOUT_MS = 600_000 as const
export const BTW_DEFAULT_IDLE_TTL_MS = 1_800_000 as const
export const BTW_MIN_IDLE_TTL_MS = 60_000 as const
export const BTW_MAX_IDLE_TTL_MS = 86_400_000 as const
export const BTW_MAX_QUESTION_CHARS = 16_000 as const
export const BTW_MAX_ERROR_CHARS = 500 as const
export const BTW_MAX_TOOL_SUMMARY_CHARS = 160 as const
export const BTW_MAX_TITLE_QUESTION_CHARS = 48 as const
export const BTW_MAX_NOTE_CHARS = 4_000 as const
export const BTW_MAX_SELECTED_ITEMS = 50 as const
export const BTW_MAX_SELECTED_ITEM_CHARS = 2_000 as const
export const BTW_MAX_JOIN_PAYLOAD_CHARS = 32_000 as const
export const BTW_UPSTREAM_CONTEXT_MAX_TURNS = 10 as const
export const BTW_UPSTREAM_TRANSCRIPT_MAX_CHARS = 12_000 as const
export const BTW_UPSTREAM_PLAN_MAX_CHARS = 8_000 as const
export const BTW_TAG = 'btw' as const
export const BTW_TEMP_TITLE_PREFIX = 'btw: ' as const

/** Scope shared by command & slot: matches any existing conversation (excludes empty standby/overview). */
export const BTW_ELIGIBLE_SCOPE: ConversationScope = {}

/** Strictly read-only tools permitted inside `#btw` when the parent conversation is in Plan Mode. */
export const BTW_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_artifact',
  'load_skill',
  'bash',
  'run_action',
])

/**
 * Lightweight reactive pointer stored in non-durable `ctx.sessionDoc('btw')` on `#parent`
 * (and mirrored on `#btw` so `#btw`'s strip knows `readOnly` even on empty-parent fallback).
 * Live text/tools/status are subscribed directly via `useConversation(btwConversationId)`.
 */
export interface BtwSessionState {
  id: string
  parentConversationId: number
  btwConversationId: number
  question: string
  readOnly: boolean
  startedAt: number
  /** Target Profile ID answering `#btw` (projected so UI can display cross-profile indicators). */
  profileId?: string
  /** Parent conversation's Profile ID (when `profileId !== parentProfileId`, the thread is cross-profile). */
  parentProfileId?: string
  /** Entry ID snapshot taken before `#btw`'s first turn so client/server isolate `#btw`'s own turns. */
  baselineEntryId?: string
}

export interface BtwPluginConfig {
  model?: string
  timeoutMs?: number
  idleTtlMs?: number
}

export interface BtwPluginOptions {
  clientAssets?: PluginClientAssets
  now?: () => number
  /** Optional idle TTL override (ms) for deterministic tests. */
  idleTtlMs?: number
  /** Optional injectable timer scheduler for deterministic unit tests. */
  scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearScheduledTimer?: (handle: ReturnType<typeof setTimeout>) => void
}

export interface BtwKvRecord {
  runId: string
  parentConversationId: number
  btwConversationId: number
  question: string
  readOnly: boolean
  keepOpen: boolean
  startedAt: number
  lastActivityAt: number
  initialTempTitle: string
  profileId?: string
  parentProfileId?: string
  initialBaselineEntryId?: string
  orphaned?: boolean
}

export const BTW_PLUGIN_NAME: LocalizedText = {
  en: 'Quick Side Question (/btw)',
  'zh-CN': '旁路快问 (/btw)',
}

export const BTW_PLUGIN_DESCRIPTION: LocalizedText = {
  en: 'Ask temporary side questions with /btw in a forked native side conversation without polluting the parent history, reusing the parent prompt prefix cache.',
  'zh-CN': '通过 /btw 发起不污染主会话历史的临时分叉旁问：复用右舞台原生对话面板与父会话提示词前缀缓存，支持多轮追问、一键转正为正式对话或随时销毁。',
}

export const BTW_COMMAND_TITLE: LocalizedText = {
  en: 'Quick side question',
  'zh-CN': '旁路快问',
}

export const BTW_COMMAND_DESCRIPTION: LocalizedText = {
  en: 'Open a temporary forked or cross-profile (@profile) side thread without writing into this conversation',
  'zh-CN': '发起不写入当前对话历史的临时分叉或跨角色（@profile）旁问',
}

export const BTW_JOIN_RENDERER_TITLE: LocalizedText = {
  en: 'Peer Assist (/btw)',
  'zh-CN': '旁问回灌 (/btw)',
}

export const BTW_TOOL_CALL_SUMMARY_SCHEMA = s.object({
  callId: s.string({ description: 'Unique identifier of the tool call' }),
  name: s.string({ description: 'Executed tool name' }),
  status: s.enum(['running', 'done', 'error'] as const, { description: 'Tool execution status' }),
  summary: s.optional(s.string({ description: 'Truncated redacted single-line tool outcome summary' })),
})
export type BtwToolCallSummary = Infer<typeof BTW_TOOL_CALL_SUMMARY_SCHEMA>
export type BtwToolCallStatus = BtwToolCallSummary['status']

export const BTW_USAGE_SUMMARY_SCHEMA = s.object({
  input: s.optional(s.integer({ minimum: 0, description: 'Uncached input tokens' })),
  output: s.optional(s.integer({ minimum: 0, description: 'Output tokens' })),
  cacheRead: s.optional(s.integer({ minimum: 0, description: 'Prompt cache read tokens' })),
  cacheWrite: s.optional(s.integer({ minimum: 0, description: 'Prompt cache write tokens' })),
  totalTokens: s.optional(s.integer({ minimum: 0, description: 'Total reported tokens' })),
})
export type BtwUsageSummary = Infer<typeof BTW_USAGE_SUMMARY_SCHEMA>

export const BTW_ASK_OUTPUT_SCHEMA = s.object({
  id: s.string({ description: 'Unique side-question run ID' }),
  parentConversationId: s.integer({ minimum: 1, description: 'Parent conversation ID' }),
  btwConversationId: s.optional(
    s.integer({
      minimum: 1,
      description:
        'Temporary #btw conversation ID (present while open/working; omitted once reaped for keepOpen:false)',
    }),
  ),
  question: s.string({ description: 'Redacted user side question text' }),
  status: s.enum(['working', 'completed', 'aborted', 'error', 'timeout'] as const, {
    description: 'Lifecycle status of the side question turn',
  }),
  keepOpen: s.boolean({
    description: 'Whether the #btw conversation remains open after settlement for follow-up or promotion',
  }),
  readOnly: s.boolean({
    description: 'Whether the #btw session inherited read-only Plan Mode guards from the parent',
  }),
  answer: s.string({ description: 'Redacted final assistant response text' }),
  toolCalls: s.array(BTW_TOOL_CALL_SUMMARY_SCHEMA, {
    description: 'Tools invoked during the side question turn',
  }),
  model: s.optional(s.string({ description: 'Effective model identifier used for the run' })),
  profileId: s.optional(s.string({ description: 'Effective Profile ID answering the side question' })),
  crossProfile: s.optional(
    s.boolean({ description: 'Whether the side question targeted a different Profile than the parent conversation' }),
  ),
  prefixInherited: s.boolean({ description: 'Whether the parent prompt prefix was frozen for cache reuse' }),
  startedAt: s.number({ description: 'Start timestamp in epoch milliseconds' }),
  settledAt: s.optional(s.number({ description: 'Settlement timestamp in epoch milliseconds' })),
  durationMs: s.optional(s.number({ description: 'Elapsed duration in milliseconds' })),
  usage: s.optional(BTW_USAGE_SUMMARY_SCHEMA),
  error: s.optional(s.string({ description: 'Redacted terminal error or cancellation summary' })),
})
export type BtwAskResult = Infer<typeof BTW_ASK_OUTPUT_SCHEMA>
export type BtwStatus = BtwAskResult['status']

const CONVERSATION_ID_PROP = s.optional(
  s.integer({
    minimum: 1,
    description: 'Target parent or #btw conversation ID (defaults to current conversation context)',
  }),
)

export const BTW_ASK_INPUT_SCHEMA = s.object({
  question: s.string({
    minLength: 1,
    maxLength: BTW_MAX_QUESTION_CHARS,
    description:
      'Side question text to ask without writing into the parent conversation history (supports leading "@<profileId> <question>" for cross-profile assist)',
  }),
  conversationId: CONVERSATION_ID_PROP,
  profileId: s.optional(
    s.string({
      minLength: 1,
      maxLength: 64,
      description:
        'Optional target Profile ID for cross-profile inline assist (omitted or matching parent keeps the same-profile prefix-cached fork)',
    }),
  ),
  model: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional model override for this side question (defaults to config or parent conversation model)',
    }),
  ),
  timeoutMs: s.optional(
    s.integer({
      minimum: BTW_MIN_TIMEOUT_MS,
      maximum: BTW_MAX_TIMEOUT_MS,
      description: 'Maximum execution timeout in milliseconds before aborting (5000-600000)',
    }),
  ),
  wait: s.optional(
    s.boolean({
      description:
        'When true (default), waits for turn settlement; pass false to return immediately with btwConversationId',
    }),
  ),
  keepOpen: s.optional(
    s.boolean({
      description:
        'When true, keeps the forked #btw conversation open after settlement for follow-up or promotion; when false (default), reaps #btw immediately after settlement',
    }),
  ),
})
export type BtwAskInput = Infer<typeof BTW_ASK_INPUT_SCHEMA>

export const BTW_STOP_INPUT_SCHEMA = s.object({
  conversationId: CONVERSATION_ID_PROP,
})
export type BtwStopInput = Infer<typeof BTW_STOP_INPUT_SCHEMA>

export const BTW_STOP_OUTPUT_SCHEMA = s.object({
  stopped: s.boolean({ description: 'Whether an active /btw turn was aborted' }),
  btwConversationId: s.optional(
    s.integer({
      minimum: 1,
      description: 'Kept #btw conversation ID when keepOpen is true (omitted if reaped or none)',
    }),
  ),
  keptOpen: s.boolean({ description: 'Whether the #btw conversation remains open after stopping' }),
  result: s.optional(BTW_ASK_OUTPUT_SCHEMA),
})
export type BtwStopOutput = Infer<typeof BTW_STOP_OUTPUT_SCHEMA>

export const BTW_DISMISS_INPUT_SCHEMA = s.object({
  conversationId: CONVERSATION_ID_PROP,
})
export type BtwDismissInput = Infer<typeof BTW_DISMISS_INPUT_SCHEMA>

export const BTW_DISMISS_OUTPUT_SCHEMA = s.object({
  dismissed: s.boolean({ description: 'Whether a temporary /btw session was destroyed and cleared' }),
  btwConversationId: s.optional(
    s.integer({
      minimum: 1,
      description: 'Deleted temporary #btw conversation ID when one existed',
    }),
  ),
})
export type BtwDismissOutput = Infer<typeof BTW_DISMISS_OUTPUT_SCHEMA>

export const BTW_KEEP_INPUT_SCHEMA = s.object({
  conversationId: CONVERSATION_ID_PROP,
})
export type BtwKeepInput = Infer<typeof BTW_KEEP_INPUT_SCHEMA>

export const BTW_KEEP_OUTPUT_SCHEMA = s.object({
  kept: s.boolean({ description: 'Whether the temporary #btw session was promoted to a human conversation' }),
  conversationId: s.optional(
    s.integer({
      minimum: 1,
      description: 'Promoted conversation ID (same ID as #btw, now ownedBy: "human")',
    }),
  ),
  title: s.optional(s.string({ description: 'Final title of the promoted conversation' })),
})
export type BtwKeepOutput = Infer<typeof BTW_KEEP_OUTPUT_SCHEMA>

export const BTW_JOIN_INPUT_SCHEMA = s.object({
  conversationId: CONVERSATION_ID_PROP,
  note: s.optional(
    s.string({
      maxLength: BTW_MAX_NOTE_CHARS,
      description: 'Optional human note prepended to the peer assist report delivered to the parent conversation',
    }),
  ),
  selected: s.optional(
    s.array(
      s.string({
        minLength: 1,
        maxLength: BTW_MAX_SELECTED_ITEM_CHARS,
        description: 'Selected checklist point or excerpt to send back to the parent conversation',
      }),
      {
        minItems: 1,
        maxItems: BTW_MAX_SELECTED_ITEMS,
        description:
          'Optional subset of selected items/excerpts to send instead of the full latest settled reply (JSON string array in CLI)',
      },
    ),
  ),
  dismiss: s.optional(
    s.boolean({
      description: 'When true, dismisses and deletes the temporary #btw thread after delivering the report to the parent',
    }),
  ),
})
export type BtwJoinInput = Infer<typeof BTW_JOIN_INPUT_SCHEMA>

export const BTW_JOIN_OUTPUT_SCHEMA = s.object({
  joined: s.boolean({ description: 'Whether the peer assist payload was delivered to the parent conversation' }),
  parentConversationId: s.integer({ minimum: 1, description: 'Parent conversation ID that received the report' }),
  btwConversationId: s.integer({ minimum: 1, description: 'Source #btw conversation ID' }),
  fromProfileId: s.string({ description: 'Profile ID of the #btw conversation that produced the reply' }),
  dismissed: s.boolean({ description: 'Whether the temporary #btw conversation was dismissed after joining' }),
  requestId: s.string({ description: 'Idempotent delivery request ID passed to deliverAgentReport' }),
  selectedCount: s.optional(
    s.integer({ minimum: 1, description: 'Number of selected points delivered when selective join was used' }),
  ),
})
export type BtwJoinOutput = Infer<typeof BTW_JOIN_OUTPUT_SCHEMA>

/** Clamp configured or per-call timeout strictly within `[BTW_MIN_TIMEOUT_MS, BTW_MAX_TIMEOUT_MS]`. */
export function normalizeBtwTimeoutMs(raw: unknown, fallback: number = BTW_DEFAULT_TIMEOUT_MS): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  const rounded = Math.trunc(raw)
  return Math.max(BTW_MIN_TIMEOUT_MS, Math.min(BTW_MAX_TIMEOUT_MS, rounded))
}

/** Clamp configured idle TTL strictly within `[BTW_MIN_IDLE_TTL_MS, BTW_MAX_IDLE_TTL_MS]`. */
export function normalizeBtwIdleTtlMs(raw: unknown, fallback: number = BTW_DEFAULT_IDLE_TTL_MS): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  const rounded = Math.trunc(raw)
  return Math.max(BTW_MIN_IDLE_TTL_MS, Math.min(BTW_MAX_IDLE_TTL_MS, rounded))
}

/** Normalize optional model ID string (empty/whitespace becomes `undefined`). */
export function normalizeBtwModel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed
}

export interface ParsedBtwAskQuery {
  profileId?: string
  question: string
}

const BTW_LEADING_PROFILE_RE = /^@([a-z0-9][a-z0-9-]{0,63})(?:(?:\s+)([\s\S]*))?$/

/**
 * Parse optional leading `@<profileId> <question>` from a `/btw` question string when
 * `explicitProfileId` is omitted, while validating any explicit `profileId` via `assertProfileId`.
 *
 * Non-profile `@` tokens (such as `@helmx/protocol ...` or `@Decorator ...`) stay untouched.
 */
export function parseBtwAskQuery(rawQuestion: string, explicitProfileId?: string): ParsedBtwAskQuery {
  const trimmedQuestion = typeof rawQuestion === 'string' ? rawQuestion.trim() : ''
  if (explicitProfileId !== undefined) {
    const trimmedProfile = explicitProfileId.trim()
    assertProfileId(trimmedProfile)
    if (trimmedQuestion === '' || trimmedQuestion.length > BTW_MAX_QUESTION_CHARS) {
      throw new HelmxError(
        'validation_error',
        `question must be a non-empty string within ${BTW_MAX_QUESTION_CHARS} characters`,
        400,
      )
    }
    return { profileId: trimmedProfile, question: trimmedQuestion }
  }

  if (trimmedQuestion === '' || trimmedQuestion.length > BTW_MAX_QUESTION_CHARS) {
    throw new HelmxError(
      'validation_error',
      `question must be a non-empty string within ${BTW_MAX_QUESTION_CHARS} characters`,
      400,
    )
  }

  const match = BTW_LEADING_PROFILE_RE.exec(trimmedQuestion)
  if (match !== null) {
    const profileId = match[1]!
    const rest = (match[2] ?? '').trim()
    if (rest === '') {
      throw new HelmxError(
        'validation_error',
        `question is required after @${profileId}`,
        400,
        { profileId },
      )
    }
    return { profileId, question: rest }
  }

  return { question: trimmedQuestion }
}

/** Format a compact single-line conversation title for the temporary `#btw` session. */
export function formatBtwTempTitle(question: string, crossProfileId?: string): string {
  const prefix =
    crossProfileId !== undefined && crossProfileId !== '' ? `btw(@${crossProfileId}): ` : BTW_TEMP_TITLE_PREFIX
  const collapsed = question.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= BTW_MAX_TITLE_QUESTION_CHARS) {
    return `${prefix}${collapsed}`
  }
  return `${prefix}${collapsed.slice(0, BTW_MAX_TITLE_QUESTION_CHARS - 1).trimEnd()}…`
}

const BTW_TEMP_TITLE_PREFIX_RE = /^btw(?:\(@[a-z0-9][a-z0-9-]{0,63}\))?:\s+/

/**
 * Compute the promoted title when converting `#btw` to a permanent human conversation:
 * - Strips the temporary `'btw: '` or `'btw(@<profileId>): '` prefix when still the auto-generated `initialTempTitle`.
 * - Preserves user-edited titles verbatim.
 */
export function resolvePromotedBtwTitle(currentTitle: string, initialTempTitle: string): string {
  if (currentTitle === initialTempTitle && BTW_TEMP_TITLE_PREFIX_RE.test(currentTitle)) {
    const stripped = currentTitle.replace(BTW_TEMP_TITLE_PREFIX_RE, '').trim()
    if (stripped !== '') return stripped
  }
  return currentTitle
}
