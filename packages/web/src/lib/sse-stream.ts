/**
 * Shared resilient SSE transport helper used by both `/api/events` (`use-sse-events.ts`)
 * and `/api/session-docs/events` (`session-docs.ts`).
 */
import { captureAuthTokenSnapshot, isCurrentAuthSnapshot, type AuthTokenSnapshot } from './api.js'
import { readSseChunkWithDeadline, SseParser, type SseMessage } from './live-state.js'

export interface SseStreamOptions {
  url: string
  signal: AbortSignal
  idleTimeoutMs: number
  idleErrorMessage: string
  closedErrorMessage: string
  /** Optional guard checked after async boundaries; returning false exits cleanly without throwing. */
  isActive?: () => boolean
  /** Called on 401 when the captured auth snapshot is still current. Return `'handled'` to stop cleanly. */
  onUnauthorized: () => void
  /** Called on 401 when the auth token rotated mid-flight. */
  onTokenRotated?: () => void
  /** Optional non-2xx/body response hook; return `'handled'` to exit cleanly without throwing. */
  onResponse?: (res: Response) => Promise<'handled' | 'continue'> | 'handled' | 'continue'
  /** Called once the 2xx body is accepted, before reading chunks. */
  onOpen?: () => void
  /** Called on every decoded SSE message. */
  onMessage: (message: SseMessage) => void
  /** Optional batch wrapper around `parser.push(decoded)` (e.g. `store.runInBatch`). */
  batchPush?: (run: () => void) => void
  /** Called whenever a chunk arrives. */
  onChunk?: () => void
}

export async function readResilientSseStream(opts: SseStreamOptions): Promise<void> {
  const isActive = opts.isActive ?? (() => !opts.signal.aborted)
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const onAbort = (): void => {
    void reader?.cancel().catch(() => {})
  }
  opts.signal.addEventListener('abort', onAbort, { once: true })

  try {
    const auth: AuthTokenSnapshot = captureAuthTokenSnapshot()
    const res = await fetch(opts.url, {
      headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {},
      signal: opts.signal,
    })
    if (!isActive()) {
      void res.body?.cancel().catch(() => {})
      return
    }
    if (res.status === 401) {
      void res.body?.cancel().catch(() => {})
      if (isCurrentAuthSnapshot(auth)) {
        opts.onUnauthorized()
        return
      }
      opts.onTokenRotated?.()
      throw new Error('Auth token changed; reconnecting')
    }
    if (opts.onResponse) {
      const verdict = await opts.onResponse(res)
      if (verdict === 'handled' || !isActive()) return
    }
    if (!res.ok || !res.body) throw new Error(`Live connection failed (HTTP ${res.status})`)

    opts.onOpen?.()
    const parser = new SseParser(opts.onMessage)
    reader = res.body.getReader()
    const decoder = new TextDecoder()

    while (isActive()) {
      const read = await readSseChunkWithDeadline(reader, opts.idleTimeoutMs, opts.signal)
      if (read.kind === 'idle') throw new Error(opts.idleErrorMessage)
      if (read.chunk.done) break
      opts.onChunk?.()
      if (!isActive()) return
      const decoded = decoder.decode(read.chunk.value, { stream: true })
      if (opts.batchPush) opts.batchPush(() => parser.push(decoded))
      else parser.push(decoded)
    }
    if (isActive()) throw new Error(opts.closedErrorMessage)
  } finally {
    opts.signal.removeEventListener('abort', onAbort)
    if (reader) {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }
}
