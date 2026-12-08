/**
 * AskDoc commands: asks list / answer / cancel.
 * Driven by `@helmx/protocol` `ASK_CORE_OPERATIONS` via `commandsFromOperations`.
 */
import { ASK_CORE_OPERATIONS, type AskSpec } from '@helmx/protocol'
import { CliError } from '../errors.js'
import { formatTableHuman, resolveDisplayString } from '../output.js'
import { formatAskWaiting } from '../timing.js'
import { commandsFromOperations } from './from-operations.js'
import type { CommandSpec } from './shared.js'
import { resolveConversationTarget } from './shared.js'

export function asksCommands(): CommandSpec[] {
  return commandsFromOperations(ASK_CORE_OPERATIONS, {
    extraFlags: {
      'asks.list': [
        { name: 'current', type: 'boolean', help: 'filter by HELMX_CONVERSATION_ID from environment' },
      ],
    },
    validateInput: {
      'asks.list': (input, ctx) => {
        const hasConv = ctx.flags.has('conversation')
        const useCurrent = ctx.flags.get('current') === true
        if (hasConv && useCurrent) {
          throw new CliError('--conversation and --current are mutually exclusive', 'conflicting_flags')
        }
        if (useCurrent) {
          return { ...input, conversationId: resolveConversationTarget(ctx.flags, undefined, ctx.env) }
        }
        return input
      },
    },
    formatHuman: {
      'asks.list': formatTableHuman<AskSpec>(() => {
        const nowMs = Date.now()
        return [
          { label: 'id', value: (a) => a.id ?? '' },
          {
            label: 'conversation',
            value: (a) => (typeof a.conversationId === 'number' ? `#${a.conversationId}` : ''),
          },
          { label: 'status', value: (a) => a.status ?? '' },
          { label: 'waiting', value: (a) => formatAskWaiting(a, nowMs) },
          { label: 'title', value: (a) => resolveDisplayString(a.title ?? '') },
        ]
      }),
    },
  })
}
