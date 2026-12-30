/** Browser-safe Core HTTP route table (`CORE_HTTP_ROUTES`) and pure-TS RPC contract (`CoreRpcContract`). */
import type { PublicArtifactMetadata } from './artifact.js'
import type { AskResponse, AskListFilter, AskSpec } from './ask.js'
import type * as Assets from './assets.js'
import type {
  ConversationDetail,
  ConversationDetailOptions,
  ConversationEntry,
  ConversationInit,
  ConversationInput,
  ConversationListPage,
  ConversationListQuery,
  ConversationModelOverrideCounts,
  ConversationPatch,
  ConversationQueuedInput,
  ConversationSubmissionResult,
  ConversationSummary,
  ModelThinkingLevel,
} from './conversation.js'
import type { ConversationGroupMembershipRequest, ConversationGroupMembershipResult } from './conversation-group-memberships.js'
import type { ConversationTreeQuery, ConversationTreeQueryResult } from './conversation-tree-schemas.js'
import type * as Env from './env-rpc.js'
import type * as Http from './http.js'
import type { NodeForwardSession } from './node-forward.js'
import type * as Plugin from './plugin-dto.js'
import type { PluginManifestProjection } from './plugin-manifest.js'
import type * as Search from './search.js'
import type { ResourcePage } from './resources.js'
import type { RequestBody } from './request-schemas.js'
import type { UiPreferences } from './ui-preferences.js'

export type CoreHttpRouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type CoreHttpBodyMode = 'required' | 'optional' | 'none'

export interface CoreHttpRouteDescriptor {
  readonly method: CoreHttpRouteMethod
  readonly path: string
  readonly pathParams?: Readonly<Record<string, string>>
  readonly queryParams?: readonly string[] | Readonly<Record<string, string>>
  readonly bodyMode?: CoreHttpBodyMode
  readonly controlBodyFields?: readonly string[]
}

export interface OkResponse { ok: boolean }

export interface ModelDefaultsState {
  ok?: boolean
  defaultModel: string
  defaultThinkingLevel: string
  modelThinkingLevels: Record<string, string>
  defaultCompactionModel?: string
  defaultCompactionThinkingLevel?: string
}

export interface ModelDefaultsUpdateInput extends RequestBody<'modelsDefaultPut'> {}

export interface ProfileUpsertBody extends Omit<Assets.Profile, 'id' | 'thinkingLevel'> {
  thinkingLevel?: '' | ModelThinkingLevel
}

type EmptyInput = Record<string, never>
type IdInput = { id: string }
type ConvIdInput = { conversationId: number }
type ConvMutation = ConvIdInput & { expectedStateSeq?: number }
type ScopedConvMutation = ConvMutation & { expectedScope?: string }
type DetailInput = ConvIdInput & (ConversationDetailOptions | { view: 'summary' })
type SendInput = ConvMutation & Pick<ConversationInput, 'text' | 'meta' | 'whenBusy' | 'whenPendingAsk' | 'references'> & {
  wait?: boolean
  requestId?: string
  verifyOnly?: boolean
  expectedMembershipGeneration?: number
  attachments?: string[]
  model?: string
  thinkingLevel?: '' | ModelThinkingLevel
  modelScope?: Assets.PromptModelScope
}
type RewriteInput = Omit<SendInput, 'whenBusy' | 'requestId' | 'verifyOnly'> & { entryId: number; expectedStateSeq: number }
type TemplateInput = IdInput & RequestBody<'templateSave'>

const OMNIBOX_QP = ['limit', 'locale', 'conversationId', 'surface', 'pluginId', 'screenId', 'profileId', 'entityId', 'surfaceParams'] as const
const ASK_P = { askId: 'id' } as const

const REQUIRED = { bodyMode: 'required' } as const
const OPTIONAL = { bodyMode: 'optional' } as const
const BY_ID = { pathParams: { id: 'id' } } as const
const BY_CONVERSATION = { pathParams: { id: 'conversationId' } } as const
const QUEUED_INPUT = {
  pathValidators: { id: 'positiveInt', submissionId: 'positiveInt' },
  pathParams: { id: 'conversationId', submissionId: 'submissionId' },
} as const
const CONTROL = { ...BY_CONVERSATION, controlBodyFields: ['expectedStateSeq'] } as const
const CONVERSATION_BODY = { ...BY_CONVERSATION, ...REQUIRED }
const OPTIONAL_CONVERSATION_BODY = { ...BY_CONVERSATION, ...OPTIONAL }
const WAIT = ['wait'] as const
const SEND = { ...CONVERSATION_BODY, queryParams: WAIT }

// The contract exists only in types. Keep method and path literals inferred from the same declaration.
declare const contract: unique symbol
type RouteOpts = Omit<CoreHttpRouteDescriptor, 'method' | 'path'>
interface RpcRoute<I, O, M extends CoreHttpRouteMethod, P extends string> extends CoreHttpRouteDescriptor {
  method: M
  path: P
  bodyMode: CoreHttpBodyMode
  [contract]?: { input: I; output: O }
}

function rpc<I, O>() {
  return <M extends CoreHttpRouteMethod, P extends string>(method: M, path: P, opts: RouteOpts = {}): RpcRoute<I, O, M, P> =>
    ({ method, path, bodyMode: 'none', ...opts })
}

const routes = {
  'asks.list': rpc<AskListFilter, AskSpec[]>()('GET', '/api/asks', { queryParams: ['conversationId', 'status'] }),
  'asks.cancel': rpc<IdInput, OkResponse>()('POST', '/api/asks/:askId/cancel', { pathParams: ASK_P }),
  'asks.answer': rpc<{ id: string } & AskResponse, OkResponse>()('POST', '/api/asks/:askId/answer', { pathParams: ASK_P, ...REQUIRED }),

  'auth.status': rpc<EmptyInput, Http.AuthStatus>()('GET', '/api/auth/status'),
  'auth.setup': rpc<RequestBody<'authPassword'>, Http.AuthToken>()('POST', '/api/auth/setup', REQUIRED),
  'auth.login': rpc<RequestBody<'authPassword'>, Http.AuthToken>()('POST', '/api/auth/login', REQUIRED),

  'conversations.search': rpc<{ q: string } & Http.ConversationSearchOptions, Http.ConversationSearchResponse>()('GET', '/api/search', {
    queryParams: ['q', 'conversationId', 'conversationIds', 'limit', 'offset', 'maxPerConversation', 'profileId', 'ownedBy', 'topLevelOnly', 'tag', 'updatedAfter', 'updatedBefore'],
  }),
  'conversations.list': rpc<ConversationListQuery, ConversationListPage>()('GET', '/api/conversations', {
    queryParams: ['profileId', 'status', 'tag', 'ownedBy', 'parentConversationId', 'level', 'q', 'fuzzy', 'nodeId', 'cwd', 'conversationIds', 'sort', 'limit', 'cursor', 'withWatermark', 'pinned', 'withRevision'],
  }),
  'conversations.query': rpc<ConversationTreeQuery, ConversationTreeQueryResult>()('POST', '/api/conversations/query', REQUIRED),
  'conversations.get': rpc<DetailInput, ConversationSummary | ConversationDetail>()(
    'GET', '/api/conversations/:id', { ...BY_CONVERSATION, queryParams: ['limit', 'turns', 'cursor', 'aroundEntryId', 'view', 'q', 'fromEntryId', 'throughEntryId'] },
  ),
  'conversations.entry': rpc<ConvIdInput & { entryId: number }, ConversationEntry>()(
    'GET', '/api/conversations/:id/entries/:entryId', { pathParams: { id: 'conversationId', entryId: 'entryId' } },
  ),
  'conversations.queued_input': rpc<ConvIdInput & { submissionId: number }, ConversationQueuedInput | null>()(
    'GET', '/api/conversations/:id/queued-input/:submissionId', QUEUED_INPUT,
  ),
  'conversations.grep': rpc<Http.ConversationGrepOptions, Http.ConversationGrepResponse>()('POST', '/api/conversations/grep', REQUIRED),
  'conversations.create': rpc<ConversationInit, ConversationSummary>()('POST', '/api/conversations', REQUIRED),
  'conversations.update': rpc<ConvMutation & ConversationPatch & { expectedScope?: string | string[] }, ConversationSummary>()(
    'PATCH', '/api/conversations/:id', CONVERSATION_BODY,
  ),
  'conversations.runtime_model': rpc<ConvMutation & Http.ConversationRuntimeModelRequest, ConversationSummary>()(
    'PUT', '/api/conversations/:id/runtime-model', CONVERSATION_BODY,
  ),
  'conversations.send': rpc<SendInput, ConversationSubmissionResult>()(
    'POST', '/api/conversations/:id/input', SEND,
  ),
  'conversations.rewrite': rpc<RewriteInput, ConversationSubmissionResult>()(
    'POST', '/api/conversations/:id/rewrite', SEND,
  ),
  'conversations.continue': rpc<ConvMutation & { wait?: boolean }, ConversationSubmissionResult>()(
    'POST', '/api/conversations/:id/continue', { ...CONTROL, queryParams: WAIT },
  ),
  'conversations.withdraw': rpc<ConvMutation & Http.ConversationWithdrawRequest, Http.ConversationWithdrawResponse>()(
    'POST', '/api/conversations/:id/withdraw', CONVERSATION_BODY,
  ),
  'conversations.promote': rpc<ConvMutation & Http.ConversationPromoteQueuedRequest, Http.ConversationPromoteQueuedResponse>()(
    'POST', '/api/conversations/:id/promote', CONVERSATION_BODY,
  ),
  'conversations.abort': rpc<ConvMutation, OkResponse>()('POST', '/api/conversations/:id/abort', CONTROL),
  'conversations.reset': rpc<ConvMutation & { handoff?: string }, ConversationSummary>()(
    'POST', '/api/conversations/:id/reset', OPTIONAL_CONVERSATION_BODY,
  ),
  'conversations.compact': rpc<ConvMutation & { instructions?: string }, Http.ConversationCompactResponse>()(
    'POST', '/api/conversations/:id/compact', OPTIONAL_CONVERSATION_BODY,
  ),
  'conversations.fork': rpc<ConvIdInput & Http.ConversationForkRequest, ConversationSummary>()(
    'POST', '/api/conversations/:id/fork', OPTIONAL_CONVERSATION_BODY,
  ),
  'conversations.delete': rpc<ScopedConvMutation, OkResponse>()('DELETE', '/api/conversations/:id', { ...CONTROL, controlBodyFields: ['expectedStateSeq', 'expectedScope'] }),
  'conversations.bulk_delete': rpc<Http.ConversationBulkDeleteRequest, Http.ConversationBulkDeleteResponse>()('POST', '/api/conversations/bulk-delete', REQUIRED),
  'conversations.artifacts_list': rpc<ConvIdInput, PublicArtifactMetadata[]>()('GET', '/api/conversations/:id/artifacts', BY_CONVERSATION),

  'models.list': rpc<{ q?: string }, Assets.ModelCatalog>()('GET', '/api/models', { queryParams: ['q'] }),
  'models.providers': rpc<EmptyInput, Assets.ModelProviderSummary[]>()('GET', '/api/models/providers'),
  'models.refresh': rpc<RequestBody<'modelsRefresh'>, Assets.ModelProvidersRefreshResult>()(
    'POST', '/api/models/refresh', OPTIONAL,
  ),
  'models.test': rpc<RequestBody<'modelsTest'>, Assets.ModelProviderTestResult>()('POST', '/api/models/test', REQUIRED),
  'models.override_counts': rpc<{ profileId?: string }, ConversationModelOverrideCounts>()('GET', '/api/models/override-counts', { queryParams: ['profileId'] }),
  'models.default_get': rpc<EmptyInput, ModelDefaultsState>()('GET', '/api/models/default'),
  'models.default': rpc<ModelDefaultsUpdateInput, ModelDefaultsState>()('PUT', '/api/models/default', OPTIONAL),
  'models.filter': rpc<Assets.SetModelFilterBody, Assets.SetModelFilterResult>()('PUT', '/api/models/filter', OPTIONAL),

  'providers.list': rpc<EmptyInput, Assets.ProviderConfig[]>()('GET', '/api/providers'),
  'providers.set': rpc<{ providers: Assets.ProviderConfig[] }, Assets.ProviderConfig[]>()('PUT', '/api/providers', REQUIRED),

  'credentials.list': rpc<EmptyInput, Http.CredentialSummary[]>()('GET', '/api/credentials'),
  'credentials.set': rpc<{ id: string; value: string }, OkResponse>()('PUT', '/api/credentials/:id', { ...BY_ID, ...REQUIRED }),
  'credentials.delete': rpc<IdInput, OkResponse>()('DELETE', '/api/credentials/:id', BY_ID),

  'nodes.list': rpc<EmptyInput, Env.NodeInfo[]>()('GET', '/api/nodes'),
  'nodes.endpoints': rpc<EmptyInput, Env.HubAccessInfo>()('GET', '/api/nodes/endpoints'),
  'nodes.dirs': rpc<{ id: string; path?: string; includeFiles?: boolean }, Env.NodeDirectoryListing>()(
    'GET', '/api/nodes/:id/dirs', { ...BY_ID, queryParams: ['path', 'includeFiles'] },
  ),
  'nodes.issue': rpc<RequestBody<'nodeIssue'>, Env.NodeIssuedToken>()('POST', '/api/nodes/issue', REQUIRED),
  'nodes.remove': rpc<IdInput, OkResponse>()('DELETE', '/api/nodes/:id', BY_ID),
  'nodes.upgrade_check': rpc<{ id: string; registryUrl?: string }, Env.NodeUpgradeCheckResult>()(
    'GET', '/api/nodes/:id/upgrade/check', { ...BY_ID, queryParams: ['registryUrl'] },
  ),
  'nodes.upgrade': rpc<IdInput & Env.NodeUpgradeInput, Env.NodeUpgradeResult>()('POST', '/api/nodes/:id/upgrade', { ...BY_ID, ...OPTIONAL }),
  'nodes.auto_upgrade_retry': rpc<IdInput, OkResponse & { autoUpgrade: Env.NodeAutoUpgradeStatus }>()('POST', '/api/nodes/:id/auto-upgrade/retry', BY_ID),
  'nodes.forwards': rpc<EmptyInput, NodeForwardSession[]>()('GET', '/api/nodes/forward'),
  'nodes.forward_inspect': rpc<IdInput, NodeForwardSession>()('GET', '/api/nodes/forward/:id', BY_ID),
  'nodes.forward_stop': rpc<IdInput, OkResponse>()('DELETE', '/api/nodes/forward/:id', BY_ID),

  'omnibox.search': rpc<Search.OmniboxSearchQuery, Search.OmniboxSearchResponse>()(
    'GET', '/api/omnibox/search', { queryParams: ['q', ...OMNIBOX_QP, 'contextOnly'] },
  ),
  'omnibox.suggest': rpc<Search.OmniboxSuggestQuery, Search.OmniboxSuggestResponse>()('GET', '/api/omnibox/suggest', { queryParams: [...OMNIBOX_QP] }),

  'plugins.list': rpc<EmptyInput, Plugin.PluginSummary[]>()('GET', '/api/plugins'),
  'plugins.config_catalog': rpc<EmptyInput, Search.PluginConfigCatalogEntry[]>()('GET', '/api/plugins/config-catalog'),
  'plugins.manifest': rpc<IdInput, PluginManifestProjection>()('GET', '/api/plugins/:id/manifest', BY_ID),
  'plugins.doc': rpc<{ pluginId: string; name: string; conversationId?: number }, Plugin.PublicPluginDoc | Plugin.PublicPluginSessionDoc>()(
    'GET', '/api/plugins/:id/docs/:name', { pathParams: { id: 'pluginId', name: 'name' }, queryParams: ['conversationId'] },
  ),
  'plugins.group_memberships': rpc<ConversationGroupMembershipRequest, ConversationGroupMembershipResult>()('POST', '/api/plugins/group-memberships', REQUIRED),
  'plugins.config_get': rpc<IdInput, Plugin.PluginConfigResponse>()('GET', '/api/plugins/:id/config', BY_ID),
  'plugins.doctor': rpc<RequestBody<'pluginDoctor'>, Plugin.PluginDoctorReport>()('POST', '/api/plugins/doctor', REQUIRED),
  'plugins.config_set': rpc<{ id: string; values: Record<string, unknown> }, OkResponse>()('PUT', '/api/plugins/:id/config', { ...BY_ID, ...REQUIRED }),
  'plugins.enable': rpc<IdInput, Plugin.PluginSummary[]>()('POST', '/api/plugins/:id/enable', BY_ID),
  'plugins.disable': rpc<{ id: string; force?: boolean }, Plugin.PluginSummary[]>()(
    'POST', '/api/plugins/:id/disable', { ...BY_ID, queryParams: ['force'], ...OPTIONAL },
  ),
  'plugins.reload': rpc<IdInput, Plugin.PluginReloadResult>()('POST', '/api/plugins/:id/reload', BY_ID),
  'plugins.rescan': rpc<EmptyInput, Plugin.PluginRescanResult>()('POST', '/api/plugins/rescan'),
  'plugins.install': rpc<RequestBody<'pluginInstall'>, Plugin.PluginInstallResult>()('POST', '/api/plugins/install', REQUIRED),
  'plugins.update': rpc<{ id: string; source?: string }, Plugin.PluginUpdateResult>()('POST', '/api/plugins/:id/update', { ...BY_ID, ...OPTIONAL }),
  'plugins.remove': rpc<IdInput, Plugin.PluginRemoveResult>()('POST', '/api/plugins/:id/remove', BY_ID),

  'profiles.list': rpc<EmptyInput, Assets.Profile[]>()('GET', '/api/profiles'),
  'profiles.get': rpc<IdInput, Assets.Profile>()('GET', '/api/profiles/:id', BY_ID),
  'profiles.read_resource': rpc<IdInput & { resourceId: string; conversationId?: number; offset?: number; limit?: number }, ResourcePage>()(
    'GET', '/api/profiles/:id/resources/:resourceId', { pathParams: { id: 'id', resourceId: 'resourceId' }, queryParams: ['conversationId', 'offset', 'limit'] },
  ),
  'profiles.create': rpc<IdInput & ProfileUpsertBody, Assets.Profile>()('POST', '/api/profiles', REQUIRED),
  'profiles.update': rpc<{ profileId: string; id?: string } & ProfileUpsertBody, Assets.Profile>()(
    'PUT', '/api/profiles/:id', { pathParams: { id: 'profileId' }, ...REQUIRED },
  ),
  'profiles.delete': rpc<IdInput, OkResponse>()('DELETE', '/api/profiles/:id', BY_ID),

  'skills.list': rpc<{ q?: string }, Assets.SkillSummary[]>()('GET', '/api/skills', { queryParams: ['q'] }),
  'skills.catalog': rpc<Assets.SkillScopeTarget & { q?: string }, Assets.ScopedSkillCatalog>()(
    'GET', '/api/skills/scoped/catalog', { queryParams: ['nodeId', 'cwd', 'conversationId', 'q'] },
  ),
  'skills.read': rpc<Assets.SkillScopeTarget & { id: string; path?: string }, { text: string }>()(
    'GET', '/api/skills/:id', { ...BY_ID, queryParams: ['path', 'nodeId', 'cwd', 'conversationId'] },
  ),
  'skills.save': rpc<IdInput & Http.SkillSaveRequest, Assets.SkillSummary>()('PUT', '/api/skills/:id', { ...BY_ID, ...REQUIRED }),
  'skills.delete': rpc<IdInput, OkResponse>()('DELETE', '/api/skills/:id', BY_ID),

  'templates.list': rpc<EmptyInput, Assets.PromptTemplate[]>()('GET', '/api/templates'),
  'templates.save': rpc<TemplateInput, Assets.PromptTemplate>()('PUT', '/api/templates/:id', { ...BY_ID, ...REQUIRED }),
  'templates.delete': rpc<IdInput, OkResponse>()('DELETE', '/api/templates/:id', BY_ID),

  'preferences.ui_get': rpc<EmptyInput, UiPreferences>()('GET', '/api/preferences/ui'),
  'preferences.ui_update': rpc<RequestBody<'uiPreferencesPut'>, UiPreferences>()('PUT', '/api/preferences/ui', REQUIRED),
} as const satisfies Record<string, CoreHttpRouteDescriptor>

export type CoreHttpRouteKey = keyof typeof routes
// Consumers can re-export individual descriptors without naming the private contract marker.
export const CORE_HTTP_ROUTES: {
  readonly [K in CoreHttpRouteKey]: {
    [P in keyof (typeof routes)[K] as Exclude<P, typeof contract>]: (typeof routes)[K][P]
  }
} = routes
type RouteContracts = {
  [K in CoreHttpRouteKey]: NonNullable<(typeof routes)[K][typeof contract]>
}
export interface CoreRpcContract extends RouteContracts {}
