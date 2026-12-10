/**
 * Client-local constants & type-only re-exports for `builtin:btw`.
 */
import type { BtwJoinInput, BtwJoinOutput, BtwSessionState } from '../contracts.js'

export type { BtwJoinInput, BtwJoinOutput, BtwSessionState }

export const BTW_PLUGIN_ID = 'builtin:btw' as const
export const BTW_SESSION_DOC = 'btw' as const
export const BTW_COMMAND_ID = 'btw' as const
export const BTW_TAG = 'btw' as const
export const BTW_ACTION_ASK = 'ask' as const
export const BTW_ACTION_STOP = 'stop' as const
export const BTW_ACTION_DISMISS = 'dismiss' as const
export const BTW_ACTION_KEEP = 'keep' as const
export const BTW_ACTION_JOIN = 'join' as const
export const BTW_JOIN_REPORT_RENDERER = 'btw:join-report' as const
