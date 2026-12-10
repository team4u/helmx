/**
 * `core:conversations` commands: conversation search / read / create / fork and lifecycle mutations — the one
 * execution behind `core:conversations.*` actions and the `/api/conversations` + `/api/search` JSON routes.
 * Self-mutation, honest origin, ownership defaults and optional CAS invariants are summarized in `./index.ts`.
 */
import { CONVERSATION_CORE_OPERATIONS, type ConversationOwnership, type MaybePromise } from '@helmx/protocol'
import {
  parseConversationCompactBody,
  parseConversationForkBody,
  parseConversationInit,
  parseConversationPatch,
  parseConversationPromoteBody,
  parseConversationResetBody,
  parseConversationRuntimeModelBody,
  parseConversationWithdrawBody,
  parseInputBody,
} from '../../shared/request-validation.js'
import type { ArtifactService } from '../../services/index.js'
import {
  assertNotSelfConversationId,
  normalizeConversationListFilter,
  resolveConversationMutationAccess,
  resolveExplicitConversationOwnership,
  type ConversationMutationAccess,
} from '../guards/index.js'
import type { ConversationService } from '../conversation-service.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import type { CoreOperationCaller } from './caller.js'
import { registerCoreActionsFromOperations, type CoreOperationCommands } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export type ConversationCommandsDeps = {
  readonly conversations: Pick<
    ConversationService,
    | 'listConversations'
    | 'getConversation'
    | 'getConversationDetail'
    | 'getConversationEntry'
    | 'grepConversation'
    | 'createConversation'
    | 'updateConversation'
    | 'setConversationRuntimeModel'
    | 'deleteConversation'
    | 'deleteConversations'
    | 'submitInput'
    | 'continueConversation'
    | 'waitForInput'
    | 'withdrawQueuedInput'
    | 'promoteQueuedInput'
    | 'abortConversation'
    | 'resetConversation'
    | 'compactConversation'
    | 'forkConversation'
    | 'search'
  >
  readonly artifacts: Pick<ArtifactService, 'list'>
}

type MutationInput = { conversationId: number; expectedStateSeq?: number }
type SelfMutationAction = 'continue' | 'abort' | 'reset' | 'delete'

/**
 * Shared frame for every conversation mutation command: optional self-mutation guard (`409`), then body
 * validation and the optional CAS watermark (live pre-check, `409`) in the caller's historical order
 * (`casPrecheckFirst`), yielding the commit-time re-check closure the service re-runs inside its window.
 */
function mutateConversation<TPrepared>(
  deps: ConversationCommandsDeps,
  caller: CoreOperationCaller,
  input: MutationInput & Record<string, unknown>,
  selfAction: SelfMutationAction | undefined,
  prepare: (body: Record<string, unknown>) => TPrepared,
  run: (
    conversationId: number,
    prepared: TPrepared,
    access: ConversationMutationAccess,
  ) => MaybePromise<unknown>,
): MaybePromise<unknown> {
  if (selfAction !== undefined) {
    assertNotSelfConversationId(caller.conversationId, input.conversationId, `core:conversations.${selfAction}`, {
      actionId: selfAction,
    })
  }
  const { conversationId, expectedStateSeq, ...body } = input
  const resolveAccess = (): ConversationMutationAccess =>
    resolveConversationMutationAccess({ conversations: deps.conversations }, conversationId, { expectedStateSeq })
  if (caller.casPrecheckFirst) {
    const access = resolveAccess()
    return run(conversationId, prepare(body), access)
  }
  const prepared = prepare(body)
  return run(conversationId, prepared, resolveAccess())
}

/**
 * Trailing commit-guard options for `ConversationService` mutations: `{}` when no CAS watermark was asserted
 * (every service method treats an omitted `assertBeforeCommit` as "no guard"; same contract
 * `runtime-host-backend` relies on).
 */
function commitOptions(access: ConversationMutationAccess): { assertBeforeCommit?: () => void } {
  return access.assertExpectedStateSeq !== undefined ? { assertBeforeCommit: access.assertExpectedStateSeq } : {}
}

/** `wait: true` settles with the completed turn; otherwise the `{ submissionId }` acknowledgement. */
function settleSubmission(
  deps: ConversationCommandsDeps,
  caller: CoreOperationCaller,
  conversationId: number,
  submissionId: string,
  wait: unknown,
): MaybePromise<unknown> {
  if (wait === true) return deps.conversations.waitForInput(conversationId, submissionId, caller.signal)
  return { submissionId }
}

export function createConversationCommands(
  deps: ConversationCommandsDeps,
): CoreOperationCommands<typeof CONVERSATION_CORE_OPERATIONS> {
  const { conversations } = deps
  return {
    'conversations.search': (input) => {
      const options = {
        ...(input.conversationId !== undefined ? { conversationId: input.conversationId as number } : {}),
        ...(input.limit !== undefined ? { limit: input.limit as number } : {}),
        ...(input.offset !== undefined ? { offset: input.offset as number } : {}),
        ...(input.maxPerConversation !== undefined
          ? { maxPerConversation: input.maxPerConversation as number }
          : {}),
        ...(input.profileId !== undefined ? { profileId: input.profileId as string } : {}),
        ...(input.ownedBy !== undefined ? { ownedBy: input.ownedBy as ConversationOwnership } : {}),
        ...(input.topLevelOnly !== undefined ? { topLevelOnly: input.topLevelOnly as boolean } : {}),
        ...(input.tag !== undefined ? { tag: input.tag as string } : {}),
        ...(input.updatedAfter !== undefined ? { updatedAfter: input.updatedAfter as number } : {}),
        ...(input.updatedBefore !== undefined ? { updatedBefore: input.updatedBefore as number } : {}),
      }
      return conversations.search(
        input.q as string,
        Object.keys(options).length > 0 ? options : undefined,
      )
    },

    'conversations.list': (input) => conversations.listConversations(normalizeConversationListFilter(input)),

    'conversations.get': (input) =>
      conversations.getConversationDetail(input.conversationId as number, {
        ...(input.limit !== undefined ? { limit: input.limit as number } : {}),
        ...(input.turns !== undefined ? { turns: input.turns as number } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor as string } : {}),
        ...(input.view !== undefined ? { view: input.view as 'full' | 'compact' } : {}),
      }),

    'conversations.entry': (input) =>
      conversations.getConversationEntry(input.conversationId as number, input.entryId as number),

    'conversations.grep': (input) =>
      conversations.grepConversation(input.conversationId as number, {
        pattern: input.pattern as string,
        ...(input.regex !== undefined ? { regex: input.regex as boolean } : {}),
        ...(input.ignoreCase !== undefined ? { ignoreCase: input.ignoreCase as boolean } : {}),
        ...(input.scope !== undefined ? { scope: input.scope as string } : {}),
        ...(input.afterResetOnly !== undefined ? { afterResetOnly: input.afterResetOnly as boolean } : {}),
        ...(input.limit !== undefined ? { limit: input.limit as number } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor as string } : {}),
      }),

    'conversations.create': (input) => {
      const { ownedBy, ...rest } = input as Record<string, unknown> & { ownedBy?: ConversationOwnership }
      const explicitOwnedBy = resolveExplicitConversationOwnership(ownedBy)
      const init = parseConversationInit(rest)
      return conversations.createConversation(
        explicitOwnedBy !== undefined ? { ...init, ownedBy: explicitOwnedBy } : init,
      )
    },

    'conversations.update': (input, caller) =>
      mutateConversation(deps, caller, input as MutationInput, undefined, parseConversationPatch, (id, patch, access) =>
        conversations.updateConversation(id, patch, commitOptions(access)),
      ),

    'conversations.runtime_model': (input, caller) =>
      mutateConversation(deps, caller, input as MutationInput, undefined, parseConversationRuntimeModelBody, (id, target, access) =>
        conversations.setConversationRuntimeModel(id, target, commitOptions(access)),
      ),

    'conversations.send': (input, caller) =>
      mutateConversation(
        deps,
        caller,
        input as MutationInput,
        undefined,
        ({ wait, ...body }) => ({ wait, parsed: parseInputBody(body) }),
        async (id, { wait, parsed }, access) => {
          // Honest origin invariant: sessions and process tokens are agent-originated and cannot spoof human/trigger.
          const origin = caller.agentOrigin ? 'agent' : parsed.origin
          const { submissionId } = await conversations.submitInput(id, parsed.text, {
            ...(origin !== undefined ? { origin } : {}),
            ...(parsed.whenBusy !== undefined ? { whenBusy: parsed.whenBusy } : {}),
            ...(parsed.whenPendingAsk !== undefined ? { whenPendingAsk: parsed.whenPendingAsk } : {}),
            ...(parsed.meta !== undefined ? { meta: parsed.meta } : {}),
            ...(parsed.attachments !== undefined ? { attachments: parsed.attachments } : {}),
            ...(parsed.references !== undefined ? { references: parsed.references } : {}),
            ...(parsed.replaceFromEntryId !== undefined ? { replaceFromEntryId: parsed.replaceFromEntryId } : {}),
            ...(parsed.model !== undefined ? { model: parsed.model } : {}),
            ...(parsed.thinkingLevel !== undefined ? { thinkingLevel: parsed.thinkingLevel } : {}),
            ...(parsed.modelScope !== undefined ? { modelScope: parsed.modelScope } : {}),
            ...commitOptions(access),
          })
          return settleSubmission(deps, caller, id, submissionId, wait)
        },
      ),

    'conversations.continue': (input, caller) =>
      mutateConversation(
        deps,
        caller,
        input as MutationInput,
        'continue',
        ({ wait }) => wait === true,
        async (id, wait, access) => {
          const { submissionId } = await conversations.continueConversation(id, commitOptions(access))
          return settleSubmission(deps, caller, id, submissionId, wait)
        },
      ),

    'conversations.withdraw': (input, caller) =>
      mutateConversation(deps, caller, input as MutationInput, undefined, parseConversationWithdrawBody, (id, opts, access) =>
        conversations.withdrawQueuedInput(id, opts, commitOptions(access)),
      ),

    'conversations.promote': (input, caller) =>
      mutateConversation(deps, caller, input as MutationInput, undefined, parseConversationPromoteBody, (id, opts, access) =>
        conversations.promoteQueuedInput(id, opts, commitOptions(access)),
      ),

    'conversations.abort': async (input, caller) => {
      await mutateConversation(deps, caller, input as MutationInput, 'abort', () => undefined, (id, _prepared, access) =>
        conversations.abortConversation(id, commitOptions(access)),
      )
      return { ok: true }
    },

    'conversations.reset': (input, caller) =>
      mutateConversation(deps, caller, input as MutationInput, 'reset', parseConversationResetBody, (id, opts, access) =>
        conversations.resetConversation(id, opts, commitOptions(access)),
      ),

    'conversations.compact': (input, caller) =>
      mutateConversation(deps, caller, input as MutationInput, undefined, parseConversationCompactBody, (id, opts, access) =>
        conversations.compactConversation(id, opts, commitOptions(access)),
      ),

    'conversations.fork': (input, caller) => {
      const { conversationId, ownedBy, ...body } = input as MutationInput & { ownedBy?: ConversationOwnership }
      // Human HTTP forks default to `'human'` when `ownedBy` is omitted; process tokens and actions inherit the
      // source conversation's `ownedBy` (both honor explicit `ownedBy`).
      const effectiveOwnedBy =
        resolveExplicitConversationOwnership(ownedBy) ?? (caller.forkDefaultsToHuman ? 'human' : undefined)
      const forkOpts = parseConversationForkBody(body)
      return conversations.forkConversation(
        conversationId,
        effectiveOwnedBy !== undefined ? { ...forkOpts, ownedBy: effectiveOwnedBy } : forkOpts,
      )
    },

    'conversations.delete': async (input, caller) => {
      await mutateConversation(deps, caller, input as MutationInput, 'delete', () => undefined, (id, _prepared, access) =>
        conversations.deleteConversation(id, commitOptions(access)),
      )
      return { ok: true }
    },

    'conversations.bulk_delete': (input, caller) => {
      for (const conversationId of input.ids as number[]) {
        assertNotSelfConversationId(caller.conversationId, conversationId, 'core:conversations.bulk_delete', {
          actionId: 'bulk_delete',
        })
      }
      return conversations.deleteConversations(input.ids as number[])
    },

    'conversations.artifacts_list': (input) => deps.artifacts.list(input.conversationId as number),
  }
}

export function registerConversationCoreActions(
  runtime: CoreActionsRuntimeHost,
  pluginHost: CoreActionRegistrar,
): void {
  registerCoreActionsFromOperations(pluginHost, CONVERSATION_CORE_OPERATIONS, createConversationCommands(runtime))
}
