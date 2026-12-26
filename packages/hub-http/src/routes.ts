/**
 * Core API router: compiles ONE `CoreOperationRouter` over `CORE_OPERATIONS` and dispatches
 * special binary/streaming/SSE/plugin/MCP endpoints alongside it.
 */
import { FileNotFoundError } from '@helmx/env-io'
import type { NodeForwardService } from '@helmx/envfabric'
import {
  CORE_OPERATIONS,
  HelmxError,
  pickDefinedFields,
  type MaybePromise,
  type NodeIssuedToken,
  type ProcessTokenScope,
} from '@helmx/protocol'
import {
  createCoreCommands,
  createProfileReplaceCommand,
  ForwardSessionNotFoundError,
  parseIdParam,
  parseSearchTerms,
  requireHttpUrl,
  requireIdParam,
  requireUtf16LengthAtMost,
  requirePluginManagement,
  runOmniboxSearch,
  runOmniboxSuggest,
  ValidationError,
  type AccountPort,
  type ArtifactService,
  type AskCommandsDeps,
  type ConversationCommandsDeps,
  type ConversationService,
  type EventHub,
  type EventResumeCredentials,
  type ModelCommandsDeps,
  type ModelRegistry,
  type NodeCommandsDeps,
  type NodeManager,
  type PluginHost,
  type PreferenceCommandsDeps,
  type ProcessTokenAuthority,
  type ProfileCommandsDeps,
  type ProviderCatalogPort,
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
import { handleMcpDomain } from './mcp.js'
import { handleActionsDomain, handlePluginSpecialRoute, type PluginRoutesHost, type PluginRoutesTarget } from './plugin-routes.js'
import { assertProcessAuth } from './process-auth.js'
import {
  getConversationFile,
  getNodeForwardEvents,
  handleArtifactsDomain,
  handleEnvExecDomain,
  handleSessionDocsDomain,
  postConversationArtifact,
  postNodeForward,
  type SessionDocRoutesTarget,
} from './special-routes.js'
import { DEFAULT_KEEPALIVE_MS, eventStreamResponse, resolveMaxPendingBytes, type SseTransportOptions } from './sse.js'

export type HttpEventHub = Pick<EventHub, 'openStream'>
export type VerifiedTokenAuth = { readonly kind: 'user'; readonly scope?: undefined } | { readonly kind: 'process'; readonly scope?: ProcessTokenScope }
export interface AuthRoutesTarget { readonly auth?: AccountPort; readonly processTokens?: Pick<ProcessTokenAuthority, 'verify'> }
export interface ConversationRoutesTarget extends ConversationCommandsDeps, AskCommandsDeps {
  readonly conversations: ConversationCommandsDeps['conversations'] & Pick<ConversationService, 'readConversationFile' | 'watchConversationFile'>
  readonly artifacts: ConversationCommandsDeps['artifacts'] & Pick<ArtifactService, 'writeUploaded'>
}
export interface AssetRoutesTarget extends SkillCommandsDeps {
  readonly artifacts: Pick<ArtifactService, 'get' | 'readBufferForMetadata' | 'writeUploaded'>
  readonly plugins: Pick<PluginRoutesHost, 'invokeAction'>
  readonly conversations: Pick<ConversationService, 'getConversationDetail'>
}
export type ConversationArtifactUploadTarget = Pick<AssetRoutesTarget, 'conversations'> & { readonly artifacts: Pick<ArtifactService, 'writeUploaded'> }
export type ProfileRoutesTarget = ProfileCommandsDeps
export type PreferenceRoutesTarget = PreferenceCommandsDeps
export type TemplateRoutesTarget = TemplateCommandsDeps
export interface ModelRoutesTarget {
  readonly models: ModelCommandsDeps['models'] & Pick<ModelRegistry, 'reloadModels'>
  readonly providers: Pick<ProviderCatalogPort, 'list' | 'save'>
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
  PluginRoutesTarget & SessionDocRoutesTarget & { readonly events: HttpEventHub }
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

function strictWaitHandler<T extends { wait?: boolean }>(command: CoreOperationHttpHandlerFn<T>): CoreOperationHttpHandlerFn<T> {
  return async (input, ctx) => {
    const wait = ctx.route.url.searchParams.get('wait')
    if (wait !== null && wait !== '1' && wait !== 'true') throw new ValidationError('wait must be 1 (e.g. ?wait=1)')
    const result = await command(input, ctx)
    return input.wait === true ? jsonOk(ctx.redactor, result) : result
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
  const skillAction = (id: string): CoreOperationHttpHandlerFn<unknown> => (input, { route }) =>
    kernel.plugins.invokeAction('core:skills', id, input, route.processScope ? { conversationId: route.processScope.conversationId } : undefined, { surface: 'http' })
  const omniboxOptions = ({ request }: RouteContext) => ({ signal: request.signal, surfaceParamsFirst: true, redact })

  return {
    ...commands,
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

    'providers.list': () => kernel.providers.list(),
    'providers.set': async ({ providers }) => {
      const saved = await kernel.providers.save(providers)
      await kernel.models.reloadModels()
      return saved
    },

    'credentials.list': async () => (await kernel.credentials.list()).map((id) => ({ id, configured: true })),
    'credentials.set': async ({ id, value }) => {
      requireUtf16LengthAtMost('value', value, 64 * 1024)
      await kernel.credentials.set(id, value)
      await kernel.models.reloadModels()
      return { ok: true }
    },
    'credentials.delete': async (input) => { await kernel.credentials.delete(input.id); await kernel.models.reloadModels(); return { ok: true } },

    'auth.status': async (_input, { route }) => {
      const { configured } = await requireAccount(kernel).status()
      const token = bearerToken(route.request)
      return { configured, authenticated: token !== undefined && (await verifyBearerToken(kernel, token)) !== null }
    },
    'auth.setup': async (input, { route }) => {
      if (!isSetupOriginAllowed(route.request, route.request.headers.get('origin'))) {
        throw new HelmxError('origin_not_allowed', 'cross-site Origin is not allowed on /api/auth/setup', 403)
      }
      return { token: (await requireAccount(kernel).setup(input.password)).token }
    },
    'auth.login': async (input) => ({ token: (await requireAccount(kernel).login(input.password)).token }),

    'skills.kits_status': skillAction('kits_status'),
    'skills.kits_record': skillAction('kits_record'),
    'skills.kits_export': skillAction('kits_export'),

    'omnibox.search': (input, { route }) => {
      if (parseSearchTerms(input.q).terms.length === 0) throw new HelmxError('validation_error', 'q cannot be empty', 400)
      return runOmniboxSearch(kernel, input, omniboxOptions(route))
    },
    'omnibox.suggest': (input, { route }) => runOmniboxSuggest(kernel, input, omniboxOptions(route)),

    'plugins.disable': (input, ctx) => commands['plugins.disable']({
      ...input,
      force: ctx.body.force === true || ctx.query.force === true,
    }, ctx),
    'plugins.install': (input) => requirePluginManagement(kernel).install(input.source, pickDefinedFields(input, 'enable')),
    'plugins.update': (input) => requirePluginManagement(kernel).update(input.id, pickDefinedFields(input, 'source')),
    'plugins.remove': (input) => requirePluginManagement(kernel).remove(input.id),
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
export const handleModelsDomain = coreDomain<Pick<ModelRoutesTarget, 'models'>>('models')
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
export const handleSkillsDomain = coreDomain<Pick<AssetRoutesTarget, 'skills' | 'scopedSkills' | 'plugins'>>('skills', skillSpecial)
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
  return async (
    request: Request, url: URL, segments: string[],
    { authKind = 'user', processScope }: Pick<HandleApiOptions, 'authKind' | 'processScope'> = {},
    productRoutes?: ProductRouteHandler,
  ): Promise<Response> => {
    const auth = {
      authKind,
      ...(processScope !== undefined ? { processScope } : {}),
      assertProcessAuth: (policy, action) => assertProcessAuth({ authKind, processScope }, kernel, policy, action),
    } satisfies Pick<RouteContext, 'authKind' | 'processScope' | 'assertProcessAuth'>
    if (productRoutes) {
      const response = await productRoutes(request, { ...auth, redactor })
      if (response !== undefined) return response
    }
    const ctx: RouteContext = { ...auth, request, method: request.method, segments, url, sse }
    try {
      const special = specialRoutes.get(segments[0] ?? '')
      const result = special?.(ctx, kernel, redactor)
      if (result) {
        const response = await result
        if (response) return response
      }
      return (await core(ctx, redactor)) ?? routeNotFound(redactor)
    } catch (error) {
      if (error instanceof FileNotFoundError) return errorResponse(redactor, 404, 'not_found', error.message)
      if (error instanceof HelmxError && error.code === 'auth_not_setup') return errorResponse(redactor, 409, 'not_setup', error.message)
      throw error
    }
  }
}

const specialRoutes = new Map<string, SpecialRoute<CoreRoutesTarget>>([
  ['events', (ctx, kernel, redactor) => {
    if (ctx.method !== 'GET' || ctx.segments[1] !== undefined) return routeNotFound(redactor)
    const resume = parseResumeParams(ctx.url.searchParams)
    return eventStreamResponse((sink) => kernel.events.openStream(sink, resume), { request: ctx.request, ...ctx.sse })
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
