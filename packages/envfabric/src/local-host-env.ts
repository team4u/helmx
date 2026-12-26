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
import { pickDefinedFields, type BoundedFileReadResult, type FileCasResult, type ScopedFileReadOptions } from '@helmx/protocol'
import { NodeExecutionEnv, type NodeWatchOptions } from '@earendil-works/pi-durable/env/node'
import { hostFiles } from '@helmx/env-io/internal/host-files'
import {
  ensureExecOptionsNodePath,
  readLocalScopedFile,
  resolveHardenedShell,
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

export class LocalHostExecutionEnv extends NodeExecutionEnv implements ExecutionEnv {
  readonly #files
  readonly #options: Omit<LocalHostExecutionEnvOptions, 'cwd' | 'dirScanIo'>
  readonly #activeShellEnvs = new Set<NodeExecutionEnv>()

  constructor(options: LocalHostExecutionEnvOptions) {
    super({ cwd: options.cwd, ...pickDefinedFields(options, 'shellPath', 'shellEnv', 'watch') })
    this.#options = pickDefinedFields(options, 'shellPath', 'shellEnv', 'watch', 'shellProbeIo')
    this.#files = hostFiles((p, ctx: Context) => super.absolutePath(p, ctx), FileError, options.dirScanIo, {
      abortedMessage: 'Operation aborted', includeAbortName: true,
    })
  }

  async readScopedFile(path: string, options: ScopedFileReadOptions, context: Context): Promise<Result<BoundedFileReadResult, FileError>> {
    const resolved = await super.absolutePath(path, context)
    if (!resolved.ok) return resolved
    const root = await super.absolutePath(options.withinDir, context)
    if (!root.ok) return root
    if (context.abortSignal?.aborted) return err(new FileError('aborted', 'Operation aborted', path))
    return ok(readLocalScopedFile(resolved.value, { ...options, withinDir: root.value }, new TextDecoder('utf-8')))
  }

  override listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    return this.#files.listDir(path, context)
  }

  override openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    return this.#files.openDirReader(path, context)
  }

  override writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    return this.#files.writeFile(path, content, context)
  }

  writeFileCas(path: string, content: string, expectedSha256: string, context: Context): Promise<Result<FileCasResult, FileError>> {
    return this.#files.writeFileCas(path, content, expectedSha256, context)
  }

  override async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const execOptions = ensureExecOptionsNodePath(this.#options.shellEnv, options)
    const shellRes = await resolveHardenedShell(command, this.#options.shellPath, this.#options.shellProbeIo, context.abortSignal)
    if (!shellRes.ok) return err(new ExecutionError(shellRes.code, shellRes.message))
    if (shellRes.useDefault) return super.exec(command, execOptions, context)

    const runner = new NodeExecutionEnv({
      cwd: this.cwd,
      shellPath: shellRes.shellPath,
      ...pickDefinedFields(this.#options, 'shellEnv', 'watch'),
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
