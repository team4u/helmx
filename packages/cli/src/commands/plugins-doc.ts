/**
 * Plugin document subscription and compiled client bundle inspection commands (`plugins doc`, `plugins client`).
 */
import { atomicWriteFile } from '@helmx/env-io'
import { isPlainObject, PLUGIN_CORE_OPERATIONS } from '@helmx/protocol'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { CliError } from '../errors.js'
import type { HubClient } from '../hub-client.js'
import { printValue } from '../output.js'
import { watchJsonSse } from '../stream.js'
import { requestCoreRoute } from './from-operations.js'
import { schemaFlag } from './schema-flag-overrides.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  errMessage,
  printPlainText,
  printResult,
  requirePositional,
  resolveConversationFlag,
} from './shared.js'

async function watchSessionDoc(
  ctx: CommandContext,
  hub: HubClient,
  base: string,
  conversationId: number,
  pluginId: string,
  name: string,
): Promise<void> {
  const label = `${pluginId}/${name}#conversation-${conversationId}`
  await watchJsonSse(hub, ctx.io, `${base}/events?conversationId=${conversationId}`, (event, payload) => {
    if (ctx.json) {
      ctx.io.out(`${JSON.stringify(payload ?? null)}\n`)
      return
    }
    if (event === 'snapshot') {
      const doc = isPlainObject(payload) && isPlainObject(payload['doc']) ? payload['doc'] : undefined
      ctx.io.out(`[${label}] snapshot\n`)
      printValue(ctx.io, doc?.['value'] ?? null, false)
      return
    }
    const seq = isPlainObject(payload) && typeof payload['seq'] === 'number' ? payload['seq'] : '?'
    const innerEvent = isPlainObject(payload) && isPlainObject(payload['event']) ? payload['event'] : undefined
    const doc = innerEvent && isPlainObject(innerEvent['doc']) ? innerEvent['doc'] : undefined
    ctx.io.out(`[${label}] update seq=${seq}${doc?.['deleted'] === true ? ' (deleted)' : ''}\n`)
    printValue(ctx.io, doc?.['value'] ?? null, false)
  })
}

const PLUGIN_DOC_SPEC = PLUGIN_CORE_OPERATIONS.find((op) => op.key === 'plugins.doc')!

export const pluginsDocCommand: CommandSpec = {
  path: ['plugins', 'doc'],
  description:
    'Read a public plugin document (GET /api/plugins/:id/docs/:name; --conversation/--current reads a session doc; --watch subscribes to session doc SSE)',
  flags: [
    schemaFlag(PLUGIN_DOC_SPEC, 'conversation', {
      help: 'target conversation ID for session document (mutually exclusive with --current)',
    }),
    {
      name: 'current',
      type: 'boolean',
      help: 'use HELMX_CONVERSATION_ID from environment (mutually exclusive with --conversation)',
    },
    {
      name: 'watch',
      type: 'boolean',
      help: 'subscribe to dedicated SSE for a session document (requires --conversation/--current; Ctrl-C to exit)',
    },
  ],
  positional: '<pluginId> <name>',
  async run(ctx: CommandContext) {
    const [pluginId, name] = ctx.positionals
    if (pluginId === undefined || name === undefined) {
      throw new CliError('missing positional arguments: plugins doc <pluginId> <name>', 'missing_id')
    }
    assertNoExtraPositionals(ctx.positionals, 2)
    const conversationId = resolveConversationFlag(ctx.flags, ctx.env)
    const hub = await ctx.hub()
    if (ctx.flags.get('watch') === true) {
      if (conversationId === undefined) {
        throw new CliError(
          '--watch requires a target conversation (--conversation <id> or --current)',
          'missing_conversation_target',
        )
      }
      const base = `/api/plugins/${encodeURIComponent(pluginId)}/docs/${encodeURIComponent(name)}`
      await watchSessionDoc(ctx, hub, base, conversationId, pluginId, name)
      return
    }
    const doc = await requestCoreRoute<{ name: string; value: unknown }>(hub, 'plugins.doc', {
      pluginId,
      name,
      ...(conversationId !== undefined ? { conversationId } : {}),
    })
    if (ctx.json) {
      printResult(ctx, doc)
      return
    }
    if (typeof doc.value === 'string') {
      ctx.io.out(`${doc.name}\n`)
      printPlainText(ctx, doc.value)
      return
    }
    printValue(ctx.io, doc.value, false)
  },
}

export const pluginsClientCommand: CommandSpec = {
  path: ['plugins', 'client'],
  description:
    'Fetch compiled plugin client.tsx bundle (GET /api/plugins/:id/client.mjs?module=...; --module defaults to client.tsx)',
  flags: [
    { name: 'module', type: 'string', help: 'module path relative to plugin clientRoot (defaults to client.tsx)' },
    { name: 'chunk', type: 'string', help: 'optional chunk filename (e.g. vendor.js)' },
    {
      name: 'output',
      type: 'string',
      help: 'write output to file path (defaults to stdout; still writes file and prints metadata with --json)',
    },
  ],
  positional: '<id>',
  async run(ctx: CommandContext) {
    const id = requirePositional(ctx.positionals, 0, 'id')
    assertNoExtraPositionals(ctx.positionals, 1)
    const moduleRef = (ctx.flags.get('module') as string | undefined) ?? 'client.tsx'
    const chunk = ctx.flags.get('chunk') as string | undefined
    if (ctx.flags.has('output') && typeof ctx.flags.get('output') !== 'string') {
      throw new CliError('--output requires a file path', 'invalid_flag_value')
    }
    const outPathRaw = ctx.flags.get('output') as string | undefined
    const resolvedOutPath = outPathRaw !== undefined ? path.resolve(ctx.cwd, outPathRaw) : undefined
    const hub = await ctx.hub()
    const query = `module=${encodeURIComponent(moduleRef)}${chunk !== undefined ? `&chunk=${encodeURIComponent(chunk)}` : ''}`
    const response = await hub.raw(`/api/plugins/${encodeURIComponent(id)}/client.mjs?${query}`)
    const code = await response.text()
    const bytes = Buffer.byteLength(code, 'utf8')
    const contentHash = response.headers.get('x-helmx-client-hash') ?? ''
    if (resolvedOutPath !== undefined) {
      try {
        await fsp.stat(path.dirname(resolvedOutPath))
        await atomicWriteFile(resolvedOutPath, code)
      } catch (err) {
        throw new CliError(`failed to write ${resolvedOutPath}: ${errMessage(err)}`, 'write_failed')
      }
    }
    if (ctx.json) {
      printResult(ctx, {
        pluginId: id,
        module: moduleRef,
        ...(chunk !== undefined ? { chunk } : {}),
        contentHash,
        bytes,
        ...(resolvedOutPath !== undefined ? { outputPath: resolvedOutPath } : {}),
      })
      return
    }
    ctx.io.out(resolvedOutPath !== undefined ? `wrote ${resolvedOutPath} (${bytes} bytes, hash ${contentHash})\n` : code)
  },
}
