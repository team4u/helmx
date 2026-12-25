/**
 * `core:conversations` commands shared by `core:conversations.*` actions and `/api/conversations` + `/api/search` routes.
 */
import { CONVERSATION_CORE_OPERATIONS, HelmxError, type ConversationDetailOptions, type ConversationGrepOptions, type ConversationInputAdmission, type ConversationListQuery, type MaybePromise } from '@helmx/protocol'
import { pickDefined } from '../../shared/json.js'
import {
  normalizeConversationCompactBody,
  normalizeConversationForkBody,
  normalizeConversationInit,
  normalizeConversationPatch,
  normalizeConversationResetBody,
  normalizeConversationRuntimeModelBody,
  normalizeInputBody,
  normalizeRewriteBody,
} from '../../shared/request-validation.js'
import type { ArtifactService } from '../../services/index.js'
import {
  assertNotSelfConversationId,
  resolveConversationMutationAccess,
  type ConversationMutationAccess,
} from '../guards/index.js'
import type { ConversationService } from '../conversation-service.js'
import type { CoreOperationCaller, CoreOperationCommand, CoreOperationCommands } from './index.js'

export type ConversationCommandsDeps = {
  readonly conversations: Pick<
    ConversationService,
    | 'listConversationPage'
    | 'getConversation'
    | 'getConversationDetail'
    | 'getConversationEntry'
    | 'readQueuedInput'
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

const settleSubmission = (
  deps: ConversationCommandsDeps,
  caller: CoreOperationCaller,
  conversationId: number,
  admission: ConversationInputAdmission,
  wait: unknown,
): MaybePromise<unknown> => wait === true && admission.status === 'accepted'
  ? deps.conversations.waitForInput(conversationId, admission.submissionId, caller.signal)
  : admission

// Upstream `createCoreOperationRouter` and `PluginHost.prepareAction` validate `inputSchema` before calling
// these commands, so handlers only run cross-field checks and normalization.
const fromValidated = <T, R>(normalize: (value: T) => R) => (body: Record<string, unknown>): R => normalize(body as T)

export function createConversationCommands(
  deps: ConversationCommandsDeps,
): CoreOperationCommands<typeof CONVERSATION_CORE_OPERATIONS> {
  const { conversations } = deps
  const mutate = <T>(
    prepare: (body: Record<string, unknown>) => T,
    run: (id: number, value: T, access: ConversationMutationAccess, caller: CoreOperationCaller) => MaybePromise<unknown>,
    selfAction?: SelfMutationAction,
  ): CoreOperationCommand => (input, caller) => {
    const mutation = input as MutationInput & Record<string, unknown>
    if (selfAction !== undefined) {
      assertNotSelfConversationId(caller.conversationId, mutation.conversationId, `core:conversations.${selfAction}`, { actionId: selfAction })
    }
    const { conversationId, expectedStateSeq, ...body } = mutation
    const value = prepare(body)
    const access = resolveConversationMutationAccess({ conversations: deps.conversations }, conversationId, { expectedStateSeq })
    return run(conversationId, value, access, caller)
  }
  const commitOptions = ({ assertExpectedStateSeq }: ConversationMutationAccess) =>
    assertExpectedStateSeq === undefined ? {} : { assertBeforeCommit: assertExpectedStateSeq }
  const queued = ({ submissionId }: Record<string, unknown>) => ({ submissionId: submissionId as number })
  const submitWith = (normalize: (body: Record<string, unknown>) => ReturnType<typeof normalizeInputBody> | ReturnType<typeof normalizeRewriteBody>) =>
    mutate(({ wait, ...body }) => ({ wait, parsed: normalize(body) }), async (id, { wait, parsed }, access, caller) => {
      if (wait === true && caller.conversationId === id) {
        throw new HelmxError('self_wait_forbidden', `conversation ${id} cannot wait for its own input to finish`, 409, { conversationId: id })
      }
      const { text, ...options } = parsed
      const admission = await conversations.submitInput(id, text, {
        ...options,
        ...(caller.agentOrigin ? { origin: 'agent' } as const : {}),
        ...(access.expectedStateSeq !== undefined ? { expectedStateSeq: access.expectedStateSeq } : {}),
      })
      return settleSubmission(deps, caller, id, admission, wait)
    })
  const acknowledge = (command: CoreOperationCommand): CoreOperationCommand => async (input, caller) => {
    await command(input, caller)
    return { ok: true }
  }
  return {
    'conversations.search': (input) => {
      const { q, ...rest } = input
      const options = pickDefined(rest)
      return conversations.search(q as string, Object.keys(options).length > 0 ? options : undefined)
    },

    'conversations.list': (input) => conversations.listConversationPage(input as ConversationListQuery),

    'conversations.get': (input) => {
      const { conversationId, view = 'compact', ...page } = input
      if (view === 'summary') return conversations.getConversation(conversationId as number)
      return conversations.getConversationDetail(conversationId as number, { ...pickDefined(page), view } as ConversationDetailOptions)
    },

    'conversations.entry': (input) => conversations.getConversationEntry(input.conversationId as number, input.entryId as number),

    'conversations.queued_input': async (input) => (await conversations.readQueuedInput(input.conversationId as number, input.submissionId as number)) ?? null,

    'conversations.grep': (input, caller) => {
      const options = input as ConversationGrepOptions
      const query = options.conversationIds === undefined && caller.conversationId !== undefined
        ? { ...options, conversationIds: [caller.conversationId], afterResetOnly: options.afterResetOnly ?? true }
        : options
      return conversations.grepConversation(query, caller.signal)
    },

    'conversations.create': (input) => conversations.createConversation(normalizeConversationInit(input as Parameters<typeof normalizeConversationInit>[0])),

    'conversations.update': mutate(fromValidated(normalizeConversationPatch), (id, patch, access) =>
      conversations.updateConversation(id, patch, commitOptions(access))),

    'conversations.runtime_model': mutate(fromValidated(normalizeConversationRuntimeModelBody), (id, target, access) =>
      conversations.setConversationRuntimeModel(id, target, commitOptions(access))),

    'conversations.send': submitWith(fromValidated(normalizeInputBody)),
    'conversations.rewrite': submitWith(fromValidated(normalizeRewriteBody)),

    'conversations.continue': mutate(({ wait }) => wait === true, async (id, wait, access, caller) => {
      const admission = await conversations.continueConversation(id, commitOptions(access))
      return settleSubmission(deps, caller, id, admission, wait)
    }, 'continue'),

    'conversations.withdraw': mutate(queued, (id, opts, access) =>
      conversations.withdrawQueuedInput(id, opts, commitOptions(access))),

    'conversations.promote': mutate(queued, (id, opts, access) =>
      conversations.promoteQueuedInput(id, opts, commitOptions(access))),

    'conversations.abort': acknowledge(mutate(() => undefined, (id, _, access) =>
      conversations.abortConversation(id, commitOptions(access)), 'abort')),

    'conversations.reset': mutate(fromValidated(normalizeConversationResetBody), (id, opts, access) =>
      conversations.resetConversation(id, opts, commitOptions(access)), 'reset'),

    'conversations.compact': mutate(fromValidated(normalizeConversationCompactBody), (id, opts, access) =>
      conversations.compactConversation(id, opts, commitOptions(access))),

    'conversations.fork': (input, caller) => {
      const { conversationId, ...body } = input
      const forkOpts = normalizeConversationForkBody(body as Parameters<typeof normalizeConversationForkBody>[0])
      const ownedBy = forkOpts.ownedBy ?? (caller.forkDefaultsToHuman ? 'human' : undefined)
      return conversations.forkConversation(conversationId as number, { ...forkOpts, ...(ownedBy !== undefined ? { ownedBy } : {}) })
    },

    'conversations.delete': acknowledge(mutate(() => undefined, (id, _, access, caller) =>
      conversations.deleteConversation(id, {
        ...commitOptions(access),
        ...(caller.conversationId !== undefined ? { callerId: caller.conversationId } : {}),
      }), 'delete')),

    'conversations.bulk_delete': (input, caller) => conversations.deleteConversations(input.ids as number[], caller.conversationId, input.expectedArchived as boolean | undefined),

    'conversations.artifacts_list': async (input) => {
      const artifacts = await deps.artifacts.list(input.conversationId as number)
      return artifacts.map(({ path: _path, ...metadata }) => metadata)
    },
  }
}
