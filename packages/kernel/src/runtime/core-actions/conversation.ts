/**
 * `core:conversations` commands shared by `core:conversations.*` actions and `/api/conversations` + `/api/search` routes.
 */
import { omitUndefined, CONVERSATION_CORE_OPERATIONS, HelmxError, type ConversationInputAdmission, type ConversationTreeQuery, type ConversationTreeQueryResult, type ConversationWithdrawRequest, type MaybePromise } from '@helmx/protocol'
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
import type { PluginHost } from '../../plugins/plugin-host.js'
import type { ConversationService } from '../conversation-service.js'
import type { CoreOperationCaller, CoreOperationCommand, CoreOperationCommands } from './index.js'

export type ConversationCommandsDeps = {
  readonly conversations: Pick<
    ConversationService,
    | 'listConversationPage'
    | 'getConversation'
    | 'guardConversationRead'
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
  readonly queryConversationTrees: (input: ConversationTreeQuery) => Promise<ConversationTreeQueryResult>
}

const SCOPED_UPDATE_FIELDS = ['tags', 'pinned', 'unread', 'clearError', 'model', 'thinkingLevel']

type MutationInput = { conversationId: number; expectedStateSeq?: number; expectedScope?: string | string[] }
type MutationAccess = ConversationMutationAccess & { assertScope?: () => number }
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
  plugins: Pick<PluginHost, 'assertConversationGroupScope'>,
): CoreOperationCommands<typeof CONVERSATION_CORE_OPERATIONS> {
  const { conversations } = deps
  const read = async <T>(id: number, load: () => MaybePromise<T>) => {
    const assertRead = conversations.guardConversationRead(id)
    const result = await load()
    assertRead()
    return result
  }
  const mutate = <T>(
    prepare: (body: Record<string, unknown>) => T,
    run: (id: number, value: T, access: MutationAccess, caller: CoreOperationCaller) => MaybePromise<unknown>,
    selfAction?: SelfMutationAction,
  ): CoreOperationCommand<MutationInput> => (mutation, caller) => {
    if (selfAction !== undefined) {
      assertNotSelfConversationId(caller.conversationId, mutation.conversationId, `core:conversations.${selfAction}`, { actionId: selfAction })
    }
    const { conversationId, expectedStateSeq, expectedScope, ...body } = mutation
    const value = prepare(body)
    const access = resolveConversationMutationAccess({ conversations }, conversationId, { expectedStateSeq })
    const assertScope = expectedScope === undefined ? undefined : () => {
      let root = conversationId
      for (const scope of typeof expectedScope === 'string' ? [expectedScope] : expectedScope) {
        root = plugins.assertConversationGroupScope(conversationId, scope)
      }
      return root
    }
    return run(conversationId, value, { ...access, assertScope }, caller)
  }
  const commitOptions = ({ assertExpectedStateSeq }: ConversationMutationAccess, assertScope?: () => void) =>
    assertScope ? { assertBeforeCommit: () => { assertExpectedStateSeq?.(); assertScope() } }
      : assertExpectedStateSeq === undefined ? {} : { assertBeforeCommit: assertExpectedStateSeq }
  const queued = fromValidated((body: ConversationWithdrawRequest) => body)
  const submitWith = (
    normalize: (body: Record<string, unknown>) => ReturnType<typeof normalizeInputBody> | ReturnType<typeof normalizeRewriteBody>,
    selfAction?: 'rewrite',
  ): CoreOperationCommand<MutationInput & { requestId?: string; verifyOnly?: boolean; wait?: boolean }> =>
    async ({ conversationId: id, expectedStateSeq, requestId, verifyOnly, wait, ...body }, caller) => {
      if (verifyOnly && !requestId) throw new HelmxError('validation_error', 'verifyOnly requires requestId', 400)
      if (selfAction) assertNotSelfConversationId(caller.conversationId, id, 'core:conversations.rewrite', { actionId: selfAction })
      const parsed = normalize(body)
      // A replay may itself have advanced the watermark. Keyed sends check CAS inside admission after lookup.
      if (requestId === undefined) resolveConversationMutationAccess({ conversations }, id, { expectedStateSeq })
      if (wait === true && caller.conversationId === id) {
        throw new HelmxError('self_wait_forbidden', `conversation ${id} cannot wait for its own input to finish`, 409, { conversationId: id })
      }
      const { text, ...options } = parsed
      const admission = await conversations.submitInput(id, text, {
        ...options,
        ...(caller.agentOrigin ? { origin: 'agent' } as const : {}),
        ...(requestId !== undefined ? { clientRequestId: requestId } : {}),
        ...(verifyOnly && { verifyOnly }),
        ...(expectedStateSeq !== undefined ? { expectedStateSeq } : {}),
      })
      return settleSubmission(deps, caller, id, admission, wait)
    }
  const acknowledge = (command: CoreOperationCommand<MutationInput>): CoreOperationCommand<MutationInput> => async (input, caller) => {
    await command(input, caller)
    return { ok: true }
  }
  return {
    'conversations.search': (input) => {
      const { q, ...rest } = input
      const options = omitUndefined(rest)
      return conversations.search(q, Object.keys(options).length > 0 ? options : undefined)
    },

    'conversations.list': (input) => conversations.listConversationPage(input),

    'conversations.query': (input) => deps.queryConversationTrees(input),

    'conversations.get': (input) => {
      const { conversationId, view = 'compact', ...page } = input
      return read(conversationId, () => view === 'summary' ? conversations.getConversation(conversationId)
        : conversations.getConversationDetail(conversationId, { ...omitUndefined(page), view }))
    },

    'conversations.entry': ({ conversationId, entryId }) => read(conversationId, () => conversations.getConversationEntry(conversationId, entryId)),

    'conversations.queued_input': ({ conversationId, submissionId }) => read(conversationId, async () => (await conversations.readQueuedInput(conversationId, submissionId)) ?? null),

    'conversations.grep': (options, caller) => {
      const query = options.conversationIds === undefined && caller.conversationId !== undefined
        ? { ...options, conversationIds: [caller.conversationId], afterResetOnly: options.afterResetOnly ?? true }
        : options
      return conversations.grepConversation(query, caller.signal)
    },

    'conversations.create': (input, caller) => conversations.createConversation(normalizeConversationInit(input), caller.agentOrigin ? 'agent' : 'human'),

    'conversations.update': mutate(fromValidated(normalizeConversationPatch), (id, patch, access) => {
      if (access.assertScope && Object.keys(patch).some(key => !SCOPED_UPDATE_FIELDS.includes(key))) {
        throw new HelmxError('validation_error', `expectedScope only supports updates to ${SCOPED_UPDATE_FIELDS.join(', ')}`, 400)
      }
      return conversations.updateConversation(id, patch, commitOptions(access, access.assertScope))
    }),

    'conversations.runtime_model': mutate(fromValidated(normalizeConversationRuntimeModelBody), (id, target, access) =>
      conversations.setConversationRuntimeModel(id, target, commitOptions(access))),

    'conversations.send': submitWith(fromValidated(normalizeInputBody)),
    'conversations.rewrite': submitWith(fromValidated(normalizeRewriteBody), 'rewrite'),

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
      const forkOpts = normalizeConversationForkBody(body)
      const ownedBy = forkOpts.ownedBy ?? (caller.forkDefaultsToHuman ? 'human' : undefined)
      return conversations.forkConversation(conversationId, { ...forkOpts, ...(ownedBy !== undefined ? { ownedBy } : {}) })
    },

    'conversations.delete': acknowledge(mutate(() => undefined, (id, _, access, caller) =>
      conversations.deleteConversation(id, {
        ...commitOptions(access),
        assertScope: access.assertScope,
        ...(caller.conversationId !== undefined ? { callerId: caller.conversationId } : {}),
      }), 'delete')),

    'conversations.bulk_delete': (input, caller) => {
      const { ids, expectedArchived, expectedSubtrees, expectedScope } = input
      const assertScope = expectedScope === undefined ? undefined : (id: number) => plugins.assertConversationGroupScope(id, expectedScope)
      return conversations.deleteConversations(ids, caller.conversationId, expectedArchived, expectedSubtrees, assertScope)
    },

    'conversations.artifacts_list': ({ conversationId }) => read(conversationId, async () => {
      const artifacts = await deps.artifacts.list(conversationId)
      return artifacts.map(({ path: _path, ...metadata }) => metadata)
    }),
  }
}
