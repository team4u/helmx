/** builtin:context-receipt public contracts, constants, schemas, and event boundary parser. */
import {
  isJsonObject,
  type ConversationTurnContextEvent,
  type ConversationTurnContextSection,
  type JsonSchema,
} from '@helmx/protocol/browser'

export const CONTEXT_RECEIPT_PLUGIN_ID = 'builtin:context-receipt'
export const CONTEXT_RECEIPT_DOC = 'receipt'
export const CONTEXT_RECEIPT_MAX_HISTORY = 10
export const CONTEXT_INVALIDATION_ENTRY_KINDS: ReadonlySet<string> = new Set([
  'pi.reset',
  'pi.compaction',
  'helmx.rewind',
])

export type ContextReceiptChangeReason =
  | 'base_system'
  | 'sections_changed'
  | 'sections_added'
  | 'sections_removed'
  | 'sections_reordered'
  | 'tools_changed'

export type ContextReceiptResetReason = 'initial' | 'model_changed' | 'context_boundary'
export type ContextReceiptBaselineStatus = 'reset' | 'stable' | 'drifted'
export type ContextReceiptSectionDiff = 'unchanged' | 'added' | 'changed' | 'reordered'
export type ContextReceiptOutcome = 'pending' | 'ok' | 'error' | 'aborted' | 'deferred'

export interface ContextReceiptMeasuredUsage {
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly promptTokens: number
  readonly outputTokens: number
  readonly cacheHitRate: number
}

export interface ContextReceiptAssistantEntryFact {
  readonly conversationId: number
  readonly taskId: number
  readonly outcome: Exclude<ContextReceiptOutcome, 'pending'>
  readonly durationMs?: number
  readonly measuredUsage?: ContextReceiptMeasuredUsage
  readonly errorMessage?: string
}

export interface ContextReceiptSection {
  readonly id: string
  readonly chars: number
  readonly estimatedTokens: number
  readonly sha256: string
  readonly diff: ContextReceiptSectionDiff
  readonly tone?: 'warn'
}

export interface ContextReceiptRecord {
  readonly seq: number
  readonly conversationId: number
  readonly taskId: number
  readonly attempt: number
  readonly model: string
  readonly boundaryEpoch: number
  readonly at: number
  readonly outcome: ContextReceiptOutcome
  readonly durationMs?: number
  readonly baseSystemChars: number
  readonly baseSystemEstimatedTokens: number
  readonly baseSystemSha256: string
  readonly sections: ReadonlyArray<ContextReceiptSection>
  readonly sectionsChars: number
  readonly sectionsEstimatedTokens: number
  readonly sectionsSha256: string
  readonly toolCount: number
  readonly toolNames: ReadonlyArray<string>
  readonly toolsChars: number
  readonly toolsEstimatedTokens: number
  readonly toolsSha256: string
  readonly prefixSha256: string
  readonly historyMessageCount: number
  readonly historyChars: number
  readonly historyEstimatedTokens: number
  readonly totalEstimatedTokens: number
  readonly estimatedTokensDelta?: number
  readonly measuredUsage?: ContextReceiptMeasuredUsage
  readonly promptTokensDelta?: number
  readonly errorMessage?: string
  readonly baselineStatus: ContextReceiptBaselineStatus
  readonly prefixChanged: boolean
  readonly resetReason?: ContextReceiptResetReason
  readonly changedReasons: ReadonlyArray<ContextReceiptChangeReason>
  readonly removedSectionIds: ReadonlyArray<string>
  readonly addedToolNames: ReadonlyArray<string>
  readonly removedToolNames: ReadonlyArray<string>
  readonly warnCount: number
}

export interface ContextReceiptSessionDoc {
  readonly latest: ContextReceiptRecord
  readonly historyCount: number
}

export interface ContextReceiptGetResult {
  readonly conversationId: number
  readonly latest: ContextReceiptRecord | null
  readonly historyCount: number
}

export interface ContextReceiptHistoryResult {
  readonly conversationId: number
  readonly receipts: ReadonlyArray<ContextReceiptRecord>
  readonly totalStored: number
}

const CONVERSATION_ID_PROP: JsonSchema = {
  type: 'integer',
  minimum: 1,
  description: 'Target conversation ID (defaults to current conversation context)',
}

const CONTEXT_RECEIPT_SECTION_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Redacted prompt section identifier' },
    chars: { type: 'integer', minimum: 0, description: 'UTF-16 character length of section text' },
    estimatedTokens: { type: 'integer', minimum: 0, description: 'Estimated tokens (chars/4 ceil)' },
    sha256: { type: 'string', description: 'SHA-256 hex digest of redacted section text' },
    diff: {
      type: 'string',
      enum: ['unchanged', 'added', 'changed', 'reordered'],
      description: 'Diff status relative to previous request under the same baseline',
    },
    tone: { type: 'string', enum: ['warn'], description: 'Optional warning indicator for missing/unavailable assets' },
  },
  required: ['id', 'chars', 'estimatedTokens', 'sha256', 'diff'],
  additionalProperties: false,
}

const CONTEXT_RECEIPT_MEASURED_USAGE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    inputTokens: { type: 'integer', minimum: 0, description: 'Provider-reported non-cached input tokens' },
    cacheReadTokens: { type: 'integer', minimum: 0, description: 'Provider-reported cache read tokens' },
    cacheWriteTokens: { type: 'integer', minimum: 0, description: 'Provider-reported cache creation/write tokens' },
    promptTokens: { type: 'integer', minimum: 1, description: 'Total provider prompt tokens (input + cacheRead + cacheWrite)' },
    outputTokens: { type: 'integer', minimum: 0, description: 'Provider-reported output tokens' },
    cacheHitRate: { type: 'number', minimum: 0, maximum: 1, description: 'Measured prompt cache hit rate (cacheReadTokens / promptTokens)' },
  },
  required: ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'promptTokens', 'outputTokens', 'cacheHitRate'],
  additionalProperties: false,
}

const CONTEXT_RECEIPT_RECORD_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    seq: { type: 'integer', minimum: 1, description: '1-based per-conversation request sequence ordinal' },
    conversationId: { type: 'integer', minimum: 1, description: 'Conversation ID' },
    taskId: { type: 'integer', minimum: 1, description: 'SDK GenerationTask ID' },
    attempt: { type: 'integer', minimum: 1, description: 'Generation retry attempt ordinal' },
    model: { type: 'string', description: 'Effective provider/model reference used for this request' },
    boundaryEpoch: { type: 'integer', minimum: 0, description: 'Context invalidation epoch (reset/compaction/rewind)' },
    at: { type: 'number', description: 'Timestamp in epoch milliseconds when request context converged' },
    outcome: {
      type: 'string',
      enum: ['pending', 'ok', 'error', 'aborted', 'deferred'],
      description: 'Settlement state of this request attempt (pending until pi.assistant settles)',
    },
    durationMs: { type: 'number', minimum: 0, description: 'Model request latency in milliseconds once settled' },
    baseSystemChars: { type: 'integer', minimum: 0, description: 'Base system message char count' },
    baseSystemEstimatedTokens: { type: 'integer', minimum: 0, description: 'Base system message estimated tokens' },
    baseSystemSha256: { type: 'string', description: 'SHA-256 digest of redacted base system content' },
    sections: { type: 'array', items: CONTEXT_RECEIPT_SECTION_SCHEMA, description: 'Converged prompt sections' },
    sectionsChars: { type: 'integer', minimum: 0, description: 'Combined char length of all sections' },
    sectionsEstimatedTokens: { type: 'integer', minimum: 0, description: 'Combined section estimated tokens' },
    sectionsSha256: { type: 'string', description: 'Order-sensitive SHA-256 digest of all section hashes' },
    toolCount: { type: 'integer', minimum: 0, description: 'Count of delivered SDK tools' },
    toolNames: { type: 'array', items: { type: 'string' }, description: 'Names of delivered SDK tools in send order' },
    toolsChars: { type: 'integer', minimum: 0, description: 'JSON char length of delivered SDK tool definitions' },
    toolsEstimatedTokens: { type: 'integer', minimum: 0, description: 'Estimated tokens of delivered SDK tools' },
    toolsSha256: { type: 'string', description: 'SHA-256 digest of delivered SDK tool definitions' },
    prefixSha256: { type: 'string', description: 'Combined prompt prefix SHA-256 digest (baseSystem + sections + tools)' },
    historyMessageCount: { type: 'integer', minimum: 0, description: 'Non-system history message count' },
    historyChars: { type: 'integer', minimum: 0, description: 'Non-system history char count (image = 4800 chars)' },
    historyEstimatedTokens: { type: 'integer', minimum: 0, description: 'Non-system history estimated tokens' },
    totalEstimatedTokens: { type: 'integer', minimum: 0, description: 'Total estimated context tokens for this request' },
    estimatedTokensDelta: {
      type: 'integer',
      description: 'Signed estimated token change relative to previous request under the same baseline',
    },
    measuredUsage: CONTEXT_RECEIPT_MEASURED_USAGE_SCHEMA,
    promptTokensDelta: {
      type: 'integer',
      description: 'Signed provider prompt token delta relative to the prior settled ok request under the same baseline',
    },
    errorMessage: {
      type: 'string',
      description: 'Redacted bounded error summary when outcome is error/aborted/deferred',
    },
    baselineStatus: {
      type: 'string',
      enum: ['reset', 'stable', 'drifted'],
      description: 'Prompt cache prefix comparison outcome relative to previous request',
    },
    prefixChanged: { type: 'boolean', description: 'True only when prefixSha256 changed under same model and epoch' },
    resetReason: {
      type: 'string',
      enum: ['initial', 'model_changed', 'context_boundary'],
      description: 'Present when baselineStatus is reset',
    },
    changedReasons: {
      type: 'array',
      items: {
        type: 'string',
        enum: [
          'base_system',
          'sections_changed',
          'sections_added',
          'sections_removed',
          'sections_reordered',
          'tools_changed',
        ],
      },
      description: 'Specific categories causing prefix drift when prefixChanged is true',
    },
    removedSectionIds: { type: 'array', items: { type: 'string' }, description: 'Sections removed since prior request' },
    addedToolNames: { type: 'array', items: { type: 'string' }, description: 'Tools added since prior request' },
    removedToolNames: { type: 'array', items: { type: 'string' }, description: 'Tools removed since prior request' },
    warnCount: { type: 'integer', minimum: 0, description: 'Number of sections carrying warn tone' },
  },
  required: [
    'seq',
    'conversationId',
    'taskId',
    'attempt',
    'model',
    'boundaryEpoch',
    'at',
    'outcome',
    'baseSystemChars',
    'baseSystemEstimatedTokens',
    'baseSystemSha256',
    'sections',
    'sectionsChars',
    'sectionsEstimatedTokens',
    'sectionsSha256',
    'toolCount',
    'toolNames',
    'toolsChars',
    'toolsEstimatedTokens',
    'toolsSha256',
    'prefixSha256',
    'historyMessageCount',
    'historyChars',
    'historyEstimatedTokens',
    'totalEstimatedTokens',
    'baselineStatus',
    'prefixChanged',
    'changedReasons',
    'removedSectionIds',
    'addedToolNames',
    'removedToolNames',
    'warnCount',
  ],
  additionalProperties: false,
}

export const CONTEXT_RECEIPT_GET_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    conversationId: CONVERSATION_ID_PROP,
  },
  additionalProperties: false,
}

export const CONTEXT_RECEIPT_GET_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    conversationId: { type: 'integer', minimum: 1, description: 'Resolved conversation ID' },
    latest: {
      anyOf: [CONTEXT_RECEIPT_RECORD_SCHEMA, { type: 'null' }],
      description: 'Latest request context receipt, or null if none observed yet',
    },
    historyCount: { type: 'integer', minimum: 0, description: 'Number of receipts currently retained in memory' },
  },
  required: ['conversationId', 'latest', 'historyCount'],
  additionalProperties: false,
}

export const CONTEXT_RECEIPT_HISTORY_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    conversationId: CONVERSATION_ID_PROP,
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: CONTEXT_RECEIPT_MAX_HISTORY,
      description: 'Maximum number of recent context receipts to return (newest first, max 10)',
    },
  },
  additionalProperties: false,
}

export const CONTEXT_RECEIPT_HISTORY_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    conversationId: { type: 'integer', minimum: 1, description: 'Resolved conversation ID' },
    receipts: {
      type: 'array',
      items: CONTEXT_RECEIPT_RECORD_SCHEMA,
      description: 'Recent context receipts ordered newest first',
    },
    totalStored: { type: 'integer', minimum: 0, description: 'Total receipts stored in memory for this conversation' },
  },
  required: ['conversationId', 'receipts', 'totalStored'],
  additionalProperties: false,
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
