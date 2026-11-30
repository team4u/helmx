/**
 * Hub local execution environment wrapper (`LocalHostExecutionEnv`):
 *
 * Reuses pi-durable `NodeExecutionEnv` for file reading, process-tree termination, incremental streaming
 * decoding, and spill-to-disk logic (preserving `id === 'node:local'` so it shares the file mutation queue
 * with `file-mutation-queue.ts`), while:
 * - overriding `writeFile` with `@helmx/env-io`'s `atomicWriteFile` (`mode: 'preserve'`, `followSymlinks: true`)
 *   so local and `@helmx/node` remote file writes share identical atomic replacement guarantees;
 * - overriding directory enumeration (`openDirReader` / `listDir`) on top of `@helmx/env-io`'s tolerant scanner
 *   instead of the SDK reader: the SDK fails the whole page when one entry's `lstat` fails with anything but
 *   `ENOENT` (Windows keeps `C:\DumpStack.log.tmp`, whose `lstat` fails with `EINVAL`, so browsing `C:\` failed
 *   outright); the scanner skips such entries and only reports failures of the directory handle itself. Paths are
 *   resolved through the SDK's own `absolutePath` (the lexical `resolvePath` every SDK method uses) and failures
 *   are mapped with the SDK's errno table, so target paths and error codes stay identical to the SDK reader;
 * - delegating pre-command shell resolution to `resolveHostShellConfig` in `@helmx/env-io` (discovers Winget /
 *   Scoop / non-standard Git Bash installs, skips WSL launchers, returns explicit `shell_unavailable`).
 */
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@earendil-works/chord/context'
import {
  ExecutionError,
  FileError,
  err,
  ok,
  toError,
  type DirReader,
  type ExecutionEnv,
  type FileInfo,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
} from '@earendil-works/pi-durable/env'
import { NodeExecutionEnv, type NodeWatchOptions } from '@earendil-works/pi-durable/env/node'
import {
  atomicWriteFile,
  openDirScanner,
  resolveHostShellConfig,
  scanDirectory,
  type DirScanFailure,
  type DirScanIo,
  type DirScanner,
  type ShellProbeIo,
} from '@helmx/env-io'

/** Align local path resolution with `NodeExecutionEnv` (`~`, `file://`, absolute/relative against `cwd`). */
function resolveLocalPath(cwd: string, targetPath: string): string {
  let normalized = targetPath
  if (normalized === '~') {
    normalized = homedir()
  } else if (
    normalized.startsWith('~/') ||
    (process.platform === 'win32' && normalized.startsWith('~\\'))
  ) {
    normalized = join(homedir(), normalized.slice(2))
  } else if (normalized.startsWith('file://')) {
    try {
      normalized = fileURLToPath(normalized)
    } catch {
      // Preserve malformed URLs as literal paths so OS errors map cleanly via `toLocalFileError`.
    }
  }
  return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized)
}

function toLocalFileError(error: unknown, fallbackPath: string): FileError {
  if (error instanceof FileError) return error
  const cause = toError(error)
  const nodeError =
    error instanceof Error && 'code' in error ? (error as NodeJS.ErrnoException) : undefined
  const path = typeof nodeError?.path === 'string' ? nodeError.path : fallbackPath
  if ((error as { name?: string } | null)?.name === 'AbortError') {
    return new FileError('aborted', cause.message, path, cause)
  }
  if (nodeError !== undefined) {
    switch (nodeError.code) {
      case 'ABORT_ERR':
        return new FileError('aborted', nodeError.message, path, cause)
      case 'ENOENT':
        return new FileError('not_found', nodeError.message, path, cause)
      case 'EACCES':
      case 'EPERM':
        return new FileError('permission_denied', nodeError.message, path, cause)
      case 'ENOTDIR':
        return new FileError('not_directory', nodeError.message, path, cause)
      case 'EISDIR':
        return new FileError('is_directory', nodeError.message, path, cause)
      case 'EINVAL':
      case 'ELOOP':
        return new FileError('invalid', nodeError.message, path, cause)
    }
  }
  return new FileError('unknown', cause.message, path, cause)
}

interface LocalHostExecutionEnvOptions {
  cwd: string
  shellPath?: string
  shellEnv?: NodeJS.ProcessEnv
  watch?: NodeWatchOptions
  /** Test injection hook: override host shell probe I/O (never passed in production). */
  shellProbeIo?: ShellProbeIo
  /** Test injection hook: override directory scanning I/O (never passed in production). */
  dirScanIo?: DirScanIo
}

/** Create a single deterministic `FileError` out of an SDK-free directory scan failure (codes are aligned). */
const toFileError = (failure: DirScanFailure): FileError =>
  new FileError(failure.code, failure.message, failure.path, failure.cause)

/** Adapt a `DirScanner` to the SDK `DirReader` contract (abort signal in, `FileError` out). */
const wrapDirScanner = (scanner: DirScanner): DirReader => ({
  next: async (maxEntries: number, context: Context) => {
    const page = await scanner.next(maxEntries, context.abortSignal)
    return page.ok ? { ok: true, value: page.value } : err(toFileError(page.error))
  },
  close: () => scanner.close(),
})

export class LocalHostExecutionEnv extends NodeExecutionEnv implements ExecutionEnv {
  readonly #explicitShellPath?: string
  readonly #shellEnv?: NodeJS.ProcessEnv
  readonly #watchOptions?: NodeWatchOptions
  readonly #shellProbeIo?: ShellProbeIo
  readonly #dirScanIo?: DirScanIo
  readonly #activeShellEnvs = new Set<NodeExecutionEnv>()

  constructor(options: LocalHostExecutionEnvOptions) {
    super({
      cwd: options.cwd,
      ...(options.shellPath === undefined ? {} : { shellPath: options.shellPath }),
      ...(options.shellEnv === undefined ? {} : { shellEnv: options.shellEnv }),
      ...(options.watch === undefined ? {} : { watch: options.watch }),
    })
    this.#explicitShellPath = options.shellPath
    this.#shellEnv = options.shellEnv
    this.#watchOptions = options.watch
    this.#shellProbeIo = options.shellProbeIo
    this.#dirScanIo = options.dirScanIo
  }

  override async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    // `absolutePath` is the SDK's lexical `resolvePath` (`~`, `file://`, relative to `cwd`): the same target every
    // other SDK file method uses, so no resolution logic is duplicated here.
    const resolved = await super.absolutePath(path, context)
    if (!resolved.ok) return resolved
    const scanned = await scanDirectory(resolved.value, context.abortSignal, this.#dirScanIo)
    return scanned.ok ? { ok: true, value: scanned.value } : err(toFileError(scanned.error))
  }

  override async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    const resolved = await super.absolutePath(path, context)
    if (!resolved.ok) return resolved
    const opened = await openDirScanner(resolved.value, context.abortSignal, this.#dirScanIo)
    return opened.ok ? { ok: true, value: wrapDirScanner(opened.value) } : err(toFileError(opened.error))
  }

  override async writeFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = resolveLocalPath(this.cwd, path)
    if (context.abortSignal?.aborted) {
      return err(new FileError('aborted', 'Operation aborted', resolved))
    }
    try {
      await atomicWriteFile(resolved, content, {
        mode: 'preserve',
        followSymlinks: true,
        ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      })
      return ok(undefined)
    } catch (error) {
      return err(toLocalFileError(error, resolved))
    }
  }

  override async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    // argv array executes the binary directly without shell resolution.
    if (typeof command !== 'string') {
      return super.exec(command, options, context)
    }
    const platform = this.#shellProbeIo?.platform ?? process.platform
    // On POSIX hosts without a custom shellPath or injected probe, behavior matches SDK defaults with zero extra probing.
    if (platform !== 'win32' && this.#explicitShellPath === undefined && this.#shellProbeIo === undefined) {
      return super.exec(command, options, context)
    }
    if (context.abortSignal?.aborted) {
      return err(new ExecutionError('aborted', 'aborted'))
    }
    const resolved = await resolveHostShellConfig(this.#explicitShellPath, this.#shellProbeIo)
    if (!resolved.ok) {
      return err(new ExecutionError('shell_unavailable', resolved.message))
    }
    if (context.abortSignal?.aborted) {
      return err(new ExecutionError('aborted', 'aborted'))
    }
    const runner = new NodeExecutionEnv({
      cwd: this.cwd,
      shellPath: resolved.value.shell,
      ...(this.#shellEnv === undefined ? {} : { shellEnv: this.#shellEnv }),
      ...(this.#watchOptions === undefined ? {} : { watch: this.#watchOptions }),
    })
    this.#activeShellEnvs.add(runner)
    try {
      return await runner.exec(command, options, context)
    } finally {
      this.#activeShellEnvs.delete(runner)
    }
  }

  override async cleanup(context: Context): Promise<void> {
    const runners = [...this.#activeShellEnvs]
    await Promise.all([
      super.cleanup(context),
      ...runners.map((runner) => runner.cleanup(context)),
    ])
  }
}

export function createLocalExecutionEnv(options: LocalHostExecutionEnvOptions): LocalHostExecutionEnv {
  return new LocalHostExecutionEnv(options)
}
