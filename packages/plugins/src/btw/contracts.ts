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

export const BTW_ACTION_ASK = 'ask' as const
export const BTW_ACTION_STOP = 'stop' as const
export const BTW_ACTION_DISMISS = 'dismiss' as const

export const BTW_DEFAULT_TIMEOUT_MS = 120_000 as const
export const BTW_MIN_TIMEOUT_MS = 5_000 as const
export const BTW_MAX_TIMEOUT_MS = 600_000 as const
export const BTW_MAX_QUESTION_CHARS = 16_000 as const
export const BTW_MAX_ERROR_CHARS = 500 as const
export const BTW_MAX_TOOL_SUMMARY_CHARS = 160 as const
export const BTW_MAX_TITLE_QUESTION_CHARS = 48 as const
export const BTW_TAG = 'btw' as const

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

export interface BtwSessionSnapshot {
  id: string
  parentConversationId: number
  question: string
  status: BtwStatus
  btwConversationId?: number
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
}

export interface BtwStopInput {
  conversationId?: number
}

export interface BtwStopOutput {
  stopped: boolean
  snapshot: BtwSessionSnapshot | null
}

export interface BtwDismissInput {
  conversationId?: number
}

export interface BtwDismissOutput {
  dismissed: boolean
}

export interface BtwPluginConfig {
  model?: string
  timeoutMs?: number
}

export interface BtwPluginOptions {
  clientAssets?: PluginClientAssets
  now?: () => number
}

export interface BtwKvRecord {
  runId: string
  parentConversationId: number
  btwConversationId: number
  startedAt: number
}

export const BTW_PLUGIN_NAME: LocalizedText = {
  en: 'Quick Side Question (/btw)',
  'zh-CN': '旁路快问 (/btw)',
}

export const BTW_PLUGIN_DESCRIPTION: LocalizedText = {
  en: 'Ask ephemeral single-turn side questions with /btw in an overlay above the composer without polluting conversation history, reusing the parent prompt prefix cache.',
  'zh-CN': '通过 /btw 在输入框上方浮层发起不污染主会话历史的临时旁路提问：具备完整只读与工具能力，并尽量复用父会话提示词前缀缓存，答完即焚。',
}

export const BTW_COMMAND_TITLE: LocalizedText = {
  en: 'Quick side question (/btw)',
  'zh-CN': '旁路快问 (/btw)',
}

export const BTW_COMMAND_DESCRIPTION: LocalizedText = {
  en: 'Ask a one-off side question in a temporary overlay without writing to this conversation',
  'zh-CN': '在浮层中发起临时旁路提问，不写入当前对话历史',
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

export const BTW_SESSION_SNAPSHOT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Unique ephemeral side-question run ID' },
    parentConversationId: { type: 'integer', minimum: 1, description: 'Target conversation ID' },
    question: { type: 'string', description: 'User side question text' },
    status: {
      type: 'string',
      enum: ['working', 'completed', 'aborted', 'error', 'timeout'],
      description: 'Lifecycle status of the side question',
    },
    btwConversationId: {
      type: 'integer',
      minimum: 1,
      description: 'Temporary helmx conversation ID while working (omitted once reaped)',
    },
    answer: { type: 'string', description: 'Redacted final assistant response text' },
    toolCalls: {
      type: 'array',
      items: BTW_TOOL_CALL_SUMMARY_SCHEMA,
      description: 'Tools invoked during the side question',
    },
    model: { type: 'string', description: 'Effective model identifier used for the run' },
    prefixInherited: { type: 'boolean', description: 'Whether the parent prompt prefix was frozen for cache reuse' },
    startedAt: { type: 'number', description: 'Start timestamp in epoch milliseconds' },
    settledAt: { type: 'number', description: 'Settlement timestamp in epoch milliseconds' },
    durationMs: { type: 'number', description: 'Elapsed duration in milliseconds' },
    usage: BTW_USAGE_SUMMARY_SCHEMA,
    error: { type: 'string', description: 'Redacted terminal error or cancellation summary' },
  },
  required: ['id', 'parentConversationId', 'question', 'status', 'answer', 'toolCalls', 'prefixInherited', 'startedAt'],
  additionalProperties: false,
}

const CONVERSATION_ID_PROP: JsonSchema = {
  type: 'integer',
  minimum: 1,
  description: 'Target conversation ID (defaults to current conversation context)',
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
      description: 'When true (default), waits for settlement; pass false to return immediately with the live working snapshot',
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
    stopped: { type: 'boolean', description: 'Whether an active /btw run was aborted' },
    snapshot: {
      anyOf: [BTW_SESSION_SNAPSHOT_SCHEMA, { type: 'null' }],
      description: 'Updated session snapshot or null when no snapshot exists',
    },
  },
  required: ['stopped', 'snapshot'],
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
    dismissed: { type: 'boolean', description: 'Whether the overlay snapshot was cleared (false when a run is still active)' },
  },
  required: ['dismissed'],
  additionalProperties: false,
}

/** Clamp configured or per-call timeout strictly within `[BTW_MIN_TIMEOUT_MS, BTW_MAX_TIMEOUT_MS]`. */
export function normalizeBtwTimeoutMs(raw: unknown, fallback: number = BTW_DEFAULT_TIMEOUT_MS): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  const rounded = Math.trunc(raw)
  return Math.max(BTW_MIN_TIMEOUT_MS, Math.min(BTW_MAX_TIMEOUT_MS, rounded))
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
    return `btw: ${collapsed}`
  }
  return `btw: ${collapsed.slice(0, BTW_MAX_TITLE_QUESTION_CHARS - 1).trimEnd()}…`
}
