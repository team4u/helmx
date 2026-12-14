/**
 * Thin `@helmx/node` adapter over `@earendil-works/pi-durable/env/node` (`NodeExecutionEnv`).
 *
 * Delegates file I/O, streaming line/binary/directory readers, `StreamDecoder`, `LineScanner`,
 * error types, command execution, spill files, and timeout/signal handling to `NodeExecutionEnv`,
 * while preserving `@helmx/node`-specific guarantees:
 * - `AbortSignal`-based hardened API surface (bridged to `@earendil-works/chord/context`), with
 *   standard path ops routed through `withResolvedPath` and SDK reader handles returned directly;
 * - deterministic target-platform path resolution via `resolveTargetPath`;
 * - host shell probing via `@helmx/env-io` (`resolveHostShellConfig`), preventing Windows hosts
 *   from implicitly falling back into WSL;
 * - tolerant directory enumeration via `@helmx/env-io` (`openDirScanner` / `scanDirectory`): entries whose
 *   metadata cannot be read (e.g. `EINVAL` on Windows `C:\DumpStack.log.tmp`) are skipped instead of
 *   failing the whole listing as the SDK reader does;
 * - stripping managed identity/scope variables (`HELMX_TOKEN`, `HELMX_EXECUTION_SCOPE`) and
 *   case-safe Windows env-key normalization (`getShellEnv`).
 */

import { constants } from 'node:fs';
import { access, lstat, realpath } from 'node:fs/promises';
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context';
import {
  ExecutionError,
  FileError,
  err,
  ok,
  toError,
  type BinaryReader,
  type DirReader,
  type FileInfo,
  type Result,
  type ShellExecOptions as SdkShellExecOptions,
  type ShellExecResult,
  type ShellOutputInfo,
} from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import {
  applyUnsetEnv,
  classifyFileIoError,
  ensureNodeExecDirInPath,
  openDirScanner,
  resolveHostShellConfig,
  scanDirectory,
  setEnvEntry,
  writeHostFileAtomically,
  type DirScanFailure,
  type DirScanIo,
  type DirScanner,
  type ResolvedShellConfig,
  type ShellProbeIo,
} from '@helmx/env-io';
import { targetPlatformOf, type TargetPlatform } from '@helmx/protocol';
import { resolveTargetPath } from './target-path.js';

export type ShellExecOptions = Omit<SdkShellExecOptions, 'onOutput'> & {
  onOutput?: (text: string, info: ShellOutputInfo) => void;
};

/**
 * Standard `NodeExecutionEnv` file operations that require no node-daemon hardening beyond
 * `resolveTargetPath` (unlike `writeFile`, `openBinaryReader`, `listDir`, `openDirReader`,
 * `renameFile`, and `exec`, which live as hardened methods on `LocalExecutionEnv`).
 */
export type StandardPathFileOps = Pick<
  NodeExecutionEnv,
  | 'openTextLineReader'
  | 'readTextFile'
  | 'readTextLines'
  | 'appendFile'
  | 'truncateFile'
  | 'flushFile'
  | 'flushDir'
  | 'fileInfo'
  | 'canonicalPath'
  | 'exists'
  | 'createDir'
  | 'remove'
>;

const toContext = (signal?: AbortSignal): Context =>
  signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);

const toFileError = (failure: DirScanFailure): FileError =>
  new FileError(failure.code, failure.message, failure.path, failure.cause);

const wrapDirScanner = (scanner: DirScanner): DirReader => ({
  next: async (maxEntries, context) => {
    const page = await scanner.next(maxEntries, context.abortSignal);
    return page.ok ? ok(page.value) : err(toFileError(page.error));
  },
  close: () => scanner.close(),
});

/** Resolve host shell configuration wrapped as an `ExecutionError` Result. */
export async function getShellConfig(
  customShellPath: string | undefined,
  io?: ShellProbeIo,
): Promise<Result<ResolvedShellConfig, ExecutionError>> {
  const resolved = await resolveHostShellConfig(customShellPath, io);
  return resolved.ok ? ok(resolved.value) : err(new ExecutionError('shell_unavailable', resolved.message));
}

/**
 * Managed identity/scope variables stripped when inheriting host `process.env` into child
 * commands (`HELMX_TOKEN` is the node's own credential; `HELMX_EXECUTION_SCOPE` is per-invocation).
 * Explicit `baseEnv` (`shellEnv`) and caller `extraEnv` still override deliberately.
 */
const MANAGED_INHERIT_STRIP_UPPER = new Set(['HELMX_TOKEN', 'HELMX_EXECUTION_SCOPE']);

/** Returns true for managed identity/scope env keys (case-insensitive). */
export function isManagedHelmxEnvKey(key: string): boolean {
  return MANAGED_INHERIT_STRIP_UPPER.has(key.toUpperCase());
}

/**
 * Build the child process environment map: `inheritEnv` controls only the host `process.env` baseline
 * (stripped of managed keys); the daemon-injected `baseEnv` (`shellEnv`, e.g. `HELMX_HUB_URL`) is the node's
 * managed contract and is always merged, then caller `extraEnv` overrides both. Windows casing is deduplicated.
 *
 * `options.unsetEnv` (pipe processes only) removes every inherited host variable matching an exact name or
 * `*` glob pattern from the baseline right after inheritance and before `baseEnv` / `extraEnv` are overlaid,
 * so explicit env entries always win over the removal list (case-insensitive on `win32`, exact on POSIX).
 */
export function getShellEnv(
  baseEnv: NodeJS.ProcessEnv | undefined,
  extraEnv: Record<string, string> | undefined,
  inheritEnv = true,
  platform: NodeJS.Platform = process.platform,
  options: { unsetEnv?: readonly string[] } = {},
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (inheritEnv) {
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined || isManagedHelmxEnvKey(key)) continue;
      setEnvEntry(merged, key, value, platform);
    }
  }
  applyUnsetEnv(merged, options.unsetEnv, platform);
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue;
    setEnvEntry(merged, key, value, platform);
  }
  for (const [key, value] of Object.entries(extraEnv ?? {})) {
    if (value === undefined) continue;
    setEnvEntry(merged, key, value, platform);
  }
  return merged;
}

export interface LocalExecutionEnvOptions {
  cwd: string;
  shellPath?: string;
  shellEnv?: NodeJS.ProcessEnv;
  /**
   * Target platform identifier (defaults to `process.platform`): `win32` enables deterministic
   * POSIX-view normalization via `resolveTargetPath`. For test injection only.
   */
  platform?: string;
  /** Test-only override for host shell probing I/O. */
  shellProbeIo?: ShellProbeIo;
  /** Test injection hook: override directory scanning I/O (never passed in production). */
  dirScanIo?: DirScanIo;
}

export class LocalExecutionEnv {
  /** All local host environments share the same file namespace. */
  readonly id = 'node:local';
  cwd: string;
  readonly #shellPath?: string;
  readonly #shellEnv?: NodeJS.ProcessEnv;
  readonly #platform: TargetPlatform;
  readonly #shellProbeIo?: ShellProbeIo;
  readonly #dirScanIo?: DirScanIo;
  readonly #inner: NodeExecutionEnv;
  readonly #activeRunners = new Set<NodeExecutionEnv>();

  constructor(options: LocalExecutionEnvOptions) {
    this.cwd = options.cwd;
    this.#shellPath = options.shellPath;
    this.#shellEnv = options.shellEnv;
    this.#platform = targetPlatformOf(options.platform ?? process.platform);
    this.#shellProbeIo = options.shellProbeIo;
    this.#dirScanIo = options.dirScanIo;
    this.#inner = new NodeExecutionEnv({
      cwd: options.cwd,
      ...(options.shellPath === undefined ? {} : { shellPath: options.shellPath }),
    });
  }

  #resolvePath(path: string): Result<string, FileError> {
    return resolveTargetPath(this.cwd, path, this.#platform);
  }

  /** Resolve `path` via `resolveTargetPath` before delegating to a standard non-hardened `NodeExecutionEnv` op. */
  async withResolvedPath<T>(
    path: string,
    fn: (resolved: string, ops: StandardPathFileOps) => Promise<Result<T, FileError>>,
  ): Promise<Result<T, FileError>> {
    const resolution = this.#resolvePath(path);
    if (!resolution.ok) return resolution;
    return fn(resolution.value, this.#inner);
  }

  async absolutePath(path: string): Promise<Result<string, FileError>> {
    return this.#resolvePath(path);
  }

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    signal?: AbortSignal,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    if (signal?.aborted) return err(new ExecutionError('aborted', 'aborted'));

    let cwd: string;
    let originalCwd: string | undefined;
    if (options?.cwd !== undefined) {
      originalCwd = options.cwd;
      const resolution = this.#resolvePath(options.cwd);
      if (!resolution.ok) {
        return err(
          new ExecutionError(
            'spawn_error',
            `Invalid working directory: ${options.cwd}\n${resolution.error.message}\nCannot execute bash commands.`,
          ),
        );
      }
      cwd = resolution.value;
    } else if (this.#platform === 'win32') {
      originalCwd = this.cwd;
      const resolution = this.#resolvePath(this.cwd);
      if (!resolution.ok) {
        return err(
          new ExecutionError(
            'spawn_error',
            `Invalid session cwd: ${this.cwd}\n${resolution.error.message}\nCannot execute bash commands.`,
          ),
        );
      }
      cwd = resolution.value;
    } else {
      cwd = this.cwd;
    }

    let resolvedShellPath = this.#shellPath;
    if (typeof command === 'string') {
      const probePlatform = this.#shellProbeIo?.platform ?? process.platform;
      if (probePlatform === 'win32' || this.#shellPath !== undefined || this.#shellProbeIo !== undefined) {
        const shellConfig = await getShellConfig(this.#shellPath, this.#shellProbeIo);
        if (!shellConfig.ok) return shellConfig;
        resolvedShellPath = shellConfig.value.shell;
      }
    }

    try {
      await access(cwd, constants.F_OK);
    } catch (error) {
      const cause = toError(error);
      const origin =
        originalCwd !== undefined && this.#platform === 'win32' && originalCwd !== cwd
          ? ` (resolved from ${originalCwd})`
          : '';
      return err(
        new ExecutionError(
          'spawn_error',
          `Working directory does not exist: ${cwd}${origin}\nCannot execute bash commands.`,
          cause,
        ),
      );
    }

    const runner = new NodeExecutionEnv({
      cwd,
      ...(resolvedShellPath === undefined ? {} : { shellPath: resolvedShellPath }),
    });
    const inherit = options?.inheritEnv !== false;
    const mergedEnv = getShellEnv(this.#shellEnv, options?.env, inherit);
    const env = inherit ? (ensureNodeExecDirInPath(mergedEnv) as Record<string, string>) : mergedEnv;
    const userOnOutput = options?.onOutput;
    const sdkOptions: SdkShellExecOptions = {
      ...(options?.timeout === undefined ? {} : { timeout: options.timeout }),
      ...(options?.spill === undefined ? {} : { spill: options.spill }),
      ...(options?.window === undefined ? {} : { window: options.window }),
      env,
      inheritEnv: false,
      ...(userOnOutput === undefined
        ? {}
        : {
            onOutput: (text, _context, info) => {
              userOnOutput(text, info);
            },
          }),
    };
    this.#activeRunners.add(runner);
    try {
      return await runner.exec(command, sdkOptions, toContext(signal));
    } finally {
      this.#activeRunners.delete(runner);
    }
  }

  async openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    signal?: AbortSignal,
  ): Promise<Result<BinaryReader, FileError>> {
    return this.withResolvedPath(path, async (resolved) => {
      if (options?.noFollow === true) {
        let preLst: Awaited<ReturnType<typeof lstat>> | undefined;
        let preReal: string | undefined;
        try {
          preLst = await lstat(resolved);
          if (preLst.isSymbolicLink()) {
            return err(new FileError('invalid', `Refusing symbolic link under noFollow: ${resolved}`, resolved));
          }
          preReal = await realpath(resolved);
        } catch {
          // Missing/inaccessible paths surface through inner openBinaryReader with canonical FileError codes.
        }
        const result = await this.#inner.openBinaryReader(resolved, options, toContext(signal));
        if (!result.ok) return result;
        try {
          const postLst = await lstat(resolved);
          const postReal = await realpath(resolved);
          const infoR = await result.value.info(toContext(signal));
          if (
            postLst.isSymbolicLink() ||
            (preLst !== undefined && (postLst.dev !== preLst.dev || postLst.ino !== preLst.ino)) ||
            (preReal !== undefined && postReal !== preReal) ||
            !infoR.ok ||
            infoR.value.kind !== 'file' ||
            postLst.size !== infoR.value.size ||
            postLst.mtimeMs !== infoR.value.mtimeMs
          ) {
            await result.value.close(BACKGROUND_CONTEXT).catch(() => undefined);
            return err(
              new FileError('invalid', `Target changed or became symbolic link during noFollow open: ${resolved}`, resolved),
            );
          }
        } catch (verifyError) {
          await result.value.close(BACKGROUND_CONTEXT).catch(() => undefined);
          return err(
            verifyError instanceof FileError
              ? verifyError
              : toFileError(classifyFileIoError(verifyError, resolved, { includeEloop: true })),
          );
        }
        return result;
      }
      return this.#inner.openBinaryReader(resolved, options, toContext(signal));
    });
  }

  async writeFile(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<Result<void, FileError>> {
    return this.withResolvedPath(path, async (resolved) => {
      const written = await writeHostFileAtomically(
        resolved,
        content,
        signal === undefined ? undefined : { signal },
      );
      return written.ok ? ok(undefined) : err(toFileError(written.error));
    });
  }

  async renameFile(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<Result<void, FileError>> {
    const src = this.#resolvePath(sourcePath);
    if (!src.ok) return src;
    const dst = this.#resolvePath(destinationPath);
    if (!dst.ok) return dst;
    return this.#inner.renameFile(src.value, dst.value, toContext(signal));
  }

  async listDir(path: string, signal?: AbortSignal): Promise<Result<FileInfo[], FileError>> {
    return this.withResolvedPath(path, async (resolved) => {
      const scanned = await scanDirectory(resolved, signal, this.#dirScanIo);
      return scanned.ok ? ok(scanned.value) : err(toFileError(scanned.error));
    });
  }

  async openDirReader(path: string, signal?: AbortSignal): Promise<Result<DirReader, FileError>> {
    return this.withResolvedPath(path, async (resolved) => {
      const opened = await openDirScanner(resolved, signal, this.#dirScanIo);
      return opened.ok ? ok(wrapDirScanner(opened.value)) : err(toFileError(opened.error));
    });
  }

  async createTempDir(prefix: string | undefined, signal?: AbortSignal): Promise<Result<string, FileError>> {
    return this.#inner.createTempDir(prefix, toContext(signal));
  }

  async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    signal?: AbortSignal,
  ): Promise<Result<string, FileError>> {
    return this.#inner.createTempFile(options, toContext(signal));
  }

  hasActiveRunners(): boolean {
    return this.#activeRunners.size > 0;
  }

  /** Terminate all commands currently running in this environment (for shutdown only, never per-request). */
  async cleanup(): Promise<void> {
    const runners = [...this.#activeRunners];
    await Promise.all([
      this.#inner.cleanup(BACKGROUND_CONTEXT),
      ...runners.map((runner) => runner.cleanup(BACKGROUND_CONTEXT)),
    ]);
  }
}
