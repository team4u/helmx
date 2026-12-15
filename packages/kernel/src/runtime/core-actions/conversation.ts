/**
 * `core:conversations` commands shared by `core:conversations.*` actions and `/api/conversations` + `/api/search` routes.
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
import { pickDefined, type CoreOperationCaller, type CoreOperationCommands } from './index.js'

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

function mutateConversation<TPrepared>(
  deps: ConversationCommandsDeps,
  caller: CoreOperationCaller,
  input: MutationInput & Record<string, unknown>,
  selfAction: SelfMutationAction | undefined,
  prepare: (body: Record<string, unknown>) => TPrepared,
  run: (conversationId: number, prepared: TPrepared, access: ConversationMutationAccess) => MaybePromise<unknown>,
): MaybePromise<unknown> {
  if (selfAction !== undefined) {
    assertNotSelfConversationId(caller.conversationId, input.conversationId, `core:conversations.${selfAction}`, { actionId: selfAction })
  }
  const { conversationId, expectedStateSeq, ...body } = input
  const resolveAccess = () => resolveConversationMutationAccess({ conversations: deps.conversations }, conversationId, { expectedStateSeq })
  if (caller.casPrecheckFirst) {
    const access = resolveAccess()
    return run(conversationId, prepare(body), access)
  }
  return run(conversationId, prepare(body), resolveAccess())
}

const commitOptions = (access: ConversationMutationAccess): { assertBeforeCommit?: () => void } =>
  access.assertExpectedStateSeq !== undefined ? { assertBeforeCommit: access.assertExpectedStateSeq } : {}

const settleSubmission = (
  deps: ConversationCommandsDeps,
  caller: CoreOperationCaller,
  conversationId: number,
  submissionId: string,
  wait: unknown,
): MaybePromise<unknown> => (wait === true ? deps.conversations.waitForInput(conversationId, submissionId, caller.signal) : { submissionId })

export function createConversationCommands(
  deps: ConversationCommandsDeps,
): CoreOperationCommands<typeof CONVERSATION_CORE_OPERATIONS> {
  const { conversations } = deps
  return {
    'conversations.search': (input) => {
      const { q, ...rest } = input
      const options = pickDefined(rest)
      return conversations.search(q as string, Object.keys(options).length > 0 ? options : undefined)
    },

    'conversations.list': (input) => conversations.listConversations(normalizeConversationListFilter(input)),

    'conversations.get': (input) => {
      const { conversationId, ...opts } = input
      return conversations.getConversationDetail(conversationId as number, pickDefined(opts))
    },

    'conversations.entry': (input) => conversations.getConversationEntry(input.conversationId as number, input.entryId as number),

    'conversations.grep': (input) => {
      const { conversationId, ...opts } = input
      return conversations.grepConversation(conversationId as number, pickDefined(opts) as { pattern: string })
    },

    'conversations.create': (input) => {
      const { ownedBy, ...rest } = input as Record<string, unknown> & { ownedBy?: ConversationOwnership }
      const explicitOwnedBy = resolveExplicitConversationOwnership(ownedBy)
      const init = parseConversationInit(rest)
      return conversations.createConversation(explicitOwnedBy !== undefined ? { ...init, ownedBy: explicitOwnedBy } : init)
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
          const { text, expectedStateSeq: _seq, ...rest } = parsed
          const origin = caller.agentOrigin ? 'agent' : rest.origin
          const { submissionId } = await conversations.submitInput(id, text, {
            ...pickDefined({ ...rest, origin }),
            ...commitOptions(access),
          })
          return settleSubmission(deps, caller, id, submissionId, wait)
        },
      ),

    'conversations.continue': (input, caller) =>
      mutateConversation(deps, caller, input as MutationInput, 'continue', ({ wait }) => wait === true, async (id, wait, access) => {
        const { submissionId } = await conversations.continueConversation(id, commitOptions(access))
        return settleSubmission(deps, caller, id, submissionId, wait)
      }),

    'conversations.withdraw': (input, caller) =>
      mutateConversation(deps, caller, input as MutationInput, undefined, parseConversationWithdrawBody, (id, opts, access) =>
        conversations.withdrawQueuedInput(id, opts, commitOptions(access)),
      ),

    'conversations.promote': (input, caller) =>
      mutateConversation(deps, caller, input as MutationInput, undefined, parseConversationPromoteBody, (id, opts, access) =>
        conversations.promoteQueuedInput(id, opts, commitOptions(access)),
      ),

    'conversations.abort': async (input, caller) => {
      await mutateConversation(deps, caller, input as MutationInput, 'abort', () => undefined, (id, _, access) =>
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
      const effectiveOwnedBy = resolveExplicitConversationOwnership(ownedBy) ?? (caller.forkDefaultsToHuman ? 'human' : undefined)
      const forkOpts = parseConversationForkBody(body)
      return conversations.forkConversation(conversationId, effectiveOwnedBy !== undefined ? { ...forkOpts, ownedBy: effectiveOwnedBy } : forkOpts)
    },

    'conversations.delete': async (input, caller) => {
      await mutateConversation(deps, caller, input as MutationInput, 'delete', () => undefined, (id, _, access) =>
        conversations.deleteConversation(id, commitOptions(access)),
      )
      return { ok: true }
    },

    'conversations.bulk_delete': (input, caller) => {
      for (const id of input.ids as number[]) {
        assertNotSelfConversationId(caller.conversationId, id, 'core:conversations.bulk_delete', { actionId: 'bulk_delete' })
      }
      return conversations.deleteConversations(input.ids as number[])
    },

    'conversations.artifacts_list': (input) => deps.artifacts.list(input.conversationId as number),
  }
}
