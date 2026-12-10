/**
 * Conversation CRUD and workspace file read commands:
 * list / get / entry / file / create / update / delete.
 *
 * JSON operations are driven by `@helmx/protocol` `CONVERSATION_CORE_OPERATIONS` via
 * `commandsFromOperations`; `conversations file` stays outside `CORE_OPERATIONS` as a
 * raw binary/text download endpoint.
 */
import {
  CONVERSATION_CORE_OPERATIONS,
  CONVERSATION_STATUSES,
  MODEL_THINKING_LEVELS,
  validateConversationListFilterInput,
  validateConversationPaginationInput,
  validateConversationRuntimeModelInput,
  type ConversationBulkDeleteResponse,
  type ConversationGrepResponse,
  type ConversationSummary,
} from '@helmx/protocol'
import { flagValue } from '../args.js'
import { CliError } from '../errors.js'
import { formatTableHuman } from '../output.js'
import { formatConversationTiming } from '../timing.js'
import { convFlags, printConversationRecord } from './conversations-shared.js'
import { commandsFromOperations } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  assertNotSelfTarget,
  coerceTags,
  parsePositiveInt,
  printPlainText,
  printResult,
  resolveConversationTarget,
  resolveConversationTargets,
  validateOutputPathFlag,
  writeDownloadedOutput,
} from './shared.js'

type ConversationCrudKey =
  | 'conversations.list'
  | 'conversations.get'
  | 'conversations.entry'
  | 'conversations.grep'
  | 'conversations.create'
  | 'conversations.update'
  | 'conversations.runtime_model'
  | 'conversations.delete'
  | 'conversations.bulk_delete'

type ConversationCrudOperation = Extract<
  (typeof CONVERSATION_CORE_OPERATIONS)[number],
  { key: ConversationCrudKey }
>

const CRUD_KEYS = new Set<ConversationCrudKey>([
  'conversations.list',
  'conversations.get',
  'conversations.entry',
  'conversations.grep',
  'conversations.create',
  'conversations.update',
  'conversations.runtime_model',
  'conversations.delete',
  'conversations.bulk_delete',
])

const CONVERSATION_CRUD_OPERATIONS: readonly ConversationCrudOperation[] =
  CONVERSATION_CORE_OPERATIONS.filter((op): op is ConversationCrudOperation =>
    CRUD_KEYS.has(op.key as ConversationCrudKey),
  )

const failCli = (message: string, code: string): never => {
  throw new CliError(message, code)
}

const RUNTIME_MODEL_FLAG_HELP: Readonly<Record<string, string>> = {
  model: 'target concrete (provider/model) or tier (tier/<id>) model reference (mutually exclusive with --clear)',
  thinking: `optional runtime thinking level (${MODEL_THINKING_LEVELS.join('|')} or empty string to clear; requires --model)`,
  'reset-on-run-end': 'automatically restore baseline model/thinking when the next run ends (requires --model)',
  clear: 'clear the active transient runtime model override and restore baseline (mutually exclusive with --model/--thinking/--reset-on-run-end)',
}

/** CLI-only help for the schema-derived `conversations list` flags (flag names/types stay protocol-driven). */
const LIST_FLAG_HELP: Readonly<Record<string, string>> = {
  profile: 'filter by profileId',
  status: `filter by status (${CONVERSATION_STATUSES.join('|')})`,
  tag: 'filter by tag',
  'owned-by': 'filter by ownership (human|helmx; defaults to human unless --all, --parent, --tag, or --top-level=false is given)',
  'top-level': 'filter top-level conversations only (pass --top-level=false to include child conversations)',
  all: 'list all conversations (including subagent/derived children and automated sessions)',
  parent: 'list only direct child conversations of this conversation',
  q: 'filter by case-insensitive whitespace-tokenized keywords matching title, cwd, profileId, or tags',
  node: 'filter by compute node ID (exact match)',
  cwd: 'filter by workspace directory (exact match or directory prefix)',
  sort: 'sort order: id (default, newest created) or updatedAt (most recently updated)',
  limit: 'maximum number of conversations to return (1-500)',
  offset: 'number of conversations to skip after filtering and sorting (0-100000)',
}

export function coerceOptionalConversationId(raw: string, _pos: unknown, ctx: CommandContext): number {
  if (ctx.flags.get('current') === true) {
    throw new CliError('conversation ID and --current are mutually exclusive', 'conflicting_flags')
  }
  return parsePositiveInt(raw, 'conversation ID')
}

export function resolveOptionalConversationId(input: Record<string, unknown>, ctx: CommandContext): number {
  const explicit = input.conversationId as number | undefined
  if (explicit !== undefined && ctx.flags.get('current') === true) {
    throw new CliError('conversation ID and --current are mutually exclusive', 'conflicting_flags')
  }
  if (explicit !== undefined) return explicit
  return resolveConversationTarget(ctx.flags, undefined, ctx.env)
}

const CONVERSATIONS_FILE_COMMAND: CommandSpec = {
  path: ['conversations', 'file'],
  description: 'Read a file in a conversation workspace (GET /api/conversations/:id/files/content)',
  flags: [
    ...convFlags,
    { name: 'output', type: 'string', help: 'output file path (resolved against CLI caller cwd)' },
  ],
  positional: '[id] <path>',
  async run(ctx: CommandContext) {
    const first = ctx.positionals[0]
    const second = ctx.positionals[1]
    assertNoExtraPositionals(ctx.positionals, 2)
    if (first === undefined) {
      throw new CliError(
        'missing <path> positional argument ([id] <path>, or pass --current for the conversation target)',
        'missing_positional',
      )
    }
    const id = resolveConversationTarget(ctx.flags, second === undefined ? undefined : first, ctx.env)
    const filePath = (second ?? first) as string
    if (filePath.trim() === '') {
      throw new CliError('workspace file path cannot be empty', 'invalid_path')
    }
    const output = validateOutputPathFlag(flagValue<string>(ctx.flags, 'output'))
    const hub = await ctx.hub()
    const response = await hub.raw(`/api/conversations/${id}/files/content?path=${encodeURIComponent(filePath)}`)
    if (output !== undefined) {
      await writeDownloadedOutput(ctx, response, output, 'workspace file')
      return
    }
    const contentType = response.headers.get('content-type') ?? ''
    const baseMime = contentType.split(';', 1)[0]!.trim().toLowerCase()
    const isText =
      baseMime.startsWith('text/') ||
      baseMime === 'application/json' ||
      baseMime === 'application/xml' ||
      baseMime === 'image/svg+xml'
    if (!isText) {
      await response.body?.cancel().catch(() => {})
      throw new CliError(
        `workspace file is binary (${contentType || 'unknown type'}): use --output <path>`,
        'binary_content_requires_output',
      )
    }
    const text = await response.text()
    if (ctx.json) {
      printResult(ctx, { conversationId: id, path: filePath, contentType, text })
    } else {
      printPlainText(ctx, text)
    }
  },
}

export function conversationCrudCommands(): CommandSpec[] {
  return commandsFromOperations(CONVERSATION_CRUD_OPERATIONS, {
    extraFlags: {
      'conversations.get': convFlags,
      'conversations.create': [
        { name: 'tags', type: 'string', help: 'JSON array or comma-separated' },
      ],
      'conversations.update': [
        ...convFlags,
        {
          name: 'tags',
          type: 'string',
          help: 'replace conversation tags (JSON array or comma-separated; empty string or [] clears)',
        },
      ],
      'conversations.runtime_model': convFlags,
    },
    flagHelp: {
      'conversations.list': LIST_FLAG_HELP,
      'conversations.runtime_model': RUNTIME_MODEL_FLAG_HELP,
    },
    coercePositionals: {
      'conversations.get': { conversationId: coerceOptionalConversationId },
      'conversations.update': { conversationId: coerceOptionalConversationId },
      'conversations.runtime_model': { conversationId: coerceOptionalConversationId },
    },
    validateInput: {
      'conversations.list': (input) => validateConversationListFilterInput(input, failCli),
      'conversations.get': (input, ctx) => ({
        ...input,
        conversationId: resolveOptionalConversationId(input, ctx),
        ...validateConversationPaginationInput(input, failCli),
      }),
      'conversations.create': (input, ctx) => {
        if (!ctx.flags.has('tags')) return input
        return { ...input, tags: coerceTags(ctx.flags.get('tags')) }
      },
      'conversations.update': (input, ctx) => {
        const conversationId = resolveOptionalConversationId(input, ctx)
        const next: Record<string, unknown> = { ...input, conversationId }
        if (ctx.flags.has('tags')) {
          next.tags = coerceTags(ctx.flags.get('tags'))
        }
        const hasUpdatableField = Object.keys(next).some((k) => k !== 'conversationId')
        if (!hasUpdatableField) {
          throw new CliError(
            'no update fields provided (--title/--model/--thinking/--profile-id/--node/--cwd/--tags/--pinned/--unread/--clear-error)',
            'missing_update_fields',
          )
        }
        return next
      },
      'conversations.runtime_model': (input, ctx) => ({
        conversationId: resolveOptionalConversationId(input, ctx),
        ...validateConversationRuntimeModelInput(input, failCli),
      }),
    },
    formatHuman: {
      'conversations.list': formatTableHuman<ConversationSummary>(() => {
        const nowMs = Date.now()
        return [
          { label: 'id', value: (c) => String(c.id) },
          { label: 'status', value: (c) => c.status ?? '' },
          { label: 'timing', value: (c) => formatConversationTiming(c, nowMs) },
          { label: 'profile', value: (c) => c.profileId ?? '' },
          { label: 'node', value: (c) => c.nodeId ?? 'local' },
          { label: 'title', value: (c) => c.title ?? '' },
        ]
      }),
      'conversations.get': (ctx, result) => {
        printConversationRecord(ctx, result)
      },
      'conversations.create': (ctx, result) => {
        printConversationRecord(ctx, result)
      },
      'conversations.update': (ctx, result) => {
        printConversationRecord(ctx, result)
      },
      'conversations.runtime_model': (ctx, result) => {
        printConversationRecord(ctx, result)
      },
    },
    customHandlers: {
      'conversations entry': {
        description:
          'Get a single timeline entry (GET /api/conversations/:id/entries/:entryId; returns full untruncated entry)',
        flags: convFlags,
        positional: '[id] <entryId>',
        async run(ctx: CommandContext) {
          const first = ctx.positionals[0]
          const second = ctx.positionals[1]
          assertNoExtraPositionals(ctx.positionals, 2)
          if (second === undefined && first === undefined) {
            throw new CliError(
              'missing <entryId> positional argument ([id] <entryId>; use --current for target conversation)',
              'missing_positional',
            )
          }
          // Single positional means entryId: conversation target must come from --current (or env).
          const id = resolveConversationTarget(ctx.flags, second === undefined ? undefined : first, ctx.env)
          const entryId = parsePositiveInt((second ?? first) as string, 'entryId')
          const hub = await ctx.hub()
          printResult(ctx, await hub.get<unknown>(`/api/conversations/${id}/entries/${entryId}`))
        },
      },

      'conversations grep': {
        description:
          'Grep within a single conversation across user/assistant/tool/thinking entries (GET /api/conversations/:id/grep)',
        flags: [
          ...convFlags,
          { name: 'regex', type: 'boolean', help: 'treat pattern as a regular expression' },
          { name: 'ignore-case', type: 'boolean', help: 'case-insensitive match (default true; pass --ignore-case=false for case-sensitive)' },
          { name: 'scope', type: 'string', help: 'comma-separated scopes: user,assistant,tool,thinking' },
          { name: 'after-reset-only', type: 'boolean', help: 'only match entries after the latest reset boundary' },
          { name: 'limit', type: 'string', help: 'maximum matching entries per page (1-100, default 20)' },
          { name: 'cursor', type: 'string', help: 'continuation cursor from a previous grep page' },
        ],
        positional: '[id] <pattern>',
        async run(ctx: CommandContext) {
          const first = ctx.positionals[0]
          const second = ctx.positionals[1]
          assertNoExtraPositionals(ctx.positionals, 2)
          if (second === undefined && first === undefined) {
            throw new CliError(
              'missing <pattern> positional argument ([id] <pattern>; use --current for target conversation)',
              'missing_positional',
            )
          }
          const id = resolveConversationTarget(ctx.flags, second === undefined ? undefined : first, ctx.env)
          const pattern = (second ?? first) as string
          const query = new URLSearchParams({ pattern })
          if (ctx.flags.has('regex')) query.set('regex', String(ctx.flags.get('regex') === true))
          if (ctx.flags.has('ignore-case')) query.set('ignoreCase', String(ctx.flags.get('ignore-case') === true))
          const scope = flagValue<string>(ctx.flags, 'scope')
          if (scope !== undefined) query.set('scope', scope)
          if (ctx.flags.has('after-reset-only')) {
            query.set('afterResetOnly', String(ctx.flags.get('after-reset-only') === true))
          }
          const rawLimit = flagValue<string>(ctx.flags, 'limit')
          if (rawLimit !== undefined) query.set('limit', String(parsePositiveInt(rawLimit, 'limit')))
          const cursor = flagValue<string>(ctx.flags, 'cursor')
          if (cursor !== undefined) query.set('cursor', cursor)
          const hub = await ctx.hub()
          const res = await hub.get<ConversationGrepResponse>(`/api/conversations/${id}/grep?${query.toString()}`)
          if (ctx.json) {
            ctx.io.out(`${JSON.stringify(res)}\n`)
            return
          }
          if (res.hits.length === 0) {
            ctx.io.out(`(no matches in #${res.conversationId}; scanned ${res.scannedEntries} entries)\n`)
            return
          }
          for (const hit of res.hits) {
            const roleLabel = hit.toolName ? `${hit.role}:${hit.toolName}` : hit.role
            ctx.io.out(`entry:${hit.entryId} [${roleLabel}] (${hit.matchCount})\n`)
            for (const snippet of hit.snippets) ctx.io.out(`  ${snippet}\n`)
          }
          if (res.hasMore && res.nextCursor) {
            ctx.io.out(`more: --cursor ${res.nextCursor}\n`)
          }
        },
      },

      'conversations delete': {
        description:
          'Delete one or more conversations (POST /api/conversations/bulk-delete; cascades derived child conversations; plugin-managed conversations are protected and reported per item)',
        flags: convFlags,
        positional: '[id...]',
        async run(ctx: CommandContext) {
          const ids = resolveConversationTargets(ctx.flags, ctx.positionals, ctx.env)
          // Self-delete guard: HELMX_ENV is a fail-closed managed binding absent from human terminals,
          // so HELMX_ENV=1 + a target matching HELMX_CONVERSATION_ID reliably means "this process is a
          // tool exec of the very conversation being deleted" — reject up front.
          assertNotSelfTarget(
            ctx.env,
            ids,
            'self_delete_forbidden',
            (selfId) =>
              `refusing to delete conversation #${selfId}: it is the conversation executing this command (the turn would be aborted mid-delete); delete it from the Web UI or a human terminal, or unset HELMX_ENV if this really is an interactive terminal`,
          )
          const hub = await ctx.hub()
          const result = await hub.post<ConversationBulkDeleteResponse>('/api/conversations/bulk-delete', { ids })
          if (ctx.json) {
            ctx.io.out(`${JSON.stringify(result)}\n`)
          } else {
            for (const id of result.deleted) ctx.io.out(`#${id} deleted\n`)
            for (const failure of result.failures) {
              ctx.io.err(`#${failure.id} failed [${failure.code}]: ${failure.message}\n`)
            }
            ctx.io.out(`deleted ${result.deleted.length}, failed ${result.failures.length}\n`)
          }
          return result.failures.length > 0 ? 1 : 0
        },
      },
    },
    extraCommands: [CONVERSATIONS_FILE_COMMAND],
  })
}
