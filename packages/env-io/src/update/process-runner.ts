/**
 * Shared controlled subprocess execution primitives (`@helmx/env-io`):
 * - Shell-free `spawn(..., { shell: false })` with `windowsHide: true`;
 * - Windows `npm` entrypoint resolution (`node_modules/npm/bin/npm-cli.js` beside `process.execPath`),
 *   avoiding both `npm.cmd` direct-spawn failures and unsafe `shell: true` interpolation;
 * - Strict per-stream tail-retaining output cap (`stdout` / `stderr`) so noisy tools cannot OOM the host
 *   while preserving trailing diagnostic lines;
 * - Hard timeout terminating the entire process tree via `killProcessTree` (POSIX process group `SIGKILL`
 *   with `detached: true`; Windows `taskkill /F /T`) and settling once the killed child has exited
 *   (bounded wait, so the caller may clean up its working directory right away).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import rawFs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { killProcessTree } from '../node-shell-config-io.js';
import { findEnvKey, getEnvEntry, setEnvEntry } from '../process-env.js';

/** Default per-stream output retention cap in UTF-16 code units (400k chars each for stdout & stderr). */
export const DEFAULT_CONTROLLED_OUTPUT_CAP = 400_000;

/**
 * Bound on waiting for a killed process tree to exit before a timeout result is settled. On
 * Windows `taskkill /T /F` terminates asynchronously and a live child keeps its working directory
 * locked, so settling before the exit would make the caller's cleanup of that directory fail
 * with EPERM/EBUSY.
 */
const KILL_EXIT_WAIT_MS = 10_000;

export interface ControlledProcessOptions {
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  /** Maximum retained characters per stream (stdout and stderr independently, keeping the tail). Defaults to 400_000. */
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
  if (entry === '') return '';
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const normalized = pathMod.normalize(entry);
  const root = pathMod.parse(normalized).root;
  const stripped = normalized.length > root.length ? normalized.replace(/[\\/]+$/, '') : normalized;
  return platform === 'win32' ? stripped.toLowerCase() : stripped;
}

/**
 * Append `dirname(execPath)` to `PATH` when missing so subprocesses (`#!/usr/bin/env node`
 * or lifecycle scripts) can locate `node` even inside minimal service environments like `launchd`.
 * Appending preserves explicit user `PATH` precedence, and Windows updates keep existing `Path` casing.
 */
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
  const alreadyPresent = current
    .split(sep)
    .some((segment) => segment !== '' && normalizePathEntry(segment, platform) === targetEntry);
  if (alreadyPresent) return nextEnv;

  const updated = current !== '' ? `${current}${sep}${execDir}` : execDir;
  if (platform === 'win32') {
    const targetKey = findEnvKey(nextEnv, 'PATH', 'win32') ?? 'PATH';
    setEnvEntry(nextEnv, targetKey, updated, 'win32');
  } else {
    nextEnv['PATH'] = updated;
  }
  return nextEnv;
}

/**
 * Resolve `npm` invocation without shell interpolation:
 * - On Windows, Node prohibits direct `spawn` of `.cmd` with `shell: false`, so locate `node_modules/npm/bin/npm-cli.js` beside `process.execPath`.
 * - On POSIX, honor `PATH` first; if `npm` is absent from `PATH` (e.g. macOS `launchd` minimal PATH),
 *   locate `npm-cli.js` beside `execPath` (and its `realpath`, covering Homebrew `libexec`) and execute it via `execPath`
 *   to avoid `#!/usr/bin/env node` failing with ENOENT.
 */
export function resolveNpmCommand(io: ResolveNpmCommandIo = {}): { command: string; args: string[] } {
  const platform = io.platform ?? process.platform;
  const execPath = io.execPath ?? process.execPath;
  const existsSync = io.existsSync ?? rawFs.existsSync;

  if (platform !== 'win32') {
    const envPath = getEnvEntry(io.env ?? process.env, 'PATH', platform);
    const isExecutable =
      io.isExecutableFileSync ??
      (io.existsSync !== undefined ? io.existsSync : defaultIsExecutableFileSync);

    if (envPath !== undefined && envPath !== '') {
      for (const rawDir of envPath.split(':')) {
        if (rawDir === '') continue;
        if (isExecutable(path.posix.join(rawDir, 'npm'))) {
          return { command: 'npm', args: [] };
        }
      }
    }

    const resolveRealpath = (candidatePath: string): string => {
      if (io.realpathSync !== undefined) {
        try {
          return io.realpathSync(candidatePath);
        } catch {
          return candidatePath;
        }
      }
      if (io.existsSync !== undefined) return candidatePath;
      try {
        return rawFs.realpathSync.native(candidatePath);
      } catch {
        return candidatePath;
      }
    };

    const realExecPath = resolveRealpath(execPath);
    const nodeBins = realExecPath !== execPath ? [execPath, realExecPath] : [execPath];
    for (const nodeBin of nodeBins) {
      const execDir = path.posix.dirname(nodeBin);
      const siblingNpm = path.posix.join(execDir, 'npm');
      if (existsSync(siblingNpm)) {
        const target = resolveRealpath(siblingNpm);
        if (existsSync(target) && JS_ENTRYPOINT_RE.test(target)) {
          return { command: execPath, args: [target] };
        }
      }
      const cliCandidates = [
        path.posix.join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        path.posix.join(execDir, '..', 'libexec', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        path.posix.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      ];
      for (const cliJs of cliCandidates) {
        if (existsSync(cliJs)) return { command: execPath, args: [cliJs] };
      }
    }
    return { command: 'npm', args: [] };
  }

  const pathMod = path.win32;
  const execDir = pathMod.dirname(execPath);
  const candidates = [
    pathMod.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    pathMod.join(execDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const cliJs of candidates) {
    if (existsSync(cliJs)) return { command: execPath, args: [cliJs] };
  }
  throw new Error(
    `unable to locate npm entrypoint npm-cli.js (tried: ${candidates.join(' ; ')}); cannot spawn npm.cmd directly without a shell`,
  );
}

/** Append `chunk` to `current` keeping at most the trailing `cap` characters. */
function appendTailCapped(
  current: string,
  chunk: string,
  cap: number,
  alreadyTruncated: boolean,
): { value: string; truncated: boolean } {
  if (cap <= 0) {
    return { value: '', truncated: alreadyTruncated || chunk.length > 0 };
  }
  if (chunk.length >= cap) {
    return {
      value: chunk.slice(chunk.length - cap),
      truncated: alreadyTruncated || current.length > 0 || chunk.length > cap,
    };
  }
  const combined = current + chunk;
  if (combined.length > cap) {
    return { value: combined.slice(combined.length - cap), truncated: true };
  }
  return { value: combined, truncated: alreadyTruncated };
}

/**
 * Spawn a subprocess without a shell, capture tail-capped UTF-8 stdout/stderr, and kill the entire
 * process tree on timeout. Spawn failures reject; normal exit and timeout resolve with structured state.
 */
export function runControlledProcess(
  command: string,
  args: readonly string[],
  options: ControlledProcessOptions,
): Promise<ControlledProcessResult> {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    return Promise.reject(new Error(`controlled process timeoutMs must be a positive finite number (got ${options.timeoutMs})`));
  }
  const cap = options.maxOutputChars ?? DEFAULT_CONTROLLED_OUTPUT_CAP;
  if (!Number.isFinite(cap) || cap < 0) {
    return Promise.reject(new Error(`controlled process maxOutputChars must be a non-negative finite number (got ${cap})`));
  }

  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        ...(options.env !== undefined ? { env: options.env } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      const next = appendTailCapped(stdout, chunk, cap, stdoutTruncated);
      stdout = next.value;
      stdoutTruncated = next.truncated;
    });
    child.stderr?.on('data', (chunk: string) => {
      const next = appendTailCapped(stderr, chunk, cap, stderrTruncated);
      stderr = next.value;
      stderrTruncated = next.truncated;
    });

    const settle = (result: ControlledProcessResult | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };

    let killing = false;

    const timer = setTimeout(() => {
      if (settled) return;
      killing = true;
      if (child.pid !== undefined) killProcessTree(child.pid);
      // Settle once the killed process is really gone (bounded): callers clean up its cwd right
      // after a timeout, which Windows refuses while the process still holds the directory.
      void waitForChildExit(child).then(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        settle({
          code: -1,
          stdout,
          stderr,
          timedOut: true,
          stdoutTruncated,
          stderrTruncated,
        });
      });
    }, options.timeoutMs);

    child.on('error', (error) => settle(error));
    child.on('close', (code) => {
      if (killing) return; // the timeout path settles once the killed process has exited
      settle({
        code: code ?? -1,
        stdout,
        stderr,
        timedOut: false,
        stdoutTruncated,
        stderrTruncated,
      });
    });
  });
}

/** Resolve once `child` has exited (immediately when it already has), bounded by `KILL_EXIT_WAIT_MS`. */
function waitForChildExit(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const deadline = setTimeout(resolve, KILL_EXIT_WAIT_MS);
    deadline.unref?.();
    child.once('exit', () => {
      clearTimeout(deadline);
      resolve();
    });
  });
}
