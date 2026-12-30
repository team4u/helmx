/** Hub HTTP client: the CLI's sole network boundary, composed over `@helmx/protocol`'s `createCoreRpcClient`. */
import {
  assertPin, errorMessageOf, createCoreRpcClient, CoreRpcError, HelmxError, pinAction,
  type ActionManifest, type ApiErrorBody, type ArtifactMetadata, type CoreHttpRouteDescriptor,
} from '@helmx/protocol'
import { CliError } from './errors.js'
import type { Io } from './options.js'

export const DEFAULT_HUB_URL = 'http://127.0.0.1:3202'
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_STREAM_FRAME_BYTES = 4 * 1024 * 1024

const exceedsStreamFrameLimit = (text: string): boolean =>
  text.length > MAX_STREAM_FRAME_BYTES ||
  (text.length > (MAX_STREAM_FRAME_BYTES >> 2) && Buffer.byteLength(text, 'utf8') > MAX_STREAM_FRAME_BYTES)

const normalizeUrl = (url: string): string => url.trim().replace(/\/+$/, '')

const streamAbortError = (): Error => Object.assign(new Error('stream cancelled'), { name: 'AbortError' })

function parseSseBlock(block: string): { event: string; data: string } | undefined {
  let event = 'message'
  const dataLines: string[] = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  return dataLines.length > 0 ? { event, data: dataLines.join('\n') } : undefined
}

export interface HubEndpoint {
  baseUrl: string
  token?: string
}

export function resolveEndpoint(env: NodeJS.ProcessEnv, credential: { hubUrl?: string; token?: string }): HubEndpoint {
  const envUrl = normalizeUrl(env['HELMX_HUB_URL'] ?? '')
  const credUrl = normalizeUrl(credential.hubUrl ?? '')
  const baseUrl = envUrl || credUrl || DEFAULT_HUB_URL
  if (env['HELMX_TOKEN']) return { baseUrl, token: env['HELMX_TOKEN'] }
  return { baseUrl, token: credUrl !== '' && credUrl === baseUrl ? credential.token : undefined }
}

export class HubClient {
  private readonly rpc

  constructor(private readonly endpoint: HubEndpoint, private readonly io: Io, private readonly timeoutMs = DEFAULT_TIMEOUT_MS) {
    this.rpc = createCoreRpcClient({
      baseUrl: this.endpoint.baseUrl,
      fetch: (input, init) => this.io.fetchImpl(input, { ...init, redirect: 'error' }),
    })
  }

  get baseUrl(): string { return this.endpoint.baseUrl }

  private authHeaders(extra: Record<string, string> = {}, optional = false): Record<string, string> {
    if (!this.endpoint.token) {
      if (optional) return extra
      throw new CliError(`No token configured (${this.endpoint.baseUrl}). Run helmx login or set HELMX_TOKEN.`, 'unauthorized')
    }
    return { authorization: `Bearer ${this.endpoint.token}`, ...extra }
  }

  private signalFor(timeoutMs: number | undefined, external?: AbortSignal): AbortSignal | undefined {
    const ms = timeoutMs ?? this.timeoutMs
    if (ms <= 0) return external
    const timeout = AbortSignal.timeout(ms)
    return external ? AbortSignal.any([timeout, external]) : timeout
  }

  private wrapHttpError(status: number, code: string, message: string, details?: unknown): CliError {
    return new CliError(
      status === 401 ? `${message} (unauthorized: ${this.endpoint.baseUrl}). Run helmx login or set HELMX_TOKEN.` : message,
      code,
      1,
      details,
    )
  }

  private classifyFetchError(
    err: unknown,
    where: string,
    opts: { timeoutMs?: number; callerSignal?: AbortSignal; connectTimeoutLabel?: string } = {},
  ): never {
    if (err instanceof CoreRpcError || err instanceof HelmxError) throw this.wrapHttpError(err.status, err.code, err.message, err.details)
    if (err instanceof SyntaxError) throw new CliError(`Hub returned non-JSON response (${where})`, 'invalid_response')
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      if (opts.connectTimeoutLabel) {
        if (opts.callerSignal?.aborted) throw new CliError('cancelled', 'aborted')
        throw new CliError(`${opts.connectTimeoutLabel} (${opts.timeoutMs ?? this.timeoutMs}ms): ${where}`, 'timeout')
      }
      if (err.name === 'TimeoutError') throw new CliError(`request timed out (${opts.timeoutMs ?? this.timeoutMs}ms): ${where}`, 'timeout')
      throw new CliError(`request cancelled: ${where}`, 'aborted')
    }
    throw new CliError(`cannot connect to Hub (${this.endpoint.baseUrl}): ${errorMessageOf(err)}`, 'hub_unreachable')
  }

  private async fetchRaw(
    method: string,
    path: string,
    init: { headers?: Record<string, string>; body?: BodyInit; signal?: AbortSignal },
    opts: { timeoutMs?: number; callerSignal?: AbortSignal; connectTimeoutLabel?: string } = {},
  ): Promise<Response> {
    try {
      return await this.rpc.requestRaw(method as CoreHttpRouteDescriptor['method'], path, init)
    } catch (err) {
      return this.classifyFetchError(err, `${method} ${path}`, opts)
    }
  }

  private async parseEntity<T>(response: Response, where: string): Promise<T> {
    let text: string
    try { text = await response.text() } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') throw new CliError(`request timed out reading response body (${this.timeoutMs}ms): ${where}`, 'timeout')
      if (err instanceof Error && err.name === 'AbortError') throw new CliError(`response body aborted: ${where}`, 'aborted')
      throw new CliError(`failed to read Hub response body (${where}): ${errorMessageOf(err)}`, 'invalid_response')
    }
    if (!response.ok) {
      let message = text || `${where} returned HTTP ${response.status}`
      let code = `http_${response.status}`
      let details: unknown
      try {
        const parsed = JSON.parse(text) as Partial<ApiErrorBody>
        if (parsed?.error) {
          if (typeof parsed.error.code === 'string') code = parsed.error.code
          if (typeof parsed.error.message === 'string') message = parsed.error.message
          if ('details' in parsed.error) details = parsed.error.details
        }
      } catch { /* preserve raw text */ }
      throw this.wrapHttpError(response.status, code, message, details)
    }
    if (text === '') return undefined as T
    try { return JSON.parse(text) as T } catch {
      throw new CliError(`Hub returned non-JSON response (${where}): ${text.slice(0, 200)}`, 'invalid_response')
    }
  }

  private async openStream(method: string, path: string, expectedType: string, opts: { body?: unknown; signal?: AbortSignal }): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    const where = `${method} ${path}`
    const headers = this.authHeaders({ accept: expectedType, ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}) })
    const connectController = new AbortController()
    const connectTimer = setTimeout(() => connectController.abort(), this.timeoutMs)
    connectTimer.unref?.()
    let response: Response
    try {
      response = await this.fetchRaw(
        method,
        path,
        {
          headers,
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
          signal: opts.signal ? AbortSignal.any([connectController.signal, opts.signal]) : connectController.signal,
        },
        { callerSignal: opts.signal, connectTimeoutLabel: 'connection timed out' },
      )
    } finally {
      clearTimeout(connectTimer)
    }
    if (opts.signal?.aborted) throw new CliError(expectedType === 'text/event-stream' ? 'cancelled' : `stream cancelled: ${where}`, 'aborted')
    if (!response.body) throw new CliError(`Hub did not return a streaming response body (${where})`, 'invalid_response')
    if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== expectedType) {
      await response.body.cancel().catch(() => {})
      throw new CliError(`Hub response content-type is not ${expectedType} (${where})`, 'invalid_response')
    }
    return (response.body as ReadableStream<Uint8Array>).getReader()
  }

  private readChunkWithAbort(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
    if (signal?.aborted) throw streamAbortError()
    if (!signal) return reader.read()
    const read = reader.read()
    read.catch(() => {})
    const abort = new Promise<never>((_, reject) => {
      const onAbort = (): void => reject(streamAbortError())
      const cleanup = (): void => signal.removeEventListener('abort', onAbort)
      signal.addEventListener('abort', onAbort, { once: true })
      read.then(cleanup, cleanup)
    })
    return Promise.race([read, abort])
  }

  private async cancelReaderBounded(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs = 500): Promise<void> {
    const bounded = new Promise<void>((resolve) => { setTimeout(resolve, timeoutMs).unref?.() })
    try { await Promise.race([reader.cancel().catch(() => {}), bounded]) } finally { reader.releaseLock() }
  }

  async request<T>(method: string, path: string, opts: { body?: unknown; auth?: boolean | 'optional'; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    const headers: Record<string, string> = {}
    if (opts.auth === 'optional') Object.assign(headers, this.authHeaders({}, true))
    else if (opts.auth !== false) Object.assign(headers, this.authHeaders())
    if (opts.body !== undefined) headers['content-type'] = 'application/json'
    const where = `${method} ${path}`
    let response: Response
    try {
      response = await this.io.fetchImpl(`${this.endpoint.baseUrl}${path}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: this.signalFor(opts.timeoutMs, opts.signal),
        redirect: 'error',
      })
    } catch (err) {
      return this.classifyFetchError(err, where, { timeoutMs: opts.timeoutMs })
    }
    return this.parseEntity<T>(response, where)
  }

  get = <T>(path: string, signal?: AbortSignal): Promise<T> => this.request<T>('GET', path, { signal })
  post = <T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> => this.request<T>('POST', path, { body: body ?? {}, signal })
  put = <T>(path: string, body?: unknown): Promise<T> => this.request<T>('PUT', path, { body: body ?? {} })
  delete = <T>(path: string): Promise<T> => this.request<T>('DELETE', path)

  async listActions(): Promise<ActionManifest[]> {
    const headers = this.authHeaders()
    try {
      return await this.rpc.listActions({ headers, signal: this.signalFor(undefined) })
    } catch (err) {
      return this.classifyFetchError(err, 'GET /api/actions')
    }
  }

  async invokeAction(action: ActionManifest, input: unknown, conversationId?: number, timeoutMs?: number): Promise<unknown> {
    const headers = this.authHeaders()
    const { pluginId, id, contract } = action
    try {
      if (contract) assertPin(contract, pinAction(action, 1))
      return await this.rpc.invokeAction(pluginId, id, input, conversationId, {
        headers, signal: this.signalFor(timeoutMs), expectedContract: contract,
      })
    } catch (err) {
      return this.classifyFetchError(err, `POST /api/actions/${pluginId}/${id}`, { timeoutMs })
    }
  }

  raw(path: string, signal?: AbortSignal): Promise<Response> {
    return this.fetchRaw('GET', path, { headers: this.authHeaders(), signal: this.signalFor(undefined, signal) })
  }

  async uploadArtifact(conversationId: number, fileName: string, bytes: Uint8Array, mimeType?: string, expectedScope?: string): Promise<ArtifactMetadata> {
    const query = expectedScope === undefined ? '' : `?expectedScope=${encodeURIComponent(expectedScope)}`
    const path = `/api/conversations/${conversationId}/artifacts${query}`
    const response = await this.fetchRaw('POST', path, {
      headers: this.authHeaders({
        'content-type': 'application/octet-stream',
        'x-artifact-filename': encodeURIComponent(fileName),
        ...(mimeType !== undefined ? { 'x-artifact-mime-type': mimeType } : {}),
      }),
      body: Uint8Array.from(bytes),
      signal: this.signalFor(undefined, undefined),
    })
    return this.parseEntity<ArtifactMetadata>(response, `POST ${path}`)
  }

  private async readFrames(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal: AbortSignal | undefined,
    format: 'SSE' | 'NDJSON',
    consume: (frame: string) => void,
  ): Promise<void> {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const separator = format === 'SSE' ? '\n\n' : '\n'
    const checkSize = (value: string) => {
      if (exceedsStreamFrameLimit(value)) throw new CliError(`Hub ${format} frame exceeded maximum size limit`, 'invalid_response')
    }
    const emit = (raw: string) => {
      const frame = format === 'NDJSON' && raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (format === 'NDJSON' && !frame.trim()) return
      checkSize(frame)
      consume(frame)
    }
    let buffer = ''
    let pendingCr = false
    try {
      for (;;) {
        const { done, value } = await this.readChunkWithAbort(reader, signal)
        let chunk = decoder.decode(value, { stream: !done })
        if (!chunk && !done) continue
        if (format === 'SSE') {
          // A CR at the end of a chunk could still be the first half of CRLF.
          if (pendingCr) chunk = `\r${chunk}`
          pendingCr = !done && chunk.endsWith('\r')
          if (pendingCr) chunk = chunk.slice(0, -1)
          chunk = chunk.replace(/\r\n?/g, '\n')
        }
        // A delimiter can straddle the last scanned byte and the new chunk.
        const from = Math.max(0, buffer.length - separator.length + 1)
        buffer += chunk
        let start = 0
        for (let end = buffer.indexOf(separator, from); end >= 0; end = buffer.indexOf(separator, start)) {
          emit(buffer.slice(start, end))
          start = end + separator.length
        }
        buffer = buffer.slice(start)
        if (done) {
          // Only NDJSON accepts a final record without a delimiter.
          if (format === 'NDJSON') {
            signal?.throwIfAborted()
            emit(buffer)
          } else checkSize(buffer)
          return
        }
        checkSize(buffer)
      }
    } finally {
      await this.cancelReaderBounded(reader)
    }
  }

  async streamNdjson(method: string, path: string, opts: { body?: unknown; onLine: (value: unknown) => void; signal?: AbortSignal } = { onLine: () => {} }): Promise<void> {
    const where = `${method} ${path}`
    const reader = await this.openStream(method, path, 'application/x-ndjson', opts)
    try {
      await this.readFrames(reader, opts.signal, 'NDJSON', line => {
        try { opts.onLine(JSON.parse(line)) } catch (err) {
          if (err instanceof SyntaxError) throw new CliError(`Hub NDJSON stream contained a non-JSON line (${where})`, 'invalid_response')
          throw err
        }
      })
    } catch (err) {
      if (opts.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw new CliError(`stream cancelled: ${where}`, 'aborted')
      throw err
    }
  }

  async streamSse(path: string, listeners: { onFrame: (frame: { event: string; data: string }) => void; signal?: AbortSignal }): Promise<void> {
    const { signal, onFrame } = listeners
    const reader = await this.openStream('GET', path, 'text/event-stream', { signal })
    try {
      await this.readFrames(reader, signal, 'SSE', block => {
        const frame = parseSseBlock(block)
        if (!frame) return
        onFrame(frame)
        if (signal?.aborted) throw streamAbortError()
      })
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw new CliError(signal?.aborted ? 'cancelled' : `stream interrupted: GET ${path}`, 'aborted')
      if (err instanceof TypeError) throw new CliError(`Hub SSE stream contained invalid UTF-8 bytes (GET ${path})`, 'invalid_response')
      throw err
    }
  }
}
