#!/usr/bin/env node
/**
 * `helmx-node` CLI entrypoint (argument parsing, release delegation, and command dispatch).
 */
import { errorMessageOf } from '@helmx/protocol';
import { realpathSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { NodeInstallMode } from '@helmx/protocol';
import { readCurrentRelease, requireReleaseEntry } from '@helmx/env-io';
import { UsageError, type NodeCliIo } from './cli-context.js';
import { connectCommand, prepareCommand, restartCommand, startCommand, statusCommand, stopCommand } from './commands/lifecycle.js';
import { doctorCommand, serviceCommand, upgradeCommand } from './commands/maintenance.js';
import type { CommandContext, ParsedCli } from './commands/shared.js';
import { resolveNodeDataDir } from './daemon/identity.js';
import { cliSelfEntry, detectNodeInstallMode } from './service-entry.js';

export { defaultSpawnDaemon, resolveDaemonLaunchTarget } from './launcher.js';
export { detectNodeInstallMode, resolveServiceEntry } from './service-entry.js';
export { controlEndpoint } from '@helmx/env-io';
export type { DaemonReadyState } from './control.js';
export type { NodeCliIo, PidRecord } from './cli-context.js';

const USAGE = `helmx-node - cross-platform managed node daemon for helmx

Usage: helmx-node <command> [options]

Commands:
  prepare <nodeId> --hub <url>          Prepare a local identity and print only the input for core:nodes.issue
  connect <hubUrl> --token <token>      Bind JOIN token and run in foreground (--once exits after one attempt)
  start [-d|--daemon]                   Start daemon (-d runs detached in background, writing <dataDir>/node.pid)
  stop                                  Stop background daemon gracefully via verified control channel
  restart [--hub <url>] [--token <tok>] Restart background daemon (optionally rebind token/Hub before starting)
  status                                Show identity binding, background process, and runtime state summary
  upgrade [--check] [--version <ver>]   Self-upgrade (--check only queries; executing requires a managed daemon)
  doctor                                Read-only diagnostics (identity 0600 / privileges / Hub reachability)
  service install|uninstall|status      Manage OS startup service (install accepts --hub/--token for one-step enrollment)

Options:
  --token <token>        JOIN token (nodeId:secret)
  --hub <url>            Hub URL
  --data-dir <dir>       Data directory (defaults to $HELMX_DATA_DIR or ~/.helmx)
  --json                 Machine-readable JSON output
  --once                 In connect mode, exit immediately after the first registration attempt
  --version <ver>        Target version for upgrade (strict SemVer)
  --registry <url>       npm registry URL for upgrade (defaults to official or HELMX_NPM_REGISTRY)
  --check                Check available updates without starting a daemon or upgrading
  --force                Force upgrade (bypass downgrade guard, cooldown, and same-version check)
  --help, -h             Show this help

Environment variables: HELMX_DATA_DIR (default ~/.helmx), HELMX_HUB_URL
`;

const VALUE_FLAGS = new Set(['token', 'hub', 'data-dir', 'version', 'registry']);
const BOOL_FLAGS = new Set(['once', 'daemon', 'check', 'force']);
type CommandHandler = (ctx: CommandContext) => Promise<number>;
const command = (run: CommandHandler, positionals: number, ...flags: string[]) => ({
  run, positionals, flags: new Set(['data-dir', ...flags]),
});
const COMMAND_SPEC: Record<string, ReturnType<typeof command>> = {
  prepare: command(prepareCommand, 1, 'hub'),
  connect: command(connectCommand, 1, 'token', 'hub', 'once'),
  start: command(startCommand, 0, 'token', 'hub', 'daemon'),
  stop: command(stopCommand, 0),
  restart: command(restartCommand, 0, 'token', 'hub'),
  status: command(statusCommand, 0),
  upgrade: command(upgradeCommand, 0, 'version', 'registry', 'check', 'force'),
  doctor: command(doctorCommand, 0, 'hub'),
  service: command(serviceCommand, 1, 'token', 'hub'),
};

const writeCliMessage = (err: (t: string) => void, json: boolean, kind: 'error' | 'warning', code: string, message: string): void => {
  err(json ? `${JSON.stringify({ [kind]: { code, message } })}\n` : `${kind === 'warning' ? 'warn' : 'error'} [${code}]: ${message}\n`);
};

// Launcher probes stop at `--` and tolerate unrelated invalid options so recovery commands stay available.
function* scanArgs(argv: readonly string[], probe = false) {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (probe && token === '--') break;
    if (!token.startsWith('--')) {
      yield { token };
      continue;
    }
    const eq = token.indexOf('=');
    const name = eq < 0 ? token.slice(2) : token.slice(2, eq);
    let value = eq < 0 ? undefined : token.slice(eq + 1);
    if (VALUE_FLAGS.has(name) && !value) {
      const next = argv[i + 1];
      value = next === undefined || next.startsWith('-') ? undefined : argv[++i];
    }
    yield { token, name, value };
  }
}

function parseCli(argv: readonly string[]): ParsedCli {
  const flags = new Map<string, string | boolean>();
  const positional: string[] = [];
  let json = false;
  let help = false;
  for (const { token, name, value } of scanArgs(argv)) {
    if (token === '--json') json = true;
    else if (token === '--help' || token === '-h') help = true;
    else if (token === '-d') flags.set('daemon', true);
    else if (name !== undefined && VALUE_FLAGS.has(name)) {
      if (value === undefined) throw new UsageError(`--${name} requires a value`);
      flags.set(name, value);
    } else if (name === 'help') {
      throw new UsageError('--help does not take a value');
    } else if (name !== undefined && BOOL_FLAGS.has(name)) {
      if (value !== undefined && value !== 'true' && value !== 'false') throw new UsageError(`--${name} requires true/false, got "${value}"`);
      flags.set(name, value !== 'false');
    } else if (token.startsWith('-') && token !== '-') {
      throw new UsageError(`unknown option ${name === undefined ? token : `--${name}`} (run helmx-node --help for usage)`);
    } else positional.push(token);
  }
  return { command: positional[0] ?? '', positional: positional.slice(1), flags, json, help };
}

function validateCli(parsed: ParsedCli): CommandHandler | undefined {
  if (parsed.help) return;
  if (parsed.command === '') throw new UsageError('missing command (run helmx-node --help for usage)');
  const spec = Object.hasOwn(COMMAND_SPEC, parsed.command) ? COMMAND_SPEC[parsed.command] : undefined;
  if (!spec) throw new UsageError(`unknown command: helmx-node ${parsed.command} (run helmx-node --help for usage)`, 'unknown_command');
  for (const name of parsed.flags.keys()) {
    if (!spec.flags.has(name)) throw new UsageError(`command ${parsed.command} does not support --${name} (run helmx-node --help for usage)`);
  }
  if (parsed.positional.length !== spec.positionals) {
    throw new UsageError(`command ${parsed.command} expects ${spec.positionals} positional argument(s), got ${parsed.positional.length} (run helmx-node --help for usage)`);
  }
  if (parsed.command === 'service') {
    const action = parsed.positional[0];
    if (action !== 'install' && action !== 'uninstall' && action !== 'status') {
      throw new UsageError(`service requires subcommand install|uninstall|status, got ${JSON.stringify(action ?? '(empty)')}`);
    }
    if (action !== 'install' && (parsed.flags.has('token') || parsed.flags.has('hub'))) {
      throw new UsageError(`service ${action} does not support --token or --hub (only service install accepts them)`);
    }
  }
  if (parsed.command === 'upgrade' && parsed.flags.get('check') === true && (parsed.flags.get('version') !== undefined || parsed.flags.get('force') === true)) {
    throw new UsageError('upgrade --check is mutually exclusive with --version and --force (--check only queries)');
  }
  return spec.run;
}

function hasJsonFlag(argv: readonly string[]): boolean {
  for (const token of argv) {
    if (token === '--') break;
    if (token === '--json') return true;
  }
  return false;
}

export async function runNodeCli(argv: readonly string[] = [], ioInput: Partial<NodeCliIo> = {}): Promise<number> {
  const io: NodeCliIo = {
    ...ioInput,
    env: ioInput.env ?? process.env,
    out: ioInput.out ?? ((text) => process.stdout.write(text)),
    err: ioInput.err ?? ((text) => process.stderr.write(text)),
  };
  const emit = (value: unknown): void => io.out(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);

  let parsed: ParsedCli;
  let run: CommandHandler | undefined;
  try {
    parsed = parseCli(argv);
    run = validateCli(parsed);
  } catch (error) {
    writeCliMessage(io.err, hasJsonFlag(argv), 'error', error instanceof UsageError ? error.code : 'usage_error', errorMessageOf(error));
    return 1;
  }
  if (!run) { io.out(USAGE); return 0; }

  const rawDataDir = parsed.flags.get('data-dir');
  const dataDir = resolveNodeDataDir((typeof rawDataDir === 'string' ? rawDataDir : undefined) ?? io.env?.['HELMX_DATA_DIR']);
  try {
    return await run({ io, parsed, dataDir, emit });
  } catch (error) {
    writeCliMessage(io.err, parsed.json, 'error', error instanceof UsageError ? error.code : 'internal_error', errorMessageOf(error));
    return 1;
  }
}

export function extractDataDirArg(argv: readonly string[]): string | undefined {
  let dataDir: string | undefined;
  for (const { name, value } of scanArgs(argv, true)) {
    if (name !== 'data-dir') continue;
    if (value === undefined) throw new UsageError('--data-dir requires a value');
    dataDir = value;
  }
  return dataDir;
}

export function classifyFaultIsolation(argv: readonly string[]): 'help' | 'doctor' | 'recovery' | null {
  const positionals: string[] = [];
  for (const { token } of scanArgs(argv, true)) {
    if (token === '--help' || token === '-h') return 'help';
    if (token.startsWith('-') && token !== '-') continue;
    positionals.push(token);
  }
  if (positionals[0] === 'doctor') return 'doctor';
  if (positionals[0] === 'stop' || (positionals[0] === 'service' && (positionals[1] === 'status' || positionals[1] === 'uninstall'))) return 'recovery';
  return null;
}

function sameExecutablePath(a: string, b: string): boolean {
  const norm = (t: string): string => {
    const resolved = path.resolve(t);
    let canonical = resolved;
    try { canonical = realpathSync.native(resolved); } catch { /* lexical fallback */ }
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  };
  return norm(a) === norm(b);
}

export interface NodeCliEntryOptions {
  env?: NodeJS.ProcessEnv;
  out?: (text: string) => void;
  err?: (text: string) => void;
  installMode?: NodeInstallMode;
  selfEntry?: string;
  selfVersion?: string;
  importRelease?: (entryPath: string) => Promise<unknown>;
}

export async function runNodeCliEntry(argv: readonly string[] = [], options: NodeCliEntryOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const out = options.out ?? ((text: string) => process.stdout.write(text));
  const err = options.err ?? ((text: string) => process.stderr.write(text));
  const installMode = options.installMode ?? detectNodeInstallMode();
  const localIo: Partial<NodeCliIo> = { env, out, err, ...(options.installMode !== undefined ? { installMode: options.installMode } : {}) };

  const isControlledChild = Boolean(env['HELMX_NODE_INSTANCE_ID']) && Boolean(env['HELMX_NODE_CONTROL_ENDPOINT']);
  if (installMode === 'source' || isControlledChild) return runNodeCli(argv, localIo);

  let explicitDataDir: string | undefined;
  try {
    explicitDataDir = extractDataDirArg(argv);
  } catch (error) {
    writeCliMessage(err, hasJsonFlag(argv), 'error', error instanceof UsageError ? error.code : 'usage_error', errorMessageOf(error));
    return 1;
  }

  const dataDir = resolveNodeDataDir(explicitDataDir ?? env['HELMX_DATA_DIR']);
  const selfEntry = options.selfEntry ?? cliSelfEntry();

  let delegatedRunner: ((args: readonly string[], io: Partial<NodeCliIo>) => Promise<number>) | undefined;
  let selfVersion: string | undefined;
  try {
    const current = await readCurrentRelease(dataDir);
    if (current !== null) {
      const entryPath = requireReleaseEntry(current, 'entryPath');
      await fsp.access(entryPath);
      if (!sameExecutablePath(entryPath, selfEntry)) {
        const mod = (await (options.importRelease ?? ((t: string) => import(pathToFileURL(t).href)))(entryPath)) as { runNodeCli?: unknown };
        if (typeof mod?.runNodeCli !== 'function') throw new Error(`release entrypoint (${entryPath}) does not export runNodeCli`);
        delegatedRunner = mod.runNodeCli as (args: readonly string[], io: Partial<NodeCliIo>) => Promise<number>;
        const { getNodeVersion } = await import('./daemon/upgrader.js');
        selfVersion = options.selfVersion ?? getNodeVersion();
      }
    }
  } catch (error) {
    const message = errorMessageOf(error);
    const mode = classifyFaultIsolation(argv);
    if (mode === 'help') { err(`helmx-node: active release unavailable (${message}); showing launcher help\n`); return runNodeCli(argv, localIo); }
    if (mode === 'doctor') return runNodeCli(argv, localIo);
    if (mode === 'recovery') { writeCliMessage(err, hasJsonFlag(argv), 'warning', 'corrupt_release', message); return runNodeCli(argv, localIo); }
    writeCliMessage(err, hasJsonFlag(argv), 'error', 'corrupt_release', message);
    return 1;
  }

  return delegatedRunner !== undefined
    ? delegatedRunner(argv, { env, out, err, launcherEntry: selfEntry, ...(selfVersion !== undefined ? { launcherVersion: selfVersion } : {}) })
    : runNodeCli(argv, localIo);
}

export function isDirectRun(entryArgv = process.argv[1]): boolean {
  if (entryArgv === undefined) return false;
  try {
    const self = realpathSync.native(fileURLToPath(import.meta.url));
    const entry = realpathSync.native(path.resolve(entryArgv));
    return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  runNodeCliEntry(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => { process.stderr.write(`error: ${errorMessageOf(error)}\n`); process.exitCode = 1; },
  );
}
