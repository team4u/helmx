/**
 * SSE transport adapter for the kernel's event stream ports (`EventStreamSink` / `EventStreamHandle`).
 *
 * Owns everything wire-level: framing (`event: <name>\ndata: <json>\n\n`), response headers, byte-bounded
 * backpressure (`hwm=0`, `desiredSize = -queuedBytes`), pull-paced replay flushing (replay entries carry
 * `liveBytes = 0` so ring memory is not double-counted while mid-flush live frames stay byte-bounded),
 * idle `: keepalive` heartbeat (started once replay drains and routed through the unified byte budget),
 * `Request.signal` abort binding, `ReadableStream.cancel` and idempotent shutdown. Event semantics — seq/epoch,
 * snapshot + replay windows, redaction, validation and the atomic subscribe -> snapshot -> goLive window — stay in
 * `@helmx/kernel`; this module never inspects frame payloads.
 */
import type { EventStreamFrame, EventStreamHandle, EventStreamSink } from '@helmx/kernel'

/**
 * Max unread live bytes during the streaming phase (default 4 MiB, strictly above the kernel's
 * 2 MiB single-document cap plus SSE framing headroom; slow clients are closed explicitly rather
 * than queued unboundedly).
 */
export const DEFAULT_MAX_PENDING_BYTES = 4 * 1024 * 1024

/** SSE idle heartbeat interval in ms (default 15s; comment lines go through the unified byte backpressure; <= 0 disables). */
export const DEFAULT_KEEPALIVE_MS = 15_000

export interface SseTransportOptions {
  readonly maxPendingBytes: number
  readonly keepaliveMs: number
}

const SSE_ENCODER = new TextEncoder()
const SSE_DATA_SUFFIX: Uint8Array = SSE_ENCODER.encode('\n\n')

/** Idle keepalive comment line (pre-encoded shared buffer; ignored by SSE parsers and never fabricates business events). */
const KEEPALIVE_CHUNK: Uint8Array = SSE_ENCODER.encode(': keepalive\n\n')

/** SSE response headers (identical across all SSE event streams). */
const SSE_RESPONSE_HEADERS: Record<string, string> = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
}

/** Frame one kernel event (`name` + JSON bytes) as an SSE block; the single place the wire format is defined. */
export function encodeSseFrame(frame: EventStreamFrame): Uint8Array {
  const prefix = SSE_ENCODER.encode(`event: ${frame.name}\ndata: `)
  const out = new Uint8Array(prefix.byteLength + frame.data.byteLength + SSE_DATA_SUFFIX.byteLength)
  out.set(prefix, 0)
  out.set(frame.data, prefix.byteLength)
  out.set(SSE_DATA_SUFFIX, prefix.byteLength + frame.data.byteLength)
  return out
}

/** Flush queue item: either a replay reference (`liveBytes = 0`) or a live frame arriving mid-flush / under backpressure (`liveBytes = byteLength`). */
interface OutboundEntry {
  chunk: Uint8Array
  liveBytes: number
  coalesceKey?: string
}

export interface SseStreamControllerOptions extends SseTransportOptions {
  /**
   * Originating HTTP Request (retained until `close()`): in Node/undici, `request.signal` is linked to
   * its upstream `AbortSignal` through the `Request` wrapper, so holding only `request.signal` allows GC
   * of a temporary `Request` to sever upstream abort propagation.
   */
  readonly request: Request
  /** Cleanup callback invoked at most once on stream shutdown (before closing the ReadableStream controller). */
  readonly onClose: () => void
}

/**
 * Unified SSE stream lifecycle controller shared across the global `/api/events` stream and dedicated /
 * multiplexed session-doc streams. Implements the kernel's `EventStreamSink`; live frames arrive as
 * `EventStreamFrame` and are framed here.
 */
export class SseStreamController implements EventStreamSink {
  private request: Request | undefined
  private readonly signal: AbortSignal
  private readonly maxPendingBytes: number
  private readonly keepaliveMs: number
  private readonly onClose: () => void
  private readonly onAbort = (): void => {
    this.close()
  }

  private isClosed = false
  private isFlushing = false
  private outbound: OutboundEntry[] = []
  private outboundHead = 0
  private outboundLiveBytes = 0
  private readonly pendingCoalesce = new Map<string, number>()
  private controller: ReadableStreamDefaultController<Uint8Array> | undefined
  private keepaliveTimer: ReturnType<typeof setInterval> | undefined

  constructor(options: SseStreamControllerOptions) {
    this.request = options.request
    this.signal = options.request.signal
    this.maxPendingBytes = options.maxPendingBytes
    this.keepaliveMs = options.keepaliveMs
    this.onClose = options.onClose
  }

  get closed(): boolean {
    return this.isClosed
  }

  get flushing(): boolean {
    return this.isFlushing
  }

  /** `EventStreamSink`: frame and deliver a live kernel event (coalescing latest-value frames while backpressured). */
  send(frame: EventStreamFrame): boolean {
    return this.sendChunk(encodeSseFrame(frame), frame.coalesceKey)
  }

  /** `EventStreamSink`: idempotently stop the heartbeat, detach abort, invoke `onClose` (kernel unsubscribes) and close the stream. */
  close(): void {
    if (this.isClosed) return
    this.isClosed = true
    this.isFlushing = false
    this.outbound = []
    this.outboundHead = 0
    this.outboundLiveBytes = 0
    this.pendingCoalesce.clear()
    if (this.keepaliveTimer !== undefined) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = undefined
    }
    this.signal.removeEventListener('abort', this.onAbort)
    this.request = undefined
    try {
      this.onClose()
    } finally {
      const controller = this.controller
      this.controller = undefined
      closeControllerQuietly(controller)
    }
  }

  /**
   * Byte-bounded direct write onto the underlying ReadableStream controller:
   * returns `false` when closed/unattached, when `queuedBytes + chunk.byteLength > maxPendingBytes`
   * (under `hwm=0`, `desiredSize === -queuedBytes`), or when `enqueue` throws.
   */
  write(chunk: Uint8Array): boolean {
    const controller = this.controller
    if (controller === undefined || this.isClosed) return false
    const queuedBytes = controller.desiredSize === null ? 0 : -controller.desiredSize
    if (queuedBytes + chunk.byteLength > this.maxPendingBytes) return false
    try {
      controller.enqueue(chunk)
      return true
    } catch {
      return false
    }
  }

  /**
   * Deliver a live chunk:
   * - For `coalesceKey` frames (latest-value state docs), once the consumer has unread bytes queued
   *   (`desiredSize < 0`) or replay/coalesced frames are draining (`isFlushing`), replace any unsent
   *   frame for the same key in place so slow links never queue stale snapshots.
   * - For ordered event frames (`coalesceKey === undefined`), tail onto the flush queue while replaying,
   *   otherwise write directly with byte backpressure.
   */
  private sendChunk(chunk: Uint8Array, coalesceKey?: string): boolean {
    if (this.isClosed) return false
    const controller = this.controller
    const queuedBytes = controller === undefined || controller.desiredSize === null ? 0 : Math.max(0, -controller.desiredSize)

    if (coalesceKey !== undefined) {
      if (controller === undefined) return false
      if (!this.isFlushing && queuedBytes === 0) return this.write(chunk)
      this.isFlushing = true
      const existingIdx = this.pendingCoalesce.get(coalesceKey)
      if (existingIdx !== undefined && existingIdx >= this.outboundHead) {
        const existing = this.outbound[existingIdx]!
        const nextLiveBytes = this.outboundLiveBytes - existing.liveBytes + chunk.byteLength
        if (queuedBytes + nextLiveBytes > this.maxPendingBytes) return false
        this.outbound[existingIdx] = { chunk, liveBytes: chunk.byteLength, coalesceKey }
        this.outboundLiveBytes = nextLiveBytes
        return true
      }
      if (queuedBytes + this.outboundLiveBytes + chunk.byteLength > this.maxPendingBytes) return false
      const idx = this.outbound.length
      this.outbound.push({ chunk, liveBytes: chunk.byteLength, coalesceKey })
      this.outboundLiveBytes += chunk.byteLength
      this.pendingCoalesce.set(coalesceKey, idx)
      return true
    }

    if (this.isFlushing) {
      if (this.outboundLiveBytes + chunk.byteLength > this.maxPendingBytes) return false
      this.outboundLiveBytes += chunk.byteLength
      this.outbound.push({ chunk, liveBytes: chunk.byteLength })
      return true
    }
    return this.write(chunk)
  }

  /** Stage ring-replay chunks (`liveBytes = 0`) for pull-paced draining at consumer speed. */
  beginReplayFlush(replayChunks: ReadonlyArray<Uint8Array>): void {
    if (this.isClosed || replayChunks.length === 0) return
    this.outbound = replayChunks.map((chunk) => ({ chunk, liveBytes: 0 }))
    this.outboundHead = 0
    this.outboundLiveBytes = 0
    this.pendingCoalesce.clear()
    this.isFlushing = true
  }

  /** Start the idle `: keepalive` comment timer (idempotent; no-op when closed or `keepaliveMs <= 0`). */
  startKeepalive(): void {
    if (this.keepaliveTimer !== undefined || this.isClosed || this.keepaliveMs <= 0) return
    this.keepaliveTimer = setInterval(() => {
      if (this.isFlushing) return
      if (!this.write(KEEPALIVE_CHUNK)) this.close()
    }, this.keepaliveMs)
    this.keepaliveTimer.unref?.()
  }

  /** Build the SSE `Response` (`hwm=0` + `byteLength` sizing + standard SSE headers). */
  toResponse(onStart: () => void): Response {
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.controller = controller as ReadableStreamDefaultController<Uint8Array>
          if (this.isClosed) {
            closeControllerQuietly(this.controller)
            this.controller = undefined
            return
          }
          if (this.signal.aborted) {
            this.close()
            return
          }
          this.signal.addEventListener('abort', this.onAbort)
          onStart()
        },
        pull: () => {
          if (this.isClosed || !this.isFlushing) return
          if (this.outboundHead >= this.outbound.length) return
          const idx = this.outboundHead
          const entry = this.outbound[idx]!
          // Drop reference immediately while advancing head index (O(1) dequeue).
          this.outbound[idx] = undefined as never
          this.outboundHead += 1
          this.outboundLiveBytes -= entry.liveBytes
          if (entry.coalesceKey !== undefined && this.pendingCoalesce.get(entry.coalesceKey) === idx) {
            this.pendingCoalesce.delete(entry.coalesceKey)
          }
          const controller = this.controller
          if (controller === undefined) return
          // pull semantics: consumer already has a pending read, so enqueue satisfies it immediately without unread backlog.
          try {
            controller.enqueue(entry.chunk)
          } catch {
            this.close()
            return
          }
          if (this.outboundHead >= this.outbound.length) {
            this.outbound = []
            this.outboundHead = 0
            this.outboundLiveBytes = 0
            this.pendingCoalesce.clear()
            this.isFlushing = false
            this.startKeepalive()
          }
        },
        cancel: () => {
          this.close()
        },
      },
      { highWaterMark: 0, size: (c) => c.byteLength } satisfies QueuingStrategy<Uint8Array>,
    )
    return new Response(stream, { headers: SSE_RESPONSE_HEADERS })
  }
}

/** Idempotently close a stream controller (closing an already-closed controller does not throw). */
function closeControllerQuietly(controller: ReadableStreamDefaultController<Uint8Array> | undefined): void {
  try {
    controller?.close()
  } catch {
    // Already closed: idempotent.
  }
}

/**
 * Open one kernel event stream as an SSE `Response`: the controller is the kernel's sink, so `open` subscribes and samples
 * the handshake synchronously before the stream exists (no frame lost between subscription and snapshot). `open` failures
 * propagate to the caller after the kernel unsubscribed; the stream `start` writes the leading handshake frame synchronously,
 * stages any remaining multi-target handshake frames ahead of `replay` for pull-paced draining (preventing multiplexed
 * snapshots from tripping `maxPendingBytes` before the consumer reads) and calls `goLive()`, which releases buffered newer
 * frames and joins the transient senders. Keepalive starts once staged frames drain (or immediately when nothing is staged).
 * Request abort, `cancel`, runtime shutdown and `closeFor*` all converge on the same idempotent teardown from either side.
 */
export function eventStreamResponse(
  open: (sink: EventStreamSink) => EventStreamHandle,
  options: { readonly request: Request } & SseTransportOptions,
): Response {
  let handle: EventStreamHandle | undefined
  const stream = new SseStreamController({ ...options, onClose: () => handle?.close() })
  const opened = open(stream)
  handle = opened
  return stream.toResponse(() => {
    const handshakeChunks = opened.handshake.map(encodeSseFrame)
    if (handshakeChunks.length > 0 && !stream.write(handshakeChunks[0]!)) {
      stream.close()
      return
    }
    const stagedChunks = [
      ...handshakeChunks.slice(1),
      ...opened.replay.map(encodeSseFrame),
    ]
    stream.beginReplayFlush(stagedChunks)
    if (!opened.goLive()) return
    if (!stream.flushing) stream.startKeepalive()
  })
}
