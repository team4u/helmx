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
export { CONTEXT_INVALIDATION_ENTRY_KINDS } from '../context-receipt/session-contracts.js'

export type TokenSpeedSource = 'provider' | 'estimate' | 'mixed'
export type TokenSpeedBasis = 'decode' | 'end_to_end'
export interface TokenSpeedRate {
  tps: number
  basis: TokenSpeedBasis
  tokens: number
  ms: number
  source: TokenSpeedSource
  excludesUnobservedReasoning?: true
}
export interface TokenSpeedStatus {
  phase: 'decoding' | 'tools' | 'settled'
  rate?: TokenSpeedRate
  previousRate?: TokenSpeedRate
  outputTokens: number
  source: TokenSpeedSource
  ttftMs?: number
  windowMs: number
  updatedAt: number
}

const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isNonNegNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
const isBlockType = (v: unknown): v is ConversationStreamBlockType =>
  v === 'text' || v === 'thinking' || v === 'toolCall'

/** Strictly parse an in-process `conversation.stream` event envelope; invalid payloads return `undefined`. */
export function asConversationStreamEvent(payload: unknown): ConversationStreamEvent | undefined {
  if (!isJsonObject(payload) || payload.type !== 'conversation.stream') return undefined
  if (!isPosInt(payload.conversationId) || !isPosInt(payload.taskId) || !isPosInt(payload.attempt) || !isNonNegNum(payload.at)) {
    return undefined
  }
  const rawUsage = payload.usageOutput
  if (rawUsage !== undefined && !isPosNum(rawUsage)) return undefined
  const optUsage = rawUsage !== undefined ? { usageOutput: rawUsage } : {}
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
      const { chars, cjkChars } = payload
      if (chars !== undefined && !isNonNegInt(chars)) return undefined
      if (cjkChars !== undefined && (!isNonNegInt(cjkChars) || chars === undefined || cjkChars > chars)) return undefined
      return {
        ...base, kind: 'block_start', blockType: payload.blockType,
        ...(chars !== undefined ? { chars } : {}),
        ...(cjkChars !== undefined ? { cjkChars } : {}),
        ...optUsage,
      }
    }
    case 'delta':
      if (!isBlockType(payload.blockType) || !isNonNegInt(payload.chars) || !isNonNegInt(payload.cjkChars) || payload.cjkChars > payload.chars) {
        return undefined
      }
      return { ...base, kind: 'delta', blockType: payload.blockType, chars: payload.chars, cjkChars: payload.cjkChars, ...optUsage }
    case 'block_end':
      if (!isBlockType(payload.blockType)) return undefined
      return { ...base, kind: 'block_end', blockType: payload.blockType, ...optUsage }
    case 'response_end': {
      if (typeof payload.stopReason !== 'string' || payload.stopReason === '') return undefined
      const reasoning = payload.usageReasoning
      if (reasoning !== undefined && (!isNonNegInt(reasoning) || rawUsage === undefined || reasoning > rawUsage)) return undefined
      return { ...base, kind: 'response_end', stopReason: payload.stopReason, ...optUsage, ...(reasoning !== undefined ? { usageReasoning: reasoning } : {}) }
    }
    default:
      return undefined
  }
}
