/**
 * AskDoc commands: asks list / answer / cancel.
 * Driven by `@helmx/protocol` `ASK_CORE_OPERATIONS` via `commandsFromOperations`.
 */
import { type AskSpec } from '@helmx/protocol'
import { formatTableHuman, resolveDisplayString } from '../output.js'
import { formatAskWaiting } from '../timing.js'
import type { OperationCommands } from './from-operations.js'
import { resolveConversationFlag } from './shared.js'

export const asks = {
  'asks.list': {
    extraFlags: [{ name: 'current', type: 'boolean', help: 'filter by HELMX_CONVERSATION_ID from environment' }],
    validateInput: (input, ctx) => {
      const conversationId = resolveConversationFlag(ctx.flags, ctx.env, false)
      return conversationId !== undefined ? { ...input, conversationId } : input
    },
    formatHuman: formatTableHuman<AskSpec>(() => {
      const nowMs = Date.now()
      return [
        ['id', a => a.id ?? ''],
        ['conversation', (a) => (typeof a.conversationId === 'number' ? `#${a.conversationId}` : '')],
        ['status', a => a.status ?? ''],
        ['waiting', (a) => formatAskWaiting(a, nowMs)],
        ['title', (a) => resolveDisplayString(a.title ?? '')],
      ]
    }),
  },
  'asks.answer': {
    flagHelp: { answers: 'JSON object with the answer values', decision: 'stable decision value when the request declares decisions' },
  },
} satisfies OperationCommands
