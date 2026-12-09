/**
 * Conversation domain routes: /api/conversations (list/create/detail/update/delete/input/
 * withdraw/abort/reset/compact/fork/entries/:entryId/artifacts/bulk-delete), /api/asks
 * (approval queue), and /api/search (full-text index search).
 *
 * JSON endpoints are compiled from `@helmx/protocol` `CONVERSATION_CORE_OPERATIONS` /
 * `ASK_CORE_OPERATIONS` via `createCoreOperationRouter`; binary/streaming workspace file reads
 * (`GET /:id/files/content`) and artifact uploads (`POST /:id/artifacts`) stay outside
 * `CORE_OPERATIONS`.
 */
import {
  ASK_CORE_OPERATIONS,
  CONVERSATION_CORE_OPERATIONS,
  type AskStatus,
  type ConversationOwnership,
  type ConversationSearchOptions,
} from '@helmx/protocol'
import {
  assertConversationExpectedStateSeq,
  assertNotSelfConversationId,
  normalizeConversationListFilter,
  normalizeConversationSearchInput,
  parseAskAnswerBody,
  parseConversationCompactBody,
  parseConversationForkBody,
  parseConversationInit,
  parseConversationPatchWithGuard,
  parseConversationPromoteBody,
  parseConversationResetBody,
  parseConversationRuntimeModelWithGuard,
  parseConversationWithdrawBody,
  parseGuardedStateSeqBody,
  parseIdParam,
  parseInputBody,
  resolveHttpCreateForkOwnership,
  ValidationError,
  type ArtifactService,
  type AskService,
  type ConversationService,
} from '@helmx/kernel'
import { coreOperationResponse, createCoreOperationRouter, type CoreOperationHttpHandlerContext } from './core-operation-router.js'
import { buildContentDisposition, type JsonRedactor } from './http-utils.js'
import {
  assertPort,
  dispatchOrNotFound,
  methodNotAllowed,
  parseOptionalBooleanFlag,
  type RouteContext,
} from './route-context.js'
import { postConversationArtifact } from './asset-routes.js'

export interface ConversationRoutesTarget {
  readonly conversations: Pick<
    ConversationService,
    | 'listConversations'
    | 'createConversation'
    | 'deleteConversations'
    | 'getConversationDetail'
    | 'updateConversation'
    | 'deleteConversation'
    | 'submitInput'
    | 'continueConversation'
    | 'waitForInput'
    | 'abortConversation'
    | 'resetConversation'
    | 'compactConversation'
    | 'forkConversation'
    | 'search'
  > &
    Partial<
      Pick<
        ConversationService,
        | 'getConversation'
        | 'getConversationEntry'
        | 'withdrawQueuedInput'
        | 'promoteQueuedInput'
        | 'readConversationFile'
        | 'setConversationRuntimeModel'
        | 'setConversationRuntimeModelGuarded'
        | 'updateConversationGuarded'
        | 'deleteConversationGuarded'
        | 'deleteConversationsGuarded'
        | 'submitInputGuarded'
        | 'continueConversationGuarded'
        | 'withdrawQueuedInputGuarded'
        | 'promoteQueuedInputGuarded'
        | 'abortConversationGuarded'
        | 'resetConversationGuarded'
        | 'compactConversationGuarded'
      >
    >
  readonly artifacts: Pick<ArtifactService, 'list' | 'writeUploaded'>
  readonly asks: Pick<AskService, 'listAsks' | 'answerAsk' | 'cancelAsk'> &
    Partial<Pick<AskService, 'getAsk'>>
}

type SearchOperation = Extract<(typeof CONVERSATION_CORE_OPERATIONS)[number], { key: 'conversations.search' }>
type ConversationPathOperation = Exclude<(typeof CONVERSATION_CORE_OPERATIONS)[number], SearchOperation>

const CONVERSATION_PATH_OPERATIONS: readonly ConversationPathOperation[] =
  CONVERSATION_CORE_OPERATIONS.filter((op): op is ConversationPathOperation => op.key !== 'conversations.search')

const SEARCH_OPERATIONS: readonly SearchOperation[] =
  CONVERSATION_CORE_OPERATIONS.filter((op): op is SearchOperation => op.key === 'conversations.search')

function validateStrictWaitQuery(
  _input: Record<string, unknown>,
  ctx: CoreOperationHttpHandlerContext,
): void {
  // Strict ?wait=1|true policy: reject '0'/'false'/any other value with 400 (unlike general boolean flags).
  const rawWait = ctx.route.url.searchParams.get('wait')
  if (rawWait !== null && rawWait !== '1' && rawWait !== 'true') {
    throw new ValidationError('wait must be 1 (e.g. ?wait=1)')
  }
}

async function respondSubmissionOrWait(
  kernel: Pick<ConversationRoutesTarget, 'conversations'>,
  conversationId: number,
  submissionId: string,
  wait: boolean,
  signal: AbortSignal,
) {
  if (!wait) return coreOperationResponse({ status: 202, body: { submissionId } })
  return coreOperationResponse({
    status: 200,
    body: await kernel.conversations.waitForInput(conversationId, submissionId, signal),
  })
}

function processCallerConversationId(ctx: CoreOperationHttpHandlerContext): number | undefined {
  return ctx.route.authKind === 'process' ? ctx.route.processScope?.conversationId : undefined
}

/**
 * Pre-check a caller-supplied CAS precondition (`expectedStateSeq`) and return the commit-point guard the
 * service re-runs inside its mutation window. `undefined` only when the caller sent no precondition: a host
 * without the `getConversation` read port cannot verify one, so the request is refused explicitly (501)
 * instead of committing unguarded while the caller believes the write was CAS-protected.
 */
function prepareExpectedStateSeqAssert(
  conversations: ConversationRoutesTarget['conversations'],
  id: number,
  expectedStateSeq: number | undefined,
): (() => void) | undefined {
  if (expectedStateSeq === undefined) return undefined
  assertPort(conversations.getConversation, 'current runtime does not support expectedStateSeq verification (getConversation port missing)')
  const getConversation = conversations.getConversation.bind(conversations)
  const assertSeq = (): void => {
    assertConversationExpectedStateSeq(getConversation, id, expectedStateSeq)
  }
  assertSeq()
  return assertSeq
}

function runGuardedConversationMutation<TParsed extends { expectedStateSeq?: number }, TResult>(
  kernel: Pick<ConversationRoutesTarget, 'conversations'>,
  input: Record<string, unknown>,
  ctx: CoreOperationHttpHandlerContext,
  parse: (body: Record<string, unknown>) => TParsed,
  invoke: (id: number, parsed: TParsed, opts: { assertBeforeCommit?: () => void }) => TResult,
  selfActionId?: 'delete' | 'continue' | 'abort' | 'reset',
): TResult {
  const id = input.conversationId as number
  if (selfActionId !== undefined) {
    assertNotSelfConversationId(processCallerConversationId(ctx), id, `core:conversations.${selfActionId}`, { actionId: selfActionId })
  }
  const parsed = parse(ctx.body)
  return invoke(id, parsed, { assertBeforeCommit: prepareExpectedStateSeqAssert(kernel.conversations, id, parsed.expectedStateSeq) })
}

const dispatchConversationJsonRoutes = createCoreOperationRouter(CONVERSATION_PATH_OPERATIONS, (kernel: Pick<ConversationRoutesTarget, 'conversations' | 'artifacts'>) => ({
    'conversations.list': (input) =>
      kernel.conversations.listConversations(normalizeConversationListFilter(input)),

    'conversations.create': (_input, ctx) => {
      const { rest, ownedBy } = resolveHttpCreateForkOwnership(ctx.body)
      const init = parseConversationInit(rest)
      return kernel.conversations.createConversation(
        ownedBy !== undefined ? { ...init, ownedBy } : init,
      )
    },

    'conversations.bulk_delete': (input, ctx) => {
      const ids = input.ids as number[]
      const callerConversationId = processCallerConversationId(ctx)
      for (const id of ids) {
        assertNotSelfConversationId(callerConversationId, id, 'core:conversations.bulk_delete', {
          actionId: 'bulk_delete',
        })
      }
      return kernel.conversations.deleteConversations(ids)
    },

    'conversations.get': (input) => {
      const opts: { limit?: number; turns?: number; cursor?: string; view?: 'full' | 'compact' } = {}
      if (input.limit !== undefined) opts.limit = input.limit as number
      if (input.turns !== undefined) opts.turns = input.turns as number
      if (input.cursor !== undefined) opts.cursor = input.cursor as string
      if (input.view !== undefined) opts.view = input.view as 'full' | 'compact'
      return kernel.conversations.getConversationDetail(input.conversationId as number, opts)
    },

    // `assertBeforeCommit` is always forwarded: every service method treats `undefined` as "no guard",
    // so the optional-property shape needs no per-call branching.
    'conversations.update': (input, ctx) =>
      runGuardedConversationMutation(kernel, input, ctx, parseConversationPatchWithGuard, (id, { patch }, opts) =>
        kernel.conversations.updateConversation(id, patch, opts),
      ),

    'conversations.runtime_model': (input, ctx) =>
      runGuardedConversationMutation(kernel, input, ctx, (body) => {
        const parsed = parseConversationRuntimeModelWithGuard(body)
        const run = kernel.conversations.setConversationRuntimeModel
        assertPort(run, 'current runtime does not support setConversationRuntimeModel')
        return { ...parsed, run: run.bind(kernel.conversations) }
      }, (id, { target, run }, opts) => run(id, target, opts)),

    'conversations.delete': async (input, ctx) => {
      await runGuardedConversationMutation(kernel, input, ctx, parseGuardedStateSeqBody, (id, _p, opts) =>
        kernel.conversations.deleteConversation(id, opts), 'delete')
      return { ok: true }
    },

    'conversations.entry': (input) => {
      assertPort(kernel.conversations.getConversationEntry, 'current runtime does not support reading a single entry')
      return kernel.conversations.getConversationEntry(input.conversationId as number, input.entryId as number)
    },

    'conversations.send': {
      validate: validateStrictWaitQuery,
      handle: async (input, ctx) => {
        const id = input.conversationId as number
        const wait = input.wait === true
        const {
          text,
          whenBusy,
          whenPendingAsk,
          origin,
          meta,
          attachments,
          references,
          replaceFromEntryId,
          model,
          thinkingLevel,
          modelScope,
          expectedStateSeq,
        } = parseInputBody(ctx.body)
        const assertBeforeCommit = prepareExpectedStateSeqAssert(kernel.conversations, id, expectedStateSeq)
        const effectiveOrigin = ctx.route.authKind === 'process' ? 'agent' : origin
        const { submissionId } = await kernel.conversations.submitInput(id, text, {
          ...(effectiveOrigin !== undefined ? { origin: effectiveOrigin } : {}),
          ...(whenBusy !== undefined ? { whenBusy } : {}),
          ...(whenPendingAsk !== undefined ? { whenPendingAsk } : {}),
          ...(meta !== undefined ? { meta } : {}),
          ...(attachments !== undefined ? { attachments } : {}),
          ...(references !== undefined ? { references } : {}),
          ...(replaceFromEntryId !== undefined ? { replaceFromEntryId } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
          ...(modelScope !== undefined ? { modelScope } : {}),
          ...(assertBeforeCommit !== undefined ? { assertBeforeCommit } : {}),
        })
        return respondSubmissionOrWait(kernel, id, submissionId, wait, ctx.route.request.signal)
      },
    },

    'conversations.continue': {
      validate: validateStrictWaitQuery,
      handle: async (input, ctx) => {
        const { submissionId } = await runGuardedConversationMutation(
          kernel, input, ctx, parseGuardedStateSeqBody,
          (id, _p, opts) => kernel.conversations.continueConversation(id, opts), 'continue',
        )
        return respondSubmissionOrWait(kernel, input.conversationId as number, submissionId, input.wait === true, ctx.route.request.signal)
      },
    },

    'conversations.withdraw': (input, ctx) =>
      runGuardedConversationMutation(kernel, input, ctx, (body) => {
        const parsed = parseConversationWithdrawBody(body)
        const run = kernel.conversations.withdrawQueuedInput
        assertPort(run, 'current runtime does not support withdrawing queued input')
        return { ...parsed, run: run.bind(kernel.conversations) }
      }, (id, { submissionId, run }, opts) => run(id, { submissionId }, opts)),

    'conversations.promote': (input, ctx) =>
      runGuardedConversationMutation(kernel, input, ctx, (body) => {
        const parsed = parseConversationPromoteBody(body)
        const run = kernel.conversations.promoteQueuedInput
        assertPort(run, 'current runtime does not support promoting queued input')
        return { ...parsed, run: run.bind(kernel.conversations) }
      }, (id, { submissionId, run }, opts) => run(id, { submissionId }, opts)),

    'conversations.abort': async (input, ctx) => {
      await runGuardedConversationMutation(kernel, input, ctx, parseGuardedStateSeqBody, (id, _p, opts) =>
        kernel.conversations.abortConversation(id, opts), 'abort')
      return { ok: true }
    },

    'conversations.reset': (input, ctx) =>
      runGuardedConversationMutation(kernel, input, ctx, parseConversationResetBody, (id, { handoff }, opts) =>
        kernel.conversations.resetConversation(id, handoff !== undefined ? { handoff } : undefined, opts), 'reset',
      ),

    'conversations.compact': (input, ctx) =>
      runGuardedConversationMutation(kernel, input, ctx, parseConversationCompactBody, (id, { instructions }, opts) =>
        kernel.conversations.compactConversation(id, instructions !== undefined ? { instructions } : undefined, opts),
      ),

    'conversations.fork': (input, ctx) => {
      const authKind = ctx.route.authKind ?? 'user'
      const { rest, ownedBy } = resolveHttpCreateForkOwnership(ctx.body)
      const forkOpts = parseConversationForkBody(rest)
      // Human HTTP/CLI forks (`authKind === 'user'`) default to `'human'` when `ownedBy` is omitted;
      // process tokens inherit the source conversation's `ownedBy` when omitted (and both honor explicit `ownedBy`).
      const effectiveOwnedBy = ownedBy ?? (authKind === 'user' ? 'human' : undefined)
      return kernel.conversations.forkConversation(
        input.conversationId as number,
        effectiveOwnedBy !== undefined ? { ...forkOpts, ownedBy: effectiveOwnedBy } : forkOpts,
      )
    },

    'conversations.artifacts_list': (input) =>
      kernel.artifacts.list(input.conversationId as number),
  }))

export async function handleConversationsDomain(
  ctx: RouteContext,
  kernel: Pick<ConversationRoutesTarget, 'conversations' | 'artifacts'>,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  const { method, segments } = ctx
  const second = segments[1]
  const third = segments[2]
  const fourth = segments[3]

  // Binary/streaming routes outside CORE_OPERATIONS:
  if (second !== undefined && third === 'artifacts' && fourth === undefined && method === 'POST') {
    const id = parseIdParam(second)
    return postConversationArtifact(ctx, kernel, id, redactor)
  }
  if (second !== undefined && third === 'files' && fourth === 'content' && ctx.segments[4] === undefined) {
    if (method !== 'GET') return methodNotAllowed(redactor, method)
    const id = parseIdParam(second)
    const rawPath = ctx.url.searchParams.get('path')
    if (rawPath === null || rawPath.trim() === '') {
      throw new ValidationError('path query parameter cannot be empty')
    }
    const rawScopeHeader = ctx.request.headers.get('x-helmx-file-scope')?.trim().toLowerCase()
    if (rawScopeHeader !== undefined && rawScopeHeader !== '' && rawScopeHeader !== 'workspace' && rawScopeHeader !== 'node') {
      throw new ValidationError("x-helmx-file-scope header must be 'workspace' or 'node'")
    }
    const scope = rawScopeHeader === 'node' ? 'node' : 'workspace'
    const inline = parseOptionalBooleanFlag(ctx.url, 'inline') === true
    assertPort(kernel.conversations.readConversationFile, 'current runtime does not support reading conversation workspace files')
    const result = await kernel.conversations.readConversationFile(id, rawPath, {
      scope,
      ...(ctx.authKind !== undefined ? { authKind: ctx.authKind } : {}),
      signal: ctx.request.signal,
    })
    const headers: Record<string, string> = {
      'content-type': result.mimeType,
      'content-length': String(result.bytes.byteLength),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-disposition': buildContentDisposition(result.name, inline),
      'x-helmx-resolved-path': encodeURIComponent(result.resolvedPath),
      'x-helmx-inside-cwd': result.insideCwd ? '1' : '0',
      'access-control-expose-headers': 'x-helmx-resolved-path,x-helmx-inside-cwd,x-helmx-workspace-path',
    }
    if (result.insideCwd && result.workspacePath !== undefined) {
      headers['x-helmx-workspace-path'] = encodeURIComponent(result.workspacePath)
    }
    if (inline && (result.mimeType.startsWith('text/html') || result.mimeType.startsWith('image/svg+xml'))) {
      headers['content-security-policy'] = 'sandbox'
    }
    return new Response(result.bytes as unknown as BodyInit, { headers })
  }

  return dispatchOrNotFound(dispatchConversationJsonRoutes, kernel, ctx, redactor)
}

// ---------------------------------------------------------------------------
// /api/asks (approval queue, belongs to conversation domain alongside conversations)
// ---------------------------------------------------------------------------

const dispatchAsksJsonRoutes = createCoreOperationRouter(ASK_CORE_OPERATIONS, (kernel: Pick<ConversationRoutesTarget, 'asks'>) => ({
    'asks.list': (input) => {
      const conversationId = input.conversationId as number | undefined
      const status = input.status as AskStatus | undefined
      if (conversationId === undefined && status === undefined) {
        return kernel.asks.listAsks()
      }
      return kernel.asks.listAsks({
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(status !== undefined ? { status } : {}),
      })
    },

    'asks.answer': async (input, ctx) => {
      const askId = input.id as string
      const callerConversationId = processCallerConversationId(ctx)
      if (callerConversationId !== undefined) {
        const ask =
          kernel.asks.getAsk !== undefined
            ? kernel.asks.getAsk(askId)
            : kernel.asks.listAsks().find((item) => item.id === askId)
        if (ask !== undefined) {
          assertNotSelfConversationId(callerConversationId, ask.conversationId, 'core:asks.answer', {
            actionId: 'answer',
            askId,
          })
        }
      }
      const { answers, expectedStateSeq } = parseAskAnswerBody(ctx.body)
      await kernel.asks.answerAsk(askId, answers, expectedStateSeq)
      return { ok: true }
    },

    'asks.cancel': async (input) => {
      await kernel.asks.cancelAsk(input.id as string)
      return { ok: true }
    },
  }))

export async function handleAsksDomain(
  ctx: RouteContext,
  kernel: Pick<ConversationRoutesTarget, 'asks'>,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return dispatchOrNotFound(dispatchAsksJsonRoutes, kernel, ctx, redactor)
}

// ---------------------------------------------------------------------------
// /api/search
// ---------------------------------------------------------------------------

const dispatchSearchJsonRoutes = createCoreOperationRouter(SEARCH_OPERATIONS, (kernel: { readonly conversations: Pick<ConversationService, 'search'> }) => ({
    'conversations.search': (input) => {
      const rawOptions: ConversationSearchOptions = {
        ...(input.conversationId !== undefined ? { conversationId: input.conversationId as number } : {}),
        ...(input.profileId !== undefined ? { profileId: input.profileId as string } : {}),
        ...(input.ownedBy !== undefined ? { ownedBy: input.ownedBy as ConversationOwnership } : {}),
        ...(input.topLevelOnly !== undefined ? { topLevelOnly: input.topLevelOnly as boolean } : {}),
        ...(input.tag !== undefined ? { tag: input.tag as string } : {}),
        ...(input.updatedAfter !== undefined ? { updatedAfter: input.updatedAfter as number } : {}),
        ...(input.updatedBefore !== undefined ? { updatedBefore: input.updatedBefore as number } : {}),
        ...(input.limit !== undefined ? { limit: input.limit as number } : {}),
        ...(input.offset !== undefined ? { offset: input.offset as number } : {}),
        ...(input.maxPerConversation !== undefined
          ? { maxPerConversation: input.maxPerConversation as number }
          : {}),
      }
      const { query, options } = normalizeConversationSearchInput(
        input.q,
        Object.keys(rawOptions).length > 0 ? rawOptions : undefined,
      )
      return options !== undefined
        ? kernel.conversations.search(query, options)
        : kernel.conversations.search(query)
    },
  }))

export async function handleSearchDomain(
  ctx: RouteContext,
  kernel: { readonly conversations: Pick<ConversationService, 'search'> },
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return dispatchOrNotFound(dispatchSearchJsonRoutes, kernel, ctx, redactor)
}
