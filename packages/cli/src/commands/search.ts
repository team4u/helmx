/** Full-text search and Omnibox search/suggest commands. */
import {
  CONVERSATION_CORE_OPERATIONS,
  FORBIDDEN_JSON_KEY_SET,
  HELMX_LOCALES,
  OMNIBOX_CORE_OPERATIONS,
  isHelmxLocale,
  isPlainObject,
  type ConversationSearchResponse,
  type OmniboxSearchResponse,
  type OmniboxSuggestResponse,
} from '@helmx/protocol'
import type { FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { resolveDisplayString } from '../output.js'
import { commandsFromOperations } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { printResult, resolveConversationFlag } from './shared.js'

const MAX_SEARCH_LIMIT = 100
const MAX_SURFACE_PARAMS_RAW_LENGTH = 4096
const MAX_SURFACE_PARAM_KEYS = 8
const MAX_SURFACE_PARAM_ENTRY_LENGTH = 128
const SINGLE_LINE_CONTROL_RE = /[\r\n\t\x00-\x1f\x7f]/

const SEARCH_OPS = CONVERSATION_CORE_OPERATIONS.filter(
  (op) => op.key === 'conversations.search',
) as ReadonlyArray<Extract<(typeof CONVERSATION_CORE_OPERATIONS)[number], { key: 'conversations.search' }>>

const SEARCH_FLAG_ORDER = [
  'conversation', 'profile', 'owned-by', 'top-level', 'tag', 'updated-after', 'updated-before', 'limit', 'offset', 'max-per-conversation',
] as const
const OMNIBOX_CONTEXT_FLAGS = ['surface', 'plugin', 'screen', 'profile', 'entity', 'surface-params', 'limit', 'locale', 'conversation'] as const
const OMNIBOX_CURRENT_FLAG: FlagSpec = { name: 'current', type: 'boolean', help: 'use HELMX_CONVERSATION_ID as conversation context (mutually exclusive with --conversation)' }

function validateSurfaceParamsFlag(raw: string): void {
  if (!raw.trim() || raw.length > MAX_SURFACE_PARAMS_RAW_LENGTH) {
    throw new CliError(`--surface-params must be a non-empty JSON object string (max ${MAX_SURFACE_PARAMS_RAW_LENGTH} chars)`, 'invalid_flag_value')
  }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new CliError('--surface-params must be valid JSON', 'invalid_flag_value') }
  if (!isPlainObject(parsed)) throw new CliError('--surface-params must be a JSON object of string values', 'invalid_flag_value')
  for (const forbidden of FORBIDDEN_JSON_KEY_SET) {
    if (Object.hasOwn(parsed, forbidden)) throw new CliError(`--surface-params must not contain forbidden prototype key "${forbidden}"`, 'invalid_flag_value')
  }
  const keys = Object.keys(parsed)
  if (keys.length > MAX_SURFACE_PARAM_KEYS) throw new CliError(`--surface-params exceeds maximum of ${MAX_SURFACE_PARAM_KEYS} keys`, 'invalid_flag_value')
  for (const key of keys) {
    if (!key || key.length > MAX_SURFACE_PARAM_ENTRY_LENGTH || SINGLE_LINE_CONTROL_RE.test(key)) {
      throw new CliError(`--surface-params key must be a non-empty single-line string (max ${MAX_SURFACE_PARAM_ENTRY_LENGTH} chars)`, 'invalid_flag_value')
    }
    const val = parsed[key]
    if (typeof val !== 'string' || val.length > MAX_SURFACE_PARAM_ENTRY_LENGTH || SINGLE_LINE_CONTROL_RE.test(val)) {
      throw new CliError(`--surface-params.${key} must be a single-line string (max ${MAX_SURFACE_PARAM_ENTRY_LENGTH} chars)`, 'invalid_flag_value')
    }
  }
}

function collectQueryPositional(input: Record<string, unknown>, ctx: CommandContext): void {
  const query = ctx.positionals.join(' ')
  if (!query.trim()) throw new CliError('missing <query> positional argument', 'missing_query')
  input['q'] = query
}

function validateOmniboxContextInput(input: Record<string, unknown>, ctx: CommandContext): Record<string, unknown> {
  const limit = input['limit']
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT)) {
    throw new CliError(`--limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}, got "${limit}"`, 'invalid_flag_value')
  }
  const locale = input['locale']
  if (locale !== undefined && (typeof locale !== 'string' || !isHelmxLocale(locale))) {
    throw new CliError(`--locale must be ${HELMX_LOCALES.join('|')}, got "${locale}"`, 'invalid_flag_value')
  }
  const conversationId = resolveConversationFlag(ctx.flags, ctx.env)
  const next: Record<string, unknown> = { ...input, ...(conversationId !== undefined ? { conversationId } : {}) }
  for (const [field, flagName] of [['pluginId', 'plugin'], ['screenId', 'screen'], ['profileId', 'profile'], ['entityId', 'entity']] as const) {
    if (typeof next[field] === 'string' && SINGLE_LINE_CONTROL_RE.test(next[field])) {
      throw new CliError(`--${flagName} must be a trimmed non-empty single-line string`, 'invalid_flag_value')
    }
  }
  if (typeof next['surfaceParams'] === 'string') validateSurfaceParamsFlag(next['surfaceParams'])
  return next
}

const formatOmniboxPluginRows = (items: OmniboxSearchResponse['pluginItems']) =>
  items.map((item) => ({
    source: item.pluginId,
    kind: item.kind ?? 'resource',
    ...(item.contextMatch !== undefined ? { match: item.contextMatch } : {}),
    title: resolveDisplayString(item.title),
    target: item.target,
  }))

export function searchCommands(): CommandSpec[] {
  return [
    ...commandsFromOperations(SEARCH_OPS, {
      description: {
        'conversations.search':
          'Full-text search across conversations (GET /api/search?q=; supports --conversation, --profile, --owned-by, --top-level, --tag, --updated-after, --updated-before, --limit, --offset, --max-per-conversation)',
      },
      flagOrder: { 'conversations.search': SEARCH_FLAG_ORDER },
      parsePositionals: { 'conversations.search': collectQueryPositional },
      validateInput: {
        'conversations.search': (input) => {
          if (typeof input['updatedAfter'] === 'number' && typeof input['updatedBefore'] === 'number' && input['updatedAfter'] > input['updatedBefore']) {
            throw new CliError('--updated-after must be less than or equal to --updated-before', 'invalid_flag_value')
          }
          return input
        },
      },
      formatHuman: {
        'conversations.search': (ctx, result, input) => {
          const res = result as ConversationSearchResponse
          printResult(
            ctx,
            res.hits.map((h) => ({
              conversationId: h.conversationId,
              ...(h.entryId !== undefined ? { entryId: h.entryId } : {}),
              ...(h.profileId !== undefined ? { profile: h.profileId } : {}),
              ...(h.title !== undefined ? { title: h.title } : {}),
              snippet: h.snippet,
            })),
          )
          if (res.hasMore) {
            ctx.io.err(`More results available; re-run with --offset ${(typeof input['offset'] === 'number' ? input['offset'] : 0) + res.hits.length}\n`)
          }
        },
      },
    }),
    ...commandsFromOperations(OMNIBOX_CORE_OPERATIONS, {
      description: {
        'omnibox.search': 'Unified context-aware Omnibox search across conversation messages and active plugin search providers (GET /api/omnibox/search?q=)',
        'omnibox.suggest': 'Context-aware Omnibox empty-state suggestions from surface-matched active plugin search providers (GET /api/omnibox/suggest?surface=)',
      },
      extraFlags: { 'omnibox.search': [OMNIBOX_CURRENT_FLAG], 'omnibox.suggest': [OMNIBOX_CURRENT_FLAG] },
      flagOrder: {
        'omnibox.search': [...OMNIBOX_CONTEXT_FLAGS.slice(0, 6), 'context-only', ...OMNIBOX_CONTEXT_FLAGS.slice(6), 'current'],
        'omnibox.suggest': [...OMNIBOX_CONTEXT_FLAGS, 'current'],
      },
      parsePositionals: { 'omnibox.search': collectQueryPositional },
      validateInput: { 'omnibox.search': validateOmniboxContextInput, 'omnibox.suggest': validateOmniboxContextInput },
      formatHuman: {
        'omnibox.search': (ctx, result) => {
          const res = result as OmniboxSearchResponse
          if (res.messagesUnavailable) ctx.io.err('Warning: conversation full-text search was unavailable for this query\n')
          if (res.failedPlugins?.length) ctx.io.err(`Warning: plugin search providers failed or timed out: ${res.failedPlugins.join(', ')}\n`)
          printResult(ctx, [
            ...formatOmniboxPluginRows(res.pluginItems),
            ...res.messages.map((h) => ({ source: `conversation:${h.conversationId}`, kind: 'message', title: h.title ?? `#${h.conversationId}`, target: h.snippet })),
          ])
        },
        'omnibox.suggest': (ctx, result) => {
          const res = result as OmniboxSuggestResponse
          if (res.failedPlugins?.length) ctx.io.err(`Warning: plugin search providers failed or timed out: ${res.failedPlugins.join(', ')}\n`)
          printResult(ctx, formatOmniboxPluginRows(res.items))
        },
      },
    }),
  ]
}
