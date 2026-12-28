import type { ConversationStreamBlockType, ConversationStreamEvent } from '@helmx/protocol'
import { ConversationTokenSpeedTracker } from '../../src/token-speed/tracker.js'

export const WINDOW = 1000, MIN_SPAN = 100
export const trackerOf = () => new ConversationTokenSpeedTracker({ windowMs: WINDOW, minSpanMs: MIN_SPAN })

type Options = { conversationId?: number; attempt?: number; usageOutput?: number }
const frame = (taskId: number, at: number) => ({ type: 'conversation.stream' as const, taskId, at, conversationId: 1, attempt: 1 })
export const reqStart = (taskId: number, at: number, attempt = 1, conversationId = 1): ConversationStreamEvent =>
  ({ ...frame(taskId, at), kind: 'request_start', attempt, conversationId })
export const blkStart = (taskId: number, at: number, blockType: ConversationStreamBlockType, opts?: Options & { chars?: number; cjkChars?: number }): ConversationStreamEvent =>
  ({ ...frame(taskId, at), kind: 'block_start', blockType, ...opts })
export const chunk = (taskId: number, at: number, blockType: ConversationStreamBlockType, chars: number, opts?: Options & { cjkChars?: number }): ConversationStreamEvent =>
  ({ ...frame(taskId, at), kind: 'delta', blockType, chars, cjkChars: 0, ...opts })
export const blkEnd = (taskId: number, at: number, blockType: ConversationStreamBlockType, opts?: Options): ConversationStreamEvent =>
  ({ ...frame(taskId, at), kind: 'block_end', blockType, ...opts })
export const respEnd = (taskId: number, at: number, stopReason: string, opts?: Options & { usageReasoning?: number }): ConversationStreamEvent =>
  ({ ...frame(taskId, at), kind: 'response_end', stopReason, ...opts })
