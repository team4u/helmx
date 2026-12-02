#!/usr/bin/env node
/**
 * `helmx-node` CLI entrypoint (argument parsing and command dispatch).
 *
 * - `runNodeCli(argv, io)` is the sole testable/embeddable entrypoint; direct execution runs only
 *   when `argv[1]` resolves to this module (supporting pnpm `.bin` symlinks).
 * - Commands: `connect`, `start`, `stop`, `restart`, `status`, `upgrade`, `doctor`, `service`, `--help`.
 * - `--json` applies globally: JSON on stdout for success, JSON error envelope on stderr with exit code 1.
 * - Background control uses a per-instance IPC endpoint (`pid + instanceId + endpoint` in `node.pid`)
 *   instead of blindly sending signals to arbitrary PIDs.
 * - `start -d` reports readiness over native Node stdio IPC (`helmx-node.ready`) and reads tokens from
 *   `0600` `node.json` (never passing tokens in argv).
 * - Foreground `start` without control env vars acts as a stable launcher (for systemd/launchd),
 *   tracking `node.pid` across upgrade handoffs and stopping the active instance cleanly on SIGTERM/SIGINT.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import type { NodeInstallMode } from '@helmx/protocol';
import { readCurrentRelease, requireReleaseEntry } from '@helmx/env-io';
import { UsageError, type NodeCliIo } from './cli-context.js';
import { COMMANDS } from './commands/index.js';
import type { ParsedCli } from './commands/shared.js';
import { cliSelfEntry, detectNodeInstallMode } from './service-entry.js';

// Re-exported for tests and `@helmx/node` consumers after modularization.
export { defaultSpawnDaemon, resolveDaemonLaunchTarget } from './launcher.js';
export { detectNodeInstallMode, resolveServiceEntry } from './service-entry.js';
export { controlEndpoint, type DaemonReadyState } from './control.js';
export type { NodeCliIo, PidRecord } from './cli-context.js';

const USAGE = `helmx-node - cross-platform managed node daemon for helmx

Usage: helmx-node <command> [options]

Commands:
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

const VALUE_FLAGS = ['token', 'hub', 'data-dir', 'version', 'registry'] as const;
const BOOL_FLAGS = ['once', 'help', 'daemon', 'd', 'check', 'force'] as const;
/** Allowed options per command; unknown options or extra positional arguments fail explicitly. */
const COMMAND_FLAGS: Record<string, ReadonlySet<string>> = {
  connect: new Set(['token', 'hub', 'data-dir', 'json', 'once']),
  start: new Set(['token', 'hub', 'data-dir', 'json', 'daemon', 'd']),
  stop: new Set(['data-dir', 'json']),
  restart: new Set(['token', 'hub', 'data-dir', 'json']),
  status: new Set(['data-dir', 'json']),
  upgrade: new Set(['version', 'registry', 'check', 'force', 'data-dir', 'json']),
  doctor: new Set(['hub', 'data-dir', 'json']),
  service: new Set(['token', 'hub', 'data-dir', 'json']),
};
/** Expected positional argument counts per command. */
const COMMAND_POSITIONALS: Record<string, { min: number; max: number }> = {
  connect: { min: 1, max: 1 },
  start: { min: 0, max: 0 },
  stop: { min: 0, max: 0 },
  restart: { min: 0, max: 0 },
  status: { min: 0, max: 0 },
  upgrade: { min: 0, max: 0 },
  doctor: { min: 0, max: 0 },
  service: { min: 1, max: 1 },
};

function parseCli(argv: readonly string[]): ParsedCli {
  const flags = new Map<string, string | boolean>();
  const positional: string[] = [];
  let json = false;
  let help = false;
  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;
    if (token === '--json') {
      json = true;
      i += 1;
      continue;
    }
    if (token === '--help' || token === '-h') {
      help = true;
      i += 1;
      continue;
    }
    if (token === '-d') {
      flags.set('daemon', true);
      i += 1;
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      if ((VALUE_FLAGS as readonly string[]).includes(name)) {
        let raw = eq === -1 ? undefined : token.slice(eq + 1);
        if (raw === undefined || raw === '') {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('-')) {
            throw new UsageError(`--${name} requires a value`);
          }
          raw = next;
          i += 1;
        }
        flags.set(name, raw);
      } else if (name === 'help') {
        throw new UsageError('--help does not take a value');
      } else if ((BOOL_FLAGS as readonly string[]).includes(name) && name !== 'd') {
        const inline = eq === -1 ? undefined : token.slice(eq + 1);
        if (inline === undefined || inline === 'true') {
          flags.set(name, true);
        } else if (inline === 'false') {
          flags.set(name, false);
        } else {
          throw new UsageError(`--${name} requires true/false, got "${inline}"`);
        }
      } else {
        throw new UsageError(`unknown option --${name} (run helmx-node --help for usage)`);
      }
      i += 1;
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      throw new UsageError(`unknown option ${token} (run helmx-node --help for usage)`);
    }
    positional.push(token);
    i += 1;
  }
  return { command: positional[0] ?? '', positional: positional.slice(1), flags, json, help };
}

/** Validate parsed CLI command, allowed flags, positional counts, and mutual exclusions. */
function validateCli(parsed: ParsedCli): void {
  if (parsed.help) return;
  if (parsed.command === '') {
    throw new UsageError('missing command (run helmx-node --help for usage)');
  }
  const allowed = COMMAND_FLAGS[parsed.command];
  if (allowed === undefined) {
    throw new UsageError(`unknown command: helmx-node ${parsed.command} (run helmx-node --help for usage)`, 'unknown_command');
  }
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) {
      throw new UsageError(`command ${parsed.command} does not support --${name} (run helmx-node --help for usage)`);
    }
  }
  const range = COMMAND_POSITIONALS[parsed.command]!;
  if (parsed.positional.length < range.min || parsed.positional.length > range.max) {
    throw new UsageError(
      `command ${parsed.command} expects ${range.min === range.max ? String(range.min) : `${range.min}-${range.max}`} positional argument(s), got ${parsed.positional.length} (run helmx-node --help for usage)`,
    );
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
  if (parsed.command === 'upgrade') {
    // `--check` is read-only; forbid combining with `--version` or `--force` to avoid ambiguity.
    if (parsed.flags.get('check') === true && (parsed.flags.get('version') !== undefined || parsed.flags.get('force') === true)) {
      throw new UsageError('upgrade --check is mutually exclusive with --version and --force (--check only queries)');
    }
  }
}

export async function runNodeCli(argv: readonly string[] = [], ioInput: Partial<NodeCliIo> = {}): Promise<number> {
  const io: NodeCliIo = {
    ...ioInput,
    env: ioInput.env ?? process.env,
    out: ioInput.out ?? ((text) => process.stdout.write(text)),
    err: ioInput.err ?? ((text) => process.stderr.write(text)),
  };
  const emit = (value: unknown): void => {
    io.out(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
  };

  let parsed: ParsedCli;
  try {
    parsed = parseCli(argv);
    validateCli(parsed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof UsageError ? error.code : 'usage_error';
    if (hasJsonFlag(argv)) io.err(`${JSON.stringify({ error: { code, message } })}\n`);
    else io.err(`error [${code}]: ${message}\n`);
    return 1;
  }

  if (parsed.help) {
    io.out(USAGE);
    return 0;
  }

  const { resolveNodeDataDir } = await import('./daemon/index.js');
  const dataDir = resolveNodeDataDir(
    (typeof parsed.flags.get('data-dir') === 'string' ? (parsed.flags.get('data-dir') as string) : undefined) ??
      io.env?.['HELMX_DATA_DIR'],
  );

  const emitError = (message: string, code: string): number => {
    if (parsed.json) io.err(`${JSON.stringify({ error: { code, message } })}\n`);
    else io.err(`error [${code}]: ${message}\n`);
    return 1;
  };

  const handler = COMMANDS[parsed.command]!;
  try {
    return await handler({ io, parsed, dataDir, emit });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof UsageError ? error.code : 'internal_error';
    return emitError(message, code);
  }
}

function hasJsonFlag(argv: readonly string[]): boolean {
  for (const token of argv) {
    if (token === '--') break;
    if (token === '--json') return true;
  }
  return false;
}

/**
 * Lightweight pre-scan for `--data-dir` before command validation or release delegation.
 * Ignores unknown commands/flags so older launchers do not reject options added in newer releases,
 * while matching `parseCli` semantics: last `--data-dir` wins and missing values throw `UsageError`.
 */
export function extractDataDirArg(argv: readonly string[]): string | undefined {
  let dataDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') break;
    if (token === '--data-dir' || token.startsWith('--data-dir=')) {
      const eq = token.indexOf('=');
      let raw = eq === -1 ? undefined : token.slice(eq + 1);
      if (raw === undefined || raw === '') {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new UsageError('--data-dir requires a value');
        }
        raw = next;
        i += 1;
      }
      dataDir = raw;
    }
  }
  return dataDir;
}

/**
 * Classify commands that must still run from the launcher for diagnosis or recovery when
 * `current.json` is corrupt or its staged release entry is missing on disk.
 */
export function classifyFaultIsolation(argv: readonly string[]): 'help' | 'doctor' | 'recovery' | null {
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') break;
    if (token === '--help' || token === '-h') return 'help';
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      if ((VALUE_FLAGS as readonly string[]).includes(name)) {
        const raw = eq === -1 ? undefined : token.slice(eq + 1);
        if ((raw === undefined || raw === '') && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('-')) {
          i += 1;
        }
      }
      continue;
    }
    if (token.startsWith('-') && token !== '-') continue;
    positionals.push(token);
  }
  if (positionals[0] === 'doctor') return 'doctor';
  if (positionals[0] === 'stop') return 'recovery';
  if (positionals[0] === 'service' && (positionals[1] === 'status' || positionals[1] === 'uninstall')) {
    return 'recovery';
  }
  return null;
}

function sameExecutablePath(a: string, b: string): boolean {
  const normalize = (target: string): string => {
    const resolved = path.resolve(target);
    let canonical = resolved;
    try {
      canonical = realpathSync.native(resolved);
    } catch {
      // Fall back to lexical resolution if path does not exist yet.
    }
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  };
  return normalize(a) === normalize(b);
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

/**
 * Direct binary entrypoint: in `release` mode (outside controlled daemon/candidate children),
 * delegates all CLI commands to the active release in `current.json` via in-process dynamic `import()`,
 * keeping `launcherEntry`/`launcherVersion` strictly in memory and fault-isolating diagnosis/stop/uninstall.
 */
export async function runNodeCliEntry(
  argv: readonly string[] = [],
  options: NodeCliEntryOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const out = options.out ?? ((text: string) => process.stdout.write(text));
  const err = options.err ?? ((text: string) => process.stderr.write(text));
  const installMode = options.installMode ?? detectNodeInstallMode();
  const localIo: Partial<NodeCliIo> = {
    env,
    out,
    err,
    ...(options.installMode !== undefined ? { installMode: options.installMode } : {}),
  };

  // Never delegate in source checkouts or controlled daemon / upgrade-candidate subprocesses
  // (candidates launch before `current.json` flips and must run their own staged code).
  const instanceId = env['HELMX_NODE_INSTANCE_ID'];
  const controlEndpointEnv = env['HELMX_NODE_CONTROL_ENDPOINT'];
  const isControlledChild =
    instanceId !== undefined && instanceId !== '' && controlEndpointEnv !== undefined && controlEndpointEnv !== '';
  if (installMode === 'source' || isControlledChild) {
    return await runNodeCli(argv, localIo);
  }

  let explicitDataDir: string | undefined;
  try {
    explicitDataDir = extractDataDirArg(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof UsageError ? error.code : 'usage_error';
    if (hasJsonFlag(argv)) err(`${JSON.stringify({ error: { code, message } })}\n`);
    else err(`error [${code}]: ${message}\n`);
    return 1;
  }

  const { resolveNodeDataDir } = await import('./daemon/identity.js');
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
        const loader = options.importRelease ?? ((target: string) => import(pathToFileURL(target).href));
        const mod = (await loader(entryPath)) as { runNodeCli?: unknown };
        if (typeof mod?.runNodeCli !== 'function') {
          throw new Error(`release entrypoint (${entryPath}) does not export runNodeCli`);
        }
        delegatedRunner = mod.runNodeCli as (args: readonly string[], io: Partial<NodeCliIo>) => Promise<number>;
        const { getNodeVersion } = await import('./daemon/upgrader.js');
        selfVersion = options.selfVersion ?? getNodeVersion();
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const mode = classifyFaultIsolation(argv);
    if (mode === 'help') {
      err(`helmx-node: active release unavailable (${message}); showing launcher help\n`);
      return await runNodeCli(argv, localIo);
    }
    if (mode === 'doctor') {
      return await runNodeCli(argv, localIo);
    }
    if (mode === 'recovery') {
      if (hasJsonFlag(argv)) {
        err(`${JSON.stringify({ warning: { code: 'corrupt_release', message } })}\n`);
      } else {
        err(`warn [corrupt_release]: ${message}\n`);
      }
      return await runNodeCli(argv, localIo);
    }
    if (hasJsonFlag(argv)) {
      err(`${JSON.stringify({ error: { code: 'corrupt_release', message } })}\n`);
    } else {
      err(`error [corrupt_release]: ${message}\n`);
    }
    return 1;
  }

  if (delegatedRunner !== undefined) {
    return await delegatedRunner(argv, {
      env,
      out,
      err,
      launcherEntry: selfEntry,
      ...(selfVersion !== undefined ? { launcherVersion: selfVersion } : {}),
    });
  }
  return await runNodeCli(argv, localIo);
}

/** Returns true when `entryArgv` resolves to this module (supporting pnpm `.bin` symlinks). */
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
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
