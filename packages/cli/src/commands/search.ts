/**
 * Full-text search and Omnibox search/suggest commands:
 * `search <query>`, `omnibox search <query>`, and `omnibox suggest --surface <kind>`.
 * Driven declaratively by `@helmx/protocol` `CONVERSATION_CORE_OPERATIONS` (`conversations.search`)
 * and `OMNIBOX_CORE_OPERATIONS` (`omnibox.search`, `omnibox.suggest`) via `commandsFromOperations`.
 */
import {
  CONVERSATION_CORE_OPERATIONS,
  FORBIDDEN_JSON_KEY_SET,
  HELMX_LOCALES,
  OMNIBOX_CORE_OPERATIONS,
  OMNIBOX_SURFACE_KINDS,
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
import { printResult, resolveConversationTarget } from './shared.js'

const MAX_SEARCH_LIMIT = 100
const MAX_SURFACE_PARAMS_RAW_LENGTH = 4096
const MAX_SURFACE_PARAM_KEYS = 8
const MAX_SURFACE_PARAM_ENTRY_LENGTH = 128
const SINGLE_LINE_CONTROL_RE = /[\r\n\t\x00-\x1f\x7f]/

type SearchOperation = Extract<
  (typeof CONVERSATION_CORE_OPERATIONS)[number],
  { key: 'conversations.search' }
>

const SEARCH_OPERATIONS: readonly SearchOperation[] = CONVERSATION_CORE_OPERATIONS.filter(
  (op): op is SearchOperation => op.key === 'conversations.search',
)

const SEARCH_FLAG_HELP: Readonly<Record<string, string>> = {
  conversation: 'filter to a single conversation ID',
  profile: 'filter by profileId',
  'owned-by': 'filter by ownership (human|helmx)',
  'top-level': 'search only top-level conversations',
  tag: 'filter by exact conversation tag',
  'updated-after': 'filter conversations updated at or after this epoch ms timestamp',
  'updated-before': 'filter conversations updated at or before this epoch ms timestamp',
  limit: 'maximum number of hits to return (1-100)',
  offset: 'number of ranked hits to skip for pagination (0-10000)',
  'max-per-conversation': 'maximum number of hits per conversation (1-20)',
}

const OMNIBOX_CONTEXT_FLAG_HELP: Readonly<Record<string, string>> = {
  surface: `active UI surface kind (${OMNIBOX_SURFACE_KINDS.join('|')})`,
  plugin: 'active plugin ID context (primary affinity on screen/plugins surfaces)',
  screen: 'active screen ID context',
  profile: 'active profile ID context',
  entity: 'active entity ID context',
  'surface-params': 'JSON object of string surface parameters (max 8 keys, 128 chars per key/value)',
  limit: 'maximum number of hits per source (1-100)',
  locale: `preferred UI locale (${HELMX_LOCALES.join('|')})`,
  conversation: 'optional current conversation ID context (mutually exclusive with --current)',
}

const OMNIBOX_SEARCH_FLAG_HELP: Readonly<Record<string, string>> = {
  ...OMNIBOX_CONTEXT_FLAG_HELP,
  'context-only': 'restrict search to surface-matched providers and surface-scoped FTS',
}

const OMNIBOX_CURRENT_FLAG: FlagSpec = {
  name: 'current',
  type: 'boolean',
  help: 'use HELMX_CONVERSATION_ID from environment as conversation context (mutually exclusive with --conversation)',
}

function validateSurfaceParamsFlag(raw: string): void {
  if (raw.trim().length === 0 || raw.length > MAX_SURFACE_PARAMS_RAW_LENGTH) {
    throw new CliError(
      `--surface-params must be a non-empty JSON object string (max ${MAX_SURFACE_PARAMS_RAW_LENGTH} chars)`,
      'invalid_flag_value',
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new CliError('--surface-params must be valid JSON', 'invalid_flag_value')
  }
  if (!isPlainObject(parsed)) {
    throw new CliError('--surface-params must be a JSON object of string values', 'invalid_flag_value')
  }
  for (const forbidden of FORBIDDEN_JSON_KEY_SET) {
    if (Object.hasOwn(parsed, forbidden)) {
      throw new CliError(
        `--surface-params must not contain forbidden prototype key "${forbidden}"`,
        'invalid_flag_value',
      )
    }
  }
  const keys = Object.keys(parsed)
  if (keys.length > MAX_SURFACE_PARAM_KEYS) {
    throw new CliError(
      `--surface-params exceeds maximum of ${MAX_SURFACE_PARAM_KEYS} keys`,
      'invalid_flag_value',
    )
  }
  for (const key of keys) {
    if (
      key.length === 0 ||
      key.length > MAX_SURFACE_PARAM_ENTRY_LENGTH ||
      SINGLE_LINE_CONTROL_RE.test(key)
    ) {
      throw new CliError(
        `--surface-params key must be a non-empty single-line string (max ${MAX_SURFACE_PARAM_ENTRY_LENGTH} chars)`,
        'invalid_flag_value',
      )
    }
    const val = parsed[key]
    if (
      typeof val !== 'string' ||
      val.length > MAX_SURFACE_PARAM_ENTRY_LENGTH ||
      SINGLE_LINE_CONTROL_RE.test(val)
    ) {
      throw new CliError(
        `--surface-params.${key} must be a single-line string (max ${MAX_SURFACE_PARAM_ENTRY_LENGTH} chars)`,
        'invalid_flag_value',
      )
    }
  }
}

function collectQueryPositional(input: Record<string, unknown>, ctx: CommandContext): void {
  const query = ctx.positionals.join(' ')
  if (query.trim().length === 0) {
    throw new CliError('missing <query> positional argument', 'missing_query')
  }
  input['q'] = query
}

const OMNIBOX_CONTEXT_ID_FIELDS = [
  ['pluginId', 'plugin'],
  ['screenId', 'screen'],
  ['profileId', 'profile'],
  ['entityId', 'entity'],
] as const

const OMNIBOX_CONTEXT_FLAG_KEYS = Object.keys(OMNIBOX_CONTEXT_FLAG_HELP)
const OMNIBOX_SEARCH_FLAG_ORDER = [
  ...OMNIBOX_CONTEXT_FLAG_KEYS.slice(0, 6),
  'context-only',
  ...OMNIBOX_CONTEXT_FLAG_KEYS.slice(6),
  'current',
]

function validateOmniboxContextInput(
  input: Record<string, unknown>,
  ctx: CommandContext,
): Record<string, unknown> {
  // Preserve original validation order: limit/locale fail with invalid_flag_value before
  // --conversation/--current conflict or env lookup, which in turn precede surface/id/params checks.
  const limit = input['limit']
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT)) {
    throw new CliError(`--limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}, got "${limit}"`, 'invalid_flag_value')
  }
  const locale = input['locale']
  if (locale !== undefined && (typeof locale !== 'string' || !isHelmxLocale(locale))) {
    throw new CliError(`--locale must be ${HELMX_LOCALES.join('|')}, got "${locale}"`, 'invalid_flag_value')
  }
  const hasConversation = ctx.flags.has('conversation')
  const hasCurrent = ctx.flags.get('current') === true
  if (hasConversation && hasCurrent) {
    throw new CliError('--conversation and --current are mutually exclusive', 'conflicting_flags')
  }
  const next: Record<string, unknown> = { ...input }
  if (hasConversation) {
    const cid = next['conversationId']
    if (typeof cid !== 'number' || !Number.isSafeInteger(cid) || cid <= 0) {
      throw new CliError('--conversation must be a positive integer conversation ID', 'invalid_flag_value')
    }
  } else if (hasCurrent) {
    next['conversationId'] = resolveConversationTarget(ctx.flags, undefined, ctx.env)
  }
  for (const [field, flagName] of OMNIBOX_CONTEXT_ID_FIELDS) {
    if (typeof next[field] === 'string' && SINGLE_LINE_CONTROL_RE.test(next[field])) {
      throw new CliError(`--${flagName} must be a trimmed non-empty single-line string`, 'invalid_flag_value')
    }
  }
  if (typeof next['surfaceParams'] === 'string') {
    validateSurfaceParamsFlag(next['surfaceParams'])
  }
  return next
}

function formatOmniboxPluginRows(
  items: OmniboxSearchResponse['pluginItems'],
): Array<Record<string, unknown>> {
  return items.map((item) => ({
    source: item.pluginId,
    kind: item.kind ?? 'resource',
    ...(item.contextMatch !== undefined ? { match: item.contextMatch } : {}),
    title: resolveDisplayString(item.title),
    target: item.target,
  }))
}

export function searchCommands(): CommandSpec[] {
  return [
    ...commandsFromOperations(SEARCH_OPERATIONS, {
      description: {
        'conversations.search':
          'Full-text search across conversations (GET /api/search?q=; supports --conversation, --profile, --owned-by, --top-level, --tag, --updated-after, --updated-before, --limit, --offset, --max-per-conversation)',
      },
      flagHelp: {
        'conversations.search': SEARCH_FLAG_HELP,
      },
      flagOrder: {
        'conversations.search': Object.keys(SEARCH_FLAG_HELP),
      },
      parsePositionals: {
        'conversations.search': collectQueryPositional,
      },
      validateInput: {
        'conversations.search': (input) => {
          const updatedAfter = input['updatedAfter']
          const updatedBefore = input['updatedBefore']
          if (
            typeof updatedAfter === 'number' &&
            typeof updatedBefore === 'number' &&
            updatedAfter > updatedBefore
          ) {
            throw new CliError(
              '--updated-after must be less than or equal to --updated-before',
              'invalid_flag_value',
            )
          }
          return input
        },
      },
      formatHuman: {
        'conversations.search': (ctx, result, input) => {
          const res = result as ConversationSearchResponse
          // Human table omits raw UTF-16 highlight offset arrays while keeping plain-text title & snippet readable.
          printResult(
            ctx,
            res.hits.map((hit) => ({
              conversationId: hit.conversationId,
              ...(hit.entryId !== undefined ? { entryId: hit.entryId } : {}),
              ...(hit.profileId !== undefined ? { profile: hit.profileId } : {}),
              ...(hit.title !== undefined ? { title: hit.title } : {}),
              snippet: hit.snippet,
            })),
          )
          if (res.hasMore) {
            const offset = typeof input['offset'] === 'number' ? input['offset'] : 0
            ctx.io.err(`More results available; re-run with --offset ${offset + res.hits.length}\n`)
          }
        },
      },
    }),
    ...commandsFromOperations(OMNIBOX_CORE_OPERATIONS, {
      description: {
        'omnibox.search':
          'Unified context-aware Omnibox search across conversation messages and active plugin search providers (GET /api/omnibox/search?q=)',
        'omnibox.suggest':
          'Context-aware Omnibox empty-state suggestions from surface-matched active plugin search providers (GET /api/omnibox/suggest?surface=)',
      },
      extraFlags: {
        'omnibox.search': [OMNIBOX_CURRENT_FLAG],
        'omnibox.suggest': [OMNIBOX_CURRENT_FLAG],
      },
      flagHelp: {
        'omnibox.search': OMNIBOX_SEARCH_FLAG_HELP,
        'omnibox.suggest': OMNIBOX_CONTEXT_FLAG_HELP,
      },
      flagOrder: {
        'omnibox.search': OMNIBOX_SEARCH_FLAG_ORDER,
        'omnibox.suggest': [...OMNIBOX_CONTEXT_FLAG_KEYS, 'current'],
      },
      parsePositionals: {
        'omnibox.search': collectQueryPositional,
      },
      validateInput: {
        'omnibox.search': validateOmniboxContextInput,
        'omnibox.suggest': validateOmniboxContextInput,
      },
      formatHuman: {
        'omnibox.search': (ctx, result) => {
          const res = result as OmniboxSearchResponse
          if (res.messagesUnavailable) {
            ctx.io.err('Warning: conversation full-text search was unavailable for this query\n')
          }
          if (res.failedPlugins && res.failedPlugins.length > 0) {
            ctx.io.err(`Warning: plugin search providers failed or timed out: ${res.failedPlugins.join(', ')}\n`)
          }
          printResult(ctx, [
            ...formatOmniboxPluginRows(res.pluginItems),
            ...res.messages.map((hit) => ({
              source: `conversation:${hit.conversationId}`,
              kind: 'message',
              title: hit.title ?? `#${hit.conversationId}`,
              target: hit.snippet,
            })),
          ])
        },
        'omnibox.suggest': (ctx, result) => {
          const res = result as OmniboxSuggestResponse
          if (res.failedPlugins && res.failedPlugins.length > 0) {
            ctx.io.err(`Warning: plugin search providers failed or timed out: ${res.failedPlugins.join(', ')}\n`)
          }
          printResult(ctx, formatOmniboxPluginRows(res.items))
        },
      },
    }),
  ]
}
