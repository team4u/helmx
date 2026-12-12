/**
 * Conversation commands: CRUD, turn/context lifecycle, file download, and SSE watchers.
 * Driven declaratively by `@helmx/protocol` `CONVERSATION_CORE_OPERATIONS`.
 */
import {
  CONVERSATION_CORE_OPERATIONS,
  CONVERSATION_STATUSES,
  MODEL_THINKING_LEVELS,
  PROMPT_MODEL_SCOPES,
  REQUEST_SCHEMA_PATTERNS,
  validateConversationListFilterInput,
  validateConversationPaginationInput,
  validateConversationRuntimeModelInput,
  type ConversationBulkDeleteResponse,
  type ConversationGrepResponse,
  type ConversationSummary,
  type CoreHttpRequestTarget,
} from '@helmx/protocol'
import { booleanPositionalHint, flagValue } from '../args.js'
import { CliError } from '../errors.js'
import { formatTableHuman } from '../output.js'
import { formatConversationTiming, projectConversationForHuman } from '../timing.js'
import { conversationsWatchCommand, eventsWatchCommand } from './conversations-watch.js'
import { commandsFromOperations, requestCoreRoute } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  assertNotSelfTarget,
  coerceMetaFlag,
  coerceTags,
  CURRENT_CONVERSATION_FLAG,
  downloadOrReadText,
  parsePositiveInt,
  parseStringListFlag,
  printPlainText,
  printResult,
  requirePositional,
  resolveConversationTarget,
  resolveConversationTargets,
  validateEnum,
} from './shared.js'

const WHEN_BUSY = ['steer', 'followUp', 'reject'] as const
const WHEN_PENDING_ASK = ['supersede', 'reject'] as const
const ORIGINS = ['human', 'agent', 'trigger'] as const
const THINKING_INPUT_VALUES = ['', ...MODEL_THINKING_LEVELS] as const

type ConversationDomainOp = Exclude<
  (typeof CONVERSATION_CORE_OPERATIONS)[number],
  { key: 'conversations.search' | 'conversations.artifacts_list' }
>

const TURN_OP_KEYS = new Set<string>([
  'conversations.send',
  'conversations.continue',
  'conversations.withdraw',
  'conversations.promote',
  'conversations.abort',
  'conversations.reset',
  'conversations.compact',
  'conversations.fork',
])

const CONVERSATION_OPS = CONVERSATION_CORE_OPERATIONS.filter(
  (op) => op.key !== 'conversations.search' && op.key !== 'conversations.artifacts_list',
) as ReadonlyArray<ConversationDomainOp>

const TURN_OPS = CONVERSATION_OPS.filter((op) => TURN_OP_KEYS.has(op.key))
const CRUD_OPS = CONVERSATION_OPS.filter((op) => !TURN_OP_KEYS.has(op.key))

const failCli = (message: string, code: string): never => {
  throw new CliError(message, code)
}

const GREP_FLAG_HELP: Readonly<Record<string, string>> = {
  regex: 'treat pattern as a regular expression',
  'ignore-case': 'case-insensitive match (default true; pass --ignore-case=false for case-sensitive)',
  scope: 'comma-separated scopes: user,assistant,tool,thinking',
  'after-reset-only': 'only match entries after the latest reset boundary',
  limit: 'maximum matching entries per page (1-100, default 20)',
  cursor: 'continuation cursor from a previous grep page',
}

function printConversationRecord(ctx: CommandContext, value: unknown): void {
  if (ctx.json || value === null || typeof value !== 'object' || Array.isArray(value)) {
    printResult(ctx, value)
    return
  }
  printResult(ctx, projectConversationForHuman(value as Record<string, unknown>, Date.now()))
}

function parseOptionalConvAndRequiredArg(
  ctx: CommandContext,
  label: string,
  missingMessage = `missing <${label}> positional argument ([id] <${label}>; use --current for target conversation)`,
): { conversationId: number; arg: string } {
  const [first, second] = ctx.positionals
  assertNoExtraPositionals(ctx.positionals, 2)
  if (first === undefined) throw new CliError(missingMessage, 'missing_positional')
  return {
    conversationId: resolveConversationTarget(ctx.flags, second === undefined ? undefined : first, ctx.env),
    arg: second ?? first,
  }
}

function validateSubmissionId(input: Record<string, unknown>): Record<string, unknown> {
  const id = input['submissionId']
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new CliError('--submission-id must be a positive integer', 'invalid_flag_value')
  }
  return input
}

const buildWaitTarget = (
  input: Record<string, unknown>,
  _ctx: CommandContext,
  target: CoreHttpRequestTarget,
): CoreHttpRequestTarget => {
  const basePath = target.path.split('?', 1)[0]!
  return { ...target, path: input['wait'] === true ? `${basePath}?wait=1` : basePath }
}

const ensureObjectBody = (
  _input: Record<string, unknown>,
  _ctx: CommandContext,
  target: CoreHttpRequestTarget,
): CoreHttpRequestTarget => (target.body === undefined ? { ...target, body: {} } : target)

function printTurnWaitOrSubmissionResult(
  ctx: CommandContext,
  result: unknown,
  input: Record<string, unknown>,
): void {
  if (input['wait'] === true) {
    // Human mode: read authoritative redacted `result.text` directly (never reconstruct from entry.model).
    if (result !== null && typeof result === 'object' && typeof (result as { text?: unknown }).text === 'string') {
      const answer = (result as { text: string }).text
      if (answer !== '') printPlainText(ctx, answer)
      return
    }
    printPlainText(ctx, JSON.stringify(result))
    return
  }
  printResult(ctx, result)
}

const CONVERSATIONS_FILE_COMMAND: CommandSpec = {
  path: ['conversations', 'file'],
  description: 'Read a file in a conversation workspace (GET /api/conversations/:id/files/content)',
  flags: [
    CURRENT_CONVERSATION_FLAG,
    { name: 'output', type: 'string', help: 'output file path (resolved against CLI caller cwd)' },
  ],
  positional: '[id] <path>',
  async run(ctx: CommandContext) {
    const { conversationId: id, arg: filePath } = parseOptionalConvAndRequiredArg(
      ctx,
      'path',
      'missing <path> positional argument ([id] <path>, or pass --current for the conversation target)',
    )
    if (filePath.trim() === '') throw new CliError('workspace file path cannot be empty', 'invalid_path')
    await downloadOrReadText(ctx, `/api/conversations/${id}/files/content?path=${encodeURIComponent(filePath)}`, {
      what: 'workspace file',
      isText: (ct) => {
        const base = ct.split(';', 1)[0]!.trim().toLowerCase()
        return (
          base.startsWith('text/') ||
          base === 'application/json' ||
          base === 'application/xml' ||
          base === 'image/svg+xml'
        )
      },
      formatJson: (text, contentType) => ({ conversationId: id, path: filePath, contentType, text }),
    })
  },
}

const CONVERSATIONS_CONFIG = {
  description: {
    'conversations.entry':
      'Get a single timeline entry (GET /api/conversations/:id/entries/:entryId; returns full untruncated entry)',
    'conversations.grep':
      'Grep within a single conversation across user/assistant/tool/thinking entries (GET /api/conversations/:id/grep)',
    'conversations.reset':
      'Reset conversation context (POST /api/conversations/:id/reset; starts fresh context with handoff)',
    'conversations.compact':
      'Manually compact conversation context (POST /api/conversations/:id/compact; background summarization task)',
    'conversations.fork':
      'Fork a conversation from a specified entry or latest clean anchor (POST /api/conversations/:id/fork)',
    'conversations.send':
      'Submit input to a conversation (POST /api/conversations/:id/input; --wait waits for the reply)',
    'conversations.continue':
      'Continue an idle conversation from its current context without rewinding or adding a user message (POST /api/conversations/:id/continue; --wait waits for the reply)',
  },
  currentTarget: new Set<ConversationDomainOp['key']>([
    'conversations.get',
    'conversations.update',
    'conversations.runtime_model',
    'conversations.withdraw',
    'conversations.promote',
    'conversations.abort',
    'conversations.reset',
    'conversations.compact',
    'conversations.fork',
    'conversations.continue',
  ]),
  extraFlags: {
    'conversations.entry': [CURRENT_CONVERSATION_FLAG],
    'conversations.grep': [
      CURRENT_CONVERSATION_FLAG,
      // Keep string flag + parsePositiveInt so literals like "01" / "1.0" / "0" keep exact CLI semantics.
      { name: 'limit', type: 'string', help: GREP_FLAG_HELP['limit'] },
    ],
    'conversations.create': [{ name: 'tags', type: 'string', help: 'JSON array or comma-separated' }],
    'conversations.update': [
      {
        name: 'tags',
        type: 'string',
        help: 'replace conversation tags (JSON array or comma-separated; empty string or [] clears)',
      },
    ],
    'conversations.send': [
      CURRENT_CONVERSATION_FLAG,
      { name: 'attach', type: 'string', help: 'artifact ID(s) to attach (comma-separated)' },
    ],
  },
  flagHelp: {
    'conversations.list': {
      profile: 'filter by profileId',
      status: `filter by status (${CONVERSATION_STATUSES.join('|')})`,
      tag: 'filter by tag',
      'owned-by':
        'filter by ownership (human|helmx; defaults to human unless --all, --parent, --tag, or --top-level=false is given)',
      'top-level': 'filter top-level conversations only (pass --top-level=false to include child conversations)',
      all: 'list all conversations (including subagent/derived children and automated sessions)',
      parent: 'list only direct child conversations of this conversation',
      q: 'filter by case-insensitive whitespace-tokenized keywords matching title, cwd, profileId, or tags',
      node: 'filter by compute node ID (exact match)',
      cwd: 'filter by workspace directory (exact match or directory prefix)',
      sort: 'sort order: id (default, newest created) or updatedAt (most recently updated)',
      limit: 'maximum number of conversations to return (1-500)',
      offset: 'number of conversations to skip after filtering and sorting (0-100000)',
    },
    'conversations.grep': GREP_FLAG_HELP,
    'conversations.runtime_model': {
      model: 'target concrete (provider/model) or tier (tier/<id>) model reference (mutually exclusive with --clear)',
      thinking:
        `optional runtime thinking level (${MODEL_THINKING_LEVELS.join('|')} or empty string to clear; ` +
        'requires --model)',
      'reset-on-run-end': 'automatically restore baseline model/thinking when the next run ends (requires --model)',
      clear:
        'clear the active transient runtime model override and restore baseline (mutually exclusive with --model/--thinking/--reset-on-run-end)',
    },
    'conversations.reset': { handoff: 'handoff text used as the first user message after reset' },
    'conversations.compact': { instructions: 'custom instructions for compaction summary' },
    'conversations.fork': {
      'entry-id': 'entry ID to fork from (defaults to latest clean anchor)',
      title: 'title for the new conversation (defaults to "<source title> (fork)")',
    },
    'conversations.continue': {
      wait: 'wait for the continued reply (?wait=1; returns ConversationInputResult on success)',
    },
    'conversations.send': {
      model: 'runtime model override (provider/model or tier/<id>; requires idle conversation)',
      thinking: `runtime thinking level override (${MODEL_THINKING_LEVELS.join('|')}; requires idle conversation)`,
      'model-scope':
        'scope for --model/--thinking: nextTurn (default, one-turn temp override) or session (persist on conversation)',
      'when-busy': `policy when conversation is busy, defaults to steer (${WHEN_BUSY.join('|')})`,
      'when-pending-ask':
        `policy when conversation has a pending AskDoc, defaults to supersede (${WHEN_PENDING_ASK.join('|')})`,
      origin: `input origin, defaults to human (${ORIGINS.join('|')})`,
      meta: 'free-form metadata JSON object (forwarded to turn_settled)',
      references: 'structured @ context references JSON array (max 20 items)',
      'references-file': 'read JSON array for "references" from local file path or "-" for piped stdin',
      'replace-from': 'rewrite and resend starting from this history entry ID (truncates it and subsequent context)',
      wait: 'wait for the answer to this input (?wait=1; returns ConversationInputResult on success)',
    },
  },
  flagOrder: {
    'conversations.grep': ['current', ...Object.keys(GREP_FLAG_HELP)],
    'conversations.reset': ['current', 'handoff'],
    'conversations.compact': ['current', 'instructions'],
    'conversations.fork': ['current', 'entry-id', 'title'],
    'conversations.continue': ['current', 'wait'],
    'conversations.send': [
      'current',
      'model',
      'thinking',
      'model-scope',
      'when-busy',
      'when-pending-ask',
      'origin',
      'meta',
      'attach',
      'references',
      'references-file',
      'replace-from',
      'wait',
    ],
  },
  parsePositionals: {
    'conversations.entry': (input: Record<string, unknown>, ctx: CommandContext) => {
      const { conversationId, arg } = parseOptionalConvAndRequiredArg(ctx, 'entryId')
      input['conversationId'] = conversationId
      input['entryId'] = parsePositiveInt(arg, 'entryId')
    },
    'conversations.grep': (input: Record<string, unknown>, ctx: CommandContext) => {
      const { conversationId, arg } = parseOptionalConvAndRequiredArg(ctx, 'pattern')
      input['conversationId'] = conversationId
      input['pattern'] = arg
    },
    'conversations.send': (input: Record<string, unknown>, ctx: CommandContext) => {
      const useCurrent = ctx.flags.get('current') === true
      if (useCurrent && ctx.positionals.length === 2 && /^\d+$/.test(ctx.positionals[0]!)) {
        throw new CliError('conversation ID and --current are mutually exclusive', 'conflicting_flags')
      }
      input['conversationId'] = resolveConversationTarget(
        ctx.flags,
        useCurrent ? undefined : ctx.positionals[0],
        ctx.env,
      )
      const textIndex = useCurrent ? 0 : 1
      if (ctx.positionals.length > textIndex + 1) {
        const extra = ctx.positionals.slice(textIndex + 1)
        const hint = booleanPositionalHint(extra)
        throw new CliError(
          `unexpected positional argument: ${extra.join(' ')} (wrap text containing spaces in quotes)${hint}`,
          'unexpected_positional',
        )
      }
      if (ctx.positionals[textIndex] !== undefined) input['text'] = ctx.positionals[textIndex]
    },
  },
  skipSchemaValidation: new Set<ConversationDomainOp['key']>(['conversations.grep', 'conversations.send']),
  validateInput: {
    'conversations.list': (input: Record<string, unknown>) => validateConversationListFilterInput(input, failCli),
    'conversations.get': (input: Record<string, unknown>) => ({
      ...input,
      ...validateConversationPaginationInput(input, failCli),
    }),
    'conversations.grep': (input: Record<string, unknown>, ctx: CommandContext) => {
      const rawLimit = flagValue<string>(ctx.flags, 'limit')
      return rawLimit === undefined ? input : { ...input, limit: parsePositiveInt(rawLimit, 'limit') }
    },
    'conversations.create': (input: Record<string, unknown>, ctx: CommandContext) =>
      ctx.flags.has('tags') ? { ...input, tags: coerceTags(ctx.flags.get('tags')) } : input,
    'conversations.update': (input: Record<string, unknown>, ctx: CommandContext) => {
      const next = ctx.flags.has('tags') ? { ...input, tags: coerceTags(ctx.flags.get('tags')) } : input
      if (!Object.keys(next).some((k) => k !== 'conversationId')) {
        throw new CliError(
          'no update fields provided (--title/--model/--thinking/--profile-id/' +
            '--node/--cwd/--tags/--pinned/--unread/--clear-error)',
          'missing_update_fields',
        )
      }
      return next
    },
    'conversations.runtime_model': (input: Record<string, unknown>) => ({
      conversationId: input['conversationId'],
      ...validateConversationRuntimeModelInput(input, failCli),
    }),
    'conversations.withdraw': validateSubmissionId,
    'conversations.promote': validateSubmissionId,
    'conversations.fork': (input: Record<string, unknown>) => {
      const entryId = input['entryId']
      if (entryId !== undefined && (typeof entryId !== 'number' || !Number.isSafeInteger(entryId) || entryId <= 0)) {
        throw new CliError('--entry-id must be a positive integer', 'invalid_flag_value')
      }
      return input
    },
    'conversations.send': (input: Record<string, unknown>, ctx: CommandContext) => {
      const next: Record<string, unknown> = {
        conversationId: input['conversationId'],
        ...(input['wait'] === true ? { wait: true } : {}),
      }
      const model = flagValue<string>(ctx.flags, 'model')
      if (model !== undefined) {
        const trimmed = model.trim()
        if (!REQUEST_SCHEMA_PATTERNS.modelRef.test(trimmed)) {
          throw new CliError(`--model expects provider/model or tier/<id>, got "${model}"`, 'invalid_flag_value')
        }
        next['model'] = trimmed
      }
      for (const [flag, key, allowed] of [
        ['thinking', 'thinkingLevel', THINKING_INPUT_VALUES],
        ['when-busy', 'whenBusy', WHEN_BUSY],
        ['when-pending-ask', 'whenPendingAsk', WHEN_PENDING_ASK],
        ['origin', 'origin', ORIGINS],
      ] as const) {
        const raw = flagValue<string>(ctx.flags, flag)
        if (raw !== undefined) next[key] = validateEnum(raw, allowed, flag)
      }
      const modelScope = flagValue<string>(ctx.flags, 'model-scope')
      if (modelScope !== undefined) {
        const validatedScope = validateEnum(modelScope, PROMPT_MODEL_SCOPES, 'model-scope')
        if (next['model'] === undefined && next['thinkingLevel'] === undefined) {
          throw new CliError('--model-scope requires --model or --thinking', 'invalid_flag_value')
        }
        next['modelScope'] = validatedScope
      }
      if (ctx.flags.has('meta')) next['meta'] = coerceMetaFlag(ctx.flags.get('meta'), 'meta')
      const attachRaw = flagValue<string>(ctx.flags, 'attach')
      if (attachRaw !== undefined) {
        const ids = parseStringListFlag(attachRaw, 'attach', { allowJson: false })
        if (ids.length > 0) next['attachments'] = ids
      }
      if (input['references'] !== undefined) {
        if (!Array.isArray(input['references'])) {
          throw new CliError(
            ctx.flags.has('references-file')
              ? '--references-file must contain a JSON array'
              : '--references must be a JSON array',
            'invalid_flag_value',
          )
        }
        next['references'] = input['references']
      }
      const hasContext =
        (Array.isArray(next['references']) && next['references'].length > 0) ||
        (Array.isArray(next['attachments']) && next['attachments'].length > 0)
      const textPosIndex = ctx.flags.get('current') === true ? 0 : 1
      next['text'] =
        input['text'] ??
        (hasContext ? '' : requirePositional(ctx.positionals, textPosIndex, 'text', 'missing_text'))
      const replaceFrom = flagValue<number>(ctx.flags, 'replace-from')
      if (replaceFrom !== undefined) {
        if (!Number.isSafeInteger(replaceFrom) || replaceFrom <= 0) {
          throw new CliError(`--replace-from must be a positive integer, got "${replaceFrom}"`, 'invalid_flag_value')
        }
        next['replaceFromEntryId'] = replaceFrom
      }
      return next
    },
  },
  buildTarget: {
    'conversations.reset': ensureObjectBody,
    'conversations.compact': ensureObjectBody,
    'conversations.fork': ensureObjectBody,
    'conversations.send': buildWaitTarget,
    'conversations.continue': buildWaitTarget,
  },
  timeoutMs: {
    'conversations.send': (input: Record<string, unknown>) => (input['wait'] === true ? 0 : undefined),
    'conversations.continue': (input: Record<string, unknown>) => (input['wait'] === true ? 0 : undefined),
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
    'conversations.get': printConversationRecord,
    'conversations.create': printConversationRecord,
    'conversations.update': printConversationRecord,
    'conversations.runtime_model': printConversationRecord,
    'conversations.reset': printConversationRecord,
    'conversations.fork': printConversationRecord,
    'conversations.send': printTurnWaitOrSubmissionResult,
    'conversations.continue': printTurnWaitOrSubmissionResult,
    'conversations.grep': (ctx: CommandContext, result: unknown) => {
      const res = result as ConversationGrepResponse
      if (res.hits.length === 0) {
        ctx.io.out(`(no matches in #${res.conversationId}; scanned ${res.scannedEntries} entries)\n`)
        return
      }
      for (const hit of res.hits) {
        const roleLabel = hit.toolName ? `${hit.role}:${hit.toolName}` : hit.role
        ctx.io.out(`entry:${hit.entryId} [${roleLabel}] (${hit.matchCount})\n`)
        for (const snippet of hit.snippets) ctx.io.out(`  ${snippet}\n`)
      }
      if (res.hasMore && res.nextCursor) ctx.io.out(`more: --cursor ${res.nextCursor}\n`)
    },
  },
  customHandlers: {
    'conversations delete': {
      description:
        'Delete one or more conversations (POST /api/conversations/bulk-delete; cascades derived child conversations; plugin-managed conversations are protected and reported per item)',
      flags: [CURRENT_CONVERSATION_FLAG],
      positional: '[id...]',
      async run(ctx: CommandContext) {
        const ids = resolveConversationTargets(ctx.flags, ctx.positionals, ctx.env)
        // Self-delete guard: HELMX_ENV=1 + matching HELMX_CONVERSATION_ID means this
        // process runs inside the target turn.
        assertNotSelfTarget(
          ctx.env,
          ids,
          'self_delete_forbidden',
          (selfId) =>
            `refusing to delete conversation #${selfId}: it is the conversation executing this command (the turn would be aborted mid-delete); delete it from the Web UI or a human terminal, or unset HELMX_ENV if this really is an interactive terminal`,
        )
        const result = await requestCoreRoute<ConversationBulkDeleteResponse>(
          await ctx.hub(),
          'conversations.bulk_delete',
          { ids },
        )
        if (ctx.json) {
          ctx.io.out(`${JSON.stringify(result)}\n`)
        } else {
          for (const id of result.deleted) ctx.io.out(`#${id} deleted\n`)
          for (const f of result.failures) ctx.io.err(`#${f.id} failed [${f.code}]: ${f.message}\n`)
          ctx.io.out(`deleted ${result.deleted.length}, failed ${result.failures.length}\n`)
        }
        return result.failures.length > 0 ? 1 : 0
      },
    },
  },
} as const

export function conversationsCommands(): CommandSpec[] {
  // Preserve exact CLI registration order: turn commands, events watch, CRUD + file, conversations watch.
  return [
    ...commandsFromOperations(TURN_OPS, CONVERSATIONS_CONFIG),
    eventsWatchCommand(),
    ...commandsFromOperations(CRUD_OPS, CONVERSATIONS_CONFIG),
    CONVERSATIONS_FILE_COMMAND,
    conversationsWatchCommand(),
  ]
}
