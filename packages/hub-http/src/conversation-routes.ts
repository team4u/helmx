/**
 * Conversation domain routes: /api/conversations (list/create/detail/update/delete/input/
 * withdraw/abort/reset/compact/fork/entries/:entryId/artifacts/bulk-delete), /api/asks
 * (approval queue), and /api/search (full-text index search).
 *
 * JSON endpoints are compiled from `@helmx/protocol` `CONVERSATION_CORE_OPERATIONS` /
 * `ASK_CORE_OPERATIONS` via `createCoreOperationRouter` and execute the kernel's conversation / ask
 * command tables — the same execution behind `core:conversations.*` / `core:asks.*` actions — so this
 * adapter only adds HTTP shaping (strict `?wait=1`, 202 vs 200 on submissions). Binary/streaming
 * workspace file reads (`GET /:id/files/content`) and artifact uploads (`POST /:id/artifacts`) stay
 * outside `CORE_OPERATIONS`.
 */
import { ASK_CORE_OPERATIONS, CONVERSATION_CORE_OPERATIONS } from '@helmx/protocol'
import {
  createAskCommands,
  createConversationCommands,
  parseAskAnswerBody,
  parseIdParam,
  ValidationError,
  type ArtifactService,
  type AskCommandsDeps,
  type ConversationCommandsDeps,
  type ConversationService,
  type CoreOperationCommand,
} from '@helmx/kernel'
import {
  bindCoreOperationCommands,
  coreOperationResponse,
  createCoreOperationRouter,
  httpOperationCaller,
  type CoreOperationHttpHandlerContext,
  type CoreOperationHttpHandlerObject,
} from './core-operation-router.js'
import { buildContentDisposition, type JsonRedactor } from './http-utils.js'
import {
  dispatchOrNotFound,
  methodNotAllowed,
  parseOptionalBooleanFlag,
  type RouteContext,
} from './route-context.js'
import { postConversationArtifact } from './asset-routes.js'

export interface ConversationRoutesTarget extends ConversationCommandsDeps, AskCommandsDeps {
  readonly conversations: ConversationCommandsDeps['conversations'] &
    Pick<ConversationService, 'readConversationFile'>
  readonly artifacts: ConversationCommandsDeps['artifacts'] & Pick<ArtifactService, 'writeUploaded'>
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

/** `?wait=1` answers 200 with the completed turn instead of the 202 `{ submissionId }` acknowledgement. */
function strictWaitHandler(command: CoreOperationCommand): CoreOperationHttpHandlerObject {
  return {
    validate: validateStrictWaitQuery,
    handle: async (input, ctx) => {
      const result = await command(input, httpOperationCaller(ctx))
      return input.wait === true ? coreOperationResponse({ status: 200, body: result }) : result
    },
  }
}

const dispatchConversationJsonRoutes = createCoreOperationRouter(CONVERSATION_PATH_OPERATIONS, (kernel: ConversationRoutesTarget) => {
  const commands = createConversationCommands(kernel)
  return {
    ...bindCoreOperationCommands(commands),
    'conversations.send': strictWaitHandler(commands['conversations.send']),
    'conversations.continue': strictWaitHandler(commands['conversations.continue']),
  }
})

export async function handleConversationsDomain(
  ctx: RouteContext,
  kernel: ConversationRoutesTarget,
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

const dispatchAsksJsonRoutes = createCoreOperationRouter(ASK_CORE_OPERATIONS, (kernel: AskCommandsDeps) => {
  const commands = createAskCommands(kernel)
  return {
    ...bindCoreOperationCommands(commands),
    // The HTTP body keeps its historical object-assignment clone of `answers` (an own `__proto__` key drops);
    // approval, self-approval guard and CAS execute in the shared command.
    'asks.answer': (input, ctx) =>
      commands['asks.answer']({ ...input, ...parseAskAnswerBody(ctx.body) }, httpOperationCaller(ctx)),
  }
})

export async function handleAsksDomain(
  ctx: RouteContext,
  kernel: AskCommandsDeps,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return dispatchOrNotFound(dispatchAsksJsonRoutes, kernel, ctx, redactor)
}

// ---------------------------------------------------------------------------
// /api/search
// ---------------------------------------------------------------------------

const dispatchSearchJsonRoutes = createCoreOperationRouter(SEARCH_OPERATIONS, (kernel: Pick<ConversationRoutesTarget, 'conversations' | 'artifacts'>) => {
  const { 'conversations.search': search } = bindCoreOperationCommands(createConversationCommands(kernel))
  return { 'conversations.search': search }
})

export async function handleSearchDomain(
  ctx: RouteContext,
  kernel: Pick<ConversationRoutesTarget, 'conversations' | 'artifacts'>,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return dispatchOrNotFound(dispatchSearchJsonRoutes, kernel, ctx, redactor)
}
