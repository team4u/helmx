/** Browser-safe Core HTTP route table (`CORE_HTTP_ROUTES`) and pure-TS RPC contract (`CoreRpcContract`). */
import type { PublicArtifactMetadata } from './artifact.js'
import type { AskAnswers, AskListFilter, AskSpec } from './ask.js'
import type {
  ModelCatalog,
  ModelProviderSummary,
  ModelProviderTestResult,
  ModelProvidersRefreshResult,
  Profile,
  ProfileStarterPrompt,
  PromptModelScope,
  PromptTemplate,
  ProviderConfig,
  ScopedSkillCatalog,
  SetModelFilterBody,
  SetModelFilterResult,
  SkillSummary,
} from './assets.js'
import type {
  ContextReference,
  ConversationDetail,
  ConversationDetailOptions,
  ConversationEntry,
  ConversationInit,
  ConversationQueuedInput,
  ConversationListPage,
  ConversationListQuery,
  ConversationPatch,
  ConversationSummary,
  ConversationSubmissionResult,
  ModelThinkingLevel,
  WhenBusy,
  WhenPendingAsk,
} from './conversation.js'
import type {
  HubAccessInfo,
  NodeAutoUpgradeStatus,
  NodeDirectoryListing,
  NodeInfo,
  NodeIssuedToken,
  NodeUpgradeCheckResult,
  NodeUpgradeInput,
  NodeUpgradeResult,
} from './env-rpc.js'
import type {
  AuthStatus,
  AuthToken,
  ConversationBulkDeleteRequest,
  ConversationBulkDeleteResponse,
  ConversationCompactResponse,
  ConversationForkRequest,
  ConversationGrepOptions,
  ConversationGrepResponse,
  ConversationPromoteQueuedRequest,
  ConversationPromoteQueuedResponse,
  ConversationRuntimeModelRequest,
  ConversationSearchOptions,
  ConversationSearchResponse,
  ConversationWithdrawRequest,
  ConversationWithdrawResponse,
  CredentialSummary,
  SkillSaveRequest,
} from './http.js'
import type { NodeForwardSession } from './node-forward.js'
import type { PluginConfigFieldValue } from './plugin-contract-types.js'
import type {
  PluginConfigResponse,
  PluginDoctorReport,
  PluginInstallResult,
  PluginReloadResult,
  PluginRemoveResult,
  PluginRescanResult,
  PluginSummary,
  PluginUpdateResult,
  PublicPluginDoc,
  PublicPluginSessionDoc,
} from './plugin-dto.js'
import type { PluginManifestProjection } from './plugin-manifest.js'
import type {
  OmniboxSearchQuery,
  OmniboxSearchResponse,
  OmniboxSuggestQuery,
  OmniboxSuggestResponse,
  PluginConfigCatalogEntry,
} from './search.js'
import type {
  SkillKitExportInput,
  SkillKitExportResult,
  SkillKitRecordInput,
  SkillKitRecordResult,
  SkillKitsStatusResponse,
} from './skill-kits.js'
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

const OMNIBOX_QP = ['limit', 'locale', 'conversationId', 'surface', 'pluginId', 'screenId', 'profileId', 'entityId', 'surfaceParams'] as const
const ID_P = { id: 'id' } as const
const CONV_P = { id: 'conversationId' } as const
const ASK_P = { askId: 'id' } as const
const CAS_F = ['expectedStateSeq'] as const

type RouteOpts = Omit<CoreHttpRouteDescriptor, 'method' | 'path'>
const rt = <const M extends CoreHttpRouteMethod, const P extends string, const O extends RouteOpts = { readonly bodyMode: 'none' }>(
  method: M, path: P, opts?: O,
) => ({ method, path, bodyMode: 'none' as const, ...opts })

const get = <const P extends string, const O extends RouteOpts = { readonly bodyMode: 'none' }>(p: P, o?: O) => rt('GET', p, o)
const post = <const P extends string, const O extends RouteOpts = { readonly bodyMode: 'none' }>(p: P, o?: O) => rt('POST', p, o)
const put = <const P extends string, const O extends RouteOpts = { readonly bodyMode: 'none' }>(p: P, o?: O) => rt('PUT', p, o)
const patch = <const P extends string, const O extends RouteOpts = { readonly bodyMode: 'none' }>(p: P, o?: O) => rt('PATCH', p, o)
const del = <const P extends string, const O extends RouteOpts = { readonly bodyMode: 'none' }>(p: P, o?: O) => rt('DELETE', p, o)

export const CORE_HTTP_ROUTES = {
  'asks.list': get('/api/asks', { queryParams: ['conversationId', 'status'] as const }),
  'asks.cancel': post('/api/asks/:askId/cancel', { pathParams: ASK_P }),
  'asks.answer': post('/api/asks/:askId/answer', { pathParams: ASK_P, bodyMode: 'required' }),

  'auth.status': get('/api/auth/status'),
  'auth.setup': post('/api/auth/setup', { bodyMode: 'required' }),
  'auth.login': post('/api/auth/login', { bodyMode: 'required' }),

  'conversations.search': get('/api/search', {
    queryParams: ['q', 'conversationId', 'limit', 'offset', 'maxPerConversation', 'profileId', 'ownedBy', 'topLevelOnly', 'tag', 'updatedAfter', 'updatedBefore'] as const,
  }),
  'conversations.list': get('/api/conversations', {
    queryParams: ['profileId', 'status', 'tag', 'ownedBy', 'parentConversationId', 'level', 'q', 'nodeId', 'cwd', 'sort', 'limit', 'cursor'] as const,
  }),
  'conversations.get': get('/api/conversations/:id', { pathParams: CONV_P, queryParams: ['limit', 'turns', 'cursor', 'view'] as const }),
  'conversations.entry': get('/api/conversations/:id/entries/:entryId', { pathParams: { id: 'conversationId', entryId: 'entryId' } as const }),
  'conversations.queued_input': get('/api/conversations/:id/queued-input/:submissionId', { pathValidators: { id: 'positiveInt', submissionId: 'positiveInt' }, pathParams: { id: 'conversationId', submissionId: 'submissionId' } as const }),
  'conversations.grep': post('/api/conversations/grep', { bodyMode: 'required' }),
  'conversations.create': post('/api/conversations', { bodyMode: 'required' }),
  'conversations.update': patch('/api/conversations/:id', { pathParams: CONV_P, bodyMode: 'required' }),
  'conversations.runtime_model': put('/api/conversations/:id/runtime-model', { pathParams: CONV_P, bodyMode: 'required' }),
  'conversations.send': post('/api/conversations/:id/input', { pathParams: CONV_P, queryParams: ['wait'] as const, bodyMode: 'required' }),
  'conversations.rewrite': post('/api/conversations/:id/rewrite', { pathParams: CONV_P, queryParams: ['wait'] as const, bodyMode: 'required' }),
  'conversations.continue': post('/api/conversations/:id/continue', { pathParams: CONV_P, queryParams: ['wait'] as const, controlBodyFields: CAS_F }),
  'conversations.withdraw': post('/api/conversations/:id/withdraw', { pathParams: CONV_P, bodyMode: 'required' }),
  'conversations.promote': post('/api/conversations/:id/promote', { pathParams: CONV_P, bodyMode: 'required' }),
  'conversations.abort': post('/api/conversations/:id/abort', { pathParams: CONV_P, controlBodyFields: CAS_F }),
  'conversations.reset': post('/api/conversations/:id/reset', { pathParams: CONV_P, bodyMode: 'optional' }),
  'conversations.compact': post('/api/conversations/:id/compact', { pathParams: CONV_P, bodyMode: 'optional' }),
  'conversations.fork': post('/api/conversations/:id/fork', { pathParams: CONV_P, bodyMode: 'optional' }),
  'conversations.delete': del('/api/conversations/:id', { pathParams: CONV_P, controlBodyFields: CAS_F }),
  'conversations.bulk_delete': post('/api/conversations/bulk-delete', { bodyMode: 'required' }),
  'conversations.artifacts_list': get('/api/conversations/:id/artifacts', { pathParams: CONV_P }),

  'models.list': get('/api/models', { queryParams: ['q'] as const }),
  'models.providers': get('/api/models/providers'),
  'models.refresh': post('/api/models/refresh', { bodyMode: 'optional' }),
  'models.test': post('/api/models/test', { bodyMode: 'required' }),
  'models.default_get': get('/api/models/default'),
  'models.default': put('/api/models/default', { bodyMode: 'optional' }),
  'models.filter': put('/api/models/filter', { bodyMode: 'optional' }),

  'providers.list': get('/api/providers'),
  'providers.set': put('/api/providers', { bodyMode: 'required' }),

  'credentials.list': get('/api/credentials'),
  'credentials.set': put('/api/credentials/:id', { pathParams: ID_P, bodyMode: 'required' }),
  'credentials.delete': del('/api/credentials/:id', { pathParams: ID_P }),

  'nodes.list': get('/api/nodes'),
  'nodes.endpoints': get('/api/nodes/endpoints'),
  'nodes.dirs': get('/api/nodes/:id/dirs', { pathParams: ID_P, queryParams: ['path', 'includeFiles'] as const }),
  'nodes.issue': post('/api/nodes/issue', { bodyMode: 'required' }),
  'nodes.remove': del('/api/nodes/:id', { pathParams: ID_P }),
  'nodes.upgrade_check': get('/api/nodes/:id/upgrade/check', { pathParams: ID_P, queryParams: ['registryUrl'] as const }),
  'nodes.upgrade': post('/api/nodes/:id/upgrade', { pathParams: ID_P, bodyMode: 'optional' }),
  'nodes.auto_upgrade_retry': post('/api/nodes/:id/auto-upgrade/retry', { pathParams: ID_P }),
  'nodes.forwards': get('/api/nodes/forward'),
  'nodes.forward_inspect': get('/api/nodes/forward/:id', { pathParams: ID_P }),
  'nodes.forward_stop': del('/api/nodes/forward/:id', { pathParams: ID_P }),

  'omnibox.search': get('/api/omnibox/search', { queryParams: ['q', ...OMNIBOX_QP, 'contextOnly'] as const }),
  'omnibox.suggest': get('/api/omnibox/suggest', { queryParams: [...OMNIBOX_QP] as const }),

  'plugins.list': get('/api/plugins'),
  'plugins.config_catalog': get('/api/plugins/config-catalog'),
  'plugins.manifest': get('/api/plugins/:id/manifest', { pathParams: ID_P }),
  'plugins.doc': get('/api/plugins/:id/docs/:name', { pathParams: { id: 'pluginId', name: 'name' } as const, queryParams: ['conversationId'] as const }),
  'plugins.config_get': get('/api/plugins/:id/config', { pathParams: ID_P }),
  'plugins.doctor': post('/api/plugins/doctor', { bodyMode: 'required' }),
  'plugins.config_set': put('/api/plugins/:id/config', { pathParams: ID_P, bodyMode: 'required' }),
  'plugins.enable': post('/api/plugins/:id/enable', { pathParams: ID_P }),
  'plugins.disable': post('/api/plugins/:id/disable', { pathParams: ID_P, queryParams: ['force'] as const, bodyMode: 'optional' }),
  'plugins.reload': post('/api/plugins/:id/reload', { pathParams: ID_P }),
  'plugins.rescan': post('/api/plugins/rescan'),
  'plugins.install': post('/api/plugins/install', { bodyMode: 'required' }),
  'plugins.update': post('/api/plugins/:id/update', { pathParams: ID_P, bodyMode: 'optional' }),
  'plugins.remove': post('/api/plugins/:id/remove', { pathParams: ID_P }),

  'profiles.list': get('/api/profiles'),
  'profiles.get': get('/api/profiles/:id', { pathParams: ID_P }),
  'profiles.create': post('/api/profiles', { bodyMode: 'required' }),
  'profiles.update': put('/api/profiles/:id', { pathParams: { id: 'profileId' } as const, bodyMode: 'required' }),
  'profiles.delete': del('/api/profiles/:id', { pathParams: ID_P }),

  'skills.list': get('/api/skills', { queryParams: ['q'] as const }),
  'skills.catalog': get('/api/skills/scoped/catalog', { queryParams: ['nodeId', 'cwd', 'q'] as const }),
  'skills.read': get('/api/skills/:id', { pathParams: ID_P, queryParams: ['path', 'nodeId', 'cwd'] as const }),
  'skills.save': put('/api/skills/:id', { pathParams: ID_P, bodyMode: 'required' }),
  'skills.delete': del('/api/skills/:id', { pathParams: ID_P }),
  'skills.kits_status': get('/api/skills/kits', { queryParams: ['nodeId', 'cwd'] as const }),
  'skills.kits_record': post('/api/skills/kits/:id/record', { pathParams: ID_P, bodyMode: 'optional' }),
  'skills.kits_export': post('/api/skills/kits/export', { bodyMode: 'required' }),

  'templates.list': get('/api/templates'),
  'templates.save': put('/api/templates/:id', { pathParams: ID_P, bodyMode: 'required' }),
  'templates.delete': del('/api/templates/:id', { pathParams: ID_P }),

  'preferences.ui_get': get('/api/preferences/ui'),
  'preferences.ui_update': put('/api/preferences/ui', { bodyMode: 'required' }),
} as const satisfies Record<string, CoreHttpRouteDescriptor>

export type CoreHttpRouteKey = keyof typeof CORE_HTTP_ROUTES

export interface OkResponse { ok: boolean }

export interface ModelDefaultsState {
  ok?: boolean
  defaultModel: string
  defaultThinkingLevel: string
  modelThinkingLevels: Record<string, string>
  defaultCompactionModel?: string
  defaultCompactionThinkingLevel?: string
}

export interface ModelDefaultsUpdateInput {
  model?: string
  thinkingLevel?: string
  compactionModel?: string
  compactionThinkingLevel?: string
  modelThinking?: string
  modelThinkingLevel?: string
  modelThinkingLevels?: Record<string, string>
}

export interface ProfileUpsertBody {
  name?: string
  model?: string
  thinkingLevel?: '' | ModelThinkingLevel
  nodeId?: string
  cwd?: string
  tags?: string[]
  skills?: string[]
  starters?: ProfileStarterPrompt[]
  managedByPlugin?: string
  restrictToCwd?: boolean
  system?: string
}

type EmptyInput = Record<string, never>
type IdInput = { id: string }
type ConvIdInput = { conversationId: number }
type OptionalCasSeq = { expectedStateSeq?: number }
type Rpc<I, O> = { input: I; output: O }

export interface CoreRpcContract {
  'asks.list': Rpc<AskListFilter, AskSpec[]>
  'asks.cancel': Rpc<IdInput, OkResponse>
  'asks.answer': Rpc<{ id: string; answers: AskAnswers; expectedStateSeq?: number }, OkResponse>

  'auth.status': Rpc<EmptyInput, AuthStatus>
  'auth.setup': Rpc<{ password: string }, AuthToken>
  'auth.login': Rpc<{ password: string }, AuthToken>

  'conversations.search': Rpc<{ q: string } & ConversationSearchOptions, ConversationSearchResponse>
  'conversations.list': Rpc<ConversationListQuery, ConversationListPage>
  'conversations.get': Rpc<ConvIdInput & (ConversationDetailOptions | { view: 'summary' }), ConversationSummary | ConversationDetail>
  'conversations.entry': Rpc<ConvIdInput & { entryId: number }, ConversationEntry>
  'conversations.queued_input': Rpc<ConvIdInput & { submissionId: number }, ConversationQueuedInput | null>
  'conversations.grep': Rpc<ConversationGrepOptions, ConversationGrepResponse>
  'conversations.create': Rpc<ConversationInit, ConversationSummary>
  'conversations.update': Rpc<ConvIdInput & ConversationPatch & OptionalCasSeq, ConversationSummary>
  'conversations.runtime_model': Rpc<ConvIdInput & ConversationRuntimeModelRequest & OptionalCasSeq, ConversationSummary>
  'conversations.send': Rpc<
    ConvIdInput & OptionalCasSeq & {
      wait?: boolean
      text: string
      meta?: Record<string, unknown>
      whenBusy?: WhenBusy
      whenPendingAsk?: WhenPendingAsk
      attachments?: string[]
      references?: ContextReference[]
      model?: string
      thinkingLevel?: '' | ModelThinkingLevel
      modelScope?: PromptModelScope
    },
    ConversationSubmissionResult
  >
  'conversations.rewrite': Rpc<Omit<CoreRpcContract['conversations.send']['input'], 'whenBusy'> & { entryId: number; expectedStateSeq: number }, ConversationSubmissionResult>
  'conversations.continue': Rpc<ConvIdInput & OptionalCasSeq & { wait?: boolean }, ConversationSubmissionResult>
  'conversations.withdraw': Rpc<ConvIdInput & ConversationWithdrawRequest & OptionalCasSeq, ConversationWithdrawResponse>
  'conversations.promote': Rpc<ConvIdInput & ConversationPromoteQueuedRequest & OptionalCasSeq, ConversationPromoteQueuedResponse>
  'conversations.abort': Rpc<ConvIdInput & OptionalCasSeq, OkResponse>
  'conversations.reset': Rpc<ConvIdInput & OptionalCasSeq & { handoff?: string }, ConversationSummary>
  'conversations.compact': Rpc<ConvIdInput & OptionalCasSeq & { instructions?: string }, ConversationCompactResponse>
  'conversations.fork': Rpc<ConvIdInput & ConversationForkRequest, ConversationSummary>
  'conversations.delete': Rpc<ConvIdInput & OptionalCasSeq, OkResponse>
  'conversations.bulk_delete': Rpc<ConversationBulkDeleteRequest, ConversationBulkDeleteResponse>
  'conversations.artifacts_list': Rpc<ConvIdInput, PublicArtifactMetadata[]>

  'models.list': Rpc<{ q?: string }, ModelCatalog>
  'models.providers': Rpc<EmptyInput, ModelProviderSummary[]>
  'models.refresh': Rpc<{ provider?: string; providers?: string[]; force?: boolean }, ModelProvidersRefreshResult>
  'models.test': Rpc<{ provider: string }, ModelProviderTestResult>
  'models.default_get': Rpc<EmptyInput, ModelDefaultsState>
  'models.default': Rpc<ModelDefaultsUpdateInput, ModelDefaultsState>
  'models.filter': Rpc<SetModelFilterBody, SetModelFilterResult>

  'providers.list': Rpc<EmptyInput, ProviderConfig[]>
  'providers.set': Rpc<{ providers: ProviderConfig[] }, ProviderConfig[]>

  'credentials.list': Rpc<EmptyInput, CredentialSummary[]>
  'credentials.set': Rpc<{ id: string; value: string }, OkResponse>
  'credentials.delete': Rpc<IdInput, OkResponse>

  'nodes.list': Rpc<EmptyInput, NodeInfo[]>
  'nodes.endpoints': Rpc<EmptyInput, HubAccessInfo>
  'nodes.dirs': Rpc<{ id: string; path?: string; includeFiles?: boolean }, NodeDirectoryListing>
  'nodes.issue': Rpc<{ nodeId: string; hubUrl?: string }, NodeIssuedToken>
  'nodes.remove': Rpc<IdInput, OkResponse>
  'nodes.upgrade_check': Rpc<{ id: string; registryUrl?: string }, NodeUpgradeCheckResult>
  'nodes.upgrade': Rpc<IdInput & NodeUpgradeInput, NodeUpgradeResult>
  'nodes.auto_upgrade_retry': Rpc<IdInput, NodeAutoUpgradeStatus>
  'nodes.forwards': Rpc<EmptyInput, NodeForwardSession[]>
  'nodes.forward_inspect': Rpc<IdInput, NodeForwardSession>
  'nodes.forward_stop': Rpc<IdInput, OkResponse>

  'omnibox.search': Rpc<OmniboxSearchQuery, OmniboxSearchResponse>
  'omnibox.suggest': Rpc<OmniboxSuggestQuery, OmniboxSuggestResponse>

  'plugins.list': Rpc<EmptyInput, PluginSummary[]>
  'plugins.config_catalog': Rpc<EmptyInput, PluginConfigCatalogEntry[]>
  'plugins.manifest': Rpc<IdInput, PluginManifestProjection>
  'plugins.doc': Rpc<{ pluginId: string; name: string; conversationId?: number }, PublicPluginDoc | PublicPluginSessionDoc>
  'plugins.config_get': Rpc<IdInput, PluginConfigResponse>
  'plugins.doctor': Rpc<{ path?: string; id?: string }, PluginDoctorReport>
  'plugins.config_set': Rpc<{ id: string; values: Record<string, PluginConfigFieldValue | null> }, OkResponse>
  'plugins.enable': Rpc<IdInput, PluginSummary[]>
  'plugins.disable': Rpc<{ id: string; force?: boolean }, PluginSummary[]>
  'plugins.reload': Rpc<IdInput, PluginReloadResult>
  'plugins.rescan': Rpc<EmptyInput, PluginRescanResult>
  'plugins.install': Rpc<{ source: string; enable?: boolean }, PluginInstallResult>
  'plugins.update': Rpc<{ id: string; source?: string }, PluginUpdateResult>
  'plugins.remove': Rpc<IdInput, PluginRemoveResult>

  'profiles.list': Rpc<EmptyInput, Profile[]>
  'profiles.get': Rpc<IdInput, Profile>
  'profiles.create': Rpc<IdInput & ProfileUpsertBody, Profile>
  'profiles.update': Rpc<{ profileId: string; id?: string } & ProfileUpsertBody, Profile>
  'profiles.delete': Rpc<IdInput, OkResponse>

  'skills.list': Rpc<{ q?: string }, SkillSummary[]>
  'skills.catalog': Rpc<{ nodeId: string; cwd?: string; q?: string }, ScopedSkillCatalog>
  'skills.read': Rpc<{ id: string; path?: string; nodeId?: string; cwd?: string }, { text: string }>
  'skills.save': Rpc<IdInput & SkillSaveRequest, SkillSummary>
  'skills.delete': Rpc<IdInput, OkResponse>
  'skills.kits_status': Rpc<{ nodeId?: string; cwd?: string }, SkillKitsStatusResponse>
  'skills.kits_record': Rpc<SkillKitRecordInput, SkillKitRecordResult>
  'skills.kits_export': Rpc<SkillKitExportInput, SkillKitExportResult>

  'templates.list': Rpc<EmptyInput, PromptTemplate[]>
  'templates.save': Rpc<{ id: string; label: string; prompt: string; model?: string; thinkingLevel?: '' | ModelThinkingLevel; modelScope?: PromptModelScope }, PromptTemplate>
  'templates.delete': Rpc<IdInput, OkResponse>

  'preferences.ui_get': Rpc<EmptyInput, UiPreferences>
  'preferences.ui_update': Rpc<UiPreferences, UiPreferences>
}

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
const _coreRpcContractKeyLock: AssertExact<keyof CoreRpcContract, CoreHttpRouteKey> = true
void _coreRpcContractKeyLock
