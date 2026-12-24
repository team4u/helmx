/**
 * Hub local execution environment wrapper (`LocalHostExecutionEnv`) over pi-durable `NodeExecutionEnv`,
 * delegating atomic writes, tolerant directory scanning, PATH node-dir injection, and host shell
 * probing to shared `@helmx/env-io` hardening primitives.
 */
import type { Context } from '@earendil-works/chord/context'
import {
  ExecutionError,
  FileError,
  err,
  ok,
  type DirReader,
  type ExecutionEnv,
  type FileInfo,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
} from '@earendil-works/pi-durable/env'
import type { BoundedFileReadResult, FileCasResult, ScopedFileReadOptions } from '@helmx/protocol'
import { NodeExecutionEnv, type NodeWatchOptions } from '@earendil-works/pi-durable/env/node'
import {
  adaptDirScanner,
  ensureExecOptionsNodePath,
  openDirScanner,
  readLocalScopedFile,
  resolveHardenedShell,
  scanDirectory,
  writeHostFileAtomically,
  writeHostFileCas,
  type DirScanFailure,
  type DirScanIo,
  type ShellProbeIo,
} from '@helmx/env-io'

interface LocalHostExecutionEnvOptions {
  cwd: string
  shellPath?: string
  shellEnv?: NodeJS.ProcessEnv
  watch?: NodeWatchOptions
  shellProbeIo?: ShellProbeIo
  dirScanIo?: DirScanIo
}

const toFileError = (f: DirScanFailure): FileError => new FileError(f.code, f.message, f.path, f.cause)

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

  async readScopedFile(path: string, options: ScopedFileReadOptions, context: Context): Promise<Result<BoundedFileReadResult, FileError>> {
    const resolved = await super.absolutePath(path, context)
    if (!resolved.ok) return resolved
    const root = await super.absolutePath(options.withinDir, context)
    if (!root.ok) return root
    if (context.abortSignal?.aborted) return err(new FileError('aborted', 'Operation aborted', path))
    return ok(readLocalScopedFile(resolved.value, { ...options, withinDir: root.value }, new TextDecoder('utf-8')))
  }

  override async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    const resolved = await super.absolutePath(path, context)
    if (!resolved.ok) return resolved
    const scanned = await scanDirectory(resolved.value, context.abortSignal, this.#dirScanIo)
    return scanned.ok ? { ok: true, value: scanned.value } : err(toFileError(scanned.error))
  }

  override async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    const resolved = await super.absolutePath(path, context)
    if (!resolved.ok) return resolved
    const opened = await openDirScanner(resolved.value, context.abortSignal, this.#dirScanIo)
    return opened.ok ? { ok: true, value: adaptDirScanner<Context, FileError>(opened.value, toFileError) } : err(toFileError(opened.error))
  }

  override async writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    const resolved = await super.absolutePath(path, context)
    if (!resolved.ok) return resolved
    const written = await writeHostFileAtomically(resolved.value, content, {
      ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      abortedMessage: 'Operation aborted',
      includeAbortName: true,
    })
    return written.ok ? ok(undefined) : err(toFileError(written.error))
  }

  async writeFileCas(path: string, content: string, expectedSha256: string, context: Context): Promise<Result<FileCasResult, FileError>> {
    const resolved = await super.absolutePath(path, context)
    if (!resolved.ok) return resolved
    const written = await writeHostFileCas(resolved.value, content, expectedSha256, {
      signal: context.abortSignal,
      abortedMessage: 'Operation aborted',
      includeAbortName: true,
    })
    return written.ok ? written : err(toFileError(written.error))
  }

  override async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const execOptions = ensureExecOptionsNodePath(this.#shellEnv, options)
    const shellRes = await resolveHardenedShell(command, this.#explicitShellPath, this.#shellProbeIo, context.abortSignal)
    if (!shellRes.ok) return err(new ExecutionError(shellRes.code, shellRes.message))
    if (shellRes.useDefault) return super.exec(command, execOptions, context)

    const runner = new NodeExecutionEnv({
      cwd: this.cwd,
      shellPath: shellRes.shellPath,
      ...(this.#shellEnv === undefined ? {} : { shellEnv: this.#shellEnv }),
      ...(this.#watchOptions === undefined ? {} : { watch: this.#watchOptions }),
    })
    this.#activeShellEnvs.add(runner)
    try {
      return await runner.exec(command, execOptions, context)
    } finally {
      this.#activeShellEnvs.delete(runner)
    }
  }

  override async cleanup(context: Context): Promise<void> {
    await Promise.all([super.cleanup(context), ...[...this.#activeShellEnvs].map((r) => r.cleanup(context))])
  }
}

export const createLocalExecutionEnv = (options: LocalHostExecutionEnvOptions): LocalHostExecutionEnv =>
  new LocalHostExecutionEnv(options)
