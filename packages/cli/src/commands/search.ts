/**
 * Full-text search and Omnibox search/suggest commands:
 * `search <query>`, `omnibox search <query>`, and `omnibox suggest --surface <kind>`.
 * Driven by `@helmx/protocol` `CONVERSATION_CORE_OPERATIONS` (`conversations.search`) and
 * `OMNIBOX_CORE_OPERATIONS` (`omnibox.search`, `omnibox.suggest`) via `commandsFromOperations`.
 */
import {
  CONVERSATION_CORE_OPERATIONS,
  FORBIDDEN_JSON_KEY_SET,
  HELMX_LOCALES,
  OMNIBOX_CORE_OPERATIONS,
  OMNIBOX_SURFACE_KINDS,
  isHelmxLocale,
  isOmniboxSurfaceKind,
  isPlainObject,
  type ConversationSearchResponse,
  type OmniboxSearchResponse,
  type OmniboxSuggestResponse,
} from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { resolveDisplayString } from '../output.js'
import { commandsFromOperations } from './from-operations.js'
import { schemaFlag } from './schema-flag-overrides.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { assertNoExtraPositionals, printResult, resolveConversationTarget } from './shared.js'

const MAX_SEARCH_LIMIT = 100
const MAX_SEARCH_OFFSET = 10_000
const MAX_SEARCH_PER_CONVERSATION = 20
const MAX_SURFACE_ID_LENGTH = 128
const MAX_SURFACE_ENTITY_ID_LENGTH = 256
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

const SEARCH_SPEC = SEARCH_OPERATIONS[0]!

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

/** Protocol-derived search flags in help-table order; only the help text is CLI-local. */
const SEARCH_FLAGS: readonly FlagSpec[] = (
  [
    'conversation',
    'profile',
    'owned-by',
    'top-level',
    'tag',
    'updated-after',
    'updated-before',
    'limit',
    'offset',
    'max-per-conversation',
  ] as const
).map((name) => schemaFlag(SEARCH_SPEC, name, { help: SEARCH_FLAG_HELP[name] }))

const OMNIBOX_SEARCH_SPEC = OMNIBOX_CORE_OPERATIONS.find((op) => op.key === 'omnibox.search')!
const OMNIBOX_SUGGEST_SPEC = OMNIBOX_CORE_OPERATIONS.find((op) => op.key === 'omnibox.suggest')!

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

const OMNIBOX_CURRENT_FLAG: FlagSpec = {
  name: 'current',
  type: 'boolean',
  help: 'use HELMX_CONVERSATION_ID from environment as conversation context (mutually exclusive with --conversation)',
}

const OMNIBOX_SEARCH_FLAGS: readonly FlagSpec[] = [
  ...(
    [
      'surface',
      'plugin',
      'screen',
      'profile',
      'entity',
      'surface-params',
      'context-only',
      'limit',
      'locale',
      'conversation',
    ] as const
  ).map((name) =>
    schemaFlag(OMNIBOX_SEARCH_SPEC, name, {
      help:
        name === 'context-only'
          ? 'restrict search to surface-matched providers and surface-scoped FTS'
          : OMNIBOX_CONTEXT_FLAG_HELP[name],
    }),
  ),
  OMNIBOX_CURRENT_FLAG,
]

const OMNIBOX_SUGGEST_FLAGS: readonly FlagSpec[] = [
  ...(
    [
      'surface',
      'plugin',
      'screen',
      'profile',
      'entity',
      'surface-params',
      'limit',
      'locale',
      'conversation',
    ] as const
  ).map((name) => schemaFlag(OMNIBOX_SUGGEST_SPEC, name, { help: OMNIBOX_CONTEXT_FLAG_HELP[name] })),
  OMNIBOX_CURRENT_FLAG,
]

function validateSurfaceIdFlag(flagName: string, value: string, maxLength: number): string {
  if (
    value.length === 0 ||
    value.length > maxLength ||
    value !== value.trim() ||
    SINGLE_LINE_CONTROL_RE.test(value)
  ) {
    throw new CliError(
      `--${flagName} must be a trimmed non-empty single-line string (max ${maxLength} chars)`,
      'invalid_flag_value',
    )
  }
  return value
}

function validateSurfaceParamsFlag(raw: string): string {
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
  return raw
}

function appendOmniboxContextParams(
  ctx: CommandContext,
  params: string[],
  options: { readonly requireSurface: boolean },
): void {
  const limit = flagValue<number>(ctx.flags, 'limit')
  if (limit !== undefined) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
      throw new CliError(
        `--limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}, got "${limit}"`,
        'invalid_flag_value',
      )
    }
    params.push(`limit=${limit}`)
  }
  const locale = flagValue<string>(ctx.flags, 'locale')
  if (locale !== undefined) {
    if (!isHelmxLocale(locale)) {
      throw new CliError(
        `--locale must be ${HELMX_LOCALES.join('|')}, got "${locale}"`,
        'invalid_flag_value',
      )
    }
    params.push(`locale=${encodeURIComponent(locale)}`)
  }
  const hasConversation = ctx.flags.has('conversation')
  const hasCurrent = ctx.flags.get('current') === true
  if (hasConversation && hasCurrent) {
    throw new CliError('--conversation and --current are mutually exclusive', 'conflicting_flags')
  }
  if (hasConversation) {
    const conversationId = flagValue<number>(ctx.flags, 'conversation')
    if (conversationId === undefined || !Number.isSafeInteger(conversationId) || conversationId <= 0) {
      throw new CliError('--conversation must be a positive integer conversation ID', 'invalid_flag_value')
    }
    params.push(`conversationId=${conversationId}`)
  } else if (hasCurrent) {
    const conversationId = resolveConversationTarget(ctx.flags, undefined, ctx.env)
    params.push(`conversationId=${conversationId}`)
  }
  const surface = flagValue<string>(ctx.flags, 'surface')
  if (surface !== undefined) {
    if (!isOmniboxSurfaceKind(surface)) {
      throw new CliError(
        `--surface must be ${OMNIBOX_SURFACE_KINDS.join('|')}, got "${surface}"`,
        'invalid_flag_value',
      )
    }
    params.push(`surface=${encodeURIComponent(surface)}`)
  } else if (options.requireSurface) {
    throw new CliError('missing required option --surface', 'missing_required_flag')
  }
  const plugin = flagValue<string>(ctx.flags, 'plugin')
  if (plugin !== undefined) {
    params.push(`pluginId=${encodeURIComponent(validateSurfaceIdFlag('plugin', plugin, MAX_SURFACE_ID_LENGTH))}`)
  }
  const screen = flagValue<string>(ctx.flags, 'screen')
  if (screen !== undefined) {
    params.push(`screenId=${encodeURIComponent(validateSurfaceIdFlag('screen', screen, MAX_SURFACE_ENTITY_ID_LENGTH))}`)
  }
  const profile = flagValue<string>(ctx.flags, 'profile')
  if (profile !== undefined) {
    params.push(`profileId=${encodeURIComponent(validateSurfaceIdFlag('profile', profile, MAX_SURFACE_ID_LENGTH))}`)
  }
  const entity = flagValue<string>(ctx.flags, 'entity')
  if (entity !== undefined) {
    params.push(`entityId=${encodeURIComponent(validateSurfaceIdFlag('entity', entity, MAX_SURFACE_ENTITY_ID_LENGTH))}`)
  }
  const surfaceParams = flagValue<string>(ctx.flags, 'surface-params')
  if (surfaceParams !== undefined) {
    params.push(`surfaceParams=${encodeURIComponent(validateSurfaceParamsFlag(surfaceParams))}`)
  }
}

export function searchCommands(): CommandSpec[] {
  return [
    ...commandsFromOperations(SEARCH_OPERATIONS, {
      customHandlers: {
        search: {
          description:
            'Full-text search across conversations (GET /api/search?q=; supports --conversation, --profile, --owned-by, --top-level, --tag, --updated-after, --updated-before, --limit, --offset, --max-per-conversation)',
          flags: SEARCH_FLAGS,
          positional: '<query>',
          async run(ctx: CommandContext) {
            const query = ctx.positionals.join(' ')
            if (!query || query.trim().length === 0) {
              throw new CliError('missing <query> positional argument', 'missing_query')
            }
            const params: string[] = [`q=${encodeURIComponent(query)}`]
            const conversation = flagValue<number>(ctx.flags, 'conversation')
            if (conversation !== undefined) {
              if (!Number.isSafeInteger(conversation) || conversation <= 0) {
                throw new CliError(
                  `--conversation must be a positive integer conversation ID, got "${conversation}"`,
                  'invalid_flag_value',
                )
              }
              params.push(`conversationId=${conversation}`)
            }
            const profile = flagValue<string>(ctx.flags, 'profile')
            if (profile !== undefined) {
              if (profile.trim() === '') {
                throw new CliError('--profile must be a non-empty string', 'invalid_flag_value')
              }
              params.push(`profileId=${encodeURIComponent(profile)}`)
            }
            const ownedBy = flagValue<string>(ctx.flags, 'owned-by')
            if (ownedBy !== undefined) {
              if (ownedBy !== 'human' && ownedBy !== 'helmx') {
                throw new CliError(`--owned-by must be human|helmx, got "${ownedBy}"`, 'invalid_flag_value')
              }
              params.push(`ownedBy=${encodeURIComponent(ownedBy)}`)
            }
            if (ctx.flags.get('top-level') === true) {
              params.push('topLevelOnly=1')
            }
            const tag = flagValue<string>(ctx.flags, 'tag')
            if (tag !== undefined) {
              if (tag.length === 0) {
                throw new CliError('--tag must be a non-empty string', 'invalid_flag_value')
              }
              params.push(`tag=${encodeURIComponent(tag)}`)
            }
            const updatedAfter = flagValue<number>(ctx.flags, 'updated-after')
            if (updatedAfter !== undefined) {
              if (!Number.isSafeInteger(updatedAfter) || updatedAfter < 0) {
                throw new CliError(
                  `--updated-after must be a non-negative integer epoch ms, got "${updatedAfter}"`,
                  'invalid_flag_value',
                )
              }
              params.push(`updatedAfter=${updatedAfter}`)
            }
            const updatedBefore = flagValue<number>(ctx.flags, 'updated-before')
            if (updatedBefore !== undefined) {
              if (!Number.isSafeInteger(updatedBefore) || updatedBefore < 0) {
                throw new CliError(
                  `--updated-before must be a non-negative integer epoch ms, got "${updatedBefore}"`,
                  'invalid_flag_value',
                )
              }
              params.push(`updatedBefore=${updatedBefore}`)
            }
            if (updatedAfter !== undefined && updatedBefore !== undefined && updatedAfter > updatedBefore) {
              throw new CliError(
                '--updated-after must be less than or equal to --updated-before',
                'invalid_flag_value',
              )
            }
            const limit = flagValue<number>(ctx.flags, 'limit')
            if (limit !== undefined) {
              if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
                throw new CliError(
                  `--limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}, got "${limit}"`,
                  'invalid_flag_value',
                )
              }
              params.push(`limit=${limit}`)
            }
            const offset = flagValue<number>(ctx.flags, 'offset')
            if (offset !== undefined) {
              if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_SEARCH_OFFSET) {
                throw new CliError(
                  `--offset must be an integer between 0 and ${MAX_SEARCH_OFFSET}, got "${offset}"`,
                  'invalid_flag_value',
                )
              }
              params.push(`offset=${offset}`)
            }
            const maxPerConversation = flagValue<number>(ctx.flags, 'max-per-conversation')
            if (maxPerConversation !== undefined) {
              if (
                !Number.isSafeInteger(maxPerConversation) ||
                maxPerConversation < 1 ||
                maxPerConversation > MAX_SEARCH_PER_CONVERSATION
              ) {
                throw new CliError(
                  `--max-per-conversation must be an integer between 1 and ${MAX_SEARCH_PER_CONVERSATION}, got "${maxPerConversation}"`,
                  'invalid_flag_value',
                )
              }
              params.push(`maxPerConversation=${maxPerConversation}`)
            }
            const hub = await ctx.hub()
            const res = await hub.get<ConversationSearchResponse>(`/api/search?${params.join('&')}`)
            if (ctx.json) {
              printResult(ctx, res)
              return
            }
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
              const nextOffset = (offset ?? 0) + res.hits.length
              ctx.io.err(`More results available; re-run with --offset ${nextOffset}\n`)
            }
          },
        },
      },
    }),
    ...commandsFromOperations(OMNIBOX_CORE_OPERATIONS, {
      customHandlers: {
        'omnibox search': {
          description:
            'Unified context-aware Omnibox search across conversation messages and active plugin search providers (GET /api/omnibox/search?q=)',
          flags: OMNIBOX_SEARCH_FLAGS,
          positional: '<query>',
          async run(ctx: CommandContext) {
            const query = ctx.positionals.join(' ')
            if (!query || query.trim().length === 0) {
              throw new CliError('missing <query> positional argument', 'missing_query')
            }
            const params: string[] = [`q=${encodeURIComponent(query)}`]
            appendOmniboxContextParams(ctx, params, { requireSurface: false })
            const contextOnly = flagValue<boolean>(ctx.flags, 'context-only')
            if (contextOnly !== undefined) {
              params.push(`contextOnly=${contextOnly ? '1' : '0'}`)
            }
            const hub = await ctx.hub()
            const res = await hub.get<OmniboxSearchResponse>(`/api/omnibox/search?${params.join('&')}`)
            if (ctx.json) {
              printResult(ctx, res)
              return
            }
            if (res.messagesUnavailable) {
              ctx.io.err('Warning: conversation full-text search was unavailable for this query\n')
            }
            if (res.failedPlugins && res.failedPlugins.length > 0) {
              ctx.io.err(`Warning: plugin search providers failed or timed out: ${res.failedPlugins.join(', ')}\n`)
            }
            const rows: Array<Record<string, unknown>> = [
              ...res.pluginItems.map((item) => ({
                source: item.pluginId,
                kind: item.kind ?? 'resource',
                ...(item.contextMatch !== undefined ? { match: item.contextMatch } : {}),
                title: resolveDisplayString(item.title),
                target: item.target,
              })),
              ...res.messages.map((hit) => ({
                source: `conversation:${hit.conversationId}`,
                kind: 'message',
                title: hit.title ?? `#${hit.conversationId}`,
                target: hit.snippet,
              })),
            ]
            printResult(ctx, rows)
          },
        },
        'omnibox suggest': {
          description:
            'Context-aware Omnibox empty-state suggestions from surface-matched active plugin search providers (GET /api/omnibox/suggest?surface=)',
          flags: OMNIBOX_SUGGEST_FLAGS,
          async run(ctx: CommandContext) {
            assertNoExtraPositionals(ctx.positionals, 0)
            const params: string[] = []
            appendOmniboxContextParams(ctx, params, { requireSurface: true })
            const hub = await ctx.hub()
            const res = await hub.get<OmniboxSuggestResponse>(`/api/omnibox/suggest?${params.join('&')}`)
            if (ctx.json) {
              printResult(ctx, res)
              return
            }
            if (res.failedPlugins && res.failedPlugins.length > 0) {
              ctx.io.err(`Warning: plugin search providers failed or timed out: ${res.failedPlugins.join(', ')}\n`)
            }
            const rows = res.items.map((item) => ({
              source: item.pluginId,
              kind: item.kind ?? 'resource',
              ...(item.contextMatch !== undefined ? { match: item.contextMatch } : {}),
              title: resolveDisplayString(item.title),
              target: item.target,
            }))
            printResult(ctx, rows)
          },
        },
      },
    }),
  ]
}
