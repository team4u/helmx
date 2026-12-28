/** Fixed HTTP boundary DTOs and canonical static core CLI command paths (browser-safe). */
import type { RequestBody } from './request-schemas.js'
import type { ConversationSummary, QueuedConversationInput } from './conversation.js'
import type { ConversationRead } from './conversation-schemas.js'
import type { HelmxErrorDetail } from './error.js'

export interface ApiErrorBody { error: HelmxErrorDetail }
export interface AuthStatus { configured: boolean; authenticated: boolean }
export interface AuthToken { token: string }
export interface CredentialSummary { id: string; configured: boolean }

export interface ConversationRuntimeModelRequest extends RequestBody<'conversationRuntimeModel'> {}

export interface SkillSaveRequest {
  skillMd: string
  references?: Record<string, string>
}

export interface ConversationForkRequest extends RequestBody<'conversationFork'> {}

export interface ConversationCompactResponse {
  taskId: number
  conversation: ConversationSummary
}

export interface ConversationWithdrawRequest extends RequestBody<'conversationWithdraw'> {}
export interface ConversationWithdrawResponse {
  status: 'withdrawn' | 'already_placed' | 'settled'
  entryId?: number
  input?: Pick<QueuedConversationInput, 'text' | 'attachments' | 'references'>
}

export interface ConversationPromoteQueuedRequest extends RequestBody<'conversationPromote'> {}
export interface ConversationPromoteQueuedResponse {
  status: 'promoted' | 'already_steer' | 'already_placed' | 'settled'
  entryId?: number
}

export const MAX_CONVERSATION_BULK_DELETE_IDS = 1000
export interface ConversationBulkDeleteRequest extends RequestBody<'conversationBulkDelete'> {}
export interface ConversationBulkDeleteFailure { id: number; code: string; message: string }
export interface ConversationBulkDeleteResponse { deleted: number[]; failures: ConversationBulkDeleteFailure[] }
export interface SearchHighlightRange { start: number; end: number }

export const MAX_SEARCH_CONVERSATION_IDS = 1000

/** conversationIds excludes conversationId. An empty array matches nothing. */
export interface ConversationSearchOptions extends Omit<RequestBody<'conversationSearchQuery'>, 'q'> {}

export interface SearchHit extends SearchResult {}
type SearchResult = ConversationSearchResponse['hits'][number]

export interface ConversationSearchResponse extends ConversationRead<'search'> {}

export const CONVERSATION_GREP_ROLES = ['user', 'assistant', 'tool', 'thinking'] as const
export const CONVERSATION_GREP_TOOL_PHASES = ['call', 'result'] as const
export type ConversationGrepRole = (typeof CONVERSATION_GREP_ROLES)[number]
export type ConversationGrepToolPhase = (typeof CONVERSATION_GREP_TOOL_PHASES)[number]

/** Omit conversationIds to search the calling conversation since its latest reset. */
export interface ConversationGrepOptions extends RequestBody<'conversationGrep'> {}

export interface ConversationGrepHit {
  conversationId: number
  entryId: number
  kind: string
  role: ConversationGrepRole
  toolName?: string
  toolCallId?: string
  phase?: ConversationGrepToolPhase
  isError?: boolean
  errorCode?: string
  durationMs?: number
  summary: string
}

export interface ConversationGrepResponse {
  hits: ConversationGrepHit[]
  hasMore: boolean
  nextCursor?: string
  scannedEntries: number
}

/** Single source of truth for static core CLI command paths. */
export const CORE_CLI_COMMAND_PATHS = [
  'setup', 'login', 'status', 'doctor', 'start', 'stop', 'restart', 'service', 'update', 'events watch',
  'conversations list', 'conversations query', 'conversations get', 'conversations entry', 'conversations grep', 'conversations file', 'conversations file-watch',
  'conversations create', 'conversations update', 'conversations runtime-model', 'conversations delete',
  'conversations reset', 'conversations compact', 'conversations fork', 'conversations watch',
  'ask', 'send', 'conversations continue', 'conversations rewrite', 'conversations withdraw', 'conversations promote', 'conversations queued-input', 'abort',
  'asks list', 'asks answer', 'asks cancel',
  'profiles list', 'profiles get', 'profiles read-resource', 'profiles create', 'profiles update', 'profiles delete',
  'templates list', 'templates save', 'templates delete',
  'preferences ui',
  'providers list', 'providers set',
  'credentials list', 'credentials set', 'credentials delete',
  'nodes list', 'nodes endpoints', 'nodes dirs', 'nodes issue', 'nodes remove', 'nodes upgrade', 'nodes retry-upgrade',
  'nodes forward', 'nodes forwards', 'nodes forward-inspect', 'nodes forward-stop',
  'env exec',
  'plugins list', 'plugins config-catalog', 'plugins manifest', 'plugins enable', 'plugins disable',
  'plugins config', 'plugins doc', 'plugins group-memberships', 'plugins client', 'plugins doctor', 'plugins reload', 'plugins rescan',
  'plugins init', 'plugins types', 'plugins build', 'plugins install', 'plugins update', 'plugins remove',
  'actions list',
  'artifacts list', 'artifacts put', 'artifacts get',
  'skills list', 'skills read', 'skills save', 'skills delete',
  'models list', 'models default', 'models providers', 'models refresh', 'models test', 'models filter', 'models override-counts',
  'search', 'omnibox search', 'omnibox suggest', 'api',
] as const

export type CoreCliCommandPath = (typeof CORE_CLI_COMMAND_PATHS)[number]

/** Invalidation only. Clients reload through the authenticated file content endpoint. */
export type ConversationFileWatchFrame =
  | { type: 'ready'; mode: 'native' | 'polling' }
  | { type: 'change' | 'overflow' }
  | { type: 'error'; error: { code: string; message: string } }

export function isConversationFileWatchFrame(value: unknown): value is ConversationFileWatchFrame {
  if (!value || typeof value !== 'object' || !('type' in value)) return false
  if (value.type === 'ready') return 'mode' in value && (value.mode === 'native' || value.mode === 'polling')
  if (value.type === 'error' && 'error' in value) {
    const error = value.error
    return !!error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' &&
      'message' in error && typeof error.message === 'string'
  }
  return value.type === 'change' || value.type === 'overflow'
}
