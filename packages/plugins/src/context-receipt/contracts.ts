/** builtin:context-receipt public contracts, constants, schemas, and event boundary parser. */
import {
  isJsonObject,
  s,
  type ConversationTurnContextEvent,
  type ConversationTurnContextSection,
  type Infer,
} from '@helmx/protocol/browser'

export const CONTEXT_RECEIPT_PLUGIN_ID = 'builtin:context-receipt'
export const CONTEXT_RECEIPT_DOC = 'receipt'
export const CONTEXT_RECEIPT_MAX_HISTORY = 10
export const CONTEXT_INVALIDATION_ENTRY_KINDS: ReadonlySet<string> = new Set([
  'pi.reset',
  'pi.compaction',
  'helmx.rewind',
])

const CONTEXT_RECEIPT_CHANGE_REASONS = [
  'base_system',
  'sections_changed',
  'sections_added',
  'sections_removed',
  'sections_reordered',
  'tools_changed',
] as const
const CONTEXT_RECEIPT_RESET_REASONS = ['initial', 'model_changed', 'context_boundary'] as const
const CONTEXT_RECEIPT_BASELINE_STATUSES = ['reset', 'stable', 'drifted'] as const
const CONTEXT_RECEIPT_SECTION_DIFFS = ['unchanged', 'added', 'changed', 'reordered'] as const
const CONTEXT_RECEIPT_OUTCOMES = ['pending', 'ok', 'error', 'aborted', 'deferred'] as const

export type ContextReceiptChangeReason = (typeof CONTEXT_RECEIPT_CHANGE_REASONS)[number]
export type ContextReceiptResetReason = (typeof CONTEXT_RECEIPT_RESET_REASONS)[number]
export type ContextReceiptBaselineStatus = (typeof CONTEXT_RECEIPT_BASELINE_STATUSES)[number]
export type ContextReceiptSectionDiff = (typeof CONTEXT_RECEIPT_SECTION_DIFFS)[number]
export type ContextReceiptOutcome = (typeof CONTEXT_RECEIPT_OUTCOMES)[number]

const CONVERSATION_ID_PROP = s.optional(
  s.integer({
    minimum: 1,
    description: 'Target conversation ID (defaults to current conversation context)',
  }),
)

const CONTEXT_RECEIPT_SECTION_SCHEMA = s.object({
  id: s.string({ description: 'Redacted prompt section identifier' }),
  chars: s.integer({ minimum: 0, description: 'UTF-16 character length of section text' }),
  estimatedTokens: s.integer({ minimum: 0, description: 'Estimated tokens (chars/4 ceil)' }),
  sha256: s.string({ description: 'SHA-256 hex digest of redacted section text' }),
  diff: s.enum(CONTEXT_RECEIPT_SECTION_DIFFS, {
    description: 'Diff status relative to previous request under the same baseline',
  }),
  tone: s.optional(
    s.enum(['warn'] as const, {
      description: 'Optional warning indicator for missing/unavailable assets',
    }),
  ),
})

const CONTEXT_RECEIPT_MEASURED_USAGE_SCHEMA = s.object({
  inputTokens: s.integer({ minimum: 0, description: 'Provider-reported non-cached input tokens' }),
  cacheReadTokens: s.integer({ minimum: 0, description: 'Provider-reported cache read tokens' }),
  cacheWriteTokens: s.integer({ minimum: 0, description: 'Provider-reported cache creation/write tokens' }),
  promptTokens: s.integer({
    minimum: 1,
    description: 'Total provider prompt tokens (input + cacheRead + cacheWrite)',
  }),
  outputTokens: s.integer({ minimum: 0, description: 'Provider-reported output tokens' }),
  cacheHitRate: s.number({
    minimum: 0,
    maximum: 1,
    description: 'Measured prompt cache hit rate (cacheReadTokens / promptTokens)',
  }),
})

const CONTEXT_RECEIPT_RECORD_SCHEMA = s.object({
  seq: s.integer({ minimum: 1, description: '1-based per-conversation request sequence ordinal' }),
  conversationId: s.integer({ minimum: 1, description: 'Conversation ID' }),
  taskId: s.integer({ minimum: 1, description: 'SDK GenerationTask ID' }),
  attempt: s.integer({ minimum: 1, description: 'Generation retry attempt ordinal' }),
  model: s.string({ description: 'Effective provider/model reference used for this request' }),
  boundaryEpoch: s.integer({ minimum: 0, description: 'Context invalidation epoch (reset/compaction/rewind)' }),
  at: s.number({ description: 'Timestamp in epoch milliseconds when request context converged' }),
  outcome: s.enum(CONTEXT_RECEIPT_OUTCOMES, {
    description: 'Settlement state of this request attempt (pending until pi.assistant settles)',
  }),
  durationMs: s.optional(s.number({ minimum: 0, description: 'Model request latency in milliseconds once settled' })),
  baseSystemChars: s.integer({ minimum: 0, description: 'Base system message char count' }),
  baseSystemEstimatedTokens: s.integer({ minimum: 0, description: 'Base system message estimated tokens' }),
  baseSystemSha256: s.string({ description: 'SHA-256 digest of redacted base system content' }),
  sections: s.array(CONTEXT_RECEIPT_SECTION_SCHEMA, { description: 'Converged prompt sections' }),
  sectionsChars: s.integer({ minimum: 0, description: 'Combined char length of all sections' }),
  sectionsEstimatedTokens: s.integer({ minimum: 0, description: 'Combined section estimated tokens' }),
  sectionsSha256: s.string({ description: 'Order-sensitive SHA-256 digest of all section hashes' }),
  toolCount: s.integer({ minimum: 0, description: 'Count of delivered SDK tools' }),
  toolNames: s.array(s.string(), { description: 'Names of delivered SDK tools in send order' }),
  toolsChars: s.integer({ minimum: 0, description: 'JSON char length of delivered SDK tool definitions' }),
  toolsEstimatedTokens: s.integer({ minimum: 0, description: 'Estimated tokens of delivered SDK tools' }),
  toolsSha256: s.string({ description: 'SHA-256 digest of delivered SDK tool definitions' }),
  prefixSha256: s.string({
    description: 'Combined prompt prefix SHA-256 digest (baseSystem + sections + tools)',
  }),
  historyMessageCount: s.integer({ minimum: 0, description: 'Non-system history message count' }),
  historyChars: s.integer({ minimum: 0, description: 'Non-system history char count (image = 4800 chars)' }),
  historyEstimatedTokens: s.integer({ minimum: 0, description: 'Non-system history estimated tokens' }),
  totalEstimatedTokens: s.integer({ minimum: 0, description: 'Total estimated context tokens for this request' }),
  estimatedTokensDelta: s.optional(
    s.integer({
      description: 'Signed estimated token change relative to previous request under the same baseline',
    }),
  ),
  measuredUsage: s.optional(CONTEXT_RECEIPT_MEASURED_USAGE_SCHEMA),
  promptTokensDelta: s.optional(
    s.integer({
      description: 'Signed provider prompt token delta relative to the prior settled ok request under the same baseline',
    }),
  ),
  errorMessage: s.optional(
    s.string({
      description: 'Redacted bounded error summary when outcome is error/aborted/deferred',
    }),
  ),
  baselineStatus: s.enum(CONTEXT_RECEIPT_BASELINE_STATUSES, {
    description: 'Prompt cache prefix comparison outcome relative to previous request',
  }),
  prefixChanged: s.boolean({
    description: 'True only when prefixSha256 changed under same model and epoch',
  }),
  resetReason: s.optional(
    s.enum(CONTEXT_RECEIPT_RESET_REASONS, {
      description: 'Present when baselineStatus is reset',
    }),
  ),
  changedReasons: s.array(s.enum(CONTEXT_RECEIPT_CHANGE_REASONS), {
    description: 'Specific categories causing prefix drift when prefixChanged is true',
  }),
  removedSectionIds: s.array(s.string(), { description: 'Sections removed since prior request' }),
  addedToolNames: s.array(s.string(), { description: 'Tools added since prior request' }),
  removedToolNames: s.array(s.string(), { description: 'Tools removed since prior request' }),
  warnCount: s.integer({ minimum: 0, description: 'Number of sections carrying warn tone' }),
})

export const CONTEXT_RECEIPT_GET_INPUT_SCHEMA = s.object({
  conversationId: CONVERSATION_ID_PROP,
})

export const CONTEXT_RECEIPT_GET_OUTPUT_SCHEMA = s.object({
  conversationId: s.integer({ minimum: 1, description: 'Resolved conversation ID' }),
  latest: s.nullable(CONTEXT_RECEIPT_RECORD_SCHEMA, {
    description: 'Latest request context receipt, or null if none observed yet',
  }),
  historyCount: s.integer({ minimum: 0, description: 'Number of receipts currently retained in memory' }),
})

export const CONTEXT_RECEIPT_HISTORY_INPUT_SCHEMA = s.object({
  conversationId: CONVERSATION_ID_PROP,
  limit: s.optional(
    s.integer({
      minimum: 1,
      maximum: CONTEXT_RECEIPT_MAX_HISTORY,
      description: 'Maximum number of recent context receipts to return (newest first, max 10)',
    }),
  ),
})

export const CONTEXT_RECEIPT_HISTORY_OUTPUT_SCHEMA = s.object({
  conversationId: s.integer({ minimum: 1, description: 'Resolved conversation ID' }),
  receipts: s.array(CONTEXT_RECEIPT_RECORD_SCHEMA, {
    description: 'Recent context receipts ordered newest first',
  }),
  totalStored: s.integer({ minimum: 0, description: 'Total receipts stored in memory for this conversation' }),
})

export type ContextReceiptMeasuredUsage = Infer<typeof CONTEXT_RECEIPT_MEASURED_USAGE_SCHEMA>
export type ContextReceiptSection = Infer<typeof CONTEXT_RECEIPT_SECTION_SCHEMA>
export type ContextReceiptRecord = Infer<typeof CONTEXT_RECEIPT_RECORD_SCHEMA>
export type ContextReceiptGetInput = Infer<typeof CONTEXT_RECEIPT_GET_INPUT_SCHEMA>
export type ContextReceiptGetResult = Infer<typeof CONTEXT_RECEIPT_GET_OUTPUT_SCHEMA>
export type ContextReceiptHistoryInput = Infer<typeof CONTEXT_RECEIPT_HISTORY_INPUT_SCHEMA>
export type ContextReceiptHistoryResult = Infer<typeof CONTEXT_RECEIPT_HISTORY_OUTPUT_SCHEMA>

export interface ContextReceiptAssistantEntryFact {
  readonly conversationId: number
  readonly taskId: number
  readonly outcome: Exclude<ContextReceiptOutcome, 'pending'>
  readonly durationMs?: number
  readonly measuredUsage?: ContextReceiptMeasuredUsage
  readonly errorMessage?: string
}

export interface ContextReceiptSessionDoc {
  readonly latest: ContextReceiptRecord
  readonly historyCount: number
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

const isPositiveInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
const isNonNegativeInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isNonNegativeFinite = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0
const isSha256Hex = (v: unknown): v is string => typeof v === 'string' && SHA256_HEX_RE.test(v)
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0

/** Strictly parse an in-process `conversation.turn_context` event envelope; invalid payloads return `undefined`. */
export function asConversationTurnContextEvent(payload: unknown): ConversationTurnContextEvent | undefined {
  if (!isJsonObject(payload) || payload['type'] !== 'conversation.turn_context') return undefined
  if (
    !isPositiveInt(payload['conversationId']) ||
    !isPositiveInt(payload['taskId']) ||
    !isPositiveInt(payload['attempt']) ||
    !isNonEmptyString(payload['model']) ||
    !isNonNegativeFinite(payload['at']) ||
    !isNonNegativeInt(payload['baseSystemChars']) ||
    !isSha256Hex(payload['baseSystemSha256']) ||
    !Array.isArray(payload['sections']) ||
    !isNonNegativeInt(payload['sectionsChars']) ||
    !isSha256Hex(payload['sectionsSha256']) ||
    !isNonNegativeInt(payload['toolCount']) ||
    !Array.isArray(payload['toolNames']) ||
    !isNonNegativeInt(payload['toolsChars']) ||
    !isSha256Hex(payload['toolsSha256']) ||
    !isSha256Hex(payload['prefixSha256']) ||
    !isNonNegativeInt(payload['historyMessageCount']) ||
    !isNonNegativeInt(payload['historyChars']) ||
    !isNonNegativeInt(payload['historyEstimatedTokens']) ||
    !isNonNegativeInt(payload['totalEstimatedTokens'])
  ) {
    return undefined
  }

  const sections: ConversationTurnContextSection[] = []
  let sectionCharsSum = 0
  for (const rawSection of payload['sections']) {
    if (!isJsonObject(rawSection)) return undefined
    if (
      !isNonEmptyString(rawSection['id']) ||
      !isNonNegativeInt(rawSection['chars']) ||
      !isSha256Hex(rawSection['sha256'])
    ) {
      return undefined
    }
    if (rawSection['tone'] !== undefined && rawSection['tone'] !== 'warn') return undefined
    sectionCharsSum += rawSection['chars']
    sections.push({
      id: rawSection['id'],
      chars: rawSection['chars'],
      sha256: rawSection['sha256'],
      ...(rawSection['tone'] === 'warn' ? { tone: 'warn' as const } : {}),
    })
  }
  if (sectionCharsSum !== payload['sectionsChars']) return undefined

  const toolNames: string[] = []
  for (const rawTool of payload['toolNames']) {
    if (!isNonEmptyString(rawTool)) return undefined
    toolNames.push(rawTool)
  }
  if (toolNames.length !== payload['toolCount']) return undefined

  return {
    type: 'conversation.turn_context',
    conversationId: payload['conversationId'],
    taskId: payload['taskId'],
    attempt: payload['attempt'],
    model: payload['model'],
    at: payload['at'],
    baseSystemChars: payload['baseSystemChars'],
    baseSystemSha256: payload['baseSystemSha256'],
    sections,
    sectionsChars: payload['sectionsChars'],
    sectionsSha256: payload['sectionsSha256'],
    toolCount: payload['toolCount'],
    toolNames,
    toolsChars: payload['toolsChars'],
    toolsSha256: payload['toolsSha256'],
    prefixSha256: payload['prefixSha256'],
    historyMessageCount: payload['historyMessageCount'],
    historyChars: payload['historyChars'],
    historyEstimatedTokens: payload['historyEstimatedTokens'],
    totalEstimatedTokens: payload['totalEstimatedTokens'],
  }
}

const CONTEXT_RECEIPT_ERROR_MAX_CHARS = 240

type SettledOutcome = Exclude<ContextReceiptOutcome, 'pending'>

function parseTokenField(
  usage: Record<string, unknown>,
  key: string,
): { present: boolean; value: number } | null {
  if (!(key in usage) || usage[key] === undefined) {
    return { present: false, value: 0 }
  }
  const raw = usage[key]
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return null
  }
  const rounded = Math.round(raw)
  return Number.isSafeInteger(rounded) ? { present: true, value: rounded } : null
}

function parseAssistantUsage(rawUsage: unknown): ContextReceiptMeasuredUsage | undefined {
  if (!isJsonObject(rawUsage)) return undefined
  const inputField = parseTokenField(rawUsage, 'input')
  const cacheReadField = parseTokenField(rawUsage, 'cacheRead')
  const cacheWriteField = parseTokenField(rawUsage, 'cacheWrite')
  const outputField = parseTokenField(rawUsage, 'output')
  if (!inputField || !cacheReadField || !cacheWriteField || !outputField) return undefined
  if (!inputField.present && !cacheReadField.present && !cacheWriteField.present) return undefined

  const inputTokens = inputField.value
  const cacheReadTokens = cacheReadField.value
  const cacheWriteTokens = cacheWriteField.value
  const outputTokens = outputField.value
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  if (promptTokens <= 0 || !Number.isSafeInteger(promptTokens)) return undefined

  const rawRate = Math.min(1, Math.max(0, cacheReadTokens / promptTokens))
  // Preserve strict 0 / 1 bounds so partial hits (e.g. 99.97% or 0.02%) never round into fake 100% or 0%.
  const cacheHitRate =
    cacheReadTokens <= 0
      ? 0
      : cacheReadTokens >= promptTokens
        ? 1
        : Math.min(0.9999, Math.max(0.0001, Math.round(rawRate * 10_000) / 10_000))
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    promptTokens,
    outputTokens,
    cacheHitRate,
  }
}

function parseSettledOutcome(stopReason: unknown): SettledOutcome {
  if (stopReason === 'error' || stopReason === 'aborted' || stopReason === 'deferred') {
    return stopReason
  }
  return 'ok'
}

function formatBoundedErrorMessage(
  rawError: unknown,
  redact?: (text: string) => string,
): string | undefined {
  if (typeof rawError !== 'string') return undefined
  const redacted = redact !== undefined ? redact(rawError) : rawError
  const normalized = redacted.replace(/\s+/g, ' ').trim()
  if (normalized.length === 0) return undefined
  return normalized.slice(0, CONTEXT_RECEIPT_ERROR_MAX_CHARS)
}

/**
 * Strictly parse a `conversation.entry` envelope for a settled `pi.assistant` entry.
 * Returns `undefined` if `taskId` is absent, shape is invalid, or no assistant model message exists.
 */
export function asAssistantEntryFact(
  payload: unknown,
  redact?: (text: string) => string,
): ContextReceiptAssistantEntryFact | undefined {
  if (!isJsonObject(payload) || payload['type'] !== 'conversation.entry') return undefined
  const conversationId = payload['conversationId']
  if (!isPositiveInt(conversationId)) return undefined
  const entry = payload['entry']
  if (!isJsonObject(entry) || entry['kind'] !== 'pi.assistant') return undefined
  const taskId = entry['taskId']
  if (!isPositiveInt(taskId)) return undefined
  const model = entry['model']
  if (!Array.isArray(model) || model.length === 0) return undefined

  let assistantMsg: Record<string, unknown> | undefined
  for (let i = model.length - 1; i >= 0; i -= 1) {
    const candidate = model[i]
    if (isJsonObject(candidate) && candidate['role'] === 'assistant') {
      assistantMsg = candidate
      break
    }
  }
  if (!assistantMsg) return undefined

  const outcome = parseSettledOutcome(assistantMsg['stopReason'])
  const durationMs = isNonNegativeFinite(assistantMsg['durationMs']) ? assistantMsg['durationMs'] : undefined
  if (outcome !== 'ok') {
    const errorMessage = formatBoundedErrorMessage(assistantMsg['errorMessage'], redact)
    return {
      conversationId,
      taskId,
      outcome,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    }
  }

  const measuredUsage = parseAssistantUsage(assistantMsg['usage'])
  return {
    conversationId,
    taskId,
    outcome: 'ok',
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(measuredUsage !== undefined ? { measuredUsage } : {}),
  }
}
