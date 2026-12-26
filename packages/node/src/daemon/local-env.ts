/**
 * Thin `@helmx/node` adapter over `NodeExecutionEnv`, reusing shared hardening primitives
 * from `@helmx/env-io` (shell probing, managed-env stripping, tolerant dir scan, `noFollow`).
 */
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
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
  type ShellExecOptions,
  type ShellExecResult,
} from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import {
  adaptDirScanner,
  buildChildShellEnv,
  ensureNodeExecDirInPath,
  openDirScanner,
  openNoFollowVerified,
  resolveHardenedShell,
  resolveHostShellConfig,
  scanDirectory,
  writeHostFileAtomically,
  writeHostFileCas,
  type DirScanFailure,
  type DirScanIo,
  type ResolvedShellConfig,
  type ShellProbeIo,
} from '@helmx/env-io';
import { pickDefinedFields, targetPlatformOf, type FileCasResult, type TargetPlatform } from '@helmx/protocol';
import { resolveTargetPath } from './target-path.js';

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

const toFileError = (f: DirScanFailure): FileError => new FileError(f.code, f.message, f.path, f.cause);

/** Resolve host shell configuration wrapped as an `ExecutionError` Result. */
export async function getShellConfig(
  customShellPath: string | undefined,
  io?: ShellProbeIo,
): Promise<Result<ResolvedShellConfig, ExecutionError>> {
  const resolved = await resolveHostShellConfig(customShellPath, io);
  return resolved.ok ? ok(resolved.value) : err(new ExecutionError('shell_unavailable', resolved.message));
}

export interface LocalExecutionEnvOptions {
  cwd: string;
  shellPath?: string;
  shellEnv?: NodeJS.ProcessEnv;
  platform?: string;
  shellProbeIo?: ShellProbeIo;
  dirScanIo?: DirScanIo;
}

export class LocalExecutionEnv {
  readonly id = 'node:local';
  cwd: string;
  readonly #options: Pick<LocalExecutionEnvOptions, 'shellPath' | 'shellEnv' | 'shellProbeIo' | 'dirScanIo'>;
  readonly #platform: TargetPlatform;
  readonly #inner: NodeExecutionEnv;
  readonly #activeRunners = new Set<NodeExecutionEnv>();

  constructor(options: LocalExecutionEnvOptions) {
    this.cwd = options.cwd;
    this.#options = pickDefinedFields(options, 'shellPath', 'shellEnv', 'shellProbeIo', 'dirScanIo');
    this.#platform = targetPlatformOf(options.platform ?? process.platform);
    this.#inner = new NodeExecutionEnv({ cwd: options.cwd, ...pickDefinedFields(options, 'shellPath') });
  }

  // Watch targets have their own validation. Regular file operations must resolve target paths first.
  get session(): Pick<NodeExecutionEnv, 'watch' | 'createTempDir' | 'createTempFile'> {
    return this.#inner;
  }

  #resolvePath(path: string): Result<string, FileError> {
    return resolveTargetPath(this.cwd, path, this.#platform);
  }

  async withResolvedPath<T>(
    path: string,
    fn: (resolved: string, ops: StandardPathFileOps) => Promise<Result<T, FileError>>,
  ): Promise<Result<T, FileError>> {
    const r = this.#resolvePath(path);
    return r.ok ? fn(r.value, this.#inner) : r;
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

    const explicitCwd = options?.cwd !== undefined;
    const rawCwd = explicitCwd ? options.cwd! : this.cwd;
    let cwd = rawCwd;
    if (explicitCwd || this.#platform === 'win32') {
      const resolved = this.#resolvePath(rawCwd);
      if (!resolved.ok) {
        const label = explicitCwd ? 'working directory' : 'session cwd';
        return err(new ExecutionError('spawn_error', `Invalid ${label}: ${rawCwd}\n${resolved.error.message}\nCannot execute bash commands.`));
      }
      cwd = resolved.value;
    }

    const shellRes = await resolveHardenedShell(command, this.#options.shellPath, this.#options.shellProbeIo, signal);
    if (!shellRes.ok) return err(new ExecutionError(shellRes.code, shellRes.message));

    try {
      await access(cwd, constants.F_OK);
    } catch (error) {
      const origin = this.#platform === 'win32' && rawCwd !== cwd ? ` (resolved from ${rawCwd})` : '';
      return err(new ExecutionError('spawn_error', `Working directory does not exist: ${cwd}${origin}\nCannot execute bash commands.`, toError(error)));
    }

    const runner = new NodeExecutionEnv({ cwd, ...(shellRes.shellPath === undefined ? {} : { shellPath: shellRes.shellPath }) });
    const inherit = options?.inheritEnv !== false;
    const mergedEnv = buildChildShellEnv(this.#options.shellEnv, options?.env, inherit);
    const env = inherit ? (ensureNodeExecDirInPath(mergedEnv) as Record<string, string>) : mergedEnv;
    const sdkOptions: ShellExecOptions = {
      ...pickDefinedFields(options ?? {}, 'timeout', 'spill', 'window', 'onOutput'),
      env,
      inheritEnv: false,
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
      const ctx = toContext(signal);
      if (options?.noFollow !== true) return this.#inner.openBinaryReader(resolved, options, ctx);
      return openNoFollowVerified(resolved, {
        open: () => this.#inner.openBinaryReader(resolved, options, ctx),
        info: (reader) => reader.info(ctx),
        close: (reader) => reader.close(BACKGROUND_CONTEXT),
        makeError: (code, message, p, cause) => new FileError(code, message, p, cause),
        isFileError: (e): e is FileError => e instanceof FileError,
      });
    });
  }

  async writeFile(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<Result<void, FileError>> {
    return this.withResolvedPath(path, async (resolved) => {
      const written = await writeHostFileAtomically(resolved, content, signal === undefined ? undefined : { signal });
      return written.ok ? ok(undefined) : err(toFileError(written.error));
    });
  }

  async writeFileCas(path: string, content: string | Uint8Array, expectedSha256: string): Promise<Result<FileCasResult, FileError>> {
    return this.withResolvedPath(path, async (resolved) => {
      const written = await writeHostFileCas(resolved, content, expectedSha256);
      return written.ok ? written : err(toFileError(written.error));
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
      const scanned = await scanDirectory(resolved, signal, this.#options.dirScanIo);
      return scanned.ok ? ok(scanned.value) : err(toFileError(scanned.error));
    });
  }

  async openDirReader(path: string, signal?: AbortSignal): Promise<Result<DirReader, FileError>> {
    return this.withResolvedPath(path, async (resolved) => {
      const opened = await openDirScanner(resolved, signal, this.#options.dirScanIo);
      return opened.ok ? ok(adaptDirScanner(opened.value, toFileError)) : err(toFileError(opened.error));
    });
  }

  hasActiveRunners(): boolean {
    return this.#activeRunners.size > 0;
  }

  async cleanup(): Promise<void> {
    await Promise.all([
      this.#inner.cleanup(BACKGROUND_CONTEXT),
      ...[...this.#activeRunners].map((runner) => runner.cleanup(BACKGROUND_CONTEXT)),
    ]);
  }
}
