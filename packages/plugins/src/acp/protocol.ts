/**
 * Standard ACP (Agent Client Protocol) newline-delimited JSON-RPC 2.0 transport over `PipeProcessHandle`.
 * Enforces the 16 MiB single-frame ceiling, request/response correlation, inbound server-to-client
 * requests (e.g. `session/request_permission`, `elicitation`), notifications (`session/update`),
 * bounded redacted stderr capture, and clean abort/close handling.
 */
import { HelmxError, errorMessageOf, type PipeProcessHandle } from '@helmx/protocol'
import { ACP_JSONRPC_MAX_LINE_BYTES } from './contracts.js'

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

export interface AcpTransportOptions {
  pipe: PipeProcessHandle
  maxLineBytes?: number
  redact?: (text: string) => string
  onNotification?: (method: string, params: unknown) => void
  onRequest?: (method: string, params: unknown) => Promise<unknown>
  onClose?: (err?: Error) => void
}

interface PendingRpc {
  method: string
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer?: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
}

const MAX_STDERR_BYTES = 16 * 1024

export class AcpJsonRpcTransport {
  private readonly pipe: PipeProcessHandle
  private readonly maxLineBytes: number
  private readonly redact: (text: string) => string
  private onNotification?: (method: string, params: unknown) => void
  private onRequest?: (method: string, params: unknown) => Promise<unknown>
  private onClose?: (err?: Error) => void

  private nextId = 1
  private readonly pending = new Map<number | string, PendingRpc>()
  private lineChunks: Buffer[] = []
  private lineBytes = 0
  private stderrBuf = ''
  private closed = false
  private closeError: Error | undefined

  constructor(options: AcpTransportOptions) {
    this.pipe = options.pipe
    this.maxLineBytes = options.maxLineBytes ?? ACP_JSONRPC_MAX_LINE_BYTES
    this.redact = options.redact ?? ((text) => text)
    this.onNotification = options.onNotification
    this.onRequest = options.onRequest
    this.onClose = options.onClose

    this.pipe.stdout.on('data', this.handleStdoutChunk)
    this.pipe.stdout.on('error', this.handleStreamError)
    this.pipe.stderr.on('data', this.handleStderrChunk)
    this.pipe.stderr.on('error', () => {
      // Ignore secondary stderr stream errors once process exits/closes.
    })
    this.pipe.stdin.on('error', this.handleStreamError)

    void this.pipe.exited.then(
      (exit) => {
        if (this.closed) return
        const stderrTail = this.getStderrTail()
        const detail = stderrTail !== '' ? `: ${stderrTail}` : ''
        const err = new HelmxError(
          'acp_process_exited',
          `ACP process exited unexpectedly (code=${String(exit.exitCode)}, signal=${String(exit.signal)})${detail}`,
          502,
          { exitCode: exit.exitCode, signal: exit.signal },
        )
        this.failAndClose(err, false)
      },
      (err) => {
        if (this.closed) return
        let detail = errorMessageOf(err)
        try {
          detail = this.redact(detail)
        } catch {
          // Host may already be disposed during shutdown.
        }
        const wrapped =
          err instanceof HelmxError
            ? err
            : new HelmxError(
                'acp_transport_error',
                `ACP process transport failed: ${detail}`,
                502,
              )
        this.failAndClose(wrapped, false)
      },
    )
  }

  get isClosed(): boolean {
    return this.closed
  }

  get pipeHandle(): PipeProcessHandle {
    return this.pipe
  }

  setHandlers(handlers: {
    onNotification?: (method: string, params: unknown) => void
    onRequest?: (method: string, params: unknown) => Promise<unknown>
    onClose?: (err?: Error) => void
  }): void {
    this.onNotification = handlers.onNotification
    this.onRequest = handlers.onRequest
    this.onClose = handlers.onClose
  }

  getStderrTail(): string {
    const trimmed = this.stderrBuf.trim()
    if (trimmed === '') return ''
    try {
      return this.redact(trimmed)
    } catch {
      return trimmed
    }
  }

  request(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        this.closeError ??
          new HelmxError('acp_transport_closed', `ACP transport is closed (cannot call ${method})`, 502),
      )
    }
    if (opts?.signal?.aborted) {
      return Promise.reject(new HelmxError('aborted', `ACP request '${method}' aborted`, 499))
    }

    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRpc = { method, resolve, reject }
      if (opts?.timeoutMs !== undefined && opts.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          entry.cleanupAbort?.()
          reject(
            new HelmxError(
              'acp_rpc_timeout',
              `ACP JSON-RPC request '${method}' timed out after ${opts.timeoutMs}ms`,
              504,
              { method, timeoutMs: opts.timeoutMs },
            ),
          )
        }, opts.timeoutMs)
        entry.timer.unref?.()
      }
      if (opts?.signal !== undefined) {
        const onAbort = (): void => {
          if (!this.pending.delete(id)) return
          if (entry.timer !== undefined) clearTimeout(entry.timer)
          reject(new HelmxError('aborted', `ACP request '${method}' aborted`, 499, { method }))
        }
        opts.signal.addEventListener('abort', onAbort, { once: true })
        entry.cleanupAbort = () => opts.signal?.removeEventListener('abort', onAbort)
      }

      this.pending.set(id, entry)
      const frame = params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params }
      try {
        this.writeFrame(frame)
      } catch (err) {
        this.pending.delete(id)
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        entry.cleanupAbort?.()
        reject(
          err instanceof Error
            ? err
            : new HelmxError('acp_transport_error', this.redact(errorMessageOf(err)), 502),
        )
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return
    const frame = params === undefined
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', method, params }
    try {
      this.writeFrame(frame)
    } catch {
      // Best-effort notification when stream is already closing.
    }
  }

  close(): void {
    this.failAndClose(
      new HelmxError('acp_transport_closed', 'ACP transport closed', 502),
      true,
    )
  }

  /** Wait until the underlying OS child process exits (bounded by timeoutMs, never rejects). */
  async waitForExit(timeoutMs = 2_000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.pipe.exited.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private writeFrame(frame: Record<string, unknown>): void {
    const serialized = `${JSON.stringify(frame)}\n`
    if (Buffer.byteLength(serialized, 'utf8') > this.maxLineBytes) {
      throw new HelmxError(
        'acp_frame_too_large',
        `Outbound ACP JSON-RPC frame exceeds ${this.maxLineBytes} bytes`,
        413,
      )
    }
    this.pipe.stdin.write(serialized, 'utf8')
  }

  private readonly handleStderrChunk = (chunk: Buffer | string): void => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    this.stderrBuf += text
    if (this.stderrBuf.length > MAX_STDERR_BYTES) {
      this.stderrBuf = this.stderrBuf.slice(this.stderrBuf.length - MAX_STDERR_BYTES)
    }
  }

  private readonly handleStreamError = (err: unknown): void => {
    const wrapped = new HelmxError(
      'acp_transport_error',
      `ACP stdio stream error: ${this.redact(errorMessageOf(err))}`,
      502,
    )
    this.failAndClose(wrapped, true)
  }

  private readonly handleStdoutChunk = (rawChunk: Buffer | string): void => {
    if (this.closed) return
    const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk
    let offset = 0
    while (offset < chunk.length) {
      const nlIndex = chunk.indexOf(0x0a, offset)
      if (nlIndex === -1) {
        const slice = offset === 0 ? chunk : chunk.subarray(offset)
        this.lineBytes += slice.length
        if (this.lineBytes > this.maxLineBytes) {
          this.lineChunks = []
          this.lineBytes = 0
          this.failAndClose(
            new HelmxError(
              'acp_frame_too_large',
              `Inbound ACP JSON-RPC frame exceeded maximum size (${this.maxLineBytes} bytes)`,
              502,
              { maxLineBytes: this.maxLineBytes },
            ),
            true,
          )
          return
        }
        this.lineChunks.push(slice)
        return
      }

      const slice = chunk.subarray(offset, nlIndex)
      this.lineBytes += slice.length
      if (this.lineBytes > this.maxLineBytes) {
        this.lineChunks = []
        this.lineBytes = 0
        this.failAndClose(
          new HelmxError(
            'acp_frame_too_large',
            `Inbound ACP JSON-RPC frame exceeded maximum size (${this.maxLineBytes} bytes)`,
            502,
            { maxLineBytes: this.maxLineBytes },
          ),
          true,
        )
        return
      }
      if (slice.length > 0) this.lineChunks.push(slice)
      const fullBuf = this.lineChunks.length === 1 ? this.lineChunks[0]! : Buffer.concat(this.lineChunks, this.lineBytes)
      this.lineChunks = []
      this.lineBytes = 0
      offset = nlIndex + 1

      const trimmedEnd =
        fullBuf.length > 0 && fullBuf[fullBuf.length - 1] === 0x0d
          ? fullBuf.subarray(0, fullBuf.length - 1)
          : fullBuf
      if (trimmedEnd.length === 0) continue
      this.dispatchLine(trimmedEnd.toString('utf8'))
    }
  }

  private dispatchLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      // Non-JSON stdout noise is ignored safely (some CLIs emit startup banners unless silent).
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
    const msg = parsed as Record<string, unknown>

    const hasId = typeof msg['id'] === 'number' || typeof msg['id'] === 'string'
    const hasMethod = typeof msg['method'] === 'string' && msg['method'].length > 0

    // 1. Response to one of our outgoing requests.
    if (hasId && !hasMethod) {
      const id = msg['id'] as number | string
      const entry = this.pending.get(id)
      if (!entry) return
      this.pending.delete(id)
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.cleanupAbort?.()

      if (msg['error'] !== undefined && msg['error'] !== null && typeof msg['error'] === 'object') {
        const rpcErr = msg['error'] as Partial<JsonRpcErrorObject>
        const errMsg = this.redact(typeof rpcErr.message === 'string' ? rpcErr.message : 'ACP JSON-RPC error')
        entry.reject(
          new HelmxError(
            'acp_rpc_error',
            `ACP '${entry.method}' failed (${String(rpcErr.code ?? -32000)}): ${errMsg}`,
            502,
            {
              method: entry.method,
              rpcCode: rpcErr.code,
              ...(rpcErr.data !== undefined ? { rpcData: rpcErr.data } : {}),
            },
          ),
        )
        return
      }
      entry.resolve(msg['result'])
      return
    }

    // 2. Inbound server-to-client request (needs JSON-RPC response).
    if (hasId && hasMethod) {
      const id = msg['id'] as number | string
      const method = msg['method'] as string
      const params = msg['params']
      if (!this.onRequest) {
        this.safeReply({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method '${method}' not handled by helmx ACP client` },
        })
        return
      }
      void Promise.resolve(this.onRequest(method, params)).then(
        (result) => {
          this.safeReply({ jsonrpc: '2.0', id, result: result ?? {} })
        },
        (err) => {
          const message = this.redact(errorMessageOf(err))
          const code = err instanceof HelmxError && err.code === 'aborted' ? -32800 : -32000
          this.safeReply({ jsonrpc: '2.0', id, error: { code, message } })
        },
      )
      return
    }

    // 3. Inbound notification.
    if (!hasId && hasMethod) {
      try {
        this.onNotification?.(msg['method'] as string, msg['params'])
      } catch {
        // Isolate notification listener exceptions from breaking transport loop.
      }
    }
  }

  private safeReply(frame: Record<string, unknown>): void {
    if (this.closed) return
    try {
      this.writeFrame(frame)
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  private failAndClose(err: Error, closePipe: boolean): void {
    if (this.closed) return
    this.closed = true
    this.closeError = err

    this.pipe.stdout.off('data', this.handleStdoutChunk)
    this.pipe.stdout.off('error', this.handleStreamError)
    this.pipe.stderr.off('data', this.handleStderrChunk)
    this.pipe.stdin.off('error', this.handleStreamError)

    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.cleanupAbort?.()
      entry.reject(err)
    }

    if (closePipe) {
      try {
        this.pipe.close()
      } catch {
        // Ignore secondary pipe close errors.
      }
    }

    try {
      this.onClose?.(err)
    } catch {
      // Isolate onClose callback errors.
    }
  }
}
