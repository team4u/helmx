/**
 * Core API router: compiles ONE `CoreOperationRouter` over `CORE_OPERATIONS` and dispatches
 * special binary/streaming/SSE/plugin/MCP endpoints alongside it.
 */
import { FileNotFoundError } from '@helmx/env-io'
import type { NodeForwardService } from '@helmx/envfabric'
import {
  CORE_OPERATIONS,
  HelmxError,
  type NodeIssuedToken,
  type OmniboxSearchQuery,
  type OmniboxSuggestQuery,
  type OmniboxSurfaceKind,
  type PluginManagementPort,
  type ProcessTokenScope,
  type ProviderConfig,
  type SkillKitExportInput,
  type SkillKitRecordInput,
  type SkillKitsStatusResponse,
} from '@helmx/protocol'
import {
  createAskCommands,
  createConversationCommands,
  createModelCommands,
  createNodeCommands,
  createPreferenceCommands,
  createProfileCommands,
  createProfileReplaceCommand,
  createSkillCommands,
  createTemplateCommands,
  ForwardSessionNotFoundError,
  parseAskAnswerBody,
  parseCredentialBody,
  parseDocNameParam,
  parseIdParam,
  parseProvidersBody,
  parseSearchTerms,
  parseSurfaceParams,
  readSanitizedPluginConfig,
  requireHttpUrl,
  requireIdParam,
  resolvePluginDoctorTarget,
  runOmniboxSearch,
  runOmniboxSuggest,
  ValidationError,
  type AccountPort,
  type ArtifactService,
  type AskCommandsDeps,
  type ConversationCommandsDeps,
  type ConversationService,
  type CoreOperationCommand,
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
  bindCoreOperationCommands,
  coreOperationResponse,
  createCoreOperationRouter,
  httpOperationCaller,
  type CoreOperationHttpHandler,
  type CoreOperationHttpHandlerObject,
} from './core-operation-router.js'
import {
  assertPort,
  bearerToken,
  decodeSegment,
  dispatchOrNotFound,
  errorResponse,
  isSetupOriginAllowed,
  routeNotFound,
  type JsonRedactor,
  type RouteContext,
} from './http-utils.js'
import { handleMcpDomain } from './mcp.js'
import { handleActionsDomain, handlePluginSpecialRoute, type PluginRoutesHost, type PluginRoutesTarget } from './plugin-routes.js'
import { assertProcessAuth } from './process-auth.js'
import {
  getConversationFileContent,
  getNodeForwardEvents,
  handleArtifactsDomain,
  handleEnvExecDomain,
  handleSessionDocsDomain,
  postConversationArtifact,
  postNodeForward,
  type SessionDocRoutesTarget,
} from './special-routes.js'
import { DEFAULT_KEEPALIVE_MS, DEFAULT_MAX_PENDING_BYTES, eventStreamResponse, type SseTransportOptions } from './sse.js'

export type HttpEventHub = Pick<EventHub, 'openStream'>
export type VerifiedTokenAuth = { readonly kind: 'user'; readonly scope?: undefined } | { readonly kind: 'process'; readonly scope?: ProcessTokenScope }
export interface AuthRoutesTarget { readonly auth?: AccountPort; readonly processTokens?: Pick<ProcessTokenAuthority, 'verify'> }
export interface ConversationRoutesTarget extends ConversationCommandsDeps, AskCommandsDeps {
  readonly conversations: ConversationCommandsDeps['conversations'] & Pick<ConversationService, 'readConversationFile'>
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

const OMNIBOX_CONTEXT_KEYS = ['limit', 'locale', 'conversationId', 'surface', 'pluginId', 'screenId', 'profileId', 'entityId', 'surfaceParams'] as const

function pickDefined(src: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k]
  return out
}

function requireAccount(kernel: AuthRoutesTarget): AccountPort {
  assertPort(kernel.auth, 'account service is not bound on this host; inject the default platform implementation (createPlatform) through KernelRuntimeOptions.platform', 'platform_unavailable')
  return kernel.auth
}

function requireManagement(kernel: Pick<PluginRoutesTarget, 'pluginManagement'>): PluginManagementPort {
  assertPort(kernel.pluginManagement, 'Current kernel has not wired external plugin management (doctor / reload / rescan / package install, update, remove unavailable)', 'unsupported_plugin_management')
  return kernel.pluginManagement
}

export async function verifyBearerToken(kernel: AuthRoutesTarget, token: string): Promise<VerifiedTokenAuth | null> {
  if (typeof token !== 'string' || !token) return null
  const managed = kernel.processTokens?.verify(token) ?? { kind: 'not_process' }
  if (managed.kind === 'invalid') return null
  if (managed.kind === 'process') return managed.scope === undefined ? { kind: 'process' } : { kind: 'process', scope: managed.scope }
  return (await requireAccount(kernel).verifyToken(token)) === true ? { kind: 'user' } : null
}

function strictWaitHandler(command: CoreOperationCommand): CoreOperationHttpHandlerObject {
  return {
    validate: (_input, ctx) => {
      const w = ctx.route.url.searchParams.get('wait')
      if (w !== null && w !== '1' && w !== 'true') throw new ValidationError('wait must be 1 (e.g. ?wait=1)')
    },
    handle: async (input, ctx) => {
      const result = await command(input, httpOperationCaller(ctx))
      return input.wait === true ? coreOperationResponse({ status: 200, body: result }) : result
    },
  }
}

function forwardNotFoundAsResponse(handler: CoreOperationHttpHandler): CoreOperationHttpHandler {
  return async (input, ctx) => {
    try { return await (typeof handler === 'function' ? handler : handler.handle)(input, ctx) } catch (error) {
      if (error instanceof ForwardSessionNotFoundError) return errorResponse(ctx.redactor, 404, 'not_found', 'forwarding session not found or already stopped')
      throw error
    }
  }
}

const dispatchCoreOperations = createCoreOperationRouter(CORE_OPERATIONS, (kernel: CoreRoutesTarget) => {
  const convCommands = createConversationCommands(kernel)
  const askCommands = createAskCommands(kernel)
  const nodeCommands = bindCoreOperationCommands(createNodeCommands(kernel))
  const profileReplace = createProfileReplaceCommand(kernel)
  const invokeSkillAction = (actionId: string, input: unknown) =>
    kernel.plugins.invokeAction('core:skills', actionId, input, undefined, { surface: 'http' })
  const redactOpt = () => (kernel.stash ? { redact: (t: string) => kernel.stash!.redact(t) } : {})

  return {
    ...bindCoreOperationCommands(convCommands),
    'conversations.send': strictWaitHandler(convCommands['conversations.send']),
    'conversations.rewrite': strictWaitHandler(convCommands['conversations.rewrite']),
    'conversations.continue': strictWaitHandler(convCommands['conversations.continue']),

    ...bindCoreOperationCommands(askCommands),
    'asks.answer': (input, ctx) => askCommands['asks.answer']({ ...input, ...parseAskAnswerBody(ctx.body) }, httpOperationCaller(ctx)),

    ...nodeCommands,
    'nodes.forward_inspect': forwardNotFoundAsResponse(nodeCommands['nodes.forward_inspect']),
    'nodes.forward_stop': forwardNotFoundAsResponse(nodeCommands['nodes.forward_stop']),
    'nodes.issue': {
      validate: (input) => { if (input.hubUrl !== undefined) requireHttpUrl(input.hubUrl, 'hubUrl') },
      handle: async (input) => {
        const issued = await kernel.nodes.issueNodeToken(input.nodeId as string, input.hubUrl !== undefined ? { hubUrl: input.hubUrl as string } : undefined)
        return {
          nodeId: issued.nodeId, token: issued.token, createdAt: issued.createdAt,
          ...(issued.hubAccess !== undefined ? { hubAccess: issued.hubAccess } : {}),
          ...(issued.connectGuide !== undefined ? { connectGuide: issued.connectGuide } : {}),
        }
      },
    },

    ...bindCoreOperationCommands(createProfileCommands(kernel)),
    'profiles.update': (input, ctx) => profileReplace(input, httpOperationCaller(ctx)),
    ...bindCoreOperationCommands(createTemplateCommands(kernel)),
    ...bindCoreOperationCommands(createPreferenceCommands(kernel)),
    ...bindCoreOperationCommands(createModelCommands(kernel)),

    'providers.list': () => kernel.providers.list(),
    'providers.set': {
      validate: (input) => ({ providers: parseProvidersBody(input) }),
      handle: async (input) => { const saved = await kernel.providers.save(input.providers as ProviderConfig[]); await kernel.models.reloadModels(); return saved },
    },

    'credentials.list': async () => (await kernel.credentials.list()).map((id) => ({ id, configured: true })),
    'credentials.set': {
      validate: (_input, ctx) => ({ id: ctx.path.id as string, value: parseCredentialBody(ctx.body) }),
      handle: async (input) => { await kernel.credentials.set(input.id as string, input.value as string); await kernel.models.reloadModels(); return { ok: true } },
    },
    'credentials.delete': async (input) => { await kernel.credentials.delete(input.id as string); await kernel.models.reloadModels(); return { ok: true } },

    'auth.status': async (_input, { route }) => {
      const { configured } = await requireAccount(kernel).status()
      const token = bearerToken(route.request)
      return { configured, authenticated: token !== undefined && (await verifyBearerToken(kernel, token)) !== null }
    },
    'auth.setup': async (input, { route }) => {
      if (!isSetupOriginAllowed(route.request, route.request.headers.get('origin'))) {
        throw new HelmxError('origin_not_allowed', 'cross-site Origin is not allowed on /api/auth/setup', 403)
      }
      return { token: (await requireAccount(kernel).setup(input.password as string)).token }
    },
    'auth.login': async (input) => ({ token: (await requireAccount(kernel).login(input.password as string)).token }),

    ...bindCoreOperationCommands(createSkillCommands(kernel)),
    'skills.kits_status': (input) => invokeSkillAction('kits_status', pickDefined(input, ['nodeId', 'cwd'])) as Promise<SkillKitsStatusResponse>,
    'skills.kits_record': (input) => invokeSkillAction('kits_record', input as unknown as SkillKitRecordInput),
    'skills.kits_export': (input) => invokeSkillAction('kits_export', input as unknown as SkillKitExportInput),

    'omnibox.search': {
      validate: (input) => {
        if (parseSearchTerms(input.q as string).terms.length === 0) throw new HelmxError('validation_error', 'q cannot be empty', 400)
        if (input.surfaceParams !== undefined) parseSurfaceParams(input.surfaceParams as string)
      },
      handle: (input, { route }) => runOmniboxSearch(
        { conversations: kernel.conversations, plugins: kernel.plugins },
        { q: input.q as string, ...pickDefined(input, [...OMNIBOX_CONTEXT_KEYS, 'contextOnly']) } as OmniboxSearchQuery,
        { signal: route.request.signal, ...redactOpt() },
      ),
    },
    'omnibox.suggest': {
      validate: (input) => { if (input.surfaceParams !== undefined) parseSurfaceParams(input.surfaceParams as string) },
      handle: (input, { route }) => runOmniboxSuggest(
        { plugins: kernel.plugins },
        { ...pickDefined(input, OMNIBOX_CONTEXT_KEYS), surface: input.surface as OmniboxSurfaceKind } as OmniboxSuggestQuery,
        { signal: route.request.signal, ...redactOpt() },
      ),
    },

    'plugins.list': () => kernel.plugins.list(),
    'plugins.config_catalog': () => kernel.plugins.listConfigCatalog(),
    'plugins.manifest': (input) => kernel.plugins.getManifest(input.id as string),
    'plugins.doc': {
      validate: (input) => { parseDocNameParam(input.name as string) },
      handle: (input) => input.conversationId === undefined
        ? kernel.plugins.getPublicDoc(input.pluginId as string, input.name as string)
        : kernel.plugins.getPublicSessionDoc(input.pluginId as string, input.name as string, input.conversationId as number),
    },
    'plugins.config_get': (input) => readSanitizedPluginConfig(kernel.plugins, input.id as string, kernel.stash ? (t) => kernel.stash!.redact(t) : undefined),
    'plugins.doctor': {
      validate: (input) => { resolvePluginDoctorTarget(input as { path?: string; id?: string }, { allowTarget: false }) },
      handle: (input) => requireManagement(kernel).doctor(resolvePluginDoctorTarget(input as { path?: string; id?: string }, { allowTarget: false })),
    },
    'plugins.config_set': async (input) => { await kernel.plugins.setConfig(input.id as string, { ...(input.values as Record<string, unknown>) }); return { ok: true } },
    'plugins.enable': async (input) => { await kernel.plugins.enable(input.id as string); return kernel.plugins.list() },
    'plugins.disable': async (input, { body, query }) => { await kernel.plugins.disable(input.id as string, body.force === true || query.force === true ? { force: true } : undefined); return kernel.plugins.list() },
    'plugins.reload': (input) => requireManagement(kernel).reload(input.id as string),
    'plugins.rescan': () => requireManagement(kernel).rescan(),
    'plugins.install': (input) => requireManagement(kernel).install(input.source as string, input.enable !== undefined ? { enable: input.enable as boolean } : {}),
    'plugins.update': (input) => requireManagement(kernel).update(input.id as string, input.source !== undefined ? { source: input.source as string } : {}),
    'plugins.remove': (input) => requireManagement(kernel).remove(input.id as string),
  }
})

const coreDomain = <TTarget>(head: string) =>
  (ctx: RouteContext, kernel: TTarget, redactor: JsonRedactor | undefined): Promise<Response> =>
    ctx.segments[0] === head
      ? dispatchOrNotFound(dispatchCoreOperations, kernel as unknown as CoreRoutesTarget, ctx, redactor)
      : Promise.resolve(routeNotFound(redactor))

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

export async function handleConversationsDomain(ctx: RouteContext, kernel: ConversationRoutesTarget, redactor: JsonRedactor | undefined): Promise<Response> {
  const [, second, third, fourth] = ctx.segments
  if (second !== undefined && third === 'artifacts' && fourth === undefined && ctx.method === 'POST') return postConversationArtifact(ctx, kernel, parseIdParam(second), redactor)
  if (second !== undefined && third === 'files' && fourth === 'content' && ctx.segments[4] === undefined) return getConversationFileContent(ctx, kernel, redactor)
  return coreDomain<ConversationRoutesTarget>('conversations')(ctx, kernel, redactor)
}

export async function handleSkillsDomain(ctx: RouteContext, kernel: Pick<AssetRoutesTarget, 'skills' | 'scopedSkills' | 'plugins'>, redactor: JsonRedactor | undefined): Promise<Response> {
  if (ctx.segments[1] === undefined && ctx.method !== 'GET') requireIdParam('', 'skillId')
  return coreDomain<typeof kernel>('skills')(ctx, kernel, redactor)
}

export async function handleNodeDomain(ctx: RouteContext, kernel: NodeRoutesTarget, redactor: JsonRedactor | undefined): Promise<Response> {
  const [, second, third, fourth, fifth] = ctx.segments
  if (second !== undefined && third === 'forward' && fourth === undefined && ctx.method === 'POST') return postNodeForward(ctx, kernel, redactor)
  if (second === 'forward' && third !== undefined && fourth === 'events' && fifth === undefined && ctx.method === 'GET') return getNodeForwardEvents(ctx, kernel)
  return coreDomain<NodeRoutesTarget>('nodes')(ctx, kernel, redactor)
}

export async function handlePluginsDomain(ctx: RouteContext, kernel: PluginRoutesTarget, redactor: JsonRedactor | undefined): Promise<Response> {
  return (await handlePluginSpecialRoute(ctx, kernel, redactor)) ?? coreDomain<PluginRoutesTarget>('plugins')(ctx, kernel, redactor)
}

export async function handleApi(request: Request, kernel: CoreRoutesTarget, redactor?: JsonRedactor, options?: HandleApiOptions): Promise<Response> {
  const url = new URL(request.url)
  const segments = url.pathname.split('/').filter((s) => s.length > 0)
  if (segments[0] === 'api') segments.shift()
  const authKind = options?.authKind ?? 'user'
  const processScope = options?.processScope
  const ctx: RouteContext = {
    request, method: request.method, segments: segments.map(decodeSegment), url, authKind,
    sse: { maxPendingBytes: DEFAULT_MAX_PENDING_BYTES, keepaliveMs: DEFAULT_KEEPALIVE_MS, ...options?.sse },
    ...(processScope !== undefined ? { processScope } : {}),
    assertProcessAuth: (policy, action) => assertProcessAuth({ authKind, processScope }, kernel, policy, action),
  }
  try {
    const head = ctx.segments[0]
    if (!head) return routeNotFound(redactor)
    if (head === 'events') {
      if (ctx.method !== 'GET' || ctx.segments[1] !== undefined) return routeNotFound(redactor)
      const resume = parseEventResumeQuery(ctx.request)
      return eventStreamResponse((sink) => kernel.events.openStream(sink, resume), { request: ctx.request, ...ctx.sse })
    }
    switch (head) {
      case 'conversations': return await handleConversationsDomain(ctx, kernel, redactor)
      case 'nodes': return await handleNodeDomain(ctx, kernel, redactor)
      case 'env': return await handleEnvExecDomain(ctx, kernel, redactor)
      case 'artifacts': return await handleArtifactsDomain(ctx, kernel, redactor)
      case 'skills': return await handleSkillsDomain(ctx, kernel, redactor)
      case 'plugins': return await handlePluginsDomain(ctx, kernel, redactor)
      case 'actions': return await handleActionsDomain(ctx, kernel, redactor)
      case 'mcp': return await handleMcpDomain(ctx, kernel, redactor)
      case 'session-docs': return await handleSessionDocsDomain(ctx, kernel, redactor)
      default: return await dispatchOrNotFound(dispatchCoreOperations, kernel, ctx, redactor)
    }
  } catch (error) {
    if (error instanceof FileNotFoundError) return errorResponse(redactor, 404, 'not_found', error.message)
    if (error instanceof HelmxError && error.code === 'auth_not_setup') return errorResponse(redactor, 409, 'not_setup', error.message)
    throw error
  }
}

export function parseEventResumeQuery(request: Request): EventResumeCredentials | undefined {
  let params: URLSearchParams
  try { params = new URL(request.url).searchParams } catch { throw new HelmxError('invalid_input', 'cannot parse request URL query parameters', 400) }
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
