import { s } from '@helmx/protocol/browser'

export const CONVERSATION_ID_PROP = s.optional(s.integer({ minimum: 1, description: 'Target conversation ID (defaults to current conversation context)' }))
export const CONVERSATION_INPUT = s.object({ conversationId: CONVERSATION_ID_PROP })
export const CONTEXT_INVALIDATION_ENTRY_KINDS: ReadonlySet<string> = new Set(['pi.reset', 'pi.compaction', 'helmx.rewind'])
