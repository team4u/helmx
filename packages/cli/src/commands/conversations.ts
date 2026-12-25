/** Conversation commands: CRUD, turn/context lifecycle, file download, and SSE watchers. */
import {
  CONVERSATION_CORE_OPERATIONS,
  isConversationFileWatchFrame,
  REQUEST_SCHEMAS,
  REQUEST_SCHEMA_PATTERNS,
  runConversationBulkDelete,
  validateConversationPaginationInput,
  validateConversationRuntimeModelInput,
  type ConversationBulkDeleteResponse,
  type ConversationGrepResponse,
  type ConversationListPage,
  type ConversationSummary,
} from '@helmx/protocol'
import { booleanPositionalHint, flagValue } from '../args.js'
import { runWithSignalAbort } from '../stream.js'
import { CliError, describeError } from '../errors.js'
import { formatTableHuman } from '../output.js'
import { formatConversationTiming, projectConversationForHuman } from '../timing.js'
import { conversationsWatchCommand, eventsWatchCommand } from './conversations-watch.js'
import { commandsFromOperations, requestCoreRoute, schemaFlagsForOperation } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  assertNotSelfTarget,
  coerceTags,
  coerceMetaFlag,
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

const SEND_PROPERTIES = REQUEST_SCHEMAS.conversationInput.properties

type ConversationDomainOp = Exclude<
  (typeof CONVERSATION_CORE_OPERATIONS)[number],
  { key: 'conversations.search' | 'conversations.artifacts_list' }
>

const TURN_OP_KEYS = new Set<string>([
  'conversations.send', 'conversations.rewrite', 'conversations.continue', 'conversations.withdraw', 'conversations.promote',
  'conversations.abort', 'conversations.reset', 'conversations.compact', 'conversations.fork',
])
const CONVERSATION_OPS = CONVERSATION_CORE_OPERATIONS.filter(
  (op) => op.key !== 'conversations.search' && op.key !== 'conversations.artifacts_list',
) as ReadonlyArray<ConversationDomainOp>
const TURN_OPS = CONVERSATION_OPS.filter((op) => TURN_OP_KEYS.has(op.key))
const CRUD_OPS = CONVERSATION_OPS.filter((op) => !TURN_OP_KEYS.has(op.key))

const failCli = (message: string, code: string): never => { throw new CliError(message, code) }

const GREP_FLAG_ORDER = ['current', 'pattern', 'roles', 'tool-name', 'tool-phase', 'tool-call-id', 'is-error', 'after-reset-only', 'limit', 'cursor'] as const

function printConversationRecord(ctx: CommandContext, value: unknown): void {
  if (ctx.json || !value || typeof value !== 'object' || Array.isArray(value)) return printResult(ctx, value)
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
  return { conversationId: resolveConversationTarget(ctx.flags, second === undefined ? undefined : first, ctx.env), arg: second ?? first }
}

function validateSubmissionId(input: Record<string, unknown>): Record<string, unknown> {
  const id = input['submissionId']
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new CliError('--submission-id must be a positive integer', 'invalid_flag_value')
  }
  return input
}

function printTurnWaitOrSubmissionResult(ctx: CommandContext, result: unknown, input: Record<string, unknown>): void {
  if (input['wait'] === true) {
    if (result && typeof result === 'object' && typeof (result as { text?: unknown }).text === 'string') {
      const answer = (result as { text: string }).text
      if (answer !== '') printPlainText(ctx, answer)
      return
    }
    return printPlainText(ctx, JSON.stringify(result))
  }
  printResult(ctx, result)
}

function fileTarget(ctx: CommandContext) {
  const { conversationId: id, arg: filePath } = parseOptionalConvAndRequiredArg(
    ctx,
    'path',
    'missing <path> positional argument ([id] <path>, or pass --current for the conversation target)',
  )
  if (filePath.trim() === '') throw new CliError('workspace file path cannot be empty', 'invalid_path')
  return { id, filePath }
}

const CONVERSATIONS_FILE_WATCH_COMMAND: CommandSpec = {
  path: ['conversations', 'file-watch'],
  description: 'Watch a workspace file until interrupted (GET /api/conversations/:id/files/watch)',
  flags: [CURRENT_CONVERSATION_FLAG],
  positional: '[id] <path>',
  async run(ctx: CommandContext) {
    const { id, filePath } = fileTarget(ctx)
    const hub = await ctx.hub()
    await runWithSignalAbort(async ({ signal }) => {
      await hub.streamNdjson('GET', `/api/conversations/${id}/files/watch?path=${encodeURIComponent(filePath)}`, {
        signal,
        onLine(value) {
          if (!isConversationFileWatchFrame(value)) throw new CliError('Invalid file watch frame', 'invalid_response')
          if (value.type === 'error') throw new CliError(value.error.message, value.error.code)
          const text = value.type === 'ready' ? `ready (${value.mode})` : value.type
          ctx.io.out(`${ctx.json ? JSON.stringify(value) : text}\n`)
        },
      })
      if (!signal.aborted) throw new CliError('File watch stream disconnected', 'stream_disconnected')
    })
  },
}

const CONVERSATIONS_FILE_COMMAND: CommandSpec = {
  path: ['conversations', 'file'],
  description: 'Read a file in a conversation workspace (GET /api/conversations/:id/files/content)',
  flags: [CURRENT_CONVERSATION_FLAG, { name: 'output', type: 'string', help: 'output file path (resolved against CLI caller cwd)' }],
  positional: '[id] <path>',
  async run(ctx: CommandContext) {
    const { id, filePath } = fileTarget(ctx)
    await downloadOrReadText(ctx, `/api/conversations/${id}/files/content?path=${encodeURIComponent(filePath)}`, {
      what: 'workspace file',
      isText: (ct) => {
        const base = ct.split(';', 1)[0]!.trim().toLowerCase()
        return base.startsWith('text/') || base === 'application/json' || base === 'application/xml' || base === 'image/svg+xml'
      },
      formatJson: (text, contentType) => ({ conversationId: id, path: filePath, contentType, text }),
    })
  },
}

const nullableModelFlags = [
  { name: 'model', type: 'string', help: 'provider/model, tier/<id>, or null to clear the override' },
  { name: 'thinking', type: 'string', help: 'Thinking level or null to inherit the default' },
] as const

function readNullableModelFlags(ctx: CommandContext): Record<string, string | null> {
  const model = flagValue<string>(ctx.flags, 'model')
  const thinkingLevel = flagValue<string>(ctx.flags, 'thinking')
  return {
    ...(model !== undefined ? { model: model === 'null' ? null : model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel: thinkingLevel === 'null' ? null : thinkingLevel } : {}),
  }
}

const formatConversationList = formatTableHuman<ConversationSummary>(() => {
  const nowMs = Date.now()
  return [
    { label: 'id', value: (c) => String(c.id) },
    { label: 'status', value: (c) => c.status ?? '' },
    { label: 'timing', value: (c) => formatConversationTiming(c, nowMs) },
    { label: 'profile', value: (c) => c.profileId ?? '' },
    { label: 'node', value: (c) => c.nodeId ?? 'local' },
    { label: 'title', value: (c) => c.title ?? '' },
  ]
})

const CONVERSATIONS_CONFIG = {
  description: {
    'conversations.entry': 'Get a single timeline entry (GET /api/conversations/:id/entries/:entryId; returns full untruncated entry)',
    'conversations.queued_input': 'Read one still-queued input with full untruncated text and metadata (GET /api/conversations/:id/queued-input/:submissionId; null once it left the queue)',
  },
  currentTarget: new Set<ConversationDomainOp['key']>([
    'conversations.get', 'conversations.update', 'conversations.runtime_model', 'conversations.withdraw',
    'conversations.promote', 'conversations.abort', 'conversations.reset', 'conversations.compact',
    'conversations.fork', 'conversations.continue', 'conversations.rewrite', 'conversations.queued_input',
  ]),
  extraFlags: {
    'conversations.entry': [CURRENT_CONVERSATION_FLAG],
    'conversations.grep': [CURRENT_CONVERSATION_FLAG],
    'conversations.create': [{ name: 'tags', type: 'string', help: 'JSON array or comma-separated' }],
    'conversations.update': [...nullableModelFlags, { name: 'tags', type: 'string', help: 'replace conversation tags (JSON array or comma-separated; empty string or [] clears)' }],
    'conversations.runtime_model': [nullableModelFlags[0]],
    'conversations.send': [CURRENT_CONVERSATION_FLAG, { name: 'attach', type: 'string', help: 'artifact ID(s) to attach (comma-separated)' }],
  },
  flagHelp: {
    'conversations.list': {
      'owned-by': 'filter by ownership (human|helmx|all, default all)',
      level: 'filter by hierarchy (top|all, default all)',
    },
    'conversations.fork': {
      'entry-id': 'entry ID to fork from (defaults to latest clean anchor)',
      title: 'title for the new conversation (defaults to "<source title> (fork)")',
    },
    'conversations.continue': {
      wait: 'wait for the continued reply (?wait=1; returns ConversationInputResult on success)',
    },
  },
  flagOrder: { 'conversations.grep': GREP_FLAG_ORDER },
  parsePositionals: {
    'conversations.entry': (input: Record<string, unknown>, ctx: CommandContext) => {
      const { conversationId, arg } = parseOptionalConvAndRequiredArg(ctx, 'entryId')
      input['conversationId'] = conversationId
      input['entryId'] = parsePositiveInt(arg, 'entryId')
    },
    'conversations.grep': (input: Record<string, unknown>, ctx: CommandContext) => {
      input['conversationIds'] = resolveConversationTargets(ctx.flags, ctx.positionals, ctx.env)
      if (ctx.flags.get('current') === true) input['afterResetOnly'] ??= true
    },
    'conversations.send': (input: Record<string, unknown>, ctx: CommandContext) => {
      const useCurrent = ctx.flags.get('current') === true
      if (useCurrent && ctx.positionals.length === 2 && /^\d+$/.test(ctx.positionals[0]!)) {
        throw new CliError('conversation ID and --current are mutually exclusive', 'conflicting_flags')
      }
      input['conversationId'] = resolveConversationTarget(ctx.flags, useCurrent ? undefined : ctx.positionals[0], ctx.env)
      const textIndex = useCurrent ? 0 : 1
      if (ctx.positionals.length > textIndex + 1) {
        const extra = ctx.positionals.slice(textIndex + 1)
        throw new CliError(
          `unexpected positional argument: ${extra.join(' ')} (wrap text containing spaces in quotes)${booleanPositionalHint(extra)}`,
          'unexpected_positional',
        )
      }
      if (ctx.positionals[textIndex] !== undefined) input['text'] = ctx.positionals[textIndex]
    },
  },
  skipSchemaValidation: new Set<ConversationDomainOp['key']>(['conversations.send']),
  validateInput: {
    'conversations.get': (input: Record<string, unknown>) => ({ ...input, ...validateConversationPaginationInput(input, failCli) }),
    'conversations.create': (input: Record<string, unknown>, ctx: CommandContext) =>
      ctx.flags.has('tags') ? { ...input, tags: coerceTags(ctx.flags.get('tags')) } : input,
    'conversations.update': (input: Record<string, unknown>, ctx: CommandContext) => {
      const next = { ...input, ...readNullableModelFlags(ctx), ...(ctx.flags.has('tags') ? { tags: coerceTags(ctx.flags.get('tags')) } : {}) }
      if (!Object.keys(next).some((k) => k !== 'conversationId')) {
        throw new CliError('no update fields provided (--title/--model/--thinking/--profile-id/--node/--cwd/--tags/--pinned/--unread/--clear-error)', 'missing_update_fields')
      }
      return next
    },
    'conversations.runtime_model': (input: Record<string, unknown>, ctx: CommandContext) => ({
      ...input,
      ...validateConversationRuntimeModelInput({ ...input, ...readNullableModelFlags(ctx) }, failCli),
    }),
    'conversations.withdraw': validateSubmissionId,
    'conversations.promote': validateSubmissionId,
    'conversations.queued_input': validateSubmissionId,
    'conversations.fork': (input: Record<string, unknown>) => {
      const entryId = input['entryId']
      if (entryId !== undefined && (typeof entryId !== 'number' || !Number.isSafeInteger(entryId) || entryId <= 0)) {
        throw new CliError('--entry-id must be a positive integer', 'invalid_flag_value')
      }
      return input
    },
    'conversations.send': (input: Record<string, unknown>, ctx: CommandContext) => {
      const next: Record<string, unknown> = { ...input }
      const model = flagValue<string>(ctx.flags, 'model')
      if (model !== undefined) {
        const trimmed = model.trim()
        if (!REQUEST_SCHEMA_PATTERNS.modelRef.test(trimmed)) throw new CliError(`--model expects provider/model or tier/<id>, got "${model}"`, 'invalid_flag_value')
        next['model'] = trimmed
      }
      for (const [field, flag] of [
        ['thinkingLevel', 'thinking'], ['whenBusy', 'when-busy'], ['whenPendingAsk', 'when-pending-ask'],
      ] as const) {
        if (input[field] !== undefined) validateEnum(input[field], SEND_PROPERTIES[field].enum, flag)
      }
      if (input.modelScope !== undefined) {
        validateEnum(input.modelScope, SEND_PROPERTIES.modelScope.enum, 'model-scope')
        if (next['model'] === undefined && next['thinkingLevel'] === undefined) {
          throw new CliError('--model-scope requires --model or --thinking', 'invalid_flag_value')
        }
      }
      if (ctx.flags.has('meta')) next['meta'] = coerceMetaFlag(ctx.flags.get('meta'), 'meta')
      const attachRaw = flagValue<string>(ctx.flags, 'attach')
      if (attachRaw !== undefined) {
        const ids = parseStringListFlag(attachRaw, 'attach', { allowJson: false })
        if (ids.length > 0) next['attachments'] = ids
      }
      if (input['references'] !== undefined) {
        if (!Array.isArray(input['references'])) {
          throw new CliError(ctx.flags.has('references-file') ? '--references-file must contain a JSON array' : '--references must be a JSON array', 'invalid_flag_value')
        }
        next['references'] = input['references']
      }
      const hasContext = (Array.isArray(next['references']) && next['references'].length > 0) || (Array.isArray(next['attachments']) && next['attachments'].length > 0)
      next['text'] = input['text'] ?? (hasContext ? '' : requirePositional(ctx.positionals, ctx.flags.get('current') === true ? 0 : 1, 'text', 'missing_text'))
      return next
    },
  },
  formatHuman: {
    'conversations.list': (ctx: CommandContext, result: unknown) => {
      const page = result as ConversationListPage
      formatConversationList(ctx, page.conversations)
      if (page.nextCursor !== undefined) ctx.io.out(`more: --cursor ${page.nextCursor}\n`)
    },
    'conversations.get': printConversationRecord,
    'conversations.create': printConversationRecord,
    'conversations.update': printConversationRecord,
    'conversations.runtime_model': printConversationRecord,
    'conversations.reset': printConversationRecord,
    'conversations.fork': printConversationRecord,
    'conversations.send': printTurnWaitOrSubmissionResult,
    'conversations.rewrite': printTurnWaitOrSubmissionResult,
    'conversations.continue': printTurnWaitOrSubmissionResult,
    'conversations.queued_input': (ctx: CommandContext, result: unknown) => {
      const queued = result as { conversationId: number; submissionId: number; mode: 'steer' | 'followUp'; input: { text: string; origin?: string; createdAt?: number } } | null
      if (queued === null) { ctx.io.out('(submission is no longer queued; read the placed entry by entryId)\n'); return }
      ctx.io.out(`#${queued.conversationId} submission:${queued.submissionId} mode:${queued.mode} origin:${queued.input.origin ?? 'human'}\n${queued.input.text}\n`)
    },
    'conversations.grep': (ctx: CommandContext, result: unknown) => {
      const res = result as ConversationGrepResponse
      if (res.hits.length === 0) ctx.io.out(`(no matches on this page; scanned ${res.scannedEntries} entries)\n`)
      for (const hit of res.hits) {
        const tool = [hit.toolName, hit.phase, hit.toolCallId].filter(Boolean).join(' ')
        const error = hit.isError === true ? ` error${hit.errorCode ? ` (${hit.errorCode})` : ''}` : ''
        const duration = hit.durationMs === undefined ? '' : ` ${hit.durationMs}ms`
        ctx.io.out(`#${hit.conversationId} entry:${hit.entryId} [${hit.role}${tool ? ` ${tool}` : ''}]${error}${duration}\n`)
        if (hit.summary) ctx.io.out(`  ${hit.summary}\n`)
      }
      if (res.nextCursor !== undefined) ctx.io.out(`more: --cursor ${res.nextCursor}\n`)
    },
  },
  customHandlers: {
    'conversations delete': {
      description: 'Delete one or more conversations (POST /api/conversations/bulk-delete)',
      flags: [CURRENT_CONVERSATION_FLAG, ...schemaFlagsForOperation(CRUD_OPS.find(op => op.key === 'conversations.bulk_delete')!)],
      positional: '[id...]',
      async run(ctx: CommandContext) {
        const ids = resolveConversationTargets(ctx.flags, ctx.positionals, ctx.env)
        assertNotSelfTarget(
          ctx.env,
          ids,
          'self_delete_forbidden',
          (selfId) =>
            `refusing to delete conversation #${selfId}: it is the conversation executing this command (the turn would be aborted mid-delete); delete it from the Web UI or a human terminal, or unset HELMX_ENV if this really is an interactive terminal`,
        )
        const expectedArchived = flagValue<boolean>(ctx.flags, 'expected-archived')
        const hub = await ctx.hub()
        const result = await runConversationBulkDelete(ids, batch =>
          requestCoreRoute<ConversationBulkDeleteResponse>(hub, 'conversations.bulk_delete', { ids: batch, expectedArchived }))
        if (result.interruption) {
          const { unknownIds, skippedIds, cause } = result.interruption
          const { message, code, exitCode, details } = describeError(cause)
          throw new CliError(`${message} (deleted ${result.deleted.length}, failed ${result.failures.length}, unknown ${unknownIds.length}, skipped ${skippedIds.length})`,
            code, exitCode, { deleted: result.deleted, failures: result.failures, unknownIds, skippedIds, details })
        }
        if (ctx.json) ctx.io.out(`${JSON.stringify(result)}\n`)
        else {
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
  return [
    ...commandsFromOperations(TURN_OPS, CONVERSATIONS_CONFIG),
    eventsWatchCommand(),
    ...commandsFromOperations(CRUD_OPS, CONVERSATIONS_CONFIG),
    CONVERSATIONS_FILE_COMMAND,
    CONVERSATIONS_FILE_WATCH_COMMAND,
    conversationsWatchCommand(),
  ]
}
