/**
 * Shell-free controlled subprocess execution, Node PATH injection, and cross-platform npm entrypoint resolution.
 */
import rawFs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { execBounded } from '../node-shell-config-io.js';
import { findEnvKey, getEnvEntry, setEnvEntry } from '../process-env.js';

export const DEFAULT_CONTROLLED_OUTPUT_CAP = 400_000;

export interface ControlledProcessOptions {
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  maxOutputChars?: number;
}

export interface ControlledProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface ResolveNpmCommandIo {
  platform?: NodeJS.Platform;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  existsSync?: (candidatePath: string) => boolean;
  isExecutableFileSync?: (candidatePath: string) => boolean;
  realpathSync?: (candidatePath: string) => string;
}

const JS_ENTRYPOINT_RE = /\.(?:[cm]?js)$/;

function defaultIsExecutableFileSync(candidatePath: string): boolean {
  try {
    if (!rawFs.statSync(candidatePath).isFile()) return false;
    rawFs.accessSync(candidatePath, rawFs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function normalizePathEntry(entry: string, platform: NodeJS.Platform): string {
  if (!entry) return '';
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const normalized = pathMod.normalize(entry);
  const root = pathMod.parse(normalized).root;
  const stripped = normalized.length > root.length ? normalized.replace(/[\\/]+$/, '') : normalized;
  return platform === 'win32' ? stripped.toLowerCase() : stripped;
}

/** Append `dirname(execPath)` to `PATH` when missing (case-safe on Windows). */
export function ensureNodeExecDirInPath(
  env: NodeJS.ProcessEnv = process.env,
  options: { platform?: NodeJS.Platform; execPath?: string } = {},
): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const sep = platform === 'win32' ? ';' : ':';
  const execDir = pathMod.dirname(execPath);
  if (execDir === '' || execDir === '.') return nextEnv;

  const targetEntry = normalizePathEntry(execDir, platform);
  const current = getEnvEntry(nextEnv, 'PATH', platform) ?? '';
  if (current.split(sep).some((seg) => seg !== '' && normalizePathEntry(seg, platform) === targetEntry)) return nextEnv;

  const updated = current ? `${current}${sep}${execDir}` : execDir;
  if (platform === 'win32') setEnvEntry(nextEnv, findEnvKey(nextEnv, 'PATH', 'win32') ?? 'PATH', updated, 'win32');
  else nextEnv['PATH'] = updated;
  return nextEnv;
}

/** Resolve `npm` invocation without shell interpolation (locates `npm-cli.js` on Windows / minimal POSIX PATH). */
export function resolveNpmCommand(io: ResolveNpmCommandIo = {}): { command: string; args: string[] } {
  const platform = io.platform ?? process.platform;
  const execPath = io.execPath ?? process.execPath;
  const existsSync = io.existsSync ?? rawFs.existsSync;

  if (platform !== 'win32') {
    const envPath = getEnvEntry(io.env ?? process.env, 'PATH', platform);
    const isExecutable = io.isExecutableFileSync ?? (io.existsSync ?? defaultIsExecutableFileSync);
    if (envPath) {
      for (const rawDir of envPath.split(':')) {
        if (rawDir && isExecutable(path.posix.join(rawDir, 'npm'))) return { command: 'npm', args: [] };
      }
    }
    const resolveRealpath = (p: string): string => {
      if (io.realpathSync) { try { return io.realpathSync(p); } catch { return p; } }
      if (io.existsSync) return p;
      try { return rawFs.realpathSync.native(p); } catch { return p; }
    };
    const realExecPath = resolveRealpath(execPath);
    for (const nodeBin of realExecPath !== execPath ? [execPath, realExecPath] : [execPath]) {
      const execDir = path.posix.dirname(nodeBin);
      const siblingNpm = path.posix.join(execDir, 'npm');
      if (existsSync(siblingNpm)) {
        const target = resolveRealpath(siblingNpm);
        if (existsSync(target) && JS_ENTRYPOINT_RE.test(target)) return { command: execPath, args: [target] };
      }
      for (const cliJs of [
        path.posix.join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        path.posix.join(execDir, '..', 'libexec', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        path.posix.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      ]) {
        if (existsSync(cliJs)) return { command: execPath, args: [cliJs] };
      }
    }
    return { command: 'npm', args: [] };
  }

  const execDir = path.win32.dirname(execPath);
  const candidates = [
    path.win32.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.win32.join(execDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const cliJs of candidates) {
    if (existsSync(cliJs)) return { command: execPath, args: [cliJs] };
  }
  throw new Error(
    `unable to locate npm entrypoint npm-cli.js (tried: ${candidates.join(' ; ')}); cannot spawn npm.cmd directly without a shell`,
  );
}

/** Spawn a subprocess shell-free with tail-capped UTF-8 output and process-tree kill on timeout. */
export async function runControlledProcess(
  command: string,
  args: readonly string[],
  options: ControlledProcessOptions,
): Promise<ControlledProcessResult> {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error(`controlled process timeoutMs must be a positive finite number (got ${options.timeoutMs})`);
  }
  const cap = options.maxOutputChars ?? DEFAULT_CONTROLLED_OUTPUT_CAP;
  if (!Number.isFinite(cap) || cap < 0) {
    throw new Error(`controlled process maxOutputChars must be a non-negative finite number (got ${cap})`);
  }
  const res = await execBounded(command, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
    encoding: 'utf8',
    maxChars: cap,
    waitForExitOnTimeout: true,
    unrefTimer: false,
  });
  if (res.spawnError !== undefined) throw res.spawnError;
  return {
    code: res.timedOut ? -1 : (res.code ?? -1),
    stdout: res.stdout,
    stderr: res.stderr,
    timedOut: res.timedOut,
    stdoutTruncated: res.stdoutTruncated,
    stderrTruncated: res.stderrTruncated,
  };
}
