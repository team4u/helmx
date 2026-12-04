/**
 * `core:conversations`: conversation search / read / create / fork and lifecycle mutations.
 * Driven by `@helmx/protocol` `CONVERSATION_CORE_OPERATIONS` via `registerCoreActionsFromOperations`.
 * Self-mutation, honest origin, and optional CAS invariants are summarized in `./index.ts`.
 */
import {
  CONVERSATION_CORE_OPERATIONS,
  type ConversationOwnership,
  type MaybePromise,
  type PluginActionContext,
} from '@helmx/protocol'
import {
  parseConversationCompactBody,
  parseConversationForkBody,
  parseConversationInit,
  parseConversationPatch,
  parseConversationResetBody,
  parseConversationRuntimeModelBody,
  parseInputBody,
} from '../../shared/request-validation.js'
import {
  assertNotSelfConversationMutation,
  normalizeConversationListFilter,
  resolveConversationMutationAccess,
  resolveCreateConversationOwnership,
  resolveForkConversationOwnership,
  type ConversationMutationAccess,
} from '../guards/index.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerCoreActionsFromOperations } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

/** Execute one conversation mutation with optional self-mutation guard and optional CAS watermark. */
function runConversationMutation<TIn extends { conversationId: number; expectedStateSeq?: number }>(
  runtime: CoreActionsRuntimeHost,
  context: PluginActionContext,
  input: TIn,
  actionId: string,
  options: { forbidSelfMutation?: boolean },
  mutate: (
    target: {
      conversationId: number
      rest: Omit<TIn, 'conversationId' | 'expectedStateSeq'>
      context: PluginActionContext
    },
    access: ConversationMutationAccess,
  ) => MaybePromise<unknown>,
): MaybePromise<unknown> {
  if (options.forbidSelfMutation === true) {
    assertNotSelfConversationMutation(context, input.conversationId, actionId)
  }
  const { conversationId, expectedStateSeq, ...rest } = input
  const access = resolveConversationMutationAccess(runtime, context, conversationId, {
    expectedStateSeq,
  })
  return mutate({ conversationId, rest, context }, access)
}

export function registerConversationCoreActions(
  runtime: CoreActionsRuntimeHost,
  pluginHost: CoreActionRegistrar,
): void {
  registerCoreActionsFromOperations(pluginHost, CONVERSATION_CORE_OPERATIONS, {
    'conversations.search': (input) => {
      const options = {
        ...(input.limit !== undefined ? { limit: input.limit as number } : {}),
        ...(input.maxPerConversation !== undefined
          ? { maxPerConversation: input.maxPerConversation as number }
          : {}),
        ...(input.profileId !== undefined ? { profileId: input.profileId as string } : {}),
        ...(input.ownedBy !== undefined ? { ownedBy: input.ownedBy as ConversationOwnership } : {}),
        ...(input.topLevelOnly !== undefined ? { topLevelOnly: input.topLevelOnly as boolean } : {}),
      }
      return runtime.conversations.search(
        input.q as string,
        Object.keys(options).length > 0 ? options : undefined,
      )
    },

    'conversations.list': (input) =>
      runtime.conversations.listConversations(normalizeConversationListFilter(input)),

    'conversations.get': (input) =>
      runtime.conversations.getConversationDetail(input.conversationId as number, {
        ...(input.limit !== undefined ? { limit: input.limit as number } : {}),
        ...(input.turns !== undefined ? { turns: input.turns as number } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor as string } : {}),
        ...(input.view !== undefined ? { view: input.view as 'full' | 'compact' } : {}),
      }),

    'conversations.entry': (input) =>
      runtime.conversations.getConversationEntry(
        input.conversationId as number,
        input.entryId as number,
      ),

    'conversations.create': (input, context) => {
      const { ownedBy, ...rest } = input as Record<string, unknown> & { ownedBy?: ConversationOwnership }
      const effectiveOwnedBy = resolveCreateConversationOwnership(runtime, context, ownedBy)
      const parsed = parseConversationInit(rest)
      return runtime.conversations.createConversation({
        ...parsed,
        ...(effectiveOwnedBy !== undefined ? { ownedBy: effectiveOwnedBy } : {}),
      })
    },

    'conversations.update': (input, context) =>
      runConversationMutation(
        runtime,
        context,
        input as { conversationId: number; expectedStateSeq?: number } & Record<string, unknown>,
        'update',
        {},
        ({ conversationId, rest }, access) => {
          const patch = parseConversationPatch(rest)
          return access.assertExpectedStateSeq !== undefined
            ? runtime.conversations.updateConversation(conversationId, patch, {
                assertBeforeCommit: access.assertExpectedStateSeq,
              })
            : runtime.conversations.updateConversation(conversationId, patch)
        },
      ),

    'conversations.runtime_model': (input, context) =>
      runConversationMutation(
        runtime,
        context,
        input as { conversationId: number; expectedStateSeq?: number } & Record<string, unknown>,
        'runtime_model',
        {},
        ({ conversationId, rest }, access) => {
          const target = parseConversationRuntimeModelBody(rest)
          return access.assertExpectedStateSeq !== undefined
            ? runtime.conversations.setConversationRuntimeModel(conversationId, target, {
                assertBeforeCommit: access.assertExpectedStateSeq,
              })
            : runtime.conversations.setConversationRuntimeModel(conversationId, target)
        },
      ),

    'conversations.send': (input, context) =>
      runConversationMutation(
        runtime,
        context,
        input as { conversationId: number; expectedStateSeq?: number; wait?: boolean } & Record<string, unknown>,
        'send',
        {},
        async ({ conversationId, rest, context: ctx }, access) => {
          const { wait, ...body } = rest
          const parsed = parseInputBody(body)
          // Honest origin invariant: any session-scoped or process-token send is agent-originated and cannot spoof human/trigger.
          const effectiveOrigin = ctx.conversationId !== undefined || ctx.authKind === 'process' ? 'agent' : parsed.origin
          const submitOpts = {
            ...(effectiveOrigin !== undefined ? { origin: effectiveOrigin } : {}),
            ...(parsed.whenBusy !== undefined ? { whenBusy: parsed.whenBusy } : {}),
            ...(parsed.whenPendingAsk !== undefined ? { whenPendingAsk: parsed.whenPendingAsk } : {}),
            ...(parsed.meta !== undefined ? { meta: parsed.meta } : {}),
            ...(parsed.attachments !== undefined ? { attachments: parsed.attachments } : {}),
            ...(parsed.references !== undefined ? { references: parsed.references } : {}),
            ...(parsed.replaceFromEntryId !== undefined
              ? { replaceFromEntryId: parsed.replaceFromEntryId }
              : {}),
            ...(parsed.model !== undefined ? { model: parsed.model } : {}),
            ...(parsed.thinkingLevel !== undefined ? { thinkingLevel: parsed.thinkingLevel } : {}),
            ...(parsed.modelScope !== undefined ? { modelScope: parsed.modelScope } : {}),
            ...(access.assertExpectedStateSeq !== undefined
              ? { assertBeforeCommit: access.assertExpectedStateSeq }
              : {}),
          }
          const { submissionId } = await runtime.conversations.submitInput(
            conversationId,
            parsed.text,
            submitOpts,
          )
          if (wait === true) {
            return runtime.conversations.waitForInput(conversationId, submissionId, ctx.signal)
          }
          return { submissionId }
        },
      ),

    'conversations.continue': (input, context) =>
      runConversationMutation(
        runtime,
        context,
        input as { conversationId: number; expectedStateSeq?: number; wait?: boolean },
        'continue',
        { forbidSelfMutation: true },
        async ({ conversationId, rest, context: ctx }, access) => {
          const { submissionId } =
            access.assertExpectedStateSeq !== undefined
              ? await runtime.conversations.continueConversation(conversationId, {
                  assertBeforeCommit: access.assertExpectedStateSeq,
                })
              : await runtime.conversations.continueConversation(conversationId)
          if (rest.wait === true) {
            return runtime.conversations.waitForInput(conversationId, submissionId, ctx.signal)
          }
          return { submissionId }
        },
      ),

    'conversations.withdraw': (input, context) =>
      runConversationMutation(
        runtime,
        context,
        input as { conversationId: number; expectedStateSeq?: number; submissionId: number },
        'withdraw',
        {},
        ({ conversationId, rest }, access) =>
          access.assertExpectedStateSeq !== undefined
            ? runtime.conversations.withdrawQueuedInput(
                conversationId,
                { submissionId: rest.submissionId },
                { assertBeforeCommit: access.assertExpectedStateSeq },
              )
            : runtime.conversations.withdrawQueuedInput(conversationId, {
                submissionId: rest.submissionId,
              }),
      ),

    'conversations.promote': (input, context) =>
      runConversationMutation(
        runtime,
        context,
        input as { conversationId: number; expectedStateSeq?: number; submissionId: number },
        'promote',
        {},
        ({ conversationId, rest }, access) =>
          access.assertExpectedStateSeq !== undefined
            ? runtime.conversations.promoteQueuedInput(
                conversationId,
                { submissionId: rest.submissionId },
                { assertBeforeCommit: access.assertExpectedStateSeq },
              )
            : runtime.conversations.promoteQueuedInput(conversationId, {
                submissionId: rest.submissionId,
              }),
      ),

    'conversations.abort': (input, context) =>
      runConversationMutation(
        runtime,
        context,
        input as { conversationId: number; expectedStateSeq?: number },
        'abort',
        { forbidSelfMutation: true },
        async ({ conversationId }, access) => {
          if (access.assertExpectedStateSeq !== undefined) {
            await runtime.conversations.abortConversation(conversationId, {
              assertBeforeCommit: access.assertExpectedStateSeq,
            })
          } else {
            await runtime.conversations.abortConversation(conversationId)
          }
          return { ok: true }
        },
      ),

    'conversations.reset': (input, context) =>
      runConversationMutation(
        runtime,
        context,
        input as { conversationId: number; expectedStateSeq?: number } & Record<string, unknown>,
        'reset',
        { forbidSelfMutation: true },
        ({ conversationId, rest }, access) => {
          const parsed = parseConversationResetBody(rest)
          return access.assertExpectedStateSeq !== undefined
            ? runtime.conversations.resetConversation(conversationId, parsed, {
                assertBeforeCommit: access.assertExpectedStateSeq,
              })
            : runtime.conversations.resetConversation(conversationId, parsed)
        },
      ),

    'conversations.compact': (input, context) =>
      runConversationMutation(
        runtime,
        context,
        input as { conversationId: number; expectedStateSeq?: number } & Record<string, unknown>,
        'compact',
        {},
        ({ conversationId, rest }, access) => {
          const parsed = parseConversationCompactBody(rest)
          return access.assertExpectedStateSeq !== undefined
            ? runtime.conversations.compactConversation(conversationId, parsed, {
                assertBeforeCommit: access.assertExpectedStateSeq,
              })
            : runtime.conversations.compactConversation(conversationId, parsed)
        },
      ),

    'conversations.fork': (input, context) => {
      const { conversationId, ownedBy, ...rest } = input as Record<string, unknown> & {
        conversationId: number
        ownedBy?: ConversationOwnership
      }
      const effectiveOwnedBy = resolveForkConversationOwnership(runtime, context, ownedBy)
      const parsed = parseConversationForkBody(rest)
      return runtime.conversations.forkConversation(conversationId, {
        ...parsed,
        ...(effectiveOwnedBy !== undefined ? { ownedBy: effectiveOwnedBy } : {}),
      })
    },

    'conversations.delete': (input, context) =>
      runConversationMutation(
        runtime,
        context,
        input as { conversationId: number; expectedStateSeq?: number },
        'delete',
        { forbidSelfMutation: true },
        async ({ conversationId }, access) => {
          if (access.assertExpectedStateSeq !== undefined) {
            await runtime.conversations.deleteConversation(conversationId, {
              assertBeforeCommit: access.assertExpectedStateSeq,
            })
          } else {
            await runtime.conversations.deleteConversation(conversationId)
          }
          return { ok: true }
        },
      ),

    'conversations.bulk_delete': (input, context) => {
      const ids = [...new Set(input.ids as number[])]
      for (const conversationId of ids) {
        assertNotSelfConversationMutation(context, conversationId, 'bulk_delete')
      }
      return runtime.conversations.deleteConversations(ids)
    },

    'conversations.artifacts_list': (input) =>
      runtime.artifacts.list(input.conversationId as number),
  })
}
