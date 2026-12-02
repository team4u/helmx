/** Cross-node command execution; JSON and human output share the same success and exit semantics. */
import {
  ENV_EXEC_MAX_TIMEOUT_MS,
  isPlainObject,
  type EnvExecRequest,
  type EnvExecResponse,
  type EnvExecStreamFrame,
} from '@helmx/protocol'
import { CliError } from '../errors.js'
import { booleanPositionalHint, flagValue } from '../args.js'
import { runWithSignalAbort } from '../stream.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { printResult, resolveConversationTarget } from './shared.js'

const ENV_EXEC_FLAGS = [
  { name: 'node', type: 'string', help: 'target node ID (defaults to current conversation node, or local)' },
  { name: 'cwd', type: 'string', help: 'working directory on the target node (absolute path)' },
  { name: 'timeout', type: 'number', help: `command timeout in milliseconds (positive integer, max ${ENV_EXEC_MAX_TIMEOUT_MS})` },
  { name: 'stream', type: 'boolean', help: 'stream stdout/stderr and terminal exit frames incrementally' },
  { name: 'current', type: 'boolean', help: 'use HELMX_CONVERSATION_ID as the conversation context' },
] as const

function commandFromEnvExecContext(ctx: CommandContext): string | string[] {
  const { positionals, doubleDashIndex } = ctx
  const before = doubleDashIndex === undefined ? positionals : positionals.slice(0, doubleDashIndex)
  const after = doubleDashIndex === undefined ? undefined : positionals.slice(doubleDashIndex)
  if (before.length > 0) {
    const hint = booleanPositionalHint(before)
    if (doubleDashIndex !== undefined) {
      throw new CliError(
        `unexpected argument(s) before "--": ${before.join(' ')}${hint || '; pass options before "--" and the remote command after "--"'}`,
        'unexpected_positional',
      )
    }
    throw new CliError(
      `missing "--" separator before command (got: ${before.join(' ')})${hint}; usage: env exec [--node <id>] -- <command...>`,
      'unexpected_positional',
    )
  }
  if (after === undefined || after.length === 0) {
    throw new CliError('missing command to execute: env exec [--node <id>] -- <command...>', 'missing_command_target')
  }
  if (after.length === 1 && /\s/.test(after[0]!)) return after[0]!
  return [...after]
}

function isValidExitCode(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}

function parseEnvExecResponse(value: unknown): EnvExecResponse | undefined {
  if (!isPlainObject(value)) return undefined
  if (
    typeof value['ok'] !== 'boolean' ||
    typeof value['timedOut'] !== 'boolean' ||
    typeof value['output'] !== 'string' ||
    !isValidExitCode(value['exitCode'])
  ) {
    return undefined
  }
  return {
    ok: value['ok'],
    exitCode: value['exitCode'],
    timedOut: value['timedOut'],
    output: value['output'],
  }
}

function parseExitStreamFrame(value: Record<string, unknown>): Extract<EnvExecStreamFrame, { type: 'exit' }> | undefined {
  if (
    value['type'] !== 'exit' ||
    typeof value['ok'] !== 'boolean' ||
    typeof value['timedOut'] !== 'boolean' ||
    !isValidExitCode(value['exitCode'])
  ) {
    return undefined
  }
  return {
    type: 'exit',
    ok: value['ok'],
    exitCode: value['exitCode'],
    timedOut: value['timedOut'],
  }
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

export function envCommands(): CommandSpec[] {
  return [{
    path: ['env', 'exec'],
    description: 'Execute a command directly across nodes (POST /api/env/exec)',
    flags: [...ENV_EXEC_FLAGS],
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
      if (ctx.flags.get('current') === true) {
        body.conversationId = resolveConversationTarget(ctx.flags, undefined, ctx.env)
      }
      if (ctx.flags.get('stream') === true) {
        body.stream = true
        await runStreamed(ctx, body)
        return
      }
      const hub = await ctx.hub()
      // Shell execution handles command timeouts itself; HTTP must not cut off long commands with the client 30s default.
      const rawResult = await hub.request<unknown>('POST', '/api/env/exec', { body, timeoutMs: 0 })
      const typedResult = parseEnvExecResponse(rawResult)
      if (typedResult === undefined) {
        throw new CliError('Hub returned an invalid EnvExecResponse shape', 'invalid_response')
      }
      if (ctx.json) printResult(ctx, typedResult)
      else if (typedResult.output !== '') ctx.io.out(typedResult.output.endsWith('\n') ? typedResult.output : `${typedResult.output}\n`)
      const failure = executionFailure(typedResult)
      if (failure) throw failure
    },
  }]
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
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new CliError('Hub NDJSON frame must be an object', 'invalid_response')
        }
        if (terminal) throw new CliError('Hub sent more data after terminal frame', 'invalid_response')
        const raw = value as Record<string, unknown>
        if (raw.type === 'output') {
          if (typeof raw.text !== 'string' || (raw.stream !== 'stdout' && raw.stream !== 'stderr')) {
            throw new CliError('Hub output frame has invalid fields', 'invalid_response')
          }
          const frame = raw as Extract<EnvExecStreamFrame, { type: 'output' }>
          if (ctx.json) ctx.io.out(`${JSON.stringify(frame)}\n`)
          else if (frame.stream === 'stderr') ctx.io.err(frame.text)
          else ctx.io.out(frame.text)
          return
        }
        if (raw.type === 'exit') {
          const frame = parseExitStreamFrame(raw)
          if (frame === undefined) throw new CliError('Hub exit frame has invalid fields', 'invalid_response')
          terminal = true
          if (ctx.json) ctx.io.out(`${JSON.stringify(frame)}\n`)
          failure = executionFailure(frame)
          return
        }
        if (raw.type === 'error') {
          const error = raw.error as Record<string, unknown> | null | undefined
          if (!error || typeof error.code !== 'string' || typeof error.message !== 'string') {
            throw new CliError('Hub error frame has invalid fields', 'invalid_response')
          }
          terminal = true
          throw new CliError(error.message, error.code, 1, error.details)
        }
        throw new CliError(`Unknown Hub NDJSON frame type: ${String(raw.type)}`, 'invalid_response')
      },
    })
  })
  if (outcome.aborted) {
    throw new CliError('cancelled (env exec)', 'aborted', 130)
  }
  if (!terminal) throw new CliError('node output stream ended before receiving an exit frame; command result is unknown', 'stream_incomplete')
  if (failure) throw failure
}
