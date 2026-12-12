/** Cross-node command execution; JSON and human output share the same success and exit semantics. */
import {
  checkSchema,
  ENV_EXEC_MAX_TIMEOUT_MS,
  isPlainObject,
  s,
  type EnvExecRequest,
  type EnvExecResponse,
  type EnvExecStreamFrame,
} from '@helmx/protocol'
import { booleanPositionalHint, flagValue } from '../args.js'
import { CliError } from '../errors.js'
import { runWithSignalAbort } from '../stream.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { assertResponseSchema, printResult, resolveConversationTarget } from './shared.js'

const EXIT_CODE_SCHEMA = s.nullable(s.integer({ minimum: 0 }))
const ENV_EXEC_RESPONSE_SCHEMA = s.object(
  { ok: s.boolean(), exitCode: EXIT_CODE_SCHEMA, timedOut: s.boolean(), output: s.string() },
  { additionalProperties: true },
)
const EXIT_FRAME_SCHEMA = s.object(
  { type: s.literal('exit'), ok: s.boolean(), exitCode: EXIT_CODE_SCHEMA, timedOut: s.boolean() },
  { additionalProperties: true },
)

function commandFromEnvExecContext(ctx: CommandContext): string | string[] {
  const { positionals, doubleDashIndex } = ctx
  const before = doubleDashIndex === undefined ? positionals : positionals.slice(0, doubleDashIndex)
  const after = doubleDashIndex === undefined ? undefined : positionals.slice(doubleDashIndex)
  if (before.length > 0) {
    const hint = booleanPositionalHint(before)
    throw new CliError(
      doubleDashIndex !== undefined
        ? `unexpected argument(s) before "--": ${before.join(' ')}${hint || '; pass options before "--" and the remote command after "--"'}`
        : `missing "--" separator before command (got: ${before.join(' ')})${hint}; usage: env exec [--node <id>] -- <command...>`,
      'unexpected_positional',
    )
  }
  if (!after || after.length === 0) {
    throw new CliError('missing command to execute: env exec [--node <id>] -- <command...>', 'missing_command_target')
  }
  return after.length === 1 && /\s/.test(after[0]!) ? after[0]! : [...after]
}

function executionFailure(result: Pick<EnvExecResponse, 'ok' | 'exitCode' | 'timedOut'>): CliError | undefined {
  if (result.ok && result.exitCode === 0 && !result.timedOut) return undefined
  return new CliError(
    `command failed${result.timedOut ? '(timeout)' : ''}:exitCode=${String(result.exitCode)}`,
    'env_exec_failed',
    result.exitCode !== null && result.exitCode > 0 ? Math.min(result.exitCode, 255) : 1,
    result,
  )
}

async function runStreamed(ctx: CommandContext, body: EnvExecRequest): Promise<void> {
  let terminal = false
  let failure: CliError | undefined
  const outcome = await runWithSignalAbort(async (stream) => {
    const hub = await ctx.hub()
    await hub.streamNdjson('POST', '/api/env/exec', {
      body,
      signal: stream.signal,
      onLine(value) {
        if (!isPlainObject(value)) throw new CliError('Hub NDJSON frame must be an object', 'invalid_response')
        if (terminal) throw new CliError('Hub sent more data after terminal frame', 'invalid_response')
        if (value['type'] === 'output') {
          if (typeof value['text'] !== 'string' || (value['stream'] !== 'stdout' && value['stream'] !== 'stderr')) {
            throw new CliError('Hub output frame has invalid fields', 'invalid_response')
          }
          if (ctx.json) ctx.io.out(`${JSON.stringify(value)}\n`)
          else if (value['stream'] === 'stderr') ctx.io.err(value['text'])
          else ctx.io.out(value['text'])
          return
        }
        if (value['type'] === 'exit') {
          if (!checkSchema<Extract<EnvExecStreamFrame, { type: 'exit' }>>(EXIT_FRAME_SCHEMA, value)) {
            throw new CliError('Hub exit frame has invalid fields', 'invalid_response')
          }
          terminal = true
          if (ctx.json) ctx.io.out(`${JSON.stringify(value)}\n`)
          failure = executionFailure(value)
          return
        }
        if (value['type'] === 'error') {
          const error = isPlainObject(value['error']) ? value['error'] : undefined
          if (!error || typeof error['code'] !== 'string' || typeof error['message'] !== 'string') {
            throw new CliError('Hub error frame has invalid fields', 'invalid_response')
          }
          terminal = true
          throw new CliError(error['message'], error['code'], 1, error['details'])
        }
        throw new CliError(`Unknown Hub NDJSON frame type: ${String(value['type'])}`, 'invalid_response')
      },
    })
  })
  if (outcome.aborted) throw new CliError('cancelled (env exec)', 'aborted', 130)
  if (!terminal) {
    throw new CliError(
      'node output stream ended before receiving an exit frame; command result is unknown',
      'stream_incomplete',
    )
  }
  if (failure) throw failure
}

export function envCommands(): CommandSpec[] {
  return [
    {
      path: ['env', 'exec'],
      description: 'Execute a command directly across nodes (POST /api/env/exec)',
      flags: [
        { name: 'node', type: 'string', help: 'target node ID (defaults to current conversation node, or local)' },
        { name: 'cwd', type: 'string', help: 'working directory on the target node (absolute path)' },
        {
          name: 'timeout',
          type: 'number',
          help: `command timeout in milliseconds (positive integer, max ${ENV_EXEC_MAX_TIMEOUT_MS})`,
        },
        { name: 'stream', type: 'boolean', help: 'stream stdout/stderr and terminal exit frames incrementally' },
        { name: 'current', type: 'boolean', help: 'use HELMX_CONVERSATION_ID as the conversation context' },
      ],
      positional: '-- <command...>',
      async run(ctx: CommandContext) {
        const body: EnvExecRequest = { command: commandFromEnvExecContext(ctx) }
        const nodeId = flagValue<string>(ctx.flags, 'node')
        const cwd = flagValue<string>(ctx.flags, 'cwd')
        const timeout = flagValue<number>(ctx.flags, 'timeout')
        if (nodeId !== undefined) {
          if (nodeId.trim() === '') throw new CliError('--node must be a non-empty node ID', 'invalid_flag_value')
          body.nodeId = nodeId
        }
        if (cwd !== undefined) body.cwd = cwd
        if (timeout !== undefined) {
          if (!Number.isSafeInteger(timeout) || timeout <= 0) {
            throw new CliError(`--timeout must be a positive integer, got "${String(timeout)}"`, 'invalid_flag_value')
          }
          if (timeout > ENV_EXEC_MAX_TIMEOUT_MS) {
            throw new CliError(`--timeout cannot exceed ${ENV_EXEC_MAX_TIMEOUT_MS}ms`, 'validation_error', 2)
          }
          body.timeoutMs = timeout
        }
        if (ctx.flags.get('current') === true) body.conversationId = resolveConversationTarget(ctx.flags, undefined, ctx.env)
        if (ctx.flags.get('stream') === true) {
          body.stream = true
          await runStreamed(ctx, body)
          return
        }
        // Shell execution handles command timeouts itself; HTTP must not cut off long commands with the client 30s default.
        const typed = assertResponseSchema<EnvExecResponse>(
          ENV_EXEC_RESPONSE_SCHEMA,
          await (await ctx.hub()).request<unknown>('POST', '/api/env/exec', { body, timeoutMs: 0 }),
          'Hub returned an invalid EnvExecResponse shape',
        )
        if (ctx.json) printResult(ctx, typed)
        else if (typed.output !== '') {
          ctx.io.out(typed.output.endsWith('\n') ? typed.output : `${typed.output}\n`)
        }
        const failure = executionFailure(typed)
        if (failure) throw failure
      },
    },
  ]
}
