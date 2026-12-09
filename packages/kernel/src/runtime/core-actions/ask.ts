/**
 * `core:asks` commands: AskDoc listing, answering (cross-conversation with self-approval guard) and
 * cancellation — the one execution behind `core:asks.*` actions and the `/api/asks` routes.
 */
import { ASK_CORE_OPERATIONS, type AskAnswers, type AskStatus } from '@helmx/protocol'
import type { AskService } from '../asks.js'
import { assertNotSelfConversationId } from '../guards/index.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerCoreActionsFromOperations, type CoreOperationCommands } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export type AskCommandsDeps = {
  readonly asks: Pick<AskService, 'listAsks' | 'getAsk' | 'answerAsk' | 'cancelAsk'>
}

export function createAskCommands(deps: AskCommandsDeps): CoreOperationCommands<typeof ASK_CORE_OPERATIONS> {
  const { asks } = deps
  return {
    'asks.list': (input) => {
      const conversationId = input.conversationId as number | undefined
      const status = input.status as AskStatus | undefined
      if (conversationId === undefined && status === undefined) return asks.listAsks()
      return asks.listAsks({
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(status !== undefined ? { status } : {}),
      })
    },

    'asks.cancel': async (input) => {
      await asks.cancelAsk(input.id as string)
      return { ok: true }
    },

    // Own-key spread copy: every answer key the caller sent (including an own `__proto__`) reaches the
    // service's unknown-field check; the HTTP route substitutes its historical body clone before calling.
    'asks.answer': async (input, caller) => {
      const { id, answers, expectedStateSeq } = input
      if (caller.conversationId !== undefined) {
        const ask = asks.getAsk(id as string)
        if (ask !== undefined) {
          assertNotSelfConversationId(caller.conversationId, ask.conversationId, 'core:asks.answer', {
            actionId: 'answer',
            askId: id,
          })
        }
      }
      await asks.answerAsk(id as string, { ...(answers as AskAnswers) }, expectedStateSeq as number | undefined)
      return { ok: true }
    },
  }
}

export function registerAskCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: CoreActionRegistrar): void {
  registerCoreActionsFromOperations(pluginHost, ASK_CORE_OPERATIONS, createAskCommands(runtime))
}
