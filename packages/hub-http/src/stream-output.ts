import { HelmxError } from '@helmx/protocol'

/** Charge even tiny frames for the space held by their queue entries. */
export const frameCost = (bytes: number) => Math.max(128, bytes)

type Chunk = Uint8Array | { byteLength: number; encode: () => Uint8Array }
const encode = (chunk: Chunk) => chunk instanceof Uint8Array ? chunk : chunk.encode()

/** A single demand-driven FIFO owns unread bytes and cancellation. Replay is pulled
 * separately so a snapshot larger than the live budget can precede buffered events. */
export class StreamOutput {
  private readonly pending = new Map<string | symbol, { chunk: Chunk; beforeDelivery?: () => void }>()
  private controller?: ReadableStreamDefaultController<Uint8Array>
  private waiting = false
  private cost = 0
  private done = false
  private readonly abort = () => this.close(this.abortMode === 'error' ? this.signal.reason : undefined)

  constructor(
    private readonly signal: AbortSignal,
    private readonly budget: number,
    private readonly onClose: (reason?: unknown) => void,
    private readonly abortMode: 'close' | 'error',
  ) {}

  get closed() { return this.done }
  get unread() { return this.pending.size > 0 }
  get remaining() { return this.budget - this.cost }

  write(chunk: Chunk, key: string | symbol = Symbol(), beforeDelivery?: () => void): boolean {
    if (this.done) return false
    try { beforeDelivery?.() } catch (error) { this.close(error); return false }
    if (this.waiting) {
      this.waiting = false
      this.controller!.enqueue(encode(chunk))
      return true
    }
    // Replacement preserves the original FIFO slot. Unkeyed writes never coalesce.
    const previous = this.pending.get(key)
    const delta = frameCost(chunk.byteLength) - (previous ? frameCost(previous.chunk.byteLength) : 0)
    if (delta > this.remaining) return false
    this.pending.set(key, { chunk, beforeDelivery })
    this.cost += delta
    return true
  }

  close(error?: unknown): void {
    if (this.done) return
    this.done = true
    this.signal.removeEventListener('abort', this.abort)
    this.pending.clear()
    const output = this.controller
    this.controller = undefined
    try { this.onClose(error) } finally {
      try {
        // Shutdown can publish final events after the policy host closes. Discard them and end the subscription.
        if (error === undefined || (error instanceof HelmxError && error.code === 'plugin_host_disposed')) output?.close()
        else output?.error(error)
      } catch { /* Already cancelled. */ }
    }
  }

  response(
    headers: HeadersInit, start: () => void, onRead: () => void,
    initial?: (out: ReadableStreamDefaultController<Uint8Array>) => boolean,
  ): Response {
    const stream = new ReadableStream<Uint8Array>({
      start: (output) => {
        if (this.done) return output.close()
        this.controller = output
        if (this.signal.aborted) return this.close()
        this.signal.addEventListener('abort', this.abort, { once: true })
        start()
      },
      pull: (output) => {
        try {
          if (this.done || initial?.(output)) return
          const entry = this.pending.entries().next().value
          if (!entry) { this.waiting = true; return }
          const [key, { chunk, beforeDelivery }] = entry
          // Revocation can happen after publication, while the reader is backpressured.
          beforeDelivery?.()
          this.pending.delete(key)
          this.cost -= frameCost(chunk.byteLength)
          output.enqueue(encode(chunk))
          onRead()
        } catch (err) { this.close(err) }
      },
      cancel: () => this.close(),
    }, { highWaterMark: 0 })
    return new Response(stream, { headers })
  }
}
