#!/usr/bin/env node
/**
 * helmx CLI main entry point.
 * - runCli(argv, options) is the sole test/embed entry; direct CLI invocation executes only when import.meta.url === argv[1].
 * - Command dispatch: core static commands match exactly with top priority; /api/actions is fetched to build
 *   dynamic commands only when no core command matches (and conflicts are validated and reported there).
 *   Core management commands (such as `plugins disable`) never break due to a bad plugin manifest — fault-isolated.
 *   A single bad manifest only drops its own command (reported as a stderr warning) and never blocks the other
 *   dynamic commands; invoking the dropped command itself re-raises its original validation error.
 * - --json applies globally: stdout JSON on success, stderr JSON + non-zero exit code on failure. Skipped
 *   manifests are reported as `{ warning: {...} }` stderr lines (exit code and stdout payload untouched).
 */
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

export interface CompletedRun {
  exitCode: number
}

function isDirectRun(): boolean {
  if (process.argv[1] === undefined) return false
  try {
    const self = realpathSync.native(fileURLToPath(import.meta.url))
    const entry = realpathSync.native(path.resolve(process.argv[1]!))
    return process.platform === 'win32'
      ? self.toLowerCase() === entry.toLowerCase()
      : self === entry
  } catch {
    return false
  }
}

const HELP_GROUPS: ReadonlyArray<{ title: string; prefixes: ReadonlySet<string> }> = [
  { title: 'Auth & Diagnostics', prefixes: new Set(['setup', 'login', 'status', 'doctor']) },
  { title: 'Local Hub Lifecycle', prefixes: new Set(['start', 'stop', 'restart', 'service', 'update']) },
  { title: 'Conversations & Messaging', prefixes: new Set(['conversations', 'ask', 'send', 'abort', 'events', 'search', 'omnibox']) },
  { title: 'Approvals & Artifacts', prefixes: new Set(['asks', 'artifacts']) },
  { title: 'Profiles & Skills', prefixes: new Set(['profiles', 'skills']) },
  { title: 'Models, Providers & Credentials', prefixes: new Set(['models', 'providers', 'credentials']) },
  { title: 'Nodes & Execution', prefixes: new Set(['nodes', 'env']) },
  { title: 'Plugins & Actions', prefixes: new Set(['plugins', 'actions']) },
  { title: 'Raw HTTP Escape Hatch', prefixes: new Set(['api']) },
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
    const pad = label.length < width ? ' '.repeat(width - label.length) : ' '
    io.out(`  ${label}${pad}  ${shortSummary(commands[i]!.description)}\n`)
  }
}

function printHelp(
  io: Io,
  core: readonly CommandSpec[],
  dynamic: readonly CommandSpec[],
  diagnostics: readonly string[],
): void {
  io.out('helmx — minimalist durable microkernel personal assistant CLI (parity with the Web API)\n\n')
  io.out('Usage: helmx <command> [subcommand] [--flags] [--json]\n')
  io.out('Run "helmx <group> --help" or "helmx <command> --help" for subcommands and flag details.\n\n')
  io.out('Global options:\n')
  io.out('  --json            machine-readable JSON output (stdout; errors on stderr + non-zero exit code)\n')
  io.out('  --help, -h        show help\n\n')
  io.out('Core commands (including cross-node execution and raw HTTP escape hatch):\n')
  const placed = new Set<CommandSpec>()
  for (const group of HELP_GROUPS) {
    const members = core.filter((cmd) => group.prefixes.has(cmd.path[0] ?? ''))
    if (members.length === 0) continue
    for (const m of members) placed.add(m)
    io.out(`\n  ${group.title}:\n`)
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

function commandsUnderPrefix(commands: readonly CommandSpec[], prefix: readonly string[]): CommandSpec[] {
  if (prefix.length === 0) return []
  return commands.filter(
    (c) => c.path.length > prefix.length && prefix.every((seg, i) => c.path[i] === seg),
  )
}

function printGroupHelp(io: Io, prefix: readonly string[], members: readonly CommandSpec[]): void {
  io.out(`helmx ${prefix.join(' ')} — subcommands:\n\n`)
  formatCompactCommandList(io, members)
  io.out(`\nRun "helmx ${prefix.join(' ')} <subcommand> --help" for full flag details.\n`)
}

/**
 * Strip only leading global --json/-h/--help before command tokens so option values later in
 * argv (like `--title -h` or `send 1 -- --json`) are never stripped before command matching.
 */
function extractLeadingGlobals(argv: readonly string[]): { rest: string[]; json: boolean; help: boolean } {
  let json = false
  let help = false
  let i = 0
  while (i < argv.length) {
    const token = argv[i]!
    if (token === '--json') json = true
    else if (token === '--help' || token === '-h') help = true
    else break
    i += 1
  }
  return { rest: argv.slice(i), json, help }
}

/**
 * Strip global --json/-h/--help from a matched command's remaining arguments without swallowing
 * values passed to non-boolean flags (e.g. `--title -h`, `--title --help`, `--title --json`),
 * and keeping everything at or after `--` verbatim.
 */
function extractCommandGlobals(
  args: readonly string[],
  specs: readonly FlagSpec[],
): { rest: string[]; json: boolean; help: boolean } {
  const valueByName = new Set(specs.filter((s) => s.type !== 'boolean').map((s) => s.name))
  const valueByShort = new Set(
    specs.filter((s) => s.type !== 'boolean' && s.short !== undefined).map((s) => s.short!),
  )
  const rest: string[] = []
  let json = false
  let help = false
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!
    if (token === '--') {
      rest.push(...args.slice(i))
      break
    }
    if (token === '--json') {
      json = true
      continue
    }
    if (token === '--help' || token === '-h') {
      help = true
      continue
    }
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

/** Fallback scan used only when no exact command matched (group help / unknown command diagnostics). */
function scanFallbackGlobals(argv: readonly string[]): { rest: string[]; json: boolean; help: boolean } {
  const rest: string[] = []
  let json = false
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === '--') {
      rest.push(...argv.slice(i))
      break
    }
    if (token === '--json') json = true
    else if (token === '--help' || token === '-h') help = true
    else rest.push(token)
  }
  return { rest, json, help }
}

const isOptionLike = (token: string): boolean => token.startsWith('-') && token !== '-' && token !== '--'

/** Find an exact command match; return negative consumed count when more subcommands are needed. */
function matchCommand(
  commands: readonly CommandSpec[],
  tokens: readonly string[],
): { command: CommandSpec; consumed: number } | undefined {
  const maxDepth = Math.min(tokens.length, Math.max(...commands.map((c) => c.path.length)))
  // Try longest path first (deep commands take precedence so parent paths do not swallow subcommands)
  for (let depth = maxDepth; depth >= 1; depth--) {
    const prefix = tokens.slice(0, depth)
    const exact = commands.filter((c) => c.path.length === prefix.length && c.path.every((seg, i) => seg === prefix[i]))
    if (exact.length > 0) return { command: exact[0]!, consumed: depth }
  }
  // No exact match: try longest common prefix to hint that a subcommand is missing
  for (let depth = maxDepth; depth >= 1; depth--) {
    const prefix = tokens.slice(0, depth)
    const partial = commands.filter((c) => c.path.length > prefix.length && c.path.slice(0, prefix.length).every((seg, i) => seg === prefix[i]))
    if (partial.length > 0) {
      return { command: partial[0]!, consumed: -1 } // -1 = needs more subcommands, used for error reporting only
    }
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

/**
 * Load credentials and build a HubClient; throws on corrupt credentials rather than treating them as missing.
 * When both HELMX_TOKEN and HELMX_HUB_URL are set, short-circuit disk reads; if HELMX_TOKEN is set
 * inside a managed process (HELMX_ENV=1) without HELMX_HUB_URL, fail loudly; otherwise load the
 * credential file so a stored remote hubUrl stays aligned with the explicit token.
 */
async function hubFromEnv(env: NodeJS.ProcessEnv, dataDir: string, io: Io): Promise<HubClient> {
  if (env['HELMX_TOKEN']) {
    if ((env['HELMX_HUB_URL'] ?? '').trim() !== '') {
      return new HubClient(resolveEndpoint(env, {}), io)
    }
    if (env['HELMX_ENV'] === '1') {
      throw new CliError(
        'HELMX_TOKEN is set inside a managed process (HELMX_ENV=1) without HELMX_HUB_URL',
        'missing_hub_url',
      )
    }
    const credential = await loadCliCredential(dataDir)
    return new HubClient(resolveEndpoint(env, credential), io)
  }
  const credential = await loadCliCredential(dataDir)
  return new HubClient(resolveEndpoint(env, credential), io)
}

export async function runCli(argv: readonly string[] = [], options: RunCliOptions = {}): Promise<number> {
  const io = buildIo(options)
  const leading = extractLeadingGlobals(argv)
  const emitError = (described: ReturnType<typeof describeError>, useJson: boolean): number => {
    if (useJson) io.err(`${JSON.stringify(errorEnvelope(described))}\n`)
    else io.err(formatHumanError(described))
    return described.exitCode
  }

  const core = coreCommands()
  const corePaths = core.map((c) => c.path)
  const env = options.env ?? process.env
  const dataDir = dataDirFor(env)

  const makeContext = (json: boolean): CommandContext => {
    const clientHolder: { client?: HubClient } = {}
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
        if (!clientHolder.client) clientHolder.client = await hubFromEnv(env, dataDir, io)
        return clientHolder.client
      },
    }
  }

  const fetchDynamicHelp = async (): Promise<{ dynamic: CommandSpec[]; diagnostics: string[] }> => {
    const diagnostics: string[] = []
    let dynamic: CommandSpec[] = []
    try {
      const registry = await loadDynamicCommands(await hubFromEnv(env, dataDir, io), corePaths)
      dynamic = registry.commands.map((d) => d.spec)
      for (const entry of registry.skipped) diagnostics.push(describeSkippedAction(entry))
    } catch (err) {
      diagnostics.push(`dynamic plugin commands unavailable: ${describeError(err).message}`)
    }
    return { dynamic, diagnostics }
  }

  // Bare invocation (`helmx`, `helmx --help`, `helmx --json`): root help / missing_command.
  if (leading.rest.length === 0) {
    if (leading.help) {
      const { dynamic, diagnostics } = await fetchDynamicHelp()
      printHelp(io, core, dynamic, diagnostics)
      return 0
    }
    if (leading.json) {
      return emitError(describeError(new CliError('missing command (run helmx --help for usage)', 'missing_command')), true)
    }
    const { dynamic, diagnostics } = await fetchDynamicHelp()
    printHelp(io, core, dynamic, diagnostics)
    return 0
  }

  // Exact core command match: strip globals using that command's FlagSpec table so non-boolean flag values
  // (e.g. `--title -h` or `--title --help`) are never swallowed as global help/json flags.
  const coreMatched = matchCommand(core, leading.rest)
  if (coreMatched !== undefined && coreMatched.consumed > 0) {
    const cmdGlobals = extractCommandGlobals(
      leading.rest.slice(coreMatched.consumed),
      coreMatched.command.flags ?? [],
    )
    const effectiveJson = leading.json || cmdGlobals.json
    if (leading.help || cmdGlobals.help) {
      printCommandDetail(io, coreMatched.command)
      return 0
    }
    const ctx = makeContext(effectiveJson)
    ctx.args = cmdGlobals.rest
    try {
      const parsed = parseFlags(coreMatched.command.flags ?? [], ctx.args)
      ctx.flags = parsed.flags
      ctx.positionals = parsed.positionals
      ctx.doubleDashIndex = parsed.doubleDashIndex
      return (await coreMatched.command.run(ctx)) ?? 0
    } catch (err) {
      return emitError(describeError(err), effectiveJson)
    }
  }

  // Core command group help (offline/fault-isolated for management groups like `helmx conversations --help`).
  const fallback = scanFallbackGlobals(leading.rest)
  const fallbackJson = leading.json || fallback.json
  const fallbackHelp = leading.help || fallback.help
  const nonOptionTokens = fallback.rest.filter((t) => !isOptionLike(t))
  const coreGroupMembers = commandsUnderPrefix(core, nonOptionTokens)
  if (fallbackHelp && coreGroupMembers.length > 0) {
    printGroupHelp(io, nonOptionTokens, coreGroupMembers)
    return 0
  }

  // No exact core match: resolve dynamic commands (/api/actions + conflict check; conflicts fail explicitly,
  // invalid manifests are skipped with a warning).
  const corePartial = coreMatched !== undefined && coreMatched.consumed < 0 ? coreMatched.command.path : undefined
  const formatMissingSubcommand = (prefix: readonly string[], members: readonly CommandSpec[]): CliError => {
    const nextSegments = [...new Set(members.map((m) => m.path[prefix.length]).filter((s): s is string => s !== undefined))]
    return new CliError(
      `missing subcommand for "helmx ${prefix.join(' ')}"; available: ${nextSegments.join(', ')} (run helmx ${prefix.join(' ')} --help)`,
      'unknown_command',
    )
  }

  let registry: DynamicRegistry
  try {
    registry = await loadDynamicCommands(await hubFromEnv(env, dataDir, io), corePaths)
  } catch (err) {
    if (fallbackHelp) {
      printHelp(io, core, [], [`dynamic plugin commands unavailable: ${describeError(err).message}`])
      return 0
    }
    if (coreGroupMembers.length > 0) {
      return emitError(describeError(formatMissingSubcommand(nonOptionTokens, coreGroupMembers)), fallbackJson)
    }
    return emitError(describeError(err), fallbackJson)
  }

  const dynamicSpecs = registry.commands.map((d) => d.spec)
  const diagnostics = registry.skipped.map((entry) => describeSkippedAction(entry))
  const allCommands = [...core, ...dynamicSpecs]
  const matched = matchCommand(allCommands, leading.rest)
  if (matched !== undefined && matched.consumed > 0) {
    const cmdGlobals = extractCommandGlobals(
      leading.rest.slice(matched.consumed),
      matched.command.flags ?? [],
    )
    const effectiveJson = leading.json || cmdGlobals.json
    const effectiveHelp = leading.help || cmdGlobals.help
    // Skipped manifests never block the matched command; surface them as non-fatal warnings before running it
    if (!effectiveHelp) warnSkippedActions(io, effectiveJson, registry.skipped)
    // Dynamic command shadowing a core command (exact or prefix): reject explicitly rather than executing under an alias
    const isDynamic = !core.some((c) => c === matched.command)
    if (isDynamic && corePartial !== undefined) {
      const joined = matched.command.path.join(' ')
      return emitError(
        describeError(
          new CliError(
            `plugin action command "helmx ${joined}" shadows core command path "helmx ${corePartial.join(' ')}": execution refused (check plugin cli.command declaration)`,
            'command_conflict',
          ),
        ),
        effectiveJson,
      )
    }
    if (effectiveHelp) {
      printCommandDetail(io, matched.command)
      return 0
    }
    const ctx = makeContext(effectiveJson)
    ctx.args = cmdGlobals.rest
    try {
      return (await matched.command.run(ctx)) ?? 0
    } catch (err) {
      return emitError(describeError(err), effectiveJson)
    }
  }

  if (fallbackHelp) {
    const dynGroup = commandsUnderPrefix(dynamicSpecs, nonOptionTokens)
    if (dynGroup.length > 0) {
      printGroupHelp(io, nonOptionTokens, dynGroup)
      return 0
    }
    printHelp(io, core, dynamicSpecs, diagnostics)
    return 0
  }

  const groupMembers = commandsUnderPrefix(allCommands, nonOptionTokens)
  // Invoking a skipped manifest's own path re-raises its boundary error verbatim (never degrades to unknown_command)
  const skippedHit = groupMembers.length === 0 ? findSkippedInvocation(registry.skipped, nonOptionTokens) : undefined
  if (skippedHit === undefined) warnSkippedActions(io, fallbackJson, registry.skipped)
  if (groupMembers.length > 0) {
    return emitError(describeError(formatMissingSubcommand(nonOptionTokens, groupMembers)), fallbackJson)
  }
  if (skippedHit !== undefined) return emitError(describeError(skippedHit.error), fallbackJson)
  const head = nonOptionTokens.slice(0, 2).join(' ')
  return emitError(
    describeError(
      new CliError(`unknown command: helmx ${head || '(empty)'} (run helmx --help for available commands)`, 'unknown_command'),
    ),
    fallbackJson,
  )
}

if (isDirectRun()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (err) => {
      process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 1
    },
  )
}
