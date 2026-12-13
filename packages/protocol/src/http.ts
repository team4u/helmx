/**
 * Fixed HTTP boundary protocol:
 * - Success: the entity or array is returned directly (no unified data wrapper).
 * - Failure: `{ error: { code, message, details? } }`.
 * Request/Response use the base lib's DOM types, with no dependency on node builtins.
 */

import type { ConversationOwnership, ConversationSummary, ModelThinkingLevel } from './conversation.js'
import type { HelmxErrorDetail } from './error.js'

export interface ApiErrorBody {
  error: HelmxErrorDetail
}

/** `GET /api/auth/status`. */
export interface AuthStatus {
  configured: boolean
  authenticated: boolean
}

/** Success response of `POST /api/auth/setup` / `POST /api/auth/login`. */
export interface AuthToken {
  token: string
}

/** `GET /api/credentials` list item; the secret itself never leaves the server. */
export interface CredentialSummary {
  id: string
  configured: boolean
}

/** `PUT /api/conversations/:id/runtime-model` request body. */
export interface ConversationRuntimeModelRequest {
  /** Target concrete (`provider/model`) or tier (`tier/<id>`) model reference; mutually exclusive with `clear`. */
  model?: string
  /** Optional thinking level override (`''` clears thinking override on target model); requires `model`. */
  thinkingLevel?: '' | ModelThinkingLevel
  /** When true, automatically restore baseline model/thinking when the next run settles; requires `model`. */
  resetOnRunEnd?: boolean
  /** Pass `true` to clear any active transient runtime model override and restore baseline; mutually exclusive with `model`/`thinkingLevel`/`resetOnRunEnd`. */
  clear?: boolean
}

/** `PUT /api/skills/:id` request body. */
export interface SkillSaveRequest {
  /** Full UTF-8 `SKILL.md` document (must parse cleanly and must not declare `managedByPlugin`). */
  skillMd: string
  /**
   * Optional map of skill-directory-relative reference file paths (e.g. `references/guide.md`) to UTF-8 text.
   * When omitted, existing reference files are preserved; when provided (including `{}`), declared files are
   * written atomically and undeclared reference files in the bundle are pruned.
   */
  references?: Record<string, string>
}

/** `POST /api/conversations/:id/fork` request body. */
export interface ConversationForkRequest {
  /** Fork anchor entry ID (a positive integer ordinal corresponding to ConversationEntry.id); defaults to the latest clean anchor when omitted. */
  entryId?: number
  title?: string
}

/** `POST /api/conversations/:id/compact` response. */
export interface ConversationCompactResponse {
  taskId: number
  conversation: ConversationSummary
}

/** `POST /api/conversations/:id/withdraw` request body. */
export interface ConversationWithdrawRequest {
  /** Queued submission ID to withdraw (positive integer). */
  submissionId: number
}

/** `POST /api/conversations/:id/withdraw` response. */
export interface ConversationWithdrawResponse {
  status: 'withdrawn' | 'already_placed' | 'settled'
  /** If the submission just entered execution or has settled and been assigned an entry ID, the corresponding entryId is returned. */
  entryId?: number
}

/** `POST /api/conversations/:id/promote` request body. */
export interface ConversationPromoteQueuedRequest {
  /** Queued submission ID to promote from `followUp` to `steer` (positive integer). */
  submissionId: number
}

/** `POST /api/conversations/:id/promote` response. */
export interface ConversationPromoteQueuedResponse {
  status: 'promoted' | 'already_steer' | 'already_placed' | 'settled'
  /** Returned if the submission already left the queue (`already_placed` / `settled`) with an entry ID. */
  entryId?: number
}

/** `POST /api/conversations/bulk-delete` request body. */
export interface ConversationBulkDeleteRequest {
  /**
   * Conversation ids to delete (positive safe integers, 1..1000 entries; deduplicated in first-seen order by the server).
   * Deleting a conversation cascades its derived child conversations (parentConversationId subtree, leaves first).
   */
  ids: number[]
}

/** Per-item failure entry of `POST /api/conversations/bulk-delete`. */
export interface ConversationBulkDeleteFailure {
  id: number
  /** Stable error code (e.g. `not_found`, `conversation_managed_by_plugin`). */
  code: string
  message: string
}

/**
 * `POST /api/conversations/bulk-delete` response: partial-success aggregation
 * (HTTP 200 whenever the request body is schema-valid; per-item outcomes live in `failures`).
 * An id already deleted earlier in the same batch (e.g. cascaded with its parent) counts as deleted.
 */
export interface ConversationBulkDeleteResponse {
  deleted: number[]
  failures: ConversationBulkDeleteFailure[]
}

/** Half-open UTF-16 highlight span `[start, end)` within `SearchHit.snippet`. */
export interface SearchHighlightRange {
  /** Inclusive UTF-16 start offset. */
  start: number
  /** Exclusive UTF-16 end offset (`end > start`). */
  end: number
}

/** Filter and pagination options for `GET /api/search`, `core:conversations.search`, and `ctx.host.searchConversations`. */
export interface ConversationSearchOptions {
  /** Restrict hits to a single conversation ID (positive safe integer). */
  conversationId?: number
  /** Restrict hits to conversations bound to this Profile ID. */
  profileId?: string
  /** Restrict hits by conversation ownership (`'human' | 'helmx'`). */
  ownedBy?: ConversationOwnership
  /** When true, restrict hits to top-level conversations (`parentConversationId` is unset). */
  topLevelOnly?: boolean
  /** Restrict hits to conversations carrying this exact tag. */
  tag?: string
  /** Restrict hits to conversations updated at or after this epoch ms timestamp. */
  updatedAfter?: number
  /** Restrict hits to conversations updated at or before this epoch ms timestamp. */
  updatedBefore?: number
  /** Maximum total hits returned (positive integer; HTTP boundary enforces `1..100`, default 20). */
  limit?: number
  /** Number of ranked hits to skip for pagination (non-negative integer `0..10000`, default 0). */
  offset?: number
  /** Maximum hits returned from any single conversation (positive integer `1..20`; default 2). */
  maxPerConversation?: number
}

/** Hit entry of `GET /api/search?q=...`. */
export interface SearchHit {
  conversationId: number
  /**
   * Locatable positive integer entry ID when the query matched the entry body.
   * Omitted for title-only matches so clients perform conversation-level navigation instead of jumping to an unrelated message.
   */
  entryId?: number
  snippet: string
  title?: string
  /** Bound Profile ID of the matching conversation (populated when conversation metadata is present). */
  profileId?: string
  /** Ownership of the matching conversation (`'human' | 'helmx'`; populated when conversation metadata is present). */
  ownedBy?: ConversationOwnership
  /** Last-updated epoch ms timestamp of the matching conversation (populated when conversation metadata is present). */
  updatedAt?: number
  /**
   * Sorted, non-overlapping UTF-16 `[start, end)` highlight spans inside `snippet` (plain text, zero HTML).
   * Always populated by the kernel search engine (`[]` when only `title` matched so clients do not fabricate snippet highlights);
   * may be omitted by minimal stubs.
   */
  highlights?: SearchHighlightRange[]
}

/** Paginated response of `GET /api/search?q=...`, `core:conversations.search`, and `ctx.host.searchConversations`. */
export interface ConversationSearchResponse {
  hits: SearchHit[]
  hasMore: boolean
}

/** Searchable entry scopes for single-conversation grep (`core:conversations.grep`). */
export const CONVERSATION_GREP_SCOPES = ['user', 'assistant', 'tool', 'thinking'] as const
export type ConversationGrepScope = (typeof CONVERSATION_GREP_SCOPES)[number]

/** Query and pagination options for `GET /api/conversations/:id/grep` and `core:conversations.grep`. */
export interface ConversationGrepOptions {
  /** Literal substring or regular expression pattern to match (1..500 chars). */
  pattern: string
  /** Interpret `pattern` as a regular expression (default false: literal substring). */
  regex?: boolean
  /** Case-insensitive matching (default true). */
  ignoreCase?: boolean
  /** Optional comma-separated scopes (`user,assistant,tool,thinking`; defaults to all). */
  scope?: string
  /** Restrict scan to entries strictly after the latest `pi.reset` boundary (default false). */
  afterResetOnly?: boolean
  /** Maximum matching entries to return per page (1..100; default 20). */
  limit?: number
  /** Opaque continuation cursor returned by a previous `conversations.grep` page. */
  cursor?: string
}

/** Single matching entry returned by `core:conversations.grep`. */
export interface ConversationGrepHit {
  entryId: number
  kind: string
  role: ConversationGrepScope
  toolName?: string
  matchCount: number
  snippets: string[]
}

/** Paginated response of `GET /api/conversations/:id/grep` and `core:conversations.grep`. */
export interface ConversationGrepResponse {
  conversationId: number
  hits: ConversationGrepHit[]
  hasMore: boolean
  nextCursor?: string
  scannedEntries: number
}

/** Single source of truth for static core CLI command paths (bidirectionally locked with @helmx/cli coreCommands() and the built-in skill SKILL.md). */
export const CORE_CLI_COMMAND_PATHS = [
  'setup',
  'login',
  'status',
  'doctor',
  'start',
  'stop',
  'restart',
  'service',
  'update',
  'events watch',
  'conversations list',
  'conversations get',
  'conversations entry',
  'conversations grep',
  'conversations file',
  'conversations create',
  'conversations update',
  'conversations runtime-model',
  'conversations delete',
  'conversations reset',
  'conversations compact',
  'conversations fork',
  'conversations watch',
  'ask',
  'send',
  'conversations continue',
  'conversations withdraw',
  'conversations promote',
  'abort',
  'asks list',
  'asks answer',
  'asks cancel',
  'profiles list',
  'profiles get',
  'profiles create',
  'profiles update',
  'profiles delete',
  'templates list',
  'templates save',
  'templates delete',
  'preferences ui',
  'providers list',
  'providers set',
  'credentials list',
  'credentials set',
  'credentials delete',
  'nodes list',
  'nodes endpoints',
  'nodes dirs',
  'nodes issue',
  'nodes remove',
  'nodes upgrade',
  'nodes retry-upgrade',
  'nodes forward',
  'nodes forwards',
  'nodes forward-inspect',
  'nodes forward-stop',
  'env exec',
  'plugins list',
  'plugins config-catalog',
  'plugins manifest',
  'plugins enable',
  'plugins disable',
  'plugins config',
  'plugins doc',
  'plugins client',
  'plugins doctor',
  'plugins reload',
  'plugins rescan',
  'plugins init',
  'plugins types',
  'plugins build',
  'plugins install',
  'plugins update',
  'plugins remove',
  'actions list',
  'artifacts list',
  'artifacts put',
  'artifacts get',
  'skills list',
  'skills read',
  'skills save',
  'skills delete',
  'skills kits',
  'skills kits-record',
  'skills export-kit',
  'models list',
  'models default',
  'models providers',
  'models refresh',
  'models test',
  'models filter',
  'search',
  'omnibox search',
  'omnibox suggest',
  'api',
] as const

export type CoreCliCommandPath = (typeof CORE_CLI_COMMAND_PATHS)[number]
