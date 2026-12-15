/** One-shot Q&A command: `helmx ask` = create conversation + submit input + wait for answer. */
import { isPlainObject, type ConversationInputResult, type ConversationSummary } from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { requestCoreRoute } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { assertNoExtraPositionals, coerceTags, errMessage, printPlainText, printResult } from './shared.js'

const askFlags: FlagSpec[] = [
  { name: 'profile', type: 'string', help: 'Profile ID to use' },
  { name: 'node', type: 'string', help: 'compute node ID to bind (inherits from Profile or local)' },
  { name: 'title', type: 'string', help: 'conversation title' },
  { name: 'cwd', type: 'string', help: 'conversation working directory (absolute path)' },
  { name: 'model', type: 'string', help: 'explicit model override (provider/model)' },
  { name: 'tags', type: 'string', help: 'conversation tags (JSON array or comma-separated)' },
  { name: 'timeout', type: 'number', help: 'timeout in milliseconds while waiting for an answer' },
  { name: 'delete-on-success', type: 'boolean', help: 'delete conversation after answer; keep on failure' },
]

function rethrowWithConversation(err: unknown, conversationId: number, lead: string): never {
  const hint = `${lead} (conversation #${conversationId} kept: run helmx conversations get ${conversationId} to inspect / helmx conversations delete ${conversationId} to clean up)`
  if (err instanceof CliError) {
    const base = isPlainObject(err.details) ? { ...err.details } : {}
    throw new CliError(`${err.message}${hint}`, err.code, err.exitCode, { ...base, conversationId })
  }
  throw new CliError(`${errMessage(err)}${hint}`, 'internal_error', 1, { conversationId })
}

export function askCommands(): CommandSpec[] {
  return [
    {
      path: ['ask'],
      description: 'One-shot Q&A: create a conversation, submit input, and wait for an answer (combines stdin with prompt)',
      flags: askFlags,
      positional: '[text]',
      async run(ctx: CommandContext) {
        assertNoExtraPositionals(ctx.positionals, 1)
        const timeoutMs = flagValue<number>(ctx.flags, 'timeout')
        if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
          throw new CliError(`--timeout must be a positive integer in milliseconds, got "${timeoutMs}"`, 'invalid_flag_value')
        }
        const stdinText = ctx.io.stdin.isTTY ? undefined : await ctx.io.stdin.readAll()
        const prompt = [ctx.positionals[0], stdinText].filter((p): p is string => p !== undefined && p.trim() !== '').join('\n\n')
        if (!prompt) throw new CliError('missing prompt: provide <text> positional argument or pipe input via stdin', 'empty_input')

        const createBody: Record<string, unknown> = {}
        for (const [flag, key] of [['title', 'title'], ['profile', 'profileId'], ['node', 'nodeId'], ['cwd', 'cwd'], ['model', 'model']] as const) {
          const v = flagValue<string>(ctx.flags, flag)
          if (v !== undefined) createBody[key] = v
        }
        const tags = flagValue<string>(ctx.flags, 'tags')
        if (tags !== undefined) createBody['tags'] = coerceTags(tags)

        const hub = await ctx.hub()
        const created = await requestCoreRoute<ConversationSummary>(hub, 'conversations.create', createBody)
        if (!created || typeof created !== 'object' || typeof created.id !== 'number' || !Number.isSafeInteger(created.id) || created.id <= 0) {
          throw new CliError('Hub create conversation response is missing a valid positive integer id', 'invalid_response')
        }
        const conversationId = created.id

        let result: ConversationInputResult
        try {
          const raw = await hub.request<unknown>('POST', `/api/conversations/${conversationId}/input?wait=1`, {
            body: { text: prompt, whenBusy: 'reject' },
            timeoutMs: timeoutMs ?? 0,
          })
          const entry = isPlainObject(raw) && isPlainObject(raw['entry']) ? raw['entry'] : undefined
          if (
            !isPlainObject(raw) || raw['conversationId'] !== conversationId ||
            typeof raw['submissionId'] !== 'string' || !raw['submissionId'] ||
            typeof raw['text'] !== 'string' || !entry || typeof entry['id'] !== 'string' || !entry['id'] || typeof entry['kind'] !== 'string' || !entry['kind']
          ) {
            throw new CliError('Hub wait response is invalid', 'invalid_response', 1, { conversationId })
          }
          result = raw as unknown as ConversationInputResult
        } catch (err) {
          rethrowWithConversation(err, conversationId, '')
        }

        let deleted = false
        if (ctx.flags.get('delete-on-success') === true) {
          try { await requestCoreRoute(hub, 'conversations.delete', { conversationId }); deleted = true } catch (err) {
            rethrowWithConversation(err, conversationId, 'answer received, but failed to delete conversation')
          }
        }
        if (ctx.json) printResult(ctx, { conversationId, submissionId: result.submissionId, entryId: result.entry.id, answer: result.text, deleted })
        else if (result.text !== '') printPlainText(ctx, result.text)
      },
    },
  ]
}
