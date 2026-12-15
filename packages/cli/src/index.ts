#!/usr/bin/env node
/** helmx CLI main entry point: static core commands first, dynamic /api/actions fallback. */
import { realpathSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseFlags, type FlagSpec } from './args.js'
import type { CommandContext, CommandSpec } from './commands/index.js'
import { coreCommands } from './commands/index.js'
import { describeSkippedAction, findSkippedInvocation, loadDynamicCommands, warnSkippedActions, type DynamicRegistry } from './actions.js'
import { HubClient, resolveEndpoint } from './hub-client.js'
import { buildIo, type Io, type RunCliOptions } from './options.js'
import { CliError, describeError, errorEnvelope, formatHumanError } from './errors.js'
import { dataDirFor, loadCliCredential } from './credentials.js'

function isDirectRun(): boolean {
  if (process.argv[1] === undefined) return false
  try {
    const self = realpathSync.native(fileURLToPath(import.meta.url))
    const entry = realpathSync.native(path.resolve(process.argv[1]!))
    return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry
  } catch {
    return false
  }
}

const HELP_GROUPS: ReadonlyArray<[string, ReadonlySet<string>]> = [
  ['Auth & Diagnostics', new Set(['setup', 'login', 'status', 'doctor'])],
  ['Local Hub Lifecycle', new Set(['start', 'stop', 'restart', 'service', 'update'])],
  ['Conversations & Messaging', new Set(['conversations', 'ask', 'send', 'abort', 'events', 'search', 'omnibox'])],
  ['Approvals & Artifacts', new Set(['asks', 'artifacts'])],
  ['Profiles & Skills', new Set(['profiles', 'skills'])],
  ['Models, Providers & Credentials', new Set(['models', 'providers', 'credentials'])],
  ['Nodes & Execution', new Set(['nodes', 'env'])],
  ['Plugins & Actions', new Set(['plugins', 'actions'])],
  ['Raw HTTP Escape Hatch', new Set(['api'])],
]

function shortSummary(description: string): string {
  const trimmed = description.trim()
  const idx = trimmed.indexOf(' (')
  if (idx > 0 && idx <= 72) return trimmed.slice(0, idx)
  return trimmed.length > 88 ? `${trimmed.slice(0, 85)}...` : trimmed
}

function formatCompactCommandList(io: Io, commands: readonly CommandSpec[]): void {
  const labels = commands.map((cmd) => `${cmd.path.join(' ')}${cmd.positional ? ` ${cmd.positional}` : ''}`)
  const width = Math.min(44, Math.max(20, ...labels.map((l) => l.length)))
  for (let i = 0; i < commands.length; i++) {
    const label = labels[i]!
    io.out(`  ${label}${label.length < width ? ' '.repeat(width - label.length) : ' '}  ${shortSummary(commands[i]!.description)}\n`)
  }
}

function printHelp(io: Io, core: readonly CommandSpec[], dynamic: readonly CommandSpec[], diagnostics: readonly string[]): void {
  io.out(
    'helmx — minimalist durable microkernel personal assistant CLI (parity with the Web API)\n\n' +
      'Usage: helmx <command> [subcommand] [--flags] [--json]\n' +
      'Run "helmx <group> --help" or "helmx <command> --help" for subcommands and flag details.\n\n' +
      'Global options:\n' +
      '  --json            machine-readable JSON output (stdout; errors on stderr + non-zero exit code)\n' +
      '  --help, -h        show help\n\n' +
      'Core commands (including cross-node execution and raw HTTP escape hatch):\n',
  )
  const placed = new Set<CommandSpec>()
  for (const [title, prefixes] of HELP_GROUPS) {
    const members = core.filter((cmd) => prefixes.has(cmd.path[0] ?? ''))
    if (members.length === 0) continue
    for (const m of members) placed.add(m)
    io.out(`\n  ${title}:\n`)
    formatCompactCommandList(io, members)
  }
  const restCore = core.filter((cmd) => !placed.has(cmd))
  if (restCore.length > 0) {
    io.out('\n  Other:\n')
    formatCompactCommandList(io, restCore)
  }
  if (dynamic.length > 0) {
    io.out('\nPlugin commands (dynamically generated from GET /api/actions):\n')
    formatCompactCommandList(io, dynamic)
  } else {
    io.out('\n(No plugin action commands fetched; expected when the Hub is stopped, not logged in, or no actions are available)\n')
  }
  io.out('\nEnvironment variables: HELMX_HUB_URL (default http://127.0.0.1:3202) · HELMX_TOKEN · HELMX_DATA_DIR (default ~/.helmx) · HELMX_CONVERSATION_ID (--current) · HELMX_NODE_ID\n')
  for (const d of diagnostics) io.err(`helmx: ${d}\n`)
}

const commandsUnderPrefix = (commands: readonly CommandSpec[], prefix: readonly string[]): CommandSpec[] =>
  prefix.length === 0 ? [] : commands.filter((c) => c.path.length > prefix.length && prefix.every((seg, i) => c.path[i] === seg))

function printGroupHelp(io: Io, prefix: readonly string[], members: readonly CommandSpec[]): void {
  io.out(`helmx ${prefix.join(' ')} — subcommands:\n\n`)
  formatCompactCommandList(io, members)
  io.out(`\nRun "helmx ${prefix.join(' ')} <subcommand> --help" for full flag details.\n`)
}

function extractLeadingGlobals(argv: readonly string[]): { rest: string[]; json: boolean; help: boolean } {
  let json = false
  let help = false
  let i = 0
  while (i < argv.length) {
    if (argv[i] === '--json') json = true
    else if (argv[i] === '--help' || argv[i] === '-h') help = true
    else break
    i += 1
  }
  return { rest: argv.slice(i), json, help }
}

function extractCommandGlobals(args: readonly string[], specs: readonly FlagSpec[]): { rest: string[]; json: boolean; help: boolean } {
  const valueByName = new Set(specs.filter((s) => s.type !== 'boolean').map((s) => s.name))
  const valueByShort = new Set(specs.filter((s) => s.type !== 'boolean' && s.short).map((s) => s.short!))
  const rest: string[] = []
  let json = false
  let help = false
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!
    if (token === '--') { rest.push(...args.slice(i)); break }
    if (token === '--json') { json = true; continue }
    if (token === '--help' || token === '-h') { help = true; continue }
    rest.push(token)
    const takesNext =
      (token.startsWith('--') && !token.includes('=') && valueByName.has(token.slice(2))) ||
      (token.startsWith('-') && !token.startsWith('--') && token.length === 2 && valueByShort.has(token.slice(1)))
    if (takesNext && i + 1 < args.length && args[i + 1] !== '--') {
      rest.push(args[i + 1]!)
      i += 1
    }
  }
  return { rest, json, help }
}

const isOptionLike = (token: string): boolean => token.startsWith('-') && token !== '-' && token !== '--'

function matchCommand(commands: readonly CommandSpec[], tokens: readonly string[]): { command: CommandSpec; consumed: number } | undefined {
  const maxDepth = Math.min(tokens.length, Math.max(...commands.map((c) => c.path.length)))
  for (let depth = maxDepth; depth >= 1; depth--) {
    const exact = commands.find((c) => c.path.length === depth && c.path.every((seg, i) => seg === tokens[i]))
    if (exact) return { command: exact, consumed: depth }
  }
  for (let depth = maxDepth; depth >= 1; depth--) {
    const partial = commands.find((c) => c.path.length > depth && c.path.slice(0, depth).every((seg, i) => seg === tokens[i]))
    if (partial) return { command: partial, consumed: -1 }
  }
  return undefined
}

function printCommandDetail(io: Io, cmd: CommandSpec): void {
  io.out(`${cmd.path.join(' ')}${cmd.positional ? ` ${cmd.positional}` : ''}\n  ${cmd.description}\n`)
  for (const flag of cmd.flags ?? []) {
    const req = flag.required ? ' (required)' : ''
    const shortPrefix = flag.short ? `-${flag.short}, ` : ''
    const valueHint = flag.type === 'boolean' ? '[=true|false]' : ` <${flag.type}>`
    io.out(`  ${shortPrefix}--${flag.name}${valueHint}${req}${flag.help ? `  ${flag.help}` : ''}\n`)
  }
}

async function hubFromEnv(env: NodeJS.ProcessEnv, dataDir: string, io: Io): Promise<HubClient> {
  if (env['HELMX_TOKEN']) {
    if ((env['HELMX_HUB_URL'] ?? '').trim() !== '') return new HubClient(resolveEndpoint(env, {}), io)
    if (env['HELMX_ENV'] === '1') {
      throw new CliError('HELMX_TOKEN is set inside a managed process (HELMX_ENV=1) without HELMX_HUB_URL', 'missing_hub_url')
    }
  }
  return new HubClient(resolveEndpoint(env, await loadCliCredential(dataDir)), io)
}

export async function runCli(argv: readonly string[] = [], options: RunCliOptions = {}): Promise<number> {
  const io = buildIo(options)
  const leading = extractLeadingGlobals(argv)
  const emitError = (err: unknown, useJson: boolean): number => {
    const described = describeError(err)
    io.err(useJson ? `${JSON.stringify(errorEnvelope(described))}\n` : formatHumanError(described))
    return described.exitCode
  }
  const core = coreCommands()
  const corePaths = core.map((c) => c.path)
  const env = options.env ?? process.env
  const dataDir = dataDirFor(env)

  const makeContext = (json: boolean): CommandContext => {
    let client: HubClient | undefined
    return {
      io,
      env,
      json,
      args: [],
      flags: new Map(),
      positionals: [],
      dataDir,
      cwd: options.cwd ?? process.cwd(),
      async hub() {
        return (client ??= await hubFromEnv(env, dataDir, io))
      },
    }
  }

  const fetchDynamicHelp = async (): Promise<{ dynamic: CommandSpec[]; diagnostics: string[] }> => {
    try {
      const registry = await loadDynamicCommands(await hubFromEnv(env, dataDir, io), corePaths)
      return { dynamic: registry.commands.map((d) => d.spec), diagnostics: registry.skipped.map(describeSkippedAction) }
    } catch (err) {
      return { dynamic: [], diagnostics: [`dynamic plugin commands unavailable: ${describeError(err).message}`] }
    }
  }

  if (leading.rest.length === 0) {
    if (!leading.help && leading.json) {
      return emitError(new CliError('missing command (run helmx --help for usage)', 'missing_command'), true)
    }
    const { dynamic, diagnostics } = await fetchDynamicHelp()
    printHelp(io, core, dynamic, diagnostics)
    return 0
  }

  const coreMatched = matchCommand(core, leading.rest)
  if (coreMatched && coreMatched.consumed > 0) {
    const cmdGlobals = extractCommandGlobals(leading.rest.slice(coreMatched.consumed), coreMatched.command.flags ?? [])
    const effectiveJson = leading.json || cmdGlobals.json
    if (leading.help || cmdGlobals.help) { printCommandDetail(io, coreMatched.command); return 0 }
    const ctx = makeContext(effectiveJson)
    ctx.args = cmdGlobals.rest
    try {
      const parsed = parseFlags(coreMatched.command.flags ?? [], ctx.args)
      ctx.flags = parsed.flags
      ctx.positionals = parsed.positionals
      ctx.doubleDashIndex = parsed.doubleDashIndex
      return (await coreMatched.command.run(ctx)) ?? 0
    } catch (err) {
      return emitError(err, effectiveJson)
    }
  }

  const fallback = extractCommandGlobals(leading.rest, [])
  const fallbackJson = leading.json || fallback.json
  const fallbackHelp = leading.help || fallback.help
  const nonOptionTokens = fallback.rest.filter((t) => !isOptionLike(t))
  const coreGroupMembers = commandsUnderPrefix(core, nonOptionTokens)
  if (fallbackHelp && coreGroupMembers.length > 0) { printGroupHelp(io, nonOptionTokens, coreGroupMembers); return 0 }

  const corePartial = coreMatched && coreMatched.consumed < 0 ? coreMatched.command.path : undefined
  const missingSubcommandErr = (prefix: readonly string[], members: readonly CommandSpec[]): CliError => {
    const nextSegments = [...new Set(members.map((m) => m.path[prefix.length]).filter((s): s is string => s !== undefined))]
    return new CliError(`missing subcommand for "helmx ${prefix.join(' ')}"; available: ${nextSegments.join(', ')} (run helmx ${prefix.join(' ')} --help)`, 'unknown_command')
  }

  let registry: DynamicRegistry
  try {
    registry = await loadDynamicCommands(await hubFromEnv(env, dataDir, io), corePaths)
  } catch (err) {
    if (fallbackHelp) { printHelp(io, core, [], [`dynamic plugin commands unavailable: ${describeError(err).message}`]); return 0 }
    return emitError(coreGroupMembers.length > 0 ? missingSubcommandErr(nonOptionTokens, coreGroupMembers) : err, fallbackJson)
  }

  const dynamicSpecs = registry.commands.map((d) => d.spec)
  const allCommands = [...core, ...dynamicSpecs]
  const matched = matchCommand(allCommands, leading.rest)
  if (matched && matched.consumed > 0) {
    const cmdGlobals = extractCommandGlobals(leading.rest.slice(matched.consumed), matched.command.flags ?? [])
    const effectiveJson = leading.json || cmdGlobals.json
    const effectiveHelp = leading.help || cmdGlobals.help
    if (!effectiveHelp) warnSkippedActions(io, effectiveJson, registry.skipped)
    if (!core.includes(matched.command) && corePartial !== undefined) {
      return emitError(
        new CliError(`plugin action command "helmx ${matched.command.path.join(' ')}" shadows core command path "helmx ${corePartial.join(' ')}": execution refused (check plugin cli.command declaration)`, 'command_conflict'),
        effectiveJson,
      )
    }
    if (effectiveHelp) { printCommandDetail(io, matched.command); return 0 }
    const ctx = makeContext(effectiveJson)
    ctx.args = cmdGlobals.rest
    try {
      return (await matched.command.run(ctx)) ?? 0
    } catch (err) {
      return emitError(err, effectiveJson)
    }
  }

  if (fallbackHelp) {
    const dynGroup = commandsUnderPrefix(dynamicSpecs, nonOptionTokens)
    if (dynGroup.length > 0) { printGroupHelp(io, nonOptionTokens, dynGroup); return 0 }
    printHelp(io, core, dynamicSpecs, registry.skipped.map(describeSkippedAction))
    return 0
  }

  const groupMembers = commandsUnderPrefix(allCommands, nonOptionTokens)
  const skippedHit = groupMembers.length === 0 ? findSkippedInvocation(registry.skipped, nonOptionTokens) : undefined
  if (!skippedHit) warnSkippedActions(io, fallbackJson, registry.skipped)
  if (groupMembers.length > 0) return emitError(missingSubcommandErr(nonOptionTokens, groupMembers), fallbackJson)
  if (skippedHit) return emitError(skippedHit.error, fallbackJson)
  return emitError(new CliError(`unknown command: helmx ${nonOptionTokens.slice(0, 2).join(' ') || '(empty)'} (run helmx --help for available commands)`, 'unknown_command'), fallbackJson)
}

if (isDirectRun()) {
  runCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code },
    (err) => { process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`); process.exitCode = 1 },
  )
}
