/** Conversation commands: CRUD, turn/context lifecycle, file download, and SSE watchers. */
import {
  isConversationFileWatchFrame,
  REQUEST_SCHEMAS,
  REQUEST_SCHEMA_PATTERNS,
  runConversationBulkDelete,
  validateConversationPaginationInput,
  validateConversationRuntimeModelInput,
  type ConversationBulkDeleteRequest,
  type ConversationSummary,
} from '@helmx/protocol'
import { booleanPositionalHint, flagValue, parseValue } from '../args.js'
import { runWithSignalAbort } from '../stream.js'
import { CliError, describeError } from '../errors.js'
import { formatTableHuman } from '../output.js'
import { formatConversationTiming, projectConversationForHuman } from '../timing.js'
import { type OperationCommands, operation, requestCoreRoute, schemaFlagsForOperation } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  isPositiveInt,
  assertNotSelfTarget,
  coerceTags,
  coerceMetaFlag,
  CURRENT_CONVERSATION_FLAG,
  PROJECT_FLAG, selectedProject,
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
  if (!isPositiveInt(id)) {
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

const WORKSPACE_GUARD = { name: 'expected-workspace', type: 'string', help: 'require the original workspace binding from the file reference' } as const

function fileTarget(ctx: CommandContext) {
  const { conversationId: id, arg: filePath } = parseOptionalConvAndRequiredArg(
    ctx,
    'path',
    'missing <path> positional argument ([id] <path>, or pass --current for the conversation target)',
  )
  if (filePath.trim() === '') throw new CliError('workspace file path cannot be empty', 'invalid_path')
  const binding = flagValue<string>(ctx.flags, 'expected-workspace')
  const query = `path=${encodeURIComponent(filePath)}` + (binding === undefined ? '' : `&expectedWorkspace=${encodeURIComponent(binding)}`)
  return { id, filePath, query }
}

const CONVERSATIONS_FILE_WATCH_COMMAND: CommandSpec = {
  path: ['conversations', 'file-watch'],
  description: 'Watch a workspace file until interrupted (GET /api/conversations/:id/files/watch)',
  flags: [CURRENT_CONVERSATION_FLAG, WORKSPACE_GUARD],
  positional: '[id] <path>',
  async run(ctx: CommandContext) {
    const { id, query } = fileTarget(ctx)
    const hub = await ctx.hub()
    await runWithSignalAbort(async ({ signal }) => {
      await hub.streamNdjson('GET', `/api/conversations/${id}/files/watch?${query}`, {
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
  flags: [CURRENT_CONVERSATION_FLAG, WORKSPACE_GUARD,
    { name: 'output', type: 'string', help: 'output file path (resolved against CLI caller cwd)' },
    { name: 'expected-resolved-path', type: 'string', help: 'require this exact canonical path on the target node before opening' },
  ],
  positional: '[id] <path>',
  async run(ctx: CommandContext) {
    const { id, filePath, query } = fileTarget(ctx)
    const expected = flagValue<string>(ctx.flags, 'expected-resolved-path')
    const guard = expected === undefined ? '' : `&expectedResolvedPath=${encodeURIComponent(expected)}`
    await downloadOrReadText(ctx, `/api/conversations/${id}/files/content?${query}${guard}`, {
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

function bindModel(input: Record<string, unknown>, { flags }: CommandContext) {
  for (const [flag, field] of [['model', 'model'], ['thinking', 'thinkingLevel']] as const) {
    if (flags.has(flag)) input[field] = flags.get(flag) === 'null' ? null : flags.get(flag)
  }
  return input
}

function bindTags(input: Record<string, unknown>, { flags }: CommandContext) {
  if (flags.has('tags')) input.tags = coerceTags(flags.get('tags'))
  return input
}

const formatConversationList = formatTableHuman<ConversationSummary>(() => {
  const nowMs = Date.now()
  return [
    ['id', (c) => String(c.id)],
    ['status', c => c.status ?? ''],
    ['timing', (c) => formatConversationTiming(c, nowMs)],
    ['profile', (c) => c.profileId ?? ''],
    ['node', (c) => c.nodeId ?? 'local'],
    ['title', c => c.title ?? ''],
  ]
})

export const conversations = {
  'conversations.entry': {
    description: 'Get a single timeline entry (GET /api/conversations/:id/entries/:entryId; returns full untruncated entry)',
    extraFlags: [CURRENT_CONVERSATION_FLAG],
    parsePositionals: (input, ctx) => {
      const { conversationId, arg } = parseOptionalConvAndRequiredArg(ctx, 'entryId')
      input['conversationId'] = conversationId
      input['entryId'] = parsePositiveInt(arg, 'entryId')
    },
  },
  'conversations.queued_input': {
    description: 'Read one still-queued input with full untruncated text and metadata (GET /api/conversations/:id/queued-input/:submissionId; null once it left the queue)',
    validateInput: validateSubmissionId,
    formatHuman: (ctx, queued) => {
      if (queued === null) { ctx.io.out('(submission is no longer queued; read the placed entry by entryId)\n'); return }
      ctx.io.out(`#${queued.conversationId} submission:${queued.submissionId} mode:${queued.mode} origin:${queued.input.origin ?? 'human'}\n${queued.input.text}\n`)
    },
  },
  'conversations.get': {
    validateInput: (input) => ({ ...input, ...validateConversationPaginationInput(input, failCli) }),
    formatHuman: printConversationRecord,
  },
  'conversations.update': {
    extraFlags: [
      ...nullableModelFlags,
      { name: 'tags', type: 'string', help: 'replace conversation tags (JSON array or comma-separated; empty string or [] clears)' },
      { name: 'expected-scope', type: 'string', help: 'verify one scope or all scopes in a JSON array' },
    ],
    validateInput: (input, ctx) => {
      const next = bindTags(bindModel(input, ctx), ctx)
      const expectedScope = flagValue<string>(ctx.flags, 'expected-scope')?.trim()
      if (expectedScope !== undefined) next.expectedScope = expectedScope.startsWith('[') ? parseValue(expectedScope, 'json', '--expected-scope') : expectedScope
      if (!Object.keys(next).some(k => !['conversationId', 'expectedStateSeq', 'expectedScope'].includes(k))) {
        throw new CliError('no update fields provided (--title/--model/--thinking/--profile-id/--node/--cwd/--tags/--pinned/--unread/--clear-error)', 'missing_update_fields')
      }
      return next
    },
    formatHuman: printConversationRecord,
  },
  'conversations.runtime_model': {
    extraFlags: [nullableModelFlags[0]],
    validateInput: (input, ctx) => ({
      ...input,
      ...validateConversationRuntimeModelInput(bindModel(input, ctx), failCli),
    }),
    formatHuman: printConversationRecord,
  },
  'conversations.withdraw': { validateInput: validateSubmissionId },
  'conversations.promote': { validateInput: validateSubmissionId },
  'conversations.reset': { formatHuman: printConversationRecord },
  'conversations.fork': {
    flagHelp: {
      'entry-id': 'entry ID to fork from (defaults to latest clean anchor)',
      title: 'title for the new conversation (defaults to "<source title> (fork)")',
    },
    validateInput: (input) => {
      const entryId = input['entryId']
      if (entryId !== undefined && !isPositiveInt(entryId)) {
        throw new CliError('--entry-id must be a positive integer', 'invalid_flag_value')
      }
      return input
    },
    formatHuman: printConversationRecord,
  },
  'conversations.continue': {
    flagHelp: {
      wait: 'wait for the continued reply (?wait=1; returns ConversationInputResult on success)',
    },
    formatHuman: printTurnWaitOrSubmissionResult,
  },
  'conversations.rewrite': { formatHuman: printTurnWaitOrSubmissionResult },
  'conversations.grep': {
    extraFlags: [CURRENT_CONVERSATION_FLAG],
    flagOrder: GREP_FLAG_ORDER,
    parsePositionals: (input, ctx) => {
      input['conversationIds'] = resolveConversationTargets(ctx.flags, ctx.positionals, ctx.env)
      if (ctx.flags.get('current') === true) input['afterResetOnly'] ??= true
    },
    formatHuman: (ctx, res) => {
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
  'conversations.create': {
    extraFlags: [
      { name: 'tags', type: 'string', help: 'JSON array or comma-separated' },
      PROJECT_FLAG,
    ],
    validateInput: (input, ctx) => {
      const project = selectedProject(ctx.flags)
      if (project !== undefined) {
        if (input.scope !== undefined) throw new CliError('--project and --scope are mutually exclusive', 'conflicting_flags')
        input.scope = project
      }
      return bindTags(input, ctx)
    },
    formatHuman: printConversationRecord,
  },
  'conversations.send': {
    extraFlags: [CURRENT_CONVERSATION_FLAG, { name: 'attach', type: 'string', help: 'artifact ID(s) to attach (comma-separated)' }],
    parsePositionals: (input, ctx) => {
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
    skipSchemaValidation: true,
    validateInput: (input, ctx) => {
      const requestId = flagValue<string>(ctx.flags, 'request-id')
      if (input.verifyOnly && !requestId) throw new CliError('--verify-only requires --request-id', 'invalid_flag_value')
      if (requestId !== undefined && !REQUEST_SCHEMA_PATTERNS.id.test(requestId)) {
        throw new CliError('--request-id expects a client-generated identifier such as a UUID', 'invalid_flag_value')
      }
      const model = flagValue<string>(ctx.flags, 'model')
      if (model !== undefined) {
        const trimmed = model.trim()
        if (!REQUEST_SCHEMA_PATTERNS.modelRef.test(trimmed)) throw new CliError(`--model expects provider/model or tier/<id>, got "${model}"`, 'invalid_flag_value')
        input['model'] = trimmed
      }
      for (const [field, flag] of [
        ['thinkingLevel', 'thinking'], ['whenBusy', 'when-busy'], ['whenPendingAsk', 'when-pending-ask'],
      ] as const) {
        if (input[field] !== undefined) validateEnum(input[field], SEND_PROPERTIES[field].enum, flag)
      }
      if (input.modelScope !== undefined) {
        validateEnum(input.modelScope, SEND_PROPERTIES.modelScope.enum, 'model-scope')
        if (input['model'] === undefined && input['thinkingLevel'] === undefined) {
          throw new CliError('--model-scope requires --model or --thinking', 'invalid_flag_value')
        }
      }
      if (ctx.flags.has('meta')) input['meta'] = coerceMetaFlag(ctx.flags.get('meta'), 'meta')
      const attachRaw = flagValue<string>(ctx.flags, 'attach')
      if (attachRaw !== undefined) {
        const ids = parseStringListFlag(attachRaw, 'attach', { allowJson: false })
        if (ids.length > 0) input['attachments'] = ids
      }
      if (input.references !== undefined && !Array.isArray(input.references)) {
        throw new CliError(ctx.flags.has('references-file') ? '--references-file must contain a JSON array' : '--references must be a JSON array', 'invalid_flag_value')
      }
      const hasContext = (Array.isArray(input['references']) && input['references'].length > 0) || (Array.isArray(input['attachments']) && input['attachments'].length > 0)
      input['text'] = input['text'] ?? (hasContext ? '' : requirePositional(ctx.positionals, ctx.flags.get('current') === true ? 0 : 1, 'text', 'missing_text'))
    },
    formatHuman: printTurnWaitOrSubmissionResult,
  },
  'conversations.list': {
    flagHelp: {
      'owned-by': 'filter by ownership (human|helmx|all, default all)',
      level: 'filter by hierarchy (top|all, default all)',
    },
    formatHuman: (ctx, page) => {
      formatConversationList(ctx, page.conversations)
      if (page.nextCursor !== undefined) ctx.io.out(`more: --cursor ${page.nextCursor}\n`)
      if (page.watermark !== undefined) ctx.io.out(`watermark: ${page.watermark.bootId} ${page.watermark.seq}\n`)
    },
  },
  'conversations.query': {
    extraFlags: [CURRENT_CONVERSATION_FLAG],
    mutuallyExclusive: [['current', 'anchor-row-id']],
    validateInput: (input, ctx) => {
      if (ctx.flags.get('current') === true) input['anchorRowId'] = resolveConversationTarget(ctx.flags, undefined, ctx.env)
    },
    validateResponse: 'conversation tree query',
    formatHuman: (ctx, result) => {
      ctx.io.out('Activity reflects native conversation state.\n')
      for (const key of result.coverage.unavailableDirectories) ctx.io.out(`${key} unavailable\n`)
      for (const group of result.groups) ctx.io.out(`${group.key} (${group.count})\n`)
      if (result.nextMetadataOffset !== undefined) {
        ctx.io.out(`more groups and filters: --groups-only --metadata-offset ${result.nextMetadataOffset} --metadata-revision ${result.metadataRevision}\n`)
      }
      const page = result.page
      if (!page) return
      ctx.io.out(`\n${page.groupKey}\n`)
      for (const { rowId, bucket, root, descendantCount } of page.selection ?? []) {
        ctx.io.out(`#${rowId} [${bucket}] ${root ? `${root.ownedBy} ${root.status} (${descendantCount} descendants)` : 'no selectable root'}\n`)
      }
      for (const { root, childMatch, bucket } of page.rows) {
        const row = childMatch ?? root
        ctx.io.out(`#${row.id} [${bucket}] ${row.title}${childMatch ? ` (root #${root.id})` : ''}\n`)
      }
      if (page.previousCursor) ctx.io.out(`previous: --before ${page.previousCursor}\n`)
      if (page.nextCursor) ctx.io.out(`next: --after ${page.nextCursor}\n`)
    },
  },
  'conversations.bulk_delete': {
    description: 'Delete one or more conversations (POST /api/conversations/bulk-delete)',
    flags: [CURRENT_CONVERSATION_FLAG, ...schemaFlagsForOperation(operation('conversations.bulk_delete'))],
    positional: '[id...]',
    async run(ctx) {
      const ids = resolveConversationTargets(ctx.flags, ctx.positionals, ctx.env)
      assertNotSelfTarget(
        ctx.env,
        ids,
        'self_delete_forbidden',
        (selfId) =>
          `refusing to delete conversation #${selfId}: it is the conversation executing this command (the turn would be aborted mid-delete); delete it from the Web UI or a human terminal, or unset HELMX_ENV if this really is an interactive terminal`,
      )
      const expectedArchived = flagValue<boolean>(ctx.flags, 'expected-archived')
      const expectedScope = flagValue<string>(ctx.flags, 'expected-scope')
      const expectedSubtrees = flagValue<NonNullable<ConversationBulkDeleteRequest['expectedSubtrees']>>(ctx.flags, 'expected-subtrees')
      const revisions = expectedSubtrees && new Map(expectedSubtrees.map(({ id, revision }) => [id, revision]))
      if (revisions && (revisions.size !== expectedSubtrees!.length || revisions.size !== new Set(ids).size || ids.some(id => !revisions.has(id)))) {
        failCli('--expected-subtrees must include exactly one revision for each requested ID', 'validation_error')
      }
      const hub = await ctx.hub()
      const result = await runConversationBulkDelete(ids, batch => requestCoreRoute(hub, 'conversations.bulk_delete', {
        ids: batch, expectedArchived, expectedScope, expectedSubtrees: revisions && batch.map(id => ({ id, revision: revisions.get(id)! })),
      }))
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
} satisfies OperationCommands

export const conversationFiles = [CONVERSATIONS_FILE_COMMAND, CONVERSATIONS_FILE_WATCH_COMMAND]
