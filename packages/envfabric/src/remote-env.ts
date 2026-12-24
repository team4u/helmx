/**
 * Remote execution environment: translates `pi-durable` `ExecutionEnv` operations into
 * node-side `NodeEnvRpcFunctions` calls with bounded reconnect waits, cross-generation reader
 * guards, reference-counted exec output sinks, and explicit unknown-outcome transport errors.
 */
import { withAbortSignal, type Context } from '@earendil-works/chord/context'
import {
  ExecutionError,
  FileError,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  type FileChange,
  type FileInfo,
  type FileListing,
  type FileWatcher,
  type ListFilesOptions,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLineReader,
  type WatchTarget,
} from '@earendil-works/pi-durable/env'
import { HelmxError, type BoundedFileReadResult, type ScopedFileReadOptions, type EnvExecOutputEvent, type EnvWatchEvent, type FileCasResult, type NodeEnvRpcFunctions, type RpcEnvError, type RpcResult } from '@helmx/protocol'
import { ExecOutputHub } from './exec-output.js'
import { openRemoteWatch, type StopWatch } from './remote-watch.js'

export interface NodeRpcResolver {
  subscribeWatch?(nodeId: string, rpc: NodeEnvRpcFunctions, watchId: string, sink: (event?: EnvWatchEvent) => void): (() => void) | undefined
  getNodeEnvRpc(nodeId: string): NodeEnvRpcFunctions | undefined
  waitForNodeOnline?(nodeId: string, context: Context): Promise<NodeEnvRpcFunctions | undefined>
  addOutputSink?(nodeId: string, sink: (event: EnvExecOutputEvent) => void): void
  removeOutputSink?(nodeId: string, sink: (event: EnvExecOutputEvent) => void): void
}

export interface RemoteExecutionEnvOptions {
  nodeId: string
  cwd: string
  rpcWaitTimeoutMs?: number
}

const DEFAULT_RPC_WAIT_TIMEOUT_MS = 30_000
const VOID_OK: Result<void, FileError> = { ok: true, value: undefined }
let execSeq = 0

const fileError = (error: RpcEnvError, path?: string): FileError =>
  new FileError(error.code as FileError['code'], error.message, path)

const execErrorFromRpc = (error: RpcEnvError): ExecutionError => {
  const e = new ExecutionError(error.code as ExecutionError['code'], error.message)
  if (error.spillPath !== undefined) e.spillPath = error.spillPath
  return e
}

const unwrapFile = <T>(result: RpcResult<T>, path?: string): Result<T, FileError> =>
  result.ok ? { ok: true, value: result.value } : { ok: false, error: fileError(result.error, path) }

const lostMessage = (nodeId: string, error: unknown): string =>
  `node ${nodeId} connection lost; operation outcome unknown (not auto-retried): ${error instanceof Error ? error.message : String(error)}`

export class RemoteExecutionEnv implements ExecutionEnv {
  readonly id: string
  cwd: string
  readonly #resolver: NodeRpcResolver
  readonly #outputHub: ExecOutputHub
  readonly #nodeId: string
  readonly #rpcWaitTimeoutMs: number
  readonly #watches = new Set<StopWatch>()
  #sinkRegistered = false
  #liveExecsWithOutput = 0

  constructor(resolver: NodeRpcResolver, options: RemoteExecutionEnvOptions, outputHub = new ExecOutputHub()) {
    this.#resolver = resolver
    this.cwd = options.cwd
    this.id = `remote:${options.nodeId}`
    this.#nodeId = options.nodeId
    this.#outputHub = outputHub
    this.#rpcWaitTimeoutMs = options.rpcWaitTimeoutMs ?? DEFAULT_RPC_WAIT_TIMEOUT_MS
  }

  #acquireSink(): void {
    this.#liveExecsWithOutput += 1
    if (!this.#sinkRegistered && this.#resolver.addOutputSink !== undefined) {
      this.#resolver.addOutputSink(this.#nodeId, this.onEnvExecOutput)
      this.#sinkRegistered = true
    }
  }

  #releaseSink(): void {
    this.#liveExecsWithOutput = Math.max(0, this.#liveExecsWithOutput - 1)
    if (this.#liveExecsWithOutput === 0 && this.#sinkRegistered) {
      this.#resolver.removeOutputSink?.(this.#nodeId, this.onEnvExecOutput)
      this.#sinkRegistered = false
    }
  }

  get onEnvExecOutput(): (event: EnvExecOutputEvent) => void {
    return this.#outputHub.onEnvExecOutput
  }

  get outputHub(): ExecOutputHub {
    return this.#outputHub
  }

  async #rpc(context: Context): Promise<NodeEnvRpcFunctions> {
    const rpc = this.#resolver.getNodeEnvRpc(this.#nodeId)
    if (rpc !== undefined) return rpc
    if (this.#resolver.waitForNodeOnline !== undefined) {
      const restored = await this.#resolver.waitForNodeOnline(this.#nodeId, context)
      if (restored !== undefined) return restored
      throw new Error(`cancelled while waiting for node ${this.#nodeId} to come online`)
    }
    throw new Error(`node ${this.#nodeId} is offline`)
  }

  #isCurrentRpc(rpc: NodeEnvRpcFunctions): boolean {
    return this.#resolver.getNodeEnvRpc(this.#nodeId) === rpc
  }

  #staleReaderError(path: string): FileError {
    return new FileError(
      'unknown',
      `node ${this.#nodeId} connection was replaced; reader handle's generation has ended (must not be reused across generations): ${path}`,
      path,
    )
  }

  async #rpcBounded(context: Context): Promise<NodeEnvRpcFunctions> {
    const child = new AbortController()
    const parent = context.abortSignal
    const onParentAbort = () => child.abort(parent?.reason)
    if (parent?.aborted) child.abort(parent.reason)
    else parent?.addEventListener('abort', onParentAbort, { once: true })
    const rpcPromise = this.#rpc(withAbortSignal(child.signal, context))
    rpcPromise.catch(() => undefined)
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        rpcPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            child.abort()
            reject(new HelmxError(
              'node_offline',
              `node ${this.#nodeId} is offline; reconnect wait exceeded ${this.#rpcWaitTimeoutMs}ms (file operations do not wait unboundedly)`,
              409,
              { nodeId: this.#nodeId },
            ))
          }, this.#rpcWaitTimeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    }
  }

  async #call<T>(fn: (rpc: NodeEnvRpcFunctions) => Promise<RpcResult<T>>, context: Context, path?: string): Promise<Result<T, FileError>> {
    const rpc = await this.#rpcBounded(context)
    try {
      return unwrapFile(await fn(rpc), path)
    } catch (error) {
      if (context.abortSignal?.aborted) throw error
      throw new Error(lostMessage(this.#nodeId, error))
    }
  }

  async #callVoid(fn: (rpc: NodeEnvRpcFunctions) => Promise<RpcResult<unknown>>, context: Context, path?: string): Promise<Result<void, FileError>> {
    const r = await this.#call(fn, context, path)
    return r.ok ? VOID_OK : r
  }

  /** Open a generation-guarded remote reader handle and provide a shared `call`/`close` helper. */
  async #openReader<THandle>(
    context: Context,
    path: string,
    open: (rpc: NodeEnvRpcFunctions) => Promise<RpcResult<{ readerId: string }>>,
    closeRpc: (rpc: NodeEnvRpcFunctions, readerId: string) => Promise<unknown>,
    build: (
      rpc: NodeEnvRpcFunctions,
      readerId: string,
      call: <T>(fn: () => Promise<RpcResult<T>>, respectAbort?: boolean) => Promise<Result<T, FileError>>,
      close: () => Promise<void>,
    ) => THandle,
  ): Promise<Result<THandle, FileError>> {
    const rpc = await this.#rpcBounded(context)
    let readerId: string
    try {
      const opened = await open(rpc)
      if (!opened.ok) return unwrapFile(opened, path)
      readerId = opened.value.readerId
    } catch (error) {
      if (context.abortSignal?.aborted) throw error
      throw new Error(lostMessage(this.#nodeId, error))
    }
    const call = async <T>(fn: () => Promise<RpcResult<T>>, respectAbort = false): Promise<Result<T, FileError>> => {
      if (!this.#isCurrentRpc(rpc)) return { ok: false, error: this.#staleReaderError(path) }
      try {
        return unwrapFile(await fn(), path)
      } catch (error) {
        if (respectAbort && context.abortSignal?.aborted) throw error
        throw new Error(lostMessage(this.#nodeId, error))
      }
    }
    const close = async (): Promise<void> => {
      try { if (this.#isCurrentRpc(rpc)) await closeRpc(rpc, readerId) } catch { /* reclaimed on disconnect */ }
    }
    return { ok: true, value: build(rpc, readerId, call, close) }
  }

  // ---- FileSystem -----------------------------------------------------------

  absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.#call((r) => r.envAbsolutePath({ path, cwd: this.cwd }), context, path)
  }
  joinPath(parts: string[], context: Context): Promise<Result<string, FileError>> {
    return this.#call((r) => r.envJoinPath({ parts, cwd: this.cwd }), context)
  }
  readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.#call((r) => r.envReadTextFile({ path, cwd: this.cwd }), context, path)
  }
  readScopedFile(path: string, options: ScopedFileReadOptions, context: Context): Promise<Result<BoundedFileReadResult, FileError>> {
    return this.#call((r) => r.envReadScopedFile({ path, ...options }), context, path)
  }
  readTextLines(path: string, options: { maxLines?: number } | undefined, context: Context): Promise<Result<string[], FileError>> {
    return this.#call((r) => r.envReadTextLines({ path, maxLines: options?.maxLines, cwd: this.cwd }), context, path)
  }
  fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    return this.#call((r) => r.envFileInfo({ path, cwd: this.cwd }), context, path)
  }
  listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    return this.#call((r) => r.envListDir({ path, cwd: this.cwd }), context, path)
  }
  canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.#call((r) => r.envCanonicalPath({ path, cwd: this.cwd }), context, path)
  }
  exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    return this.#call((r) => r.envExists({ path, cwd: this.cwd }), context, path)
  }
  createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
    return this.#call((r) => r.envCreateTempDir({ prefix, cwd: this.cwd }), context)
  }
  createTempFile(options: { prefix?: string; suffix?: string } | undefined, context: Context): Promise<Result<string, FileError>> {
    return this.#call((r) => r.envCreateTempFile({ prefix: options?.prefix, suffix: options?.suffix, cwd: this.cwd }), context)
  }
  truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
    return this.#callVoid((r) => r.envTruncateFile({ path, size, cwd: this.cwd }), context, path)
  }
  flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
    return this.#callVoid((r) => r.envFlushFile({ path, cwd: this.cwd }), context, path)
  }
  flushDir(path: string, context: Context): Promise<Result<void, FileError>> {
    return this.#callVoid((r) => r.envFlushDir({ path, cwd: this.cwd }), context, path)
  }
  renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
    return this.#callVoid((r) => r.envRenameFile({ sourcePath, destinationPath, cwd: this.cwd }), context, sourcePath)
  }
  createDir(path: string, options: { recursive?: boolean } | undefined, context: Context): Promise<Result<void, FileError>> {
    return this.#callVoid((r) => r.envCreateDir({ path, recursive: options?.recursive, cwd: this.cwd }), context, path)
  }
  remove(path: string, options: { recursive?: boolean; force?: boolean } | undefined, context: Context): Promise<Result<void, FileError>> {
    return this.#callVoid((r) => r.envRemove({ path, recursive: options?.recursive, force: options?.force, cwd: this.cwd }), context, path)
  }

  async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    const r = await this.#call((rpc) => rpc.envReadBinaryFile({ path, cwd: this.cwd }), context, path)
    return r.ok ? { ok: true, value: new Uint8Array(Buffer.from(r.value.base64, 'base64')) } : r
  }

  writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    return this.#write(path, content, false, context)
  }

  writeFileCas(path: string, content: string, expectedSha256: string, context: Context): Promise<Result<FileCasResult, FileError>> {
    return this.#call((rpc) => rpc.envWriteFileCas({ path, content, expectedSha256, cwd: this.cwd }), context, path)
  }

  appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    return this.#write(path, content, true, context)
  }

  #write(path: string, content: string | Uint8Array, append: boolean, context: Context): Promise<Result<void, FileError>> {
    const payload = typeof content === 'string'
      ? { content, encoding: 'utf8' as const }
      : { content: Buffer.from(content).toString('base64'), encoding: 'base64' as const }
    return this.#callVoid(
      (rpc) => (append ? rpc.envAppendFile : rpc.envWriteFile)({ path, ...payload, cwd: this.cwd }),
      context,
      path,
    )
  }

  async listFiles(path: string, _options: ListFilesOptions | undefined, context: Context): Promise<Result<FileListing, FileError>> {
    const r = await this.#call((rpc) => rpc.envListFiles({ path, cwd: this.cwd }), context, path)
    return r.ok ? { ok: true, value: { entries: r.value.entries, truncated: r.value.truncated } } : r
  }

  openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
    return this.#openReader(
      context,
      path,
      (rpc) => rpc.envOpenTextLineReader({ path, cwd: this.cwd }),
      (rpc, readerId) => rpc.envTextReaderClose({ readerId }),
      (rpc, readerId, call, close) => ({
        readLine: async () => {
          const read = await call(() => rpc.envTextReaderRead({ readerId }), true)
          return read.ok ? { ok: true, value: read.value ?? undefined } : read
        },
        close,
      }),
    )
  }

  openBinaryReader(path: string, options: { noFollow?: boolean } | undefined, context: Context): Promise<Result<BinaryReader, FileError>> {
    return this.#openReader(
      context,
      path,
      (rpc) => rpc.envOpenBinaryReader({ path, noFollow: options?.noFollow, cwd: this.cwd }),
      (rpc, readerId) => rpc.envBinaryReaderClose({ readerId }),
      (rpc, readerId, call, close) => ({
        info: () => call(() => rpc.envBinaryReaderInfo({ readerId })),
        read: (offset: number, length: number) =>
          call(() => rpc.envBinaryReaderRead({ readerId, offset, length })).then((r) =>
            r.ok ? { ok: true, value: new Uint8Array(Buffer.from(r.value.base64, 'base64')) } : r,
          ),
        scanLines: (scan: { startLine: number; endLine?: number }) =>
          call(() => rpc.envBinaryReaderScanLines({ readerId, ...scan })),
        close,
      }),
    )
  }

  openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    return this.#openReader(
      context,
      path,
      (rpc) => rpc.envOpenDirReader({ path, cwd: this.cwd }),
      (rpc, readerId) => rpc.envDirReaderClose({ readerId }),
      (rpc, readerId, call, close) => ({
        next: (maxEntries: number) => call(() => rpc.envDirReaderNext({ readerId, maxEntries })),
        close,
      }),
    )
  }

  async watch(targets: readonly WatchTarget[], onChange: (change: FileChange) => void, context: Context): Promise<Result<FileWatcher, FileError>> {
    return openRemoteWatch(this.#resolver, this.#nodeId, this.cwd, this.#rpcWaitTimeoutMs, this.#watches,
      ctx => this.#rpc(ctx), targets, onChange, context)
  }

  async cleanup(_context: Context): Promise<void> {
    await Promise.all([...this.#watches].map(stop => stop()))
    this.#liveExecsWithOutput = 0
    if (this.#sinkRegistered) {
      this.#resolver.removeOutputSink?.(this.#nodeId, this.onEnvExecOutput)
      this.#sinkRegistered = false
    }
  }

  // ---- Shell -----------------------------------------------------------------

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    if (context.abortSignal?.aborted) return { ok: false, error: new ExecutionError('aborted', 'Command aborted') }
    let rpc: NodeEnvRpcFunctions
    try {
      rpc = await this.#rpc(context)
    } catch {
      return {
        ok: false,
        error: context.abortSignal?.aborted
          ? new ExecutionError('aborted', 'cancelled while waiting for node to come online')
          : new ExecutionError('unknown', `node ${this.#nodeId} is offline`),
      }
    }
    const execId = `exec-${++execSeq}-${Math.random().toString(36).slice(2, 8)}`
    const onOutput = options?.onOutput
    if (onOutput !== undefined) {
      this.#acquireSink()
      this.#outputHub.subscribe(execId, (ev) => {
        onOutput(ev.text, context, { stream: ev.stream, ...(ev.skipped === undefined ? {} : { skipped: ev.skipped }) })
      })
    }
    const signal = context.abortSignal
    const onAbort = () => { void rpc.envAbortExec(execId).catch(() => undefined) }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await rpc.envExec({
        execId,
        command,
        cwd: options?.cwd ?? this.cwd,
        ...(options?.env === undefined ? {} : { env: options.env }),
        ...(options?.inheritEnv === undefined ? {} : { inheritEnv: options.inheritEnv }),
        ...(options?.timeout === undefined ? {} : { timeout: options.timeout }),
        ...(options?.spill === undefined ? {} : { spill: options.spill }),
        ...(options?.window === undefined ? {} : { window: options.window }),
      })
      if (context.abortSignal?.aborted) return { ok: false, error: new ExecutionError('aborted', 'Command aborted') }
      if (result.ok) {
        return {
          ok: true,
          value: {
            exitCode: result.value.exitCode,
            ...(result.value.spillPath === undefined ? {} : { spillPath: result.value.spillPath }),
          },
        }
      }
      return { ok: false, error: execErrorFromRpc(result.error) }
    } catch (error) {
      if (context.abortSignal?.aborted) return { ok: false, error: new ExecutionError('aborted', 'Command aborted') }
      return { ok: false, error: new ExecutionError('unknown', lostMessage(this.#nodeId, error)) }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this.#outputHub.unsubscribe(execId)
      if (onOutput !== undefined) this.#releaseSink()
    }
  }

  async abortExec(execId: string, context: Context): Promise<void> {
    await (await this.#rpc(context)).envAbortExec(execId)
  }
}
