/**
 * builtin:btw shared contracts, constants, JSON schemas, and pure validation helpers.
 */
import type { ConversationScope, JsonSchema, LocalizedText } from '@helmx/protocol'
import type { PluginClientAssets } from '../asset-paths.js'

export const BTW_PLUGIN_ID = 'builtin:btw' as const
export const BTW_SESSION_DOC = 'btw' as const
export const BTW_KV_NAMESPACE = 'btw' as const
export const BTW_COMMAND_ID = 'btw' as const
export const BTW_COMMAND_SLASH = 'btw' as const
export const BTW_COMMAND_SHORTCUT = 'Ctrl+Shift+/' as const
export const BTW_SLOT_ID = 'btw-dock' as const

export const BTW_ACTION_ASK = 'ask' as const
export const BTW_ACTION_STOP = 'stop' as const
export const BTW_ACTION_DISMISS = 'dismiss' as const
export const BTW_ACTION_KEEP = 'keep' as const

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

export type BtwStatus = 'working' | 'completed' | 'aborted' | 'error' | 'timeout'
export type BtwToolCallStatus = 'running' | 'done' | 'error'

export interface BtwToolCallSummary {
  callId: string
  name: string
  status: BtwToolCallStatus
  summary?: string
}

export interface BtwUsageSummary {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  totalTokens?: number
}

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
}

export interface BtwAskResult {
  id: string
  parentConversationId: number
  btwConversationId?: number
  question: string
  status: BtwStatus
  keepOpen: boolean
  readOnly: boolean
  answer: string
  toolCalls: BtwToolCallSummary[]
  model?: string
  prefixInherited: boolean
  startedAt: number
  settledAt?: number
  durationMs?: number
  usage?: BtwUsageSummary
  error?: string
}

export interface BtwAskInput {
  question: string
  conversationId?: number
  model?: string
  timeoutMs?: number
  wait?: boolean
  keepOpen?: boolean
}

export interface BtwStopInput {
  conversationId?: number
}

export interface BtwStopOutput {
  stopped: boolean
  btwConversationId?: number
  keptOpen: boolean
  result?: BtwAskResult
}

export interface BtwDismissInput {
  conversationId?: number
}

export interface BtwDismissOutput {
  dismissed: boolean
  btwConversationId?: number
}

export interface BtwKeepInput {
  conversationId?: number
}

export interface BtwKeepOutput {
  kept: boolean
  conversationId?: number
  title?: string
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
  readOnly: boolean
  keepOpen: boolean
  startedAt: number
  lastActivityAt: number
  initialTempTitle: string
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
  en: 'Quick side question (/btw)',
  'zh-CN': '旁路快问 (/btw)',
}

export const BTW_COMMAND_DESCRIPTION: LocalizedText = {
  en: 'Open a temporary forked side thread without writing into this conversation',
  'zh-CN': '发起不写入当前对话历史的临时分叉旁问',
}

export const BTW_TOOL_CALL_SUMMARY_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    callId: { type: 'string', description: 'Unique identifier of the tool call' },
    name: { type: 'string', description: 'Executed tool name' },
    status: { type: 'string', enum: ['running', 'done', 'error'], description: 'Tool execution status' },
    summary: { type: 'string', description: 'Truncated redacted single-line tool outcome summary' },
  },
  required: ['callId', 'name', 'status'],
  additionalProperties: false,
}

export const BTW_USAGE_SUMMARY_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    input: { type: 'integer', minimum: 0, description: 'Uncached input tokens' },
    output: { type: 'integer', minimum: 0, description: 'Output tokens' },
    cacheRead: { type: 'integer', minimum: 0, description: 'Prompt cache read tokens' },
    cacheWrite: { type: 'integer', minimum: 0, description: 'Prompt cache write tokens' },
    totalTokens: { type: 'integer', minimum: 0, description: 'Total reported tokens' },
  },
  additionalProperties: false,
}

export const BTW_ASK_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Unique side-question run ID' },
    parentConversationId: { type: 'integer', minimum: 1, description: 'Parent conversation ID' },
    btwConversationId: {
      type: 'integer',
      minimum: 1,
      description: 'Temporary #btw conversation ID (present while open/working; omitted once reaped for keepOpen:false)',
    },
    question: { type: 'string', description: 'Redacted user side question text' },
    status: {
      type: 'string',
      enum: ['working', 'completed', 'aborted', 'error', 'timeout'],
      description: 'Lifecycle status of the side question turn',
    },
    keepOpen: {
      type: 'boolean',
      description: 'Whether the #btw conversation remains open after settlement for follow-up or promotion',
    },
    readOnly: {
      type: 'boolean',
      description: 'Whether the #btw session inherited read-only Plan Mode guards from the parent',
    },
    answer: { type: 'string', description: 'Redacted final assistant response text' },
    toolCalls: {
      type: 'array',
      items: BTW_TOOL_CALL_SUMMARY_SCHEMA,
      description: 'Tools invoked during the side question turn',
    },
    model: { type: 'string', description: 'Effective model identifier used for the run' },
    prefixInherited: { type: 'boolean', description: 'Whether the parent prompt prefix was frozen for cache reuse' },
    startedAt: { type: 'number', description: 'Start timestamp in epoch milliseconds' },
    settledAt: { type: 'number', description: 'Settlement timestamp in epoch milliseconds' },
    durationMs: { type: 'number', description: 'Elapsed duration in milliseconds' },
    usage: BTW_USAGE_SUMMARY_SCHEMA,
    error: { type: 'string', description: 'Redacted terminal error or cancellation summary' },
  },
  required: [
    'id',
    'parentConversationId',
    'question',
    'status',
    'keepOpen',
    'readOnly',
    'answer',
    'toolCalls',
    'prefixInherited',
    'startedAt',
  ],
  additionalProperties: false,
}

const CONVERSATION_ID_PROP: JsonSchema = {
  type: 'integer',
  minimum: 1,
  description: 'Target parent or #btw conversation ID (defaults to current conversation context)',
}

export const BTW_ASK_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    question: {
      type: 'string',
      minLength: 1,
      maxLength: BTW_MAX_QUESTION_CHARS,
      description: 'Side question text to ask without writing into the parent conversation history',
    },
    conversationId: CONVERSATION_ID_PROP,
    model: {
      type: 'string',
      minLength: 1,
      description: 'Optional model override for this side question (defaults to config or parent conversation model)',
    },
    timeoutMs: {
      type: 'integer',
      minimum: BTW_MIN_TIMEOUT_MS,
      maximum: BTW_MAX_TIMEOUT_MS,
      description: 'Maximum execution timeout in milliseconds before aborting (5000-600000)',
    },
    wait: {
      type: 'boolean',
      description: 'When true (default), waits for turn settlement; pass false to return immediately with btwConversationId',
    },
    keepOpen: {
      type: 'boolean',
      description:
        'When true, keeps the forked #btw conversation open after settlement for follow-up or promotion; when false (default), reaps #btw immediately after settlement',
    },
  },
  required: ['question'],
  additionalProperties: false,
}

export const BTW_STOP_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { conversationId: CONVERSATION_ID_PROP },
  additionalProperties: false,
}

export const BTW_STOP_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    stopped: { type: 'boolean', description: 'Whether an active /btw turn was aborted' },
    btwConversationId: {
      type: 'integer',
      minimum: 1,
      description: 'Kept #btw conversation ID when keepOpen is true (omitted if reaped or none)',
    },
    keptOpen: {
      type: 'boolean',
      description: 'Whether the #btw conversation remains open after stopping',
    },
    result: BTW_ASK_OUTPUT_SCHEMA,
  },
  required: ['stopped', 'keptOpen'],
  additionalProperties: false,
}

export const BTW_DISMISS_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { conversationId: CONVERSATION_ID_PROP },
  additionalProperties: false,
}

export const BTW_DISMISS_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    dismissed: { type: 'boolean', description: 'Whether a temporary /btw session was destroyed and cleared' },
    btwConversationId: {
      type: 'integer',
      minimum: 1,
      description: 'Deleted temporary #btw conversation ID when one existed',
    },
  },
  required: ['dismissed'],
  additionalProperties: false,
}

export const BTW_KEEP_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { conversationId: CONVERSATION_ID_PROP },
  additionalProperties: false,
}

export const BTW_KEEP_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    kept: { type: 'boolean', description: 'Whether the temporary #btw session was promoted to a human conversation' },
    conversationId: {
      type: 'integer',
      minimum: 1,
      description: 'Promoted conversation ID (same ID as #btw, now ownedBy: "human")',
    },
    title: {
      type: 'string',
      description: 'Final title of the promoted conversation',
    },
  },
  required: ['kept'],
  additionalProperties: false,
}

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

/** Format a compact single-line conversation title for the temporary `#btw` session. */
export function formatBtwTempTitle(question: string): string {
  const collapsed = question.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= BTW_MAX_TITLE_QUESTION_CHARS) {
    return `${BTW_TEMP_TITLE_PREFIX}${collapsed}`
  }
  return `${BTW_TEMP_TITLE_PREFIX}${collapsed.slice(0, BTW_MAX_TITLE_QUESTION_CHARS - 1).trimEnd()}…`
}

/**
 * Compute the promoted title when converting `#btw` to a permanent human conversation:
 * - Strips the temporary `'btw: '` prefix when the title is still the auto-generated `initialTempTitle`.
 * - Preserves user-edited titles verbatim.
 */
export function resolvePromotedBtwTitle(currentTitle: string, initialTempTitle: string): string {
  if (currentTitle === initialTempTitle && currentTitle.startsWith(BTW_TEMP_TITLE_PREFIX)) {
    const stripped = currentTitle.slice(BTW_TEMP_TITLE_PREFIX.length).trim()
    if (stripped !== '') return stripped
  }
  return currentTitle
}
