/**
 * Artifact commands: artifacts list / put / get.
 * `artifacts list` is driven by `CONVERSATION_CORE_OPERATIONS` (`conversations.artifacts_list`);
 * binary upload (`put`) and raw download (`get`) stay outside `CORE_OPERATIONS`.
 */
import { CONVERSATION_CORE_OPERATIONS } from '@helmx/protocol'
import path from 'node:path'
import { booleanPositionalHint, flagValue } from '../args.js'
import { CliError } from '../errors.js'
import { commandsFromOperations } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  CURRENT_CONVERSATION_FLAG,
  downloadOrReadText,
  pathDetails,
  pathDiagLines,
  printResult,
  requirePositional,
  resolveCallerPath,
  resolveConversationTarget,
} from './shared.js'

const ARTIFACTS_LIST_OPS = CONVERSATION_CORE_OPERATIONS.filter(
  (op) => op.key === 'conversations.artifacts_list',
) as ReadonlyArray<Extract<(typeof CONVERSATION_CORE_OPERATIONS)[number], { key: 'conversations.artifacts_list' }>>

const ARTIFACTS_PUT_COMMAND: CommandSpec = {
  path: ['artifacts', 'put'],
  description: 'Upload a local file as a conversation artifact (POST /api/conversations/:id/artifacts)',
  flags: [
    CURRENT_CONVERSATION_FLAG,
    { name: 'name', type: 'string', help: 'custom artifact name (defaults to local filename)' },
    { name: 'mime-type', type: 'string', help: 'explicit MIME type' },
  ],
  positional: '<filePath> [id]',
  async run(ctx: CommandContext) {
    const filePath = requirePositional(ctx.positionals, 0, 'filePath', 'missing_file_path')
    const id = resolveConversationTarget(ctx.flags, ctx.positionals[1], ctx.env)
    if (ctx.positionals.length > 2) {
      const extra = ctx.positionals.slice(2)
      throw new CliError(`unexpected positional argument: ${extra.join(' ')}${booleanPositionalHint(extra)}`, 'unexpected_positional')
    }
    const fsp = await import('node:fs/promises')
    const { resolvedPath, sessionCwd } = resolveCallerPath(ctx, filePath)
    let bytes: Uint8Array
    try {
      const st = await fsp.stat(resolvedPath)
      if (!st.isFile()) {
        throw new CliError(
          `upload source is not a regular file (directory/device)${pathDiagLines(filePath, resolvedPath, ctx, sessionCwd)}`,
          'read_failed',
          1,
          pathDetails(filePath, resolvedPath, ctx, sessionCwd),
        )
      }
      const buf = await fsp.readFile(resolvedPath)
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    } catch (err) {
      if (err instanceof CliError) throw err
      throw new CliError(
        `failed to read upload file (${err instanceof Error ? err.message : String(err)})${pathDiagLines(filePath, resolvedPath, ctx, sessionCwd)}`,
        'read_failed',
        1,
        pathDetails(filePath, resolvedPath, ctx, sessionCwd),
      )
    }
    const hub = await ctx.hub()
    const metadata = await hub.uploadArtifact(
      id,
      flagValue<string>(ctx.flags, 'name') ?? path.basename(resolvedPath),
      bytes,
      flagValue<string>(ctx.flags, 'mime-type'),
    )
    printResult(ctx, metadata)
    if (!ctx.json) ctx.io.out(`[Artifact] id=${metadata.id} name=${metadata.name}\n`)
  },
}

const ARTIFACTS_GET_COMMAND: CommandSpec = {
  path: ['artifacts', 'get'],
  description: 'Read artifact content (GET /api/artifacts/:id/content; prints text directly, requires --output for binary)',
  flags: [{ name: 'output', type: 'string', help: 'output file path for binary content (resolved relative to CLI cwd)' }],
  positional: '<id>',
  async run(ctx: CommandContext) {
    const id = requirePositional(ctx.positionals, 0, 'id')
    assertNoExtraPositionals(ctx.positionals, 1)
    await downloadOrReadText(ctx, `/api/artifacts/${encodeURIComponent(id)}/content`, {
      what: 'artifact',
      isText: (ct) => ct.startsWith('text/') || ct.includes('json') || ct.includes('yaml') || ct === '',
      formatJson: (text) => text,
    })
  },
}

export function artifactsCommands(): CommandSpec[] {
  return commandsFromOperations(ARTIFACTS_LIST_OPS, {
    currentTarget: new Set(['conversations.artifacts_list']),
    extraCommands: [ARTIFACTS_PUT_COMMAND, ARTIFACTS_GET_COMMAND],
  })
}
