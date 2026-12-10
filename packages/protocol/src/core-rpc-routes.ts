/**
 * Browser-safe Core HTTP route table (`CORE_HTTP_ROUTES`) and pure-TS RPC contract (`CoreRpcContract`).
 *
 * Strictly zero `typebox`, zero `request-schemas.ts`, zero `plugin.ts`, zero runtime schema payloads:
 * - Consumed by `@helmx/protocol/browser` (`createCoreRpcClient`) and Web UI (`@helmx/web`);
 * - Reused directly by server-only `packages/protocol/src/core-ops/*.ts` so HTTP route method,
 *   path, `pathParams`, `queryParams`, and `bodyMode` have a single source of truth locked at compile time.
 */
import type { ArtifactMetadata } from './artifact.js'
import type { AskAnswers, AskListFilter, AskSpec } from './ask.js'
import type {
  ModelCatalog,
  ModelProviderSummary,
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
  ConversationEntry,
  ConversationInit,
  ConversationListFilter,
  ConversationPatch,
  ConversationSummary,
  InputOrigin,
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
}

const OMNIBOX_CONTEXT_QUERY_PARAMS = [
  'limit',
  'locale',
  'conversationId',
  'surface',
  'pluginId',
  'screenId',
  'profileId',
  'entityId',
  'surfaceParams',
] as const

export const CORE_HTTP_ROUTES = {
  // asks (3)
  'asks.list': {
    method: 'GET',
    path: '/api/asks',
    queryParams: ['conversationId', 'status'] as const,
    bodyMode: 'none',
  },
  'asks.cancel': {
    method: 'POST',
    path: '/api/asks/:askId/cancel',
    pathParams: { askId: 'id' } as const,
    bodyMode: 'none',
  },
  'asks.answer': {
    method: 'POST',
    path: '/api/asks/:askId/answer',
    pathParams: { askId: 'id' } as const,
    bodyMode: 'required',
  },

  // auth (3)
  'auth.status': {
    method: 'GET',
    path: '/api/auth/status',
    bodyMode: 'none',
  },
  'auth.setup': {
    method: 'POST',
    path: '/api/auth/setup',
    bodyMode: 'required',
  },
  'auth.login': {
    method: 'POST',
    path: '/api/auth/login',
    bodyMode: 'required',
  },

  // conversations (18)
  'conversations.search': {
    method: 'GET',
    path: '/api/search',
    queryParams: [
      'q',
      'conversationId',
      'limit',
      'offset',
      'maxPerConversation',
      'profileId',
      'ownedBy',
      'topLevelOnly',
      'tag',
      'updatedAfter',
      'updatedBefore',
    ] as const,
    bodyMode: 'none',
  },
  'conversations.list': {
    method: 'GET',
    path: '/api/conversations',
    queryParams: {
      profileId: 'profileId',
      status: 'status',
      tag: 'tag',
      ownedBy: 'ownedBy',
      parent: 'parentConversationId',
      topLevelOnly: 'topLevelOnly',
      all: 'all',
      q: 'q',
      nodeId: 'nodeId',
      cwd: 'cwd',
      sort: 'sort',
      limit: 'limit',
      offset: 'offset',
    } as const,
    bodyMode: 'none',
  },
  'conversations.get': {
    method: 'GET',
    path: '/api/conversations/:id',
    pathParams: { id: 'conversationId' } as const,
    queryParams: ['limit', 'turns', 'cursor', 'view'] as const,
    bodyMode: 'none',
  },
  'conversations.entry': {
    method: 'GET',
    path: '/api/conversations/:id/entries/:entryId',
    pathParams: { id: 'conversationId', entryId: 'entryId' } as const,
    bodyMode: 'none',
  },
  'conversations.grep': {
    method: 'GET',
    path: '/api/conversations/:id/grep',
    pathParams: { id: 'conversationId' } as const,
    queryParams: ['pattern', 'regex', 'ignoreCase', 'scope', 'afterResetOnly', 'limit', 'cursor'] as const,
    bodyMode: 'none',
  },
  'conversations.create': {
    method: 'POST',
    path: '/api/conversations',
    bodyMode: 'required',
  },
  'conversations.update': {
    method: 'PATCH',
    path: '/api/conversations/:id',
    pathParams: { id: 'conversationId' } as const,
    bodyMode: 'required',
  },
  'conversations.runtime_model': {
    method: 'PUT',
    path: '/api/conversations/:id/runtime-model',
    pathParams: { id: 'conversationId' } as const,
    bodyMode: 'required',
  },
  'conversations.send': {
    method: 'POST',
    path: '/api/conversations/:id/input',
    pathParams: { id: 'conversationId' } as const,
    queryParams: ['wait'] as const,
    bodyMode: 'required',
  },
  'conversations.continue': {
    method: 'POST',
    path: '/api/conversations/:id/continue',
    pathParams: { id: 'conversationId' } as const,
    queryParams: ['wait'] as const,
    bodyMode: 'none',
  },
  'conversations.withdraw': {
    method: 'POST',
    path: '/api/conversations/:id/withdraw',
    pathParams: { id: 'conversationId' } as const,
    bodyMode: 'required',
  },
  'conversations.promote': {
    method: 'POST',
    path: '/api/conversations/:id/promote',
    pathParams: { id: 'conversationId' } as const,
    bodyMode: 'required',
  },
  'conversations.abort': {
    method: 'POST',
    path: '/api/conversations/:id/abort',
    pathParams: { id: 'conversationId' } as const,
    bodyMode: 'none',
  },
  'conversations.reset': {
    method: 'POST',
    path: '/api/conversations/:id/reset',
    pathParams: { id: 'conversationId' } as const,
    bodyMode: 'optional',
  },
  'conversations.compact': {
    method: 'POST',
    path: '/api/conversations/:id/compact',
    pathParams: { id: 'conversationId' } as const,
    bodyMode: 'optional',
  },
  'conversations.fork': {
    method: 'POST',
    path: '/api/conversations/:id/fork',
    pathParams: { id: 'conversationId' } as const,
    bodyMode: 'optional',
  },
  'conversations.delete': {
    method: 'DELETE',
    path: '/api/conversations/:id',
    pathParams: { id: 'conversationId' } as const,
    bodyMode: 'none',
  },
  'conversations.bulk_delete': {
    method: 'POST',
    path: '/api/conversations/bulk-delete',
    bodyMode: 'required',
  },
  'conversations.artifacts_list': {
    method: 'GET',
    path: '/api/conversations/:id/artifacts',
    pathParams: { id: 'conversationId' } as const,
    bodyMode: 'none',
  },

  // models (6)
  'models.list': {
    method: 'GET',
    path: '/api/models',
    queryParams: ['q'] as const,
    bodyMode: 'none',
  },
  'models.providers': {
    method: 'GET',
    path: '/api/models/providers',
    bodyMode: 'none',
  },
  'models.refresh': {
    method: 'POST',
    path: '/api/models/refresh',
    bodyMode: 'optional',
  },
  'models.default_get': {
    method: 'GET',
    path: '/api/models/default',
    bodyMode: 'none',
  },
  'models.default': {
    method: 'PUT',
    path: '/api/models/default',
    bodyMode: 'optional',
  },
  'models.filter': {
    method: 'PUT',
    path: '/api/models/filter',
    bodyMode: 'optional',
  },

  // providers (2)
  'providers.list': {
    method: 'GET',
    path: '/api/providers',
    bodyMode: 'none',
  },
  'providers.set': {
    method: 'PUT',
    path: '/api/providers',
    bodyMode: 'required',
  },

  // credentials (3)
  'credentials.list': {
    method: 'GET',
    path: '/api/credentials',
    bodyMode: 'none',
  },
  'credentials.set': {
    method: 'PUT',
    path: '/api/credentials/:id',
    pathParams: { id: 'id' } as const,
    bodyMode: 'required',
  },
  'credentials.delete': {
    method: 'DELETE',
    path: '/api/credentials/:id',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },

  // nodes (11)
  'nodes.list': {
    method: 'GET',
    path: '/api/nodes',
    bodyMode: 'none',
  },
  'nodes.endpoints': {
    method: 'GET',
    path: '/api/nodes/endpoints',
    bodyMode: 'none',
  },
  'nodes.dirs': {
    method: 'GET',
    path: '/api/nodes/:id/dirs',
    pathParams: { id: 'id' } as const,
    queryParams: ['path', 'includeFiles'] as const,
    bodyMode: 'none',
  },
  'nodes.issue': {
    method: 'POST',
    path: '/api/nodes/issue',
    bodyMode: 'required',
  },
  'nodes.remove': {
    method: 'DELETE',
    path: '/api/nodes/:id',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },
  'nodes.upgrade_check': {
    method: 'GET',
    path: '/api/nodes/:id/upgrade/check',
    pathParams: { id: 'id' } as const,
    queryParams: ['registryUrl'] as const,
    bodyMode: 'none',
  },
  'nodes.upgrade': {
    method: 'POST',
    path: '/api/nodes/:id/upgrade',
    pathParams: { id: 'id' } as const,
    bodyMode: 'optional',
  },
  'nodes.auto_upgrade_retry': {
    method: 'POST',
    path: '/api/nodes/:id/auto-upgrade/retry',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },
  'nodes.forwards': {
    method: 'GET',
    path: '/api/nodes/forward',
    bodyMode: 'none',
  },
  'nodes.forward_inspect': {
    method: 'GET',
    path: '/api/nodes/forward/:id',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },
  'nodes.forward_stop': {
    method: 'DELETE',
    path: '/api/nodes/forward/:id',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },

  // omnibox (2)
  'omnibox.search': {
    method: 'GET',
    path: '/api/omnibox/search',
    queryParams: ['q', ...OMNIBOX_CONTEXT_QUERY_PARAMS, 'contextOnly'] as const,
    bodyMode: 'none',
  },
  'omnibox.suggest': {
    method: 'GET',
    path: '/api/omnibox/suggest',
    queryParams: [...OMNIBOX_CONTEXT_QUERY_PARAMS] as const,
    bodyMode: 'none',
  },

  // plugins (14)
  'plugins.list': {
    method: 'GET',
    path: '/api/plugins',
    bodyMode: 'none',
  },
  'plugins.config_catalog': {
    method: 'GET',
    path: '/api/plugins/config-catalog',
    bodyMode: 'none',
  },
  'plugins.manifest': {
    method: 'GET',
    path: '/api/plugins/:id/manifest',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },
  'plugins.doc': {
    method: 'GET',
    path: '/api/plugins/:id/docs/:name',
    pathParams: { id: 'pluginId', name: 'name' } as const,
    queryParams: ['conversationId'] as const,
    bodyMode: 'none',
  },
  'plugins.config_get': {
    method: 'GET',
    path: '/api/plugins/:id/config',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },
  'plugins.doctor': {
    method: 'POST',
    path: '/api/plugins/doctor',
    bodyMode: 'required',
  },
  'plugins.config_set': {
    method: 'PUT',
    path: '/api/plugins/:id/config',
    pathParams: { id: 'id' } as const,
    bodyMode: 'required',
  },
  'plugins.enable': {
    method: 'POST',
    path: '/api/plugins/:id/enable',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },
  'plugins.disable': {
    method: 'POST',
    path: '/api/plugins/:id/disable',
    pathParams: { id: 'id' } as const,
    queryParams: ['force'] as const,
    bodyMode: 'optional',
  },
  'plugins.reload': {
    method: 'POST',
    path: '/api/plugins/:id/reload',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },
  'plugins.rescan': {
    method: 'POST',
    path: '/api/plugins/rescan',
    bodyMode: 'none',
  },
  'plugins.install': {
    method: 'POST',
    path: '/api/plugins/install',
    bodyMode: 'required',
  },
  'plugins.update': {
    method: 'POST',
    path: '/api/plugins/:id/update',
    pathParams: { id: 'id' } as const,
    bodyMode: 'optional',
  },
  'plugins.remove': {
    method: 'POST',
    path: '/api/plugins/:id/remove',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },

  // profiles (5)
  'profiles.list': {
    method: 'GET',
    path: '/api/profiles',
    bodyMode: 'none',
  },
  'profiles.get': {
    method: 'GET',
    path: '/api/profiles/:id',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },
  'profiles.create': {
    method: 'POST',
    path: '/api/profiles',
    bodyMode: 'required',
  },
  'profiles.update': {
    method: 'PUT',
    path: '/api/profiles/:id',
    pathParams: { id: 'profileId' } as const,
    bodyMode: 'required',
  },
  'profiles.delete': {
    method: 'DELETE',
    path: '/api/profiles/:id',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },

  // skills (8)
  'skills.list': {
    method: 'GET',
    path: '/api/skills',
    queryParams: ['q'] as const,
    bodyMode: 'none',
  },
  'skills.catalog': {
    method: 'GET',
    path: '/api/skills/scoped/catalog',
    queryParams: ['nodeId', 'cwd', 'q'] as const,
    bodyMode: 'none',
  },
  'skills.read': {
    method: 'GET',
    path: '/api/skills/:id',
    pathParams: { id: 'id' } as const,
    queryParams: ['path', 'nodeId', 'cwd'] as const,
    bodyMode: 'none',
  },
  'skills.save': {
    method: 'PUT',
    path: '/api/skills/:id',
    pathParams: { id: 'id' } as const,
    bodyMode: 'required',
  },
  'skills.delete': {
    method: 'DELETE',
    path: '/api/skills/:id',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },
  'skills.kits_status': {
    method: 'GET',
    path: '/api/skills/kits',
    queryParams: ['nodeId', 'cwd'] as const,
    bodyMode: 'none',
  },
  'skills.kits_record': {
    method: 'POST',
    path: '/api/skills/kits/:id/record',
    pathParams: { id: 'id' } as const,
    bodyMode: 'optional',
  },
  'skills.kits_export': {
    method: 'POST',
    path: '/api/skills/kits/export',
    bodyMode: 'required',
  },

  // templates (3)
  'templates.list': {
    method: 'GET',
    path: '/api/templates',
    bodyMode: 'none',
  },
  'templates.save': {
    method: 'PUT',
    path: '/api/templates/:id',
    pathParams: { id: 'id' } as const,
    bodyMode: 'required',
  },
  'templates.delete': {
    method: 'DELETE',
    path: '/api/templates/:id',
    pathParams: { id: 'id' } as const,
    bodyMode: 'none',
  },

  // preferences (2)
  'preferences.ui_get': {
    method: 'GET',
    path: '/api/preferences/ui',
    bodyMode: 'none',
  },
  'preferences.ui_update': {
    method: 'PUT',
    path: '/api/preferences/ui',
    bodyMode: 'required',
  },
} as const satisfies Record<string, CoreHttpRouteDescriptor>

export type CoreHttpRouteKey = keyof typeof CORE_HTTP_ROUTES

export interface OkResponse {
  ok: boolean
}

export interface SubmissionAcceptedResponse {
  submissionId: string
  entry?: ConversationEntry
  reply?: string
}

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

export interface CoreRpcContract {
  // asks (3)
  'asks.list': {
    input: AskListFilter
    output: AskSpec[]
  }
  'asks.cancel': {
    input: { id: string }
    output: OkResponse
  }
  'asks.answer': {
    input: { id: string; answers: AskAnswers; expectedStateSeq?: number }
    output: OkResponse
  }

  // auth (3)
  'auth.status': {
    input: Record<string, never>
    output: AuthStatus
  }
  'auth.setup': {
    input: { password: string }
    output: AuthToken
  }
  'auth.login': {
    input: { password: string }
    output: AuthToken
  }

  // conversations (18)
  'conversations.search': {
    input: { q: string } & ConversationSearchOptions
    output: ConversationSearchResponse
  }
  'conversations.list': {
    input: ConversationListFilter & { all?: boolean }
    output: ConversationSummary[]
  }
  'conversations.get': {
    input: { conversationId: number; limit?: number; turns?: number; cursor?: string; view?: 'full' | 'compact' }
    output: ConversationDetail
  }
  'conversations.entry': {
    input: { conversationId: number; entryId: number }
    output: ConversationEntry
  }
  'conversations.grep': {
    input: { conversationId: number } & ConversationGrepOptions
    output: ConversationGrepResponse
  }
  'conversations.create': {
    input: ConversationInit
    output: ConversationSummary
  }
  'conversations.update': {
    input: { conversationId: number } & ConversationPatch
    output: ConversationSummary
  }
  'conversations.runtime_model': {
    input: { conversationId: number } & ConversationRuntimeModelRequest
    output: ConversationSummary
  }
  'conversations.send': {
    input: {
      conversationId: number
      wait?: boolean
      text: string
      whenBusy?: WhenBusy
      whenPendingAsk?: WhenPendingAsk
      origin?: InputOrigin
      meta?: Record<string, unknown>
      attachments?: string[]
      references?: ContextReference[]
      replaceFromEntryId?: number
      model?: string
      thinkingLevel?: '' | ModelThinkingLevel
      modelScope?: PromptModelScope
    }
    output: SubmissionAcceptedResponse
  }
  'conversations.continue': {
    input: { conversationId: number; wait?: boolean }
    output: SubmissionAcceptedResponse
  }
  'conversations.withdraw': {
    input: { conversationId: number } & ConversationWithdrawRequest
    output: ConversationWithdrawResponse
  }
  'conversations.promote': {
    input: { conversationId: number } & ConversationPromoteQueuedRequest
    output: ConversationPromoteQueuedResponse
  }
  'conversations.abort': {
    input: { conversationId: number }
    output: OkResponse
  }
  'conversations.reset': {
    input: { conversationId: number; handoff?: string }
    output: ConversationSummary
  }
  'conversations.compact': {
    input: { conversationId: number; instructions?: string }
    output: ConversationCompactResponse
  }
  'conversations.fork': {
    input: { conversationId: number } & ConversationForkRequest
    output: ConversationSummary
  }
  'conversations.delete': {
    input: { conversationId: number }
    output: OkResponse
  }
  'conversations.bulk_delete': {
    input: ConversationBulkDeleteRequest
    output: ConversationBulkDeleteResponse
  }
  'conversations.artifacts_list': {
    input: { conversationId: number }
    output: ArtifactMetadata[]
  }

  // models (6)
  'models.list': {
    input: { q?: string }
    output: ModelCatalog
  }
  'models.providers': {
    input: Record<string, never>
    output: ModelProviderSummary[]
  }
  'models.refresh': {
    input: { provider?: string; providers?: string[]; force?: boolean }
    output: ModelProvidersRefreshResult
  }
  'models.default_get': {
    input: Record<string, never>
    output: ModelDefaultsState
  }
  'models.default': {
    input: ModelDefaultsUpdateInput
    output: ModelDefaultsState
  }
  'models.filter': {
    input: SetModelFilterBody
    output: SetModelFilterResult
  }

  // providers (2)
  'providers.list': {
    input: Record<string, never>
    output: ProviderConfig[]
  }
  'providers.set': {
    input: { providers: ProviderConfig[] }
    output: ProviderConfig[]
  }

  // credentials (3)
  'credentials.list': {
    input: Record<string, never>
    output: CredentialSummary[]
  }
  'credentials.set': {
    input: { id: string; value: string }
    output: OkResponse
  }
  'credentials.delete': {
    input: { id: string }
    output: OkResponse
  }

  // nodes (11)
  'nodes.list': {
    input: Record<string, never>
    output: NodeInfo[]
  }
  'nodes.endpoints': {
    input: Record<string, never>
    output: HubAccessInfo
  }
  'nodes.dirs': {
    input: { id: string; path?: string; includeFiles?: boolean }
    output: NodeDirectoryListing
  }
  'nodes.issue': {
    input: { nodeId: string; hubUrl?: string }
    output: NodeIssuedToken
  }
  'nodes.remove': {
    input: { id: string }
    output: OkResponse
  }
  'nodes.upgrade_check': {
    input: { id: string; registryUrl?: string }
    output: NodeUpgradeCheckResult
  }
  'nodes.upgrade': {
    input: { id: string } & NodeUpgradeInput
    output: NodeUpgradeResult
  }
  'nodes.auto_upgrade_retry': {
    input: { id: string }
    output: NodeAutoUpgradeStatus
  }
  'nodes.forwards': {
    input: Record<string, never>
    output: NodeForwardSession[]
  }
  'nodes.forward_inspect': {
    input: { id: string }
    output: NodeForwardSession
  }
  'nodes.forward_stop': {
    input: { id: string }
    output: OkResponse
  }

  // omnibox (2)
  'omnibox.search': {
    input: OmniboxSearchQuery
    output: OmniboxSearchResponse
  }
  'omnibox.suggest': {
    input: OmniboxSuggestQuery
    output: OmniboxSuggestResponse
  }

  // plugins (14)
  'plugins.list': {
    input: Record<string, never>
    output: PluginSummary[]
  }
  'plugins.config_catalog': {
    input: Record<string, never>
    output: PluginConfigCatalogEntry[]
  }
  'plugins.manifest': {
    input: { id: string }
    output: PluginManifestProjection
  }
  'plugins.doc': {
    input: { pluginId: string; name: string; conversationId?: number }
    output: PublicPluginDoc | PublicPluginSessionDoc
  }
  'plugins.config_get': {
    input: { id: string }
    output: PluginConfigResponse
  }
  'plugins.doctor': {
    input: { path?: string; id?: string }
    output: PluginDoctorReport
  }
  'plugins.config_set': {
    input: { id: string; values: Record<string, PluginConfigFieldValue | null> }
    output: OkResponse
  }
  'plugins.enable': {
    input: { id: string }
    output: PluginSummary[]
  }
  'plugins.disable': {
    input: { id: string; force?: boolean }
    output: PluginSummary[]
  }
  'plugins.reload': {
    input: { id: string }
    output: PluginReloadResult
  }
  'plugins.rescan': {
    input: Record<string, never>
    output: PluginRescanResult
  }
  'plugins.install': {
    input: { source: string; enable?: boolean }
    output: PluginInstallResult
  }
  'plugins.update': {
    input: { id: string; source?: string }
    output: PluginUpdateResult
  }
  'plugins.remove': {
    input: { id: string }
    output: PluginRemoveResult
  }

  // profiles (5)
  'profiles.list': {
    input: Record<string, never>
    output: Profile[]
  }
  'profiles.get': {
    input: { id: string }
    output: Profile
  }
  'profiles.create': {
    input: { id: string } & ProfileUpsertBody
    output: Profile
  }
  'profiles.update': {
    input: { profileId: string; id?: string } & ProfileUpsertBody
    output: Profile
  }
  'profiles.delete': {
    input: { id: string }
    output: OkResponse
  }

  // skills (8)
  'skills.list': {
    input: { q?: string }
    output: SkillSummary[]
  }
  'skills.catalog': {
    input: { nodeId: string; cwd?: string; q?: string }
    output: ScopedSkillCatalog
  }
  'skills.read': {
    input: { id: string; path?: string; nodeId?: string; cwd?: string }
    output: { text: string }
  }
  'skills.save': {
    input: { id: string } & SkillSaveRequest
    output: SkillSummary
  }
  'skills.delete': {
    input: { id: string }
    output: OkResponse
  }
  'skills.kits_status': {
    input: { nodeId?: string; cwd?: string }
    output: SkillKitsStatusResponse
  }
  'skills.kits_record': {
    input: SkillKitRecordInput
    output: SkillKitRecordResult
  }
  'skills.kits_export': {
    input: SkillKitExportInput
    output: SkillKitExportResult
  }

  // templates (3)
  'templates.list': {
    input: Record<string, never>
    output: PromptTemplate[]
  }
  'templates.save': {
    input: {
      id: string
      label: string
      prompt: string
      model?: string
      thinkingLevel?: '' | ModelThinkingLevel
      modelScope?: PromptModelScope
    }
    output: PromptTemplate
  }
  'templates.delete': {
    input: { id: string }
    output: OkResponse
  }

  // preferences (2)
  'preferences.ui_get': {
    input: Record<string, never>
    output: UiPreferences
  }
  'preferences.ui_update': {
    input: UiPreferences
    output: UiPreferences
  }
}

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
const _coreRpcContractKeyLock: AssertExact<keyof CoreRpcContract, CoreHttpRouteKey> = true
void _coreRpcContractKeyLock
