/** builtin:context-receipt public contracts, constants, schemas, and event boundary parser. */
import { isJsonObject, s, type ConversationTurnContextEvent, type ConversationTurnContextSection, type Infer } from '@helmx/protocol/browser'

export const CONTEXT_RECEIPT_PLUGIN_ID = 'builtin:context-receipt'
export const CONTEXT_RECEIPT_DOC = 'receipt'
export const CONTEXT_RECEIPT_MAX_HISTORY = 10
export const CONTEXT_INVALIDATION_ENTRY_KINDS: ReadonlySet<string> = new Set(['pi.reset', 'pi.compaction', 'helmx.rewind'])

const CONTEXT_RECEIPT_CHANGE_REASONS = ['base_system', 'sections_changed', 'sections_added', 'sections_removed', 'sections_reordered', 'tools_changed'] as const
const CONTEXT_RECEIPT_RESET_REASONS = ['initial', 'model_changed', 'context_boundary'] as const
const CONTEXT_RECEIPT_BASELINE_STATUSES = ['reset', 'stable', 'drifted'] as const
const CONTEXT_RECEIPT_SECTION_DIFFS = ['unchanged', 'added', 'changed', 'reordered'] as const
const CONTEXT_RECEIPT_OUTCOMES = ['pending', 'ok', 'error', 'aborted', 'deferred'] as const

export type ContextReceiptChangeReason = (typeof CONTEXT_RECEIPT_CHANGE_REASONS)[number]
export type ContextReceiptResetReason = (typeof CONTEXT_RECEIPT_RESET_REASONS)[number]
export type ContextReceiptBaselineStatus = (typeof CONTEXT_RECEIPT_BASELINE_STATUSES)[number]
export type ContextReceiptSectionDiff = (typeof CONTEXT_RECEIPT_SECTION_DIFFS)[number]
export type ContextReceiptOutcome = (typeof CONTEXT_RECEIPT_OUTCOMES)[number]

const nnInt = (description: string) => s.integer({ minimum: 0, description })
const posInt = (description: string) => s.integer({ minimum: 1, description })
const CONVERSATION_ID_PROP = s.optional(posInt('Target conversation ID (defaults to current conversation context)'))

const CONTEXT_RECEIPT_SECTION_SCHEMA = s.object({
  id: s.string({ description: 'Redacted prompt section identifier' }),
  chars: nnInt('UTF-16 character length of section text'),
  estimatedTokens: nnInt('Estimated tokens (chars/4 ceil)'),
  sha256: s.string({ description: 'SHA-256 hex digest of redacted section text' }),
  diff: s.enum(CONTEXT_RECEIPT_SECTION_DIFFS, { description: 'Diff status relative to previous request under the same baseline' }),
  tone: s.optional(s.enum(['warn'] as const, { description: 'Optional warning indicator for missing/unavailable assets' })),
})

const CONTEXT_RECEIPT_MEASURED_USAGE_SCHEMA = s.object({
  inputTokens: nnInt('Provider-reported non-cached input tokens'),
  cacheReadTokens: nnInt('Provider-reported cache read tokens'),
  cacheWriteTokens: nnInt('Provider-reported cache creation/write tokens'),
  promptTokens: posInt('Total provider prompt tokens (input + cacheRead + cacheWrite)'),
  outputTokens: nnInt('Provider-reported output tokens'),
  cacheHitRate: s.number({ minimum: 0, maximum: 1, description: 'Measured prompt cache hit rate (cacheReadTokens / promptTokens)' }),
})

const CONTEXT_RECEIPT_RECORD_SCHEMA = s.object({
  seq: posInt('1-based per-conversation request sequence ordinal'),
  conversationId: posInt('Conversation ID'),
  taskId: posInt('SDK GenerationTask ID'),
  attempt: posInt('Generation retry attempt ordinal'),
  model: s.string({ description: 'Effective provider/model reference used for this request' }),
  boundaryEpoch: nnInt('Context invalidation epoch (reset/compaction/rewind)'),
  at: s.number({ description: 'Timestamp in epoch milliseconds when request context converged' }),
  outcome: s.enum(CONTEXT_RECEIPT_OUTCOMES, { description: 'Settlement state of this request attempt (pending until pi.assistant settles)' }),
  durationMs: s.optional(s.number({ minimum: 0, description: 'Model request latency in milliseconds once settled' })),
  baseSystemChars: nnInt('Base system message char count'),
  baseSystemEstimatedTokens: nnInt('Base system message estimated tokens'),
  baseSystemSha256: s.string({ description: 'SHA-256 digest of redacted base system content' }),
  sections: s.array(CONTEXT_RECEIPT_SECTION_SCHEMA, { description: 'Converged prompt sections' }),
  sectionsChars: nnInt('Combined char length of all sections'),
  sectionsEstimatedTokens: nnInt('Combined section estimated tokens'),
  sectionsSha256: s.string({ description: 'Order-sensitive SHA-256 digest of all section hashes' }),
  toolCount: nnInt('Count of delivered SDK tools'),
  toolNames: s.array(s.string(), { description: 'Names of delivered SDK tools in send order' }),
  toolsChars: nnInt('JSON char length of delivered SDK tool definitions'),
  toolsEstimatedTokens: nnInt('Estimated tokens of delivered SDK tools'),
  toolsSha256: s.string({ description: 'SHA-256 digest of delivered SDK tool definitions' }),
  prefixSha256: s.string({ description: 'Combined prompt prefix SHA-256 digest (baseSystem + sections + tools)' }),
  historyMessageCount: nnInt('Non-system history message count'),
  historyChars: nnInt('Non-system history char count (image = 4800 chars)'),
  historyEstimatedTokens: nnInt('Non-system history estimated tokens'),
  totalEstimatedTokens: nnInt('Total estimated context tokens for this request'),
  estimatedTokensDelta: s.optional(s.integer({ description: 'Signed estimated token change relative to previous request under the same baseline' })),
  measuredUsage: s.optional(CONTEXT_RECEIPT_MEASURED_USAGE_SCHEMA),
  promptTokensDelta: s.optional(s.integer({ description: 'Signed provider prompt token delta relative to the prior settled ok request under the same baseline' })),
  errorMessage: s.optional(s.string({ description: 'Redacted bounded error summary when outcome is error/aborted/deferred' })),
  baselineStatus: s.enum(CONTEXT_RECEIPT_BASELINE_STATUSES, { description: 'Prompt cache prefix comparison outcome relative to previous request' }),
  prefixChanged: s.boolean({ description: 'True only when prefixSha256 changed under same model and epoch' }),
  resetReason: s.optional(s.enum(CONTEXT_RECEIPT_RESET_REASONS, { description: 'Present when baselineStatus is reset' })),
  changedReasons: s.array(s.enum(CONTEXT_RECEIPT_CHANGE_REASONS), { description: 'Specific categories causing prefix drift when prefixChanged is true' }),
  removedSectionIds: s.array(s.string(), { description: 'Sections removed since prior request' }),
  addedToolNames: s.array(s.string(), { description: 'Tools added since prior request' }),
  removedToolNames: s.array(s.string(), { description: 'Tools removed since prior request' }),
  warnCount: nnInt('Number of sections carrying warn tone'),
})

export const CONTEXT_RECEIPT_GET_INPUT_SCHEMA = s.object({ conversationId: CONVERSATION_ID_PROP })
export const CONTEXT_RECEIPT_GET_OUTPUT_SCHEMA = s.object({
  conversationId: posInt('Resolved conversation ID'),
  latest: s.nullable(CONTEXT_RECEIPT_RECORD_SCHEMA, { description: 'Latest request context receipt, or null if none observed yet' }),
  historyCount: nnInt('Number of receipts currently retained in memory'),
})
export const CONTEXT_RECEIPT_HISTORY_INPUT_SCHEMA = s.object({
  conversationId: CONVERSATION_ID_PROP,
  limit: s.optional(s.integer({ minimum: 1, maximum: CONTEXT_RECEIPT_MAX_HISTORY, description: 'Maximum number of recent context receipts to return (newest first, max 10)' })),
})
export const CONTEXT_RECEIPT_HISTORY_OUTPUT_SCHEMA = s.object({
  conversationId: posInt('Resolved conversation ID'),
  receipts: s.array(CONTEXT_RECEIPT_RECORD_SCHEMA, { description: 'Recent context receipts ordered newest first' }),
  totalStored: nnInt('Total receipts stored in memory for this conversation'),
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
const isPositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
const isNonNegativeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isNonNegativeFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const isSha256Hex = (v: unknown): v is string => typeof v === 'string' && SHA256_HEX_RE.test(v)
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0

const TURN_CTX_POS_KEYS = ['conversationId', 'taskId', 'attempt'] as const
const TURN_CTX_NON_NEG_KEYS = ['baseSystemChars', 'sectionsChars', 'toolCount', 'toolsChars', 'historyMessageCount', 'historyChars', 'historyEstimatedTokens', 'totalEstimatedTokens'] as const
const TURN_CTX_SHA_KEYS = ['baseSystemSha256', 'sectionsSha256', 'toolsSha256', 'prefixSha256'] as const

/** Strictly parse an in-process `conversation.turn_context` event envelope; invalid payloads return `undefined`. */
export function asConversationTurnContextEvent(payload: unknown): ConversationTurnContextEvent | undefined {
  if (
    !isJsonObject(payload) || payload['type'] !== 'conversation.turn_context' ||
    !isNonEmptyString(payload['model']) || !isNonNegativeFinite(payload['at']) ||
    !Array.isArray(payload['sections']) || !Array.isArray(payload['toolNames']) ||
    TURN_CTX_POS_KEYS.some((k) => !isPositiveInt(payload[k])) ||
    TURN_CTX_NON_NEG_KEYS.some((k) => !isNonNegativeInt(payload[k])) ||
    TURN_CTX_SHA_KEYS.some((k) => !isSha256Hex(payload[k]))
  ) return undefined

  const sections: ConversationTurnContextSection[] = []
  let sectionCharsSum = 0
  for (const raw of payload['sections']) {
    if (!isJsonObject(raw) || !isNonEmptyString(raw['id']) || !isNonNegativeInt(raw['chars']) || !isSha256Hex(raw['sha256']) || (raw['tone'] !== undefined && raw['tone'] !== 'warn')) {
      return undefined
    }
    sectionCharsSum += raw['chars']
    sections.push({ id: raw['id'], chars: raw['chars'], sha256: raw['sha256'], ...(raw['tone'] === 'warn' ? { tone: 'warn' as const } : {}) })
  }
  const toolNames = payload['toolNames']
  if (sectionCharsSum !== payload['sectionsChars'] || !toolNames.every(isNonEmptyString) || toolNames.length !== payload['toolCount']) return undefined

  return {
    type: 'conversation.turn_context',
    conversationId: payload['conversationId'] as number, taskId: payload['taskId'] as number, attempt: payload['attempt'] as number,
    model: payload['model'], at: payload['at'],
    baseSystemChars: payload['baseSystemChars'] as number, baseSystemSha256: payload['baseSystemSha256'] as string,
    sections, sectionsChars: payload['sectionsChars'] as number, sectionsSha256: payload['sectionsSha256'] as string,
    toolCount: payload['toolCount'] as number, toolNames: [...toolNames],
    toolsChars: payload['toolsChars'] as number, toolsSha256: payload['toolsSha256'] as string, prefixSha256: payload['prefixSha256'] as string,
    historyMessageCount: payload['historyMessageCount'] as number, historyChars: payload['historyChars'] as number,
    historyEstimatedTokens: payload['historyEstimatedTokens'] as number, totalEstimatedTokens: payload['totalEstimatedTokens'] as number,
  }
}

function parseTokenField(usage: Record<string, unknown>, key: string): { present: boolean; value: number } | null {
  if (!(key in usage) || usage[key] === undefined) return { present: false, value: 0 }
  const raw = usage[key]
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null
  const rounded = Math.round(raw)
  return Number.isSafeInteger(rounded) ? { present: true, value: rounded } : null
}

function parseAssistantUsage(rawUsage: unknown): ContextReceiptMeasuredUsage | undefined {
  if (!isJsonObject(rawUsage)) return undefined
  const inp = parseTokenField(rawUsage, 'input')
  const read = parseTokenField(rawUsage, 'cacheRead')
  const write = parseTokenField(rawUsage, 'cacheWrite')
  const out = parseTokenField(rawUsage, 'output')
  if (!inp || !read || !write || !out || (!inp.present && !read.present && !write.present)) return undefined
  const promptTokens = inp.value + read.value + write.value
  if (promptTokens <= 0 || !Number.isSafeInteger(promptTokens)) return undefined
  const rawRate = Math.min(1, Math.max(0, read.value / promptTokens))
  // Preserve strict 0 / 1 bounds so partial hits never round into fake 100% or 0%.
  const cacheHitRate = read.value <= 0 ? 0 : read.value >= promptTokens ? 1 : Math.min(0.9999, Math.max(0.0001, Math.round(rawRate * 10_000) / 10_000))
  return { inputTokens: inp.value, cacheReadTokens: read.value, cacheWriteTokens: write.value, promptTokens, outputTokens: out.value, cacheHitRate }
}

/** Strictly parse a settled `pi.assistant` `conversation.entry` envelope; invalid payloads return `undefined`. */
export function asAssistantEntryFact(payload: unknown, redact?: (text: string) => string): ContextReceiptAssistantEntryFact | undefined {
  if (!isJsonObject(payload) || payload['type'] !== 'conversation.entry' || !isPositiveInt(payload['conversationId'])) return undefined
  const entry = payload['entry']
  if (!isJsonObject(entry) || entry['kind'] !== 'pi.assistant' || !isPositiveInt(entry['taskId'])) return undefined
  const model = entry['model']
  if (!Array.isArray(model) || model.length === 0) return undefined

  let assistantMsg: Record<string, unknown> | undefined
  for (let i = model.length - 1; i >= 0; i -= 1) {
    const candidate = model[i]
    if (isJsonObject(candidate) && candidate['role'] === 'assistant') { assistantMsg = candidate; break }
  }
  if (!assistantMsg) return undefined

  const sr = assistantMsg['stopReason']
  const outcome: Exclude<ContextReceiptOutcome, 'pending'> = sr === 'error' || sr === 'aborted' || sr === 'deferred' ? sr : 'ok'
  const durationMs = isNonNegativeFinite(assistantMsg['durationMs']) ? assistantMsg['durationMs'] : undefined
  if (outcome !== 'ok') {
    const rawErr = assistantMsg['errorMessage']
    const normalized = typeof rawErr === 'string' ? (redact ? redact(rawErr) : rawErr).replace(/\s+/g, ' ').trim() : ''
    const errorMessage = normalized ? normalized.slice(0, 240) : undefined
    return { conversationId: payload['conversationId'], taskId: entry['taskId'], outcome, ...(durationMs !== undefined ? { durationMs } : {}), ...(errorMessage !== undefined ? { errorMessage } : {}) }
  }
  const measuredUsage = parseAssistantUsage(assistantMsg['usage'])
  return { conversationId: payload['conversationId'], taskId: entry['taskId'], outcome: 'ok', ...(durationMs !== undefined ? { durationMs } : {}), ...(measuredUsage !== undefined ? { measuredUsage } : {}) }
}
