/** Charge even tiny frames for the space held by their queue entries. */
export const frameCost = (bytes: number) => Math.max(128, bytes)

/** A single demand-driven FIFO owns unread bytes and cancellation. Replay is pulled
 * separately so a snapshot larger than the live budget can precede buffered events. */
export class StreamOutput {
  private readonly pending = new Map<string | symbol, Uint8Array>()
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

  write(chunk: Uint8Array, key: string | symbol = Symbol()): boolean {
    if (this.done) return false
    if (this.waiting) {
      this.waiting = false
      this.controller!.enqueue(chunk)
      return true
    }
    // Replacement preserves the original FIFO slot. Unkeyed writes never coalesce.
    const previous = this.pending.get(key)
    const delta = frameCost(chunk.byteLength) - (previous ? frameCost(previous.byteLength) : 0)
    if (delta > this.remaining) return false
    this.pending.set(key, chunk)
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
        if (error === undefined) output?.close()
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
          const [key, chunk] = entry
          this.pending.delete(key)
          this.cost -= frameCost(chunk.byteLength)
          output.enqueue(chunk)
          onRead()
        } catch (err) { this.close(err) }
      },
      cancel: () => this.close(),
    }, { highWaterMark: 0 })
    return new Response(stream, { headers })
  }
}
