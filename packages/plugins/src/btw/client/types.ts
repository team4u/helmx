/**
 * Client-local constants & type-only re-exports for `builtin:btw`.
 */
import type {
  BtwSessionSnapshot,
  BtwStatus,
  BtwToolCallStatus,
  BtwToolCallSummary,
  BtwUsageSummary,
} from '../contracts.js'

export type {
  BtwSessionSnapshot,
  BtwStatus,
  BtwToolCallStatus,
  BtwToolCallSummary,
  BtwUsageSummary,
}

export const BTW_PLUGIN_ID = 'builtin:btw' as const
export const BTW_SESSION_DOC = 'btw' as const
export const BTW_COMMAND_ID = 'btw' as const
export const BTW_ACTION_ASK = 'ask' as const
export const BTW_ACTION_STOP = 'stop' as const
export const BTW_ACTION_DISMISS = 'dismiss' as const
export const BTW_QUESTION_MAX_CHARS = 16_000 as const
