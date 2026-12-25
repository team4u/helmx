/**
 * Standard ACP newline-delimited JSON-RPC 2.0 transport over `PipeProcessHandle`
 * with 16 MiB single-frame ceiling, request/response correlation, and bounded redacted stderr capture.
 */
import { HelmxError, errorMessageOf, isJsonObject, type PipeProcessHandle } from '@helmx/protocol'
import { ByteLineFramer } from '../terminal/byte-lines.js'
import { ACP_JSONRPC_MAX_LINE_BYTES } from './contracts.js'

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

interface TransportHandlers {
  onNotification?: (method: string, params: unknown) => void
  onRequest?: (method: string, params: unknown) => Promise<unknown>
  onClose?: (err?: Error) => void
}

export interface AcpTransportOptions extends TransportHandlers {
  pipe: PipeProcessHandle
  maxLineBytes?: number
  redact?: (text: string) => string
}

/** Bound process exit and cancellation drains without leaving timers on early settlement. */
export async function drainUntil<T>(pending: Promise<T>, timeoutMs: number): Promise<T | void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([pending, deadline])
  } finally {
    clearTimeout(timer)
  }
}

interface PendingRpc {
  method: string
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  cleanup: () => void
}

const MAX_STDERR_BYTES = 16 * 1024

export class AcpJsonRpcTransport {
  private readonly pipe: PipeProcessHandle
  private readonly maxLineBytes: number
  private readonly redact: (text: string) => string
  private onNotification: TransportHandlers['onNotification']
  private onRequest: TransportHandlers['onRequest']
  private onClose: TransportHandlers['onClose']

  private nextId = 1
  private readonly pending = new Map<number | string, PendingRpc>()
  private readonly framer: ByteLineFramer
  private stderrBuf = ''
  private closeError: Error | undefined

  constructor(options: AcpTransportOptions) {
    this.pipe = options.pipe
    this.maxLineBytes = options.maxLineBytes ?? ACP_JSONRPC_MAX_LINE_BYTES
    this.framer = new ByteLineFramer(this.maxLineBytes, 'stop')
    this.redact = options.redact ?? ((text) => text)
    this.setHandlers(options)

    this.pipe.stdout.on('data', this.handleStdoutChunk)
    this.pipe.stdout.on('error', this.handleStreamError)
    this.pipe.stderr.on('data', this.handleStderrChunk)
    this.pipe.stderr.on('error', () => {})
    this.pipe.stdin.on('error', this.handleStreamError)

    void this.pipe.exited.then(
      (exit) => {
        if (this.isClosed) return
        const stderrTail = this.getStderrTail()
        this.failAndClose(
          new HelmxError(
            'acp_process_exited',
            `ACP process exited unexpectedly (code=${String(exit.exitCode)}, signal=${String(exit.signal)})${stderrTail ? `: ${stderrTail}` : ''}`,
            502,
            { exitCode: exit.exitCode, signal: exit.signal },
          ),
          false,
        )
      },
      (err) => {
        if (this.isClosed) return
        const wrapped =
          err instanceof HelmxError
            ? err
            : new HelmxError('acp_transport_error', `ACP process transport failed: ${this.safeRedact(errorMessageOf(err))}`, 502)
        this.failAndClose(wrapped, false)
      },
    )
  }

  get isClosed(): boolean {
    return this.closeError !== undefined
  }

  get pipeHandle(): PipeProcessHandle {
    return this.pipe
  }

  setHandlers({ onNotification, onRequest, onClose }: TransportHandlers): void {
    this.onNotification = onNotification
    this.onRequest = onRequest
    this.onClose = onClose
  }

  getStderrTail(): string {
    const trimmed = this.stderrBuf.trim()
    return trimmed ? this.safeRedact(trimmed) : ''
  }

  request(method: string, params?: unknown, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown> {
    if (this.closeError) return Promise.reject(this.closeError)
    if (opts?.signal?.aborted) return Promise.reject(new HelmxError('aborted', `ACP request '${method}' aborted`, 499))

    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const { signal, timeoutMs } = opts ?? {}
      const onAbort = () => this.takePending(id)?.reject(new HelmxError('aborted', `ACP request '${method}' aborted`, 499, { method }))
      const timer = timeoutMs && timeoutMs > 0 ? setTimeout(() => {
        this.takePending(id)?.reject(new HelmxError('acp_rpc_timeout', `ACP JSON-RPC request '${method}' timed out after ${timeoutMs}ms`, 504, { method, timeoutMs }))
      }, timeoutMs) : undefined
      timer?.unref?.()
      this.pending.set(id, { method, resolve, reject, cleanup: () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      } })
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        this.writeFrame({ id, method, params })
      } catch (err) {
        this.takePending(id)
        reject(err instanceof Error ? err : new HelmxError('acp_transport_error', this.redact(errorMessageOf(err)), 502))
      }
    })
  }

  private takePending(id: number | string): PendingRpc | undefined {
    const entry = this.pending.get(id)
    if (this.pending.delete(id)) entry?.cleanup()
    return entry
  }

  notify(method: string, params?: unknown): void {
    this.safeReply({ method, params })
  }

  close(): void {
    this.failAndClose(new HelmxError('acp_transport_closed', 'ACP transport closed', 502), true)
  }

  async waitForExit(timeoutMs = 2_000): Promise<void> {
    await drainUntil(this.pipe.exited.catch(() => undefined), timeoutMs)
  }

  private safeRedact(text: string): string {
    try {
      return this.redact(text)
    } catch {
      return text
    }
  }

  private writeFrame(frame: Record<string, unknown>): void {
    const serialized = `${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`
    if (Buffer.byteLength(serialized, 'utf8') > this.maxLineBytes) {
      throw new HelmxError('acp_frame_too_large', `Outbound ACP JSON-RPC frame exceeds ${this.maxLineBytes} bytes`, 413)
    }
    this.pipe.stdin.write(serialized, 'utf8')
  }

  private readonly handleStderrChunk = (chunk: Buffer | string): void => {
    this.stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (this.stderrBuf.length > MAX_STDERR_BYTES) this.stderrBuf = this.stderrBuf.slice(this.stderrBuf.length - MAX_STDERR_BYTES)
  }

  private readonly handleStreamError = (err: unknown): void => {
    this.failAndClose(new HelmxError('acp_transport_error', `ACP stdio stream error: ${this.redact(errorMessageOf(err))}`, 502), true)
  }

  private failFrameTooLarge(): void {
    this.failAndClose(
      new HelmxError('acp_frame_too_large', `Inbound ACP JSON-RPC frame exceeded maximum size (${this.maxLineBytes} bytes)`, 502, { maxLineBytes: this.maxLineBytes }),
      true,
    )
  }

  private readonly handleStdoutChunk = (rawChunk: Buffer | string): void => {
    if (this.isClosed) return
    const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk
    this.framer.push(chunk, (line) => {
      if (line.length) this.dispatchLine(Buffer.from(line.buffer, line.byteOffset, line.length).toString('utf8'))
    }, () => this.failFrameTooLarge())
  }

  private dispatchLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return
    }
    if (!isJsonObject(parsed)) return
    const { id, method, params, error, result } = parsed
    const hasId = typeof id === 'number' || typeof id === 'string'
    const hasMethod = typeof method === 'string' && method.length > 0

    if (hasId && !hasMethod) {
      const entry = this.takePending(id)
      if (!entry) return

      if (error && typeof error === 'object') {
        const rpcErr = error as Partial<JsonRpcErrorObject>
        const errMsg = this.redact(typeof rpcErr.message === 'string' ? rpcErr.message : 'ACP JSON-RPC error')
        entry.reject(
          new HelmxError('acp_rpc_error', `ACP '${entry.method}' failed (${String(rpcErr.code ?? -32000)}): ${errMsg}`, 502, {
            method: entry.method,
            rpcCode: rpcErr.code,
            ...(rpcErr.data !== undefined ? { rpcData: rpcErr.data } : {}),
          }),
        )
        return
      }
      entry.resolve(result)
      return
    }

    if (hasId && hasMethod) {
      if (!this.onRequest) {
        this.safeReply({ id, error: { code: -32601, message: `Method '${method}' not handled by helmx ACP client` } })
        return
      }
      void Promise.resolve(this.onRequest(method, params)).then(
        (result) => this.safeReply({ id, result: result ?? {} }),
        (err) => {
          const code = err instanceof HelmxError && err.code === 'aborted' ? -32800 : -32000
          this.safeReply({ id, error: { code, message: this.redact(errorMessageOf(err)) } })
        },
      )
      return
    }

    if (!hasId && hasMethod) {
      try {
        this.onNotification?.(method, params)
      } catch {
        // Isolate notification listener exceptions from transport loop.
      }
    }
  }

  private safeReply(frame: Record<string, unknown>): void {
    if (this.isClosed) return
    try {
      this.writeFrame(frame)
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  private failAndClose(err: Error, closePipe: boolean): void {
    if (this.isClosed) return
    this.closeError = err

    this.pipe.stdout.off('data', this.handleStdoutChunk)
    this.pipe.stdout.off('error', this.handleStreamError)
    this.pipe.stderr.off('data', this.handleStderrChunk)
    this.pipe.stdin.off('error', this.handleStreamError)

    for (const id of this.pending.keys()) this.takePending(id)?.reject(err)
    if (closePipe) {
      try {
        this.pipe.close()
      } catch {}
    }
    try {
      this.onClose?.(err)
    } catch {}
  }
}
