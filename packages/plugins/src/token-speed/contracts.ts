/** builtin:token-speed public contracts, constants, and boundary event guards. */
import { isJsonObject, type ConversationStreamBlockType, type ConversationStreamEvent } from '@helmx/protocol/browser'

export const TOKEN_SPEED_PLUGIN_ID = 'builtin:token-speed'
export const TOKEN_SPEED_DOC = 'speed'
export const DEFAULT_SLIDING_WINDOW_MS = 1000
export const MIN_SLIDING_WINDOW_MS = 100
export const MAX_SLIDING_WINDOW_MS = 30_000
export const DOC_WRITE_INTERVAL_MS = 120
export const MIN_SETTLED_DECODE_MS = 20
export const MIN_BUFFERED_REQUEST_MS = 100
export const MIN_BUFFERED_TOKENS = 2
export const CONTEXT_INVALIDATION_ENTRY_KINDS: ReadonlySet<string> = new Set(['pi.reset', 'pi.compaction', 'helmx.rewind'])

export type TokenSpeedSource = 'provider' | 'estimate' | 'mixed'
export type TokenSpeedBasis = 'decode' | 'end_to_end'
export interface TokenSpeedStatus {
  phase: 'decoding' | 'tools' | 'settled'
  tps?: number
  basis?: TokenSpeedBasis
  outputTokens: number
  decodeMs: number
  source: TokenSpeedSource
  ttftMs?: number
  windowMs: number
  updatedAt: number
}

const isPositiveInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isNonNegativeInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isNonNegativeFinite = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0
const isPositiveFinite = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0
const isBlockType = (v: unknown): v is ConversationStreamBlockType =>
  v === 'text' || v === 'thinking' || v === 'toolCall'

function validOptionalUsageOutput(payload: Record<string, unknown>): { ok: boolean; usageOutput?: number } {
  const raw = payload.usageOutput
  if (raw === undefined) return { ok: true }
  if (!isPositiveFinite(raw)) return { ok: false }
  return { ok: true, usageOutput: raw }
}

/** Strictly parse an in-process `conversation.stream` event envelope; invalid payloads return `undefined`. */
export function asConversationStreamEvent(payload: unknown): ConversationStreamEvent | undefined {
  if (!isJsonObject(payload) || payload.type !== 'conversation.stream') return undefined
  if (!isPositiveInt(payload.conversationId) || !isPositiveInt(payload.taskId) || !isPositiveInt(payload.attempt)) {
    return undefined
  }
  if (!isNonNegativeFinite(payload.at)) return undefined
  const usage = validOptionalUsageOutput(payload)
  if (!usage.ok) return undefined

  const base = {
    type: 'conversation.stream' as const,
    conversationId: payload.conversationId,
    taskId: payload.taskId,
    attempt: payload.attempt,
    at: payload.at,
  }

  switch (payload.kind) {
    case 'request_start':
      return { ...base, kind: 'request_start' }
    case 'block_start': {
      if (!isBlockType(payload.blockType)) return undefined
      const chars = payload.chars
      const cjkChars = payload.cjkChars
      if (chars !== undefined && !isNonNegativeInt(chars)) return undefined
      if (cjkChars !== undefined && (!isNonNegativeInt(cjkChars) || chars === undefined || cjkChars > chars)) {
        return undefined
      }
      return {
        ...base,
        kind: 'block_start',
        blockType: payload.blockType,
        ...(chars !== undefined ? { chars } : {}),
        ...(cjkChars !== undefined ? { cjkChars } : {}),
        ...(usage.usageOutput !== undefined ? { usageOutput: usage.usageOutput } : {}),
      }
    }
    case 'delta': {
      if (!isBlockType(payload.blockType)) return undefined
      if (!isNonNegativeInt(payload.chars) || !isNonNegativeInt(payload.cjkChars) || payload.cjkChars > payload.chars) {
        return undefined
      }
      return {
        ...base,
        kind: 'delta',
        blockType: payload.blockType,
        chars: payload.chars,
        cjkChars: payload.cjkChars,
        ...(usage.usageOutput !== undefined ? { usageOutput: usage.usageOutput } : {}),
      }
    }
    case 'block_end': {
      if (!isBlockType(payload.blockType)) return undefined
      return {
        ...base,
        kind: 'block_end',
        blockType: payload.blockType,
        ...(usage.usageOutput !== undefined ? { usageOutput: usage.usageOutput } : {}),
      }
    }
    case 'response_end': {
      if (typeof payload.stopReason !== 'string' || payload.stopReason === '') return undefined
      return {
        ...base,
        kind: 'response_end',
        stopReason: payload.stopReason,
        ...(usage.usageOutput !== undefined ? { usageOutput: usage.usageOutput } : {}),
      }
    }
    default:
      return undefined
  }
}
