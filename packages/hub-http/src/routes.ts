/**
 * Core API router: compiles ONE `CoreOperationRouter` over `CORE_OPERATIONS` and dispatches
 * special binary/streaming/SSE/plugin/MCP endpoints alongside it.
 */
import { FileNotFoundError } from '@helmx/env-io'
import type { NodeForwardService } from '@helmx/envfabric'
import {
  CORE_OPERATIONS,
  contentReferences,
  HelmxError,
  omitUndefined,
  pickDefinedFields,
  type CoreRpcContract,
  type MaybePromise,
  type NodeIssuedToken,
  type ProcessTokenScope,
} from '@helmx/protocol'
import {
  createCoreCommands,
  createProfileReplaceCommand,
  ForwardSessionNotFoundError,
  parseIdParam,
  requireHttpUrl,
  requireIdParam,
  requireUtf16LengthAtMost,
  ValidationError,
  type AccountPort,
  type ArtifactService,
  type AskCommandsDeps,
  type ConversationCommandsDeps,
  type ConversationService,
  type EventHub,
  type EventResumeCredentials,
  type ModelCommandsDeps,
  type NodeCommandsDeps,
  type NodeManager,
  type PluginHost,
  type PreferenceCommandsDeps,
  type ProcessTokenAuthority,
  type ProfileCommandsDeps,
  type ProviderCommandsDeps,
  type ProviderKeyStore,
  type SecretStash,
  type SkillCommandsDeps,
  type TemplateCommandsDeps,
} from '@helmx/kernel'
import {
  createCoreOperationRouter,
  type CoreOperationHttpHandlerFn,
} from './core-operation-router.js'
import {
  bearerToken,
  decodeSegment,
  errorResponse,
  isSetupOriginAllowed,
  jsonOk,
  routeNotFound,
  type JsonRedactor,
  type ProductRouteHandler,
  type RouteContext,
} from './http-utils.js'
import { assertHubRead, assertReadable, eventDeliveryGuard, treeConversationIds } from './conversation-access.js'
import { handleMcpDomain } from './mcp.js'
import { handleActionsDomain, handlePluginSpecialRoute, type PluginRoutesTarget } from './plugin-routes.js'
import { assertProcessAuth } from './process-auth.js'
import {
  getConversationFile,
  getNodeForwardEvents,
  handleArtifactsDomain,
  handleEnvExecDomain,
  handleSessionDocsDomain,
  postConversationArtifact,
  postNodeForward,
  type ConversationArtifactUploadTarget,
  type SessionDocRoutesTarget,
} from './special-routes.js'
import { DEFAULT_KEEPALIVE_MS, eventStreamResponse, resolveMaxPendingBytes, type SseTransportOptions } from './sse.js'

export type HttpEventHub = Pick<EventHub, 'openStream'>
export type VerifiedTokenAuth = { readonly kind: 'user'; readonly scope?: undefined } | { readonly kind: 'process'; readonly scope?: ProcessTokenScope }
export interface AuthRoutesTarget { readonly auth?: AccountPort; readonly processTokens?: Pick<ProcessTokenAuthority, 'verify'> }
export interface ConversationRoutesTarget extends ConversationCommandsDeps, AskCommandsDeps, ConversationArtifactUploadTarget {
  readonly conversations: ConversationCommandsDeps['conversations'] & Pick<ConversationService, 'readConversationFile' | 'watchConversationFile'>
  readonly artifacts: ConversationCommandsDeps['artifacts'] & Pick<ArtifactService, 'writeUploaded'>
}
export interface AssetRoutesTarget extends SkillCommandsDeps {
  readonly artifacts: Pick<ArtifactService, 'get' | 'readBufferForMetadata' | 'writeUploaded'>
  readonly conversations: Pick<ConversationService, 'getConversationDetail'>
}
export type { ConversationArtifactUploadTarget }
export type ProfileRoutesTarget = ProfileCommandsDeps & { readonly plugins: Pick<PluginHost, 'consumeCapability'> }
export type PreferenceRoutesTarget = PreferenceCommandsDeps
export type TemplateRoutesTarget = TemplateCommandsDeps
export type ModelRoutesTarget = ModelCommandsDeps & ProviderCommandsDeps & {
  readonly credentials: Pick<ProviderKeyStore, 'list' | 'set' | 'delete'>
}
export interface NodeRoutesTarget extends NodeCommandsDeps {
  readonly nodes: NodeCommandsDeps['nodes'] & Pick<NodeManager, 'execEnv'> & { issueNodeToken(nodeId: string, opts?: { hubUrl?: string }): Promise<NodeIssuedToken> }
  readonly nodeForward: NodeCommandsDeps['nodeForward'] & Pick<NodeForwardService, 'start' | 'onEvent' | 'onStopped' | 'acquireLease'>
  readonly stash?: Pick<SecretStash, 'redact'> & Partial<Pick<SecretStash, 'createStreamingRedactor'>>
}
export interface OmniboxRoutesTarget {
  readonly conversations: Pick<ConversationService, 'search'>
  readonly plugins: Pick<PluginHost, 'consumeCapability'>
  readonly stash?: Pick<SecretStash, 'redact'>
}
export type CoreRoutesTarget = AuthRoutesTarget & ConversationRoutesTarget & AssetRoutesTarget & ProfileRoutesTarget &
  PreferenceRoutesTarget & TemplateRoutesTarget & ModelRoutesTarget & NodeRoutesTarget & OmniboxRoutesTarget &
  PluginRoutesTarget & SessionDocRoutesTarget & {
    readonly events: HttpEventHub
    readonly plugins: Pick<PluginHost, 'withInvocation' | 'assertResourceAccess' | 'assertConversationAccess'>
  }
export interface HandleApiOptions { readonly authKind?: 'user' | 'process'; readonly processScope?: ProcessTokenScope; readonly sse?: Partial<SseTransportOptions> }

function requireAccount(kernel: AuthRoutesTarget): AccountPort {
  if (kernel.auth === undefined) throw new HelmxError('platform_unavailable', 'account service is not bound on this host; inject the default platform implementation (createPlatform) through KernelRuntimeOptions.platform', 501)
  return kernel.auth
}

export async function verifyBearerToken(kernel: AuthRoutesTarget, token: string): Promise<VerifiedTokenAuth | null> {
  if (typeof token !== 'string' || !token) return null
  const managed = kernel.processTokens?.verify(token) ?? { kind: 'not_process' }
  if (managed.kind === 'invalid') return null
  if (managed.kind === 'process') return managed.scope === undefined ? { kind: 'process' } : { kind: 'process', scope: managed.scope }
  return (await requireAccount(kernel).verifyToken(token)) === true ? { kind: 'user' } : null
}

function strictWaitHandler<T extends { conversationId: number; wait?: boolean }>(command: CoreOperationHttpHandlerFn<T>): CoreOperationHttpHandlerFn<T> {
  return async (input, ctx) => {
    const wait = ctx.route.url.searchParams.get('wait')
    if (wait !== null && wait !== '1' && wait !== 'true') throw new ValidationError('wait must be 1 (e.g. ?wait=1)')
    if (!input.wait) return command(input, ctx)
    const check = ctx.route.guardConversationRead(input.conversationId)
    const result = await command(input, ctx)
    check()
    return jsonOk(ctx.redactor, result)
  }
}

function forwardNotFoundAsResponse<T>(handler: CoreOperationHttpHandlerFn<T>): CoreOperationHttpHandlerFn<T> {
  return async (input, ctx) => {
    try { return await handler(input, ctx) } catch (error) {
      if (error instanceof ForwardSessionNotFoundError) return errorResponse(ctx.redactor, 404, 'not_found', 'forwarding session not found or already stopped')
      throw error
    }
  }
}

const dispatchCoreOperations = createCoreOperationRouter(CORE_OPERATIONS, (kernel: CoreRoutesTarget) => {
  const redact = kernel.stash ? (text: string) => kernel.stash!.redact(text) : undefined
  const commands = createCoreCommands(kernel, kernel.plugins, { redact })

  // Core commands already guard single-conversation reads. These routes also project other conversations.
  type ReadKey = 'conversations.list' | 'conversations.search' | 'conversations.query' | 'conversations.grep'
    | 'plugins.doc' | 'plugins.group_memberships' | 'asks.list' | 'omnibox.search' | 'omnibox.suggest'
    | 'profiles.read_resource' | 'skills.read' | 'skills.catalog'
  const reads: { [K in ReadKey]: CoreOperationHttpHandlerFn<CoreRpcContract[K]['input']> } = commands
  function read<K extends ReadKey>(
    key: K,
    targets: (input: CoreRpcContract[K]['input'], callerId?: number) => readonly number[] | 'hub',
    disclosed?: (result: CoreRpcContract[K]['output']) => Iterable<number>,
  ): CoreOperationHttpHandlerFn<CoreRpcContract[K]['input']> {
    const command = reads[key]
    return async (input, ctx) => {
      const scope = targets(input, ctx.conversationId)
      const checks = scope === 'hub' ? [] : [...new Set(scope)].map(ctx.route.guardConversationRead)
      if (scope === 'hub') assertHubRead(ctx.route, kernel.plugins)
      const result = await command(input, ctx)
      if (scope === 'hub') assertHubRead(ctx.route, kernel.plugins)
      for (const check of checks) check()
      if (disclosed) assertReadable(ctx.route, disclosed(result as CoreRpcContract[K]['output']))
      return result
    }
  }
  const single = ({ conversationId }: { conversationId?: number }) => conversationId === undefined ? [] : [conversationId]
  const scope = ({ conversationId }: { conversationId?: number }) => conversationId === undefined ? 'hub' as const : [conversationId]
  const hits = ({ hits }: { hits: { conversationId: number }[] }) => hits.map(hit => hit.conversationId)
  return {
    ...commands,
    'conversations.list': read('conversations.list', input => input.conversationIds ?? 'hub', page => page.conversations.map(c => c.id)),
    'conversations.query': read('conversations.query', () => 'hub', treeConversationIds),
    'conversations.search': read('conversations.search', input => input.conversationIds ?? scope(input), hits),
    'conversations.grep': read('conversations.grep', (input, callerId) => input.conversationIds ?? scope({ conversationId: callerId }), hits),
    'omnibox.search': read('omnibox.search', scope, result => result.messages.map(hit => hit.conversationId)),
    'omnibox.suggest': read('omnibox.suggest', single),
    'profiles.read_resource': read('profiles.read_resource', single),
    'skills.read': read('skills.read', single),
    'skills.catalog': read('skills.catalog', single),
    'plugins.doc': read('plugins.doc', single),
    'plugins.group_memberships': read('plugins.group_memberships', input => input.conversationIds),
    'asks.list': read('asks.list', scope, asks => asks.map(ask => ask.conversationId)),
    'conversations.send': strictWaitHandler(commands['conversations.send']),
    'conversations.rewrite': strictWaitHandler(commands['conversations.rewrite']),
    'conversations.continue': strictWaitHandler(commands['conversations.continue']),

    'nodes.forward_inspect': forwardNotFoundAsResponse(commands['nodes.forward_inspect']),
    'nodes.forward_stop': forwardNotFoundAsResponse(commands['nodes.forward_stop']),
    'nodes.issue': {
      validate: (input) => { if (input.hubUrl !== undefined) requireHttpUrl(input.hubUrl, 'hubUrl') },
      handle: async (input) => {
        const issued = await kernel.nodes.issueNodeToken(input.nodeId, input.hubUrl !== undefined ? { hubUrl: input.hubUrl } : undefined)
        return pickDefinedFields(issued, 'nodeId', 'token', 'createdAt', 'hubAccess', 'connectGuide')
      },
    },

    'profiles.update': createProfileReplaceCommand(kernel),

    'credentials.list': async () => (await kernel.credentials.list()).map((id) => ({ id, configured: true })),
    'credentials.set': async ({ id, value }) => {
      requireUtf16LengthAtMost('value', value, 64 * 1024)
      if (contentReferences(value).length || value === '[REDACTED]') {
        throw new ValidationError('Credential value contains an unresolved privacy reference or redaction marker')
      }
      await kernel.credentials.set(id, value)
      await kernel.models.reloadModels()
      return { ok: true }
    },
    'credentials.delete': async (input) => { await kernel.credentials.delete(input.id); await kernel.models.reloadModels(); return { ok: true } },

    'auth.status': async (input, ctx) => {
      // The public pre-login route does not pass through the authenticated Action dispatcher.
      const token = bearerToken(ctx.route.request)
      const auth = token ? await verifyBearerToken(kernel, token) : null
      return commands['auth.status'](input, { ...ctx, authKind: auth?.kind })
    },
    'auth.setup': async (input, { route }) => {
      if (!isSetupOriginAllowed(route.request, route.request.headers.get('origin'))) {
        throw new HelmxError('origin_not_allowed', 'cross-site Origin is not allowed on /api/auth/setup', 403)
      }
      return { token: (await requireAccount(kernel).setup(input.password)).token }
    },
    'auth.login': async (input) => ({ token: (await requireAccount(kernel).login(input.password)).token }),

    'plugins.disable': (input, ctx) => commands['plugins.disable']({
      ...input,
      force: ctx.body.force === true || ctx.query.force === true,
    }, ctx),
  }
})

type SpecialRoute<T> = (ctx: RouteContext, kernel: T, redactor: JsonRedactor | undefined) => MaybePromise<Response | undefined>

// A standalone domain only has the ports for its own operations. The full Hub shares
// one lazy command table across domains, while special routes never need that table.
function coreDomain<T extends object>(head: string, special?: SpecialRoute<T>) {
  return async (ctx: RouteContext, kernel: T, redactor: JsonRedactor | undefined): Promise<Response> => {
    if (special) {
      const response = await special(ctx, kernel, redactor)
      if (response) return response
    }
    if (ctx.segments[0] !== head) return routeNotFound(redactor)
    return (await dispatchCoreOperations(kernel as CoreRoutesTarget)(ctx, redactor)) ?? routeNotFound(redactor)
  }
}

export const handleAuthDomain = coreDomain<AuthRoutesTarget>('auth')
export const handleAsksDomain = coreDomain<AskCommandsDeps>('asks')
export const handleSearchDomain = coreDomain<Pick<ConversationRoutesTarget, 'conversations' | 'artifacts'>>('search')
export const handleProfilesDomain = coreDomain<ProfileRoutesTarget>('profiles')
export const handlePreferencesDomain = coreDomain<PreferenceRoutesTarget>('preferences')
export const handleTemplatesDomain = coreDomain<TemplateRoutesTarget>('templates')
export const handleModelsDomain = coreDomain<Pick<ModelRoutesTarget, 'models' | 'conversations'>>('models')
export const handleProvidersDomain = coreDomain<Pick<ModelRoutesTarget, 'models' | 'providers'>>('providers')
export const handleCredentialsDomain = coreDomain<Pick<ModelRoutesTarget, 'models' | 'credentials'>>('credentials')
export const handleOmniboxDomain = coreDomain<OmniboxRoutesTarget>('omnibox')

const conversationSpecial: SpecialRoute<ConversationRoutesTarget> = (ctx, kernel, redactor) => {
  const [, id, resource, action, extra] = ctx.segments
  if (id === undefined || extra !== undefined) return
  if (resource === 'artifacts' && action === undefined && ctx.method === 'POST') return postConversationArtifact(ctx, kernel, parseIdParam(id), redactor)
  if (resource === 'files' && (action === 'content' || action === 'watch')) return getConversationFile(ctx, kernel, redactor)
}

function skillSpecial(ctx: RouteContext): undefined {
  if (ctx.segments[1] === undefined && ctx.method !== 'GET') requireIdParam('', 'skillId')
}

function nodeSpecial(ctx: RouteContext, kernel: NodeRoutesTarget, redactor: JsonRedactor | undefined) {
  const [, second, third, fourth, fifth] = ctx.segments
  if (second !== undefined && third === 'forward' && fourth === undefined && ctx.method === 'POST') return postNodeForward(ctx, kernel, redactor)
  if (second === 'forward' && third !== undefined && fourth === 'events' && fifth === undefined && ctx.method === 'GET') return getNodeForwardEvents(ctx, kernel)
}

export const handleConversationsDomain = coreDomain('conversations', conversationSpecial)
export const handleSkillsDomain = coreDomain<Pick<AssetRoutesTarget, 'skills' | 'scopedSkills'>>('skills', skillSpecial)
export const handleNodeDomain = coreDomain('nodes', nodeSpecial)
export const handlePluginsDomain = coreDomain('plugins', handlePluginSpecialRoute)

export async function handleApi(request: Request, kernel: CoreRoutesTarget, redactor?: JsonRedactor, options?: HandleApiOptions): Promise<Response> {
  const url = new URL(request.url)
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments[0] === 'api') segments.shift()
  return createApiRouter(kernel, redactor, options?.sse)(request, url, segments.map(decodeSegment), options)
}

export function createApiRouter(kernel: CoreRoutesTarget, redactor?: JsonRedactor, options?: Partial<SseTransportOptions>) {
  const core = dispatchCoreOperations(kernel)
  const { maxPendingBytes, keepaliveMs = DEFAULT_KEEPALIVE_MS, ...rest } = options ?? {}
  const sse = { ...rest, maxPendingBytes: resolveMaxPendingBytes(maxPendingBytes), keepaliveMs }
  type RequestAuth = Pick<HandleApiOptions, 'authKind' | 'processScope'>
  const dispatch = async (
    request: Request, url: URL, segments: string[],
    { authKind, processScope }: RequestAuth,
    productRoutes?: ProductRouteHandler,
  ): Promise<Response> => {
    const auth = {
      ...(authKind !== undefined ? { authKind } : {}),
      ...(processScope !== undefined ? { processScope } : {}),
      assertProcessAuth: (policy, action) => assertProcessAuth({ authKind, processScope }, kernel, policy, action),
    } satisfies Pick<RouteContext, 'authKind' | 'processScope' | 'assertProcessAuth'>
    if (productRoutes && authKind !== undefined) {
      const response = await productRoutes(request, { ...auth, authKind, redactor })
      if (response !== undefined) return response
    }
    const requireCaller = () => {
      if (!authKind) throw new HelmxError('unauthorized', 'Conversation access requires authentication', 401)
    }
    const ctx: RouteContext = {
      ...auth, request, method: request.method, segments, url, sse,
      guardConversationRead: id => { requireCaller(); return kernel.conversations.guardConversationRead(id) },
      assertConversationAccess: (id, tick) => { requireCaller(); kernel.plugins.assertConversationAccess(id, tick) },
    }
    try {
      const special = specialRoutes.get(segments[0] ?? '')
      const result = special?.(ctx, kernel, redactor)
      if (result) {
        const response = await result
        if (response) return response
      }
      if (segments[0] === 'conversations') requireCaller()
      return (await core(ctx, redactor)) ?? routeNotFound(redactor)
    } catch (error) {
      if (error instanceof FileNotFoundError) return errorResponse(redactor, 404, 'not_found', error.message)
      if (error instanceof HelmxError && error.code === 'auth_not_setup') return errorResponse(redactor, 409, 'not_setup', error.message)
      throw error
    }
  }
  return async (request: Request, url: URL, segments: string[], auth: RequestAuth = {}, productRoutes?: ProductRouteHandler) => {
    const { authKind } = auth
    if (authKind === undefined) return dispatch(request, url, segments, {})
    const scope = authKind === 'process' ? auth.processScope : undefined
    const caller = omitUndefined({
      surface: 'http' as const, authKind, callerPrincipal: scope?.principal, allowActions: scope?.allowActions,
    })
    return kernel.plugins.withInvocation(caller, scope?.conversationId,
      () => dispatch(request, url, segments, { authKind, processScope: scope }, productRoutes))
  }
}

const specialRoutes = new Map<string, SpecialRoute<CoreRoutesTarget>>([
  ['events', (ctx, kernel, redactor) => {
    if (ctx.method !== 'GET' || ctx.segments[1] !== undefined) return routeNotFound(redactor)
    const resume = parseResumeParams(ctx.url.searchParams)
    return eventStreamResponse((sink) => kernel.events.openStream(sink, resume), {
      request: ctx.request, ...ctx.sse, guardFor: eventDeliveryGuard(ctx, kernel.plugins, kernel.asks),
    })
  }],
  ['conversations', conversationSpecial],
  ['nodes', nodeSpecial],
  ['skills', skillSpecial],
  ['plugins', handlePluginSpecialRoute],
  ['env', handleEnvExecDomain],
  ['artifacts', handleArtifactsDomain],
  ['actions', handleActionsDomain],
  ['mcp', handleMcpDomain],
  ['session-docs', handleSessionDocsDomain],
])

export function parseEventResumeQuery(request: Request): EventResumeCredentials | undefined {
  let params: URLSearchParams
  try { params = new URL(request.url).searchParams } catch { throw new HelmxError('invalid_input', 'cannot parse request URL query parameters', 400) }
  return parseResumeParams(params)
}

function parseResumeParams(params: URLSearchParams): EventResumeCredentials | undefined {
  const afterSeqAll = params.getAll('afterSeq')
  const bootIdAll = params.getAll('bootId')
  if (afterSeqAll.length > 1 || bootIdAll.length > 1) throw new HelmxError('invalid_input', '?afterSeq and ?bootId must not be specified multiple times', 400)
  if (afterSeqAll.length === 0 && bootIdAll.length === 0) return undefined
  if (afterSeqAll.length === 0 || bootIdAll.length === 0) throw new HelmxError('invalid_input', '?afterSeq and ?bootId must be provided together to resume', 400)
  const [afterSeqRaw, bootIdRaw] = [afterSeqAll[0]!, bootIdAll[0]!]
  if (!/^\d{1,16}$/.test(afterSeqRaw) || !Number.isSafeInteger(Number(afterSeqRaw))) throw new HelmxError('invalid_input', 'afterSeq must be a non-negative safe integer', 400)
  if (bootIdRaw.length === 0 || bootIdRaw.length > 64) throw new HelmxError('invalid_input', 'bootId must be a non-empty string of length 1..64', 400)
  return { afterSeq: Number(afterSeqRaw), bootId: bootIdRaw }
}
