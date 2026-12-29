/** Artifact commands: list / put / get. */
import path from 'node:path'
import { flagValue } from '../args.js'
import { CliError } from '../errors.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals, CURRENT_CONVERSATION_FLAG, downloadOrReadText, errMessage,
  printResult, requirePositional, resolveCallerPath, resolveConversationTarget,
} from './shared.js'

const ARTIFACTS_PUT_COMMAND: CommandSpec = {
  path: ['artifacts', 'put'],
  description: 'Upload a local file as a conversation artifact (POST /api/conversations/:id/artifacts)',
  flags: [
    CURRENT_CONVERSATION_FLAG,
    { name: 'name', type: 'string', help: 'custom artifact name (defaults to local filename)' },
    { name: 'mime-type', type: 'string', help: 'explicit MIME type' },
    { name: 'expected-scope', type: 'string', help: 'require the root conversation to match independent or groups:<plugin>/<doc>/<group>' },
  ],
  positional: '<filePath> [id]',
  async run(ctx: CommandContext) {
    const filePath = requirePositional(ctx.positionals, 0, 'filePath', 'missing_file_path')
    const id = resolveConversationTarget(ctx.flags, ctx.positionals[1], ctx.env)
    assertNoExtraPositionals(ctx.positionals, 2, 'positional argument')
    const fsp = await import('node:fs/promises')
    const { resolvedPath, diag, details } = resolveCallerPath(ctx, filePath)
    let bytes: Uint8Array
    try {
      if (!(await fsp.stat(resolvedPath)).isFile()) {
        throw new CliError(`upload source is not a regular file (directory/device)${diag}`, 'read_failed', 1, details)
      }
      const buf = await fsp.readFile(resolvedPath)
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    } catch (err) {
      if (err instanceof CliError) throw err
      throw new CliError(`failed to read upload file (${errMessage(err)})${diag}`, 'read_failed', 1, details)
    }
    const metadata = await (await ctx.hub()).uploadArtifact(
      id, flagValue<string>(ctx.flags, 'name') ?? path.basename(resolvedPath), bytes,
      flagValue<string>(ctx.flags, 'mime-type'), flagValue<string>(ctx.flags, 'expected-scope'),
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

export const artifactTransfers = [ARTIFACTS_PUT_COMMAND, ARTIFACTS_GET_COMMAND]
