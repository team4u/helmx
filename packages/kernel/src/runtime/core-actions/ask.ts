/**
 * `core:asks`: AskDoc listing, answering (cross-conversation with self-approval guard), and cancellation.
 * Driven by `@helmx/protocol` `ASK_CORE_OPERATIONS` via `registerCoreActionsFromOperations`.
 */
import { ASK_CORE_OPERATIONS, type AskAnswers, type AskStatus } from '@helmx/protocol'
import { assertNotSelfConversationId } from '../guards/index.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerCoreActionsFromOperations } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export function registerAskCoreActions(
  runtime: CoreActionsRuntimeHost,
  pluginHost: CoreActionRegistrar,
): void {
  registerCoreActionsFromOperations(pluginHost, ASK_CORE_OPERATIONS, {
    'asks.list': (input) => {
      const conversationId = input.conversationId as number | undefined
      const status = input.status as string | undefined
      if (conversationId === undefined && status === undefined) {
        return runtime.asks.listAsks()
      }
      return runtime.asks.listAsks({
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(status !== undefined ? { status: status as AskStatus } : {}),
      })
    },

    'asks.cancel': async (input) => {
      await runtime.asks.cancelAsk(input.id as string)
      return { ok: true }
    },

    'asks.answer': async (input, context) => {
      const askId = input.id as string
      if (context.conversationId !== undefined) {
        const ask = runtime.asks.getAsk(askId)
        if (ask !== undefined) {
          assertNotSelfConversationId(context.conversationId, ask.conversationId, 'core:asks.answer', {
            actionId: 'answer',
            askId,
          })
        }
      }
      await runtime.asks.answerAsk(
        askId,
        { ...(input.answers as AskAnswers) },
        input.expectedStateSeq as number | undefined,
      )
      return { ok: true }
    },
  })
}
