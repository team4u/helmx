/** Adapts kernel event streams to SSE with bounded live buffering and pull-driven initial frames. */
import type { EventStreamFrame, EventStreamHandle, EventStreamSink } from '@helmx/kernel'
import { HelmxError } from '@helmx/protocol'

export const DEFAULT_MAX_PENDING_BYTES = 4 * 1024 * 1024
export const DEFAULT_KEEPALIVE_MS = 15_000
export const DEFAULT_STREAM_STALL_MS = 30_000
export const DEFAULT_MAX_ACTIVE_STREAMS = 64
const MIN_FRAME_COST = 128

export interface SseTransportOptions {
  readonly maxPendingBytes: number
  readonly keepaliveMs: number
  readonly stallMs?: number
  readonly admit?: () => () => void
}

const encoder = new TextEncoder()
const suffix = encoder.encode('\n\n')
const keepalive = encoder.encode(': keepalive\n\n')
const headers = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
}

export function createStreamAdmission(limit: number): () => () => void {
  let active = 0
  return () => {
    if (active >= limit) throw new HelmxError('stream_capacity_exceeded', 'Too many concurrent HTTP streams', 429, { limit })
    active++
    let released = false
    return () => { if (!released) { released = true; active-- } }
  }
}

export function encodeSseFrame(frame: EventStreamFrame): Uint8Array {
  const prefix = encoder.encode(`event: ${frame.name}\ndata: `)
  const out = new Uint8Array(prefix.byteLength + frame.data.byteLength + suffix.byteLength)
  out.set(prefix)
  out.set(frame.data, prefix.byteLength)
  out.set(suffix, prefix.byteLength + frame.data.byteLength)
  return out
}

function frameCost(chunk: Uint8Array): number { return Math.max(MIN_FRAME_COST, chunk.byteLength) }
function canFit(frame: EventStreamFrame, limit: number): boolean {
  return frame.data.byteLength + Buffer.byteLength(frame.name) + 16 <= limit
}

interface PendingEntry {
  chunk: Uint8Array
  coalesceKey?: string
}

export interface SseStreamControllerOptions extends SseTransportOptions {
  readonly request: Request
  readonly onClose: () => void
}

export class SseStreamController implements EventStreamSink {
  // Node links the signal to its upstream abort through the Request wrapper.
  private request: Request | undefined
  private readonly signal: AbortSignal
  private controller: ReadableStreamDefaultController<Uint8Array> | undefined
  private initial: Iterator<EventStreamFrame> | undefined
  private nextInitial: EventStreamFrame | undefined
  private pending = new Set<PendingEntry>()
  private pendingCoalesce = new Map<string, PendingEntry>()
  private pendingCost = 0
  private writtenCost = 0
  private consumedCost = 0
  private lastProgressAt = Date.now()
  private stalledSince: number | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private isClosed = false
  private readonly onAbort = () => this.close()

  private readonly options: Omit<SseStreamControllerOptions, 'request'>

  constructor({ request, ...options }: SseStreamControllerOptions) {
    this.request = request
    this.signal = request.signal
    this.options = options
  }

  get closed(): boolean { return this.isClosed }
  get flushing(): boolean { return this.nextInitial !== undefined || this.pending.size > 0 }
  private get unreadCost(): number { return Math.max(0, -(this.controller?.desiredSize ?? 0)) }

  send(frame: EventStreamFrame): boolean {
    if (this.isClosed || !canFit(frame, this.options.maxPendingBytes)) return false
    const chunk = encodeSseFrame(frame)
    const { coalesceKey } = frame
    if (!this.flushing && (coalesceKey === undefined || this.unreadCost === 0)) return this.write(chunk)

    const existing = coalesceKey === undefined ? undefined : this.pendingCoalesce.get(coalesceKey)
    const nextCost = this.pendingCost + frameCost(chunk) - (existing ? frameCost(existing.chunk) : 0)
    if (this.unreadCost + nextCost > this.options.maxPendingBytes) return false
    if (existing) existing.chunk = chunk
    else {
      const entry = { chunk, coalesceKey }
      this.pending.add(entry)
      if (coalesceKey !== undefined) this.pendingCoalesce.set(coalesceKey, entry)
    }
    this.pendingCost = nextCost
    return true
  }

  write(chunk: Uint8Array): boolean {
    if (this.isClosed || !this.controller || this.unreadCost + frameCost(chunk) > this.options.maxPendingBytes) return false
    this.controller.enqueue(chunk)
    this.writtenCost += frameCost(chunk)
    return true
  }

  stage(iterator: Iterator<EventStreamFrame>, first: EventStreamFrame): void {
    this.initial = iterator
    this.nextInitial = first
  }

  close(error?: unknown): void {
    if (this.isClosed) return
    this.isClosed = true
    this.initial = undefined
    this.nextInitial = undefined
    this.pending.clear()
    this.pendingCoalesce.clear()
    this.pendingCost = 0
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    this.signal.removeEventListener('abort', this.onAbort)
    this.request = undefined
    try { this.options.onClose() } finally {
      const controller = this.controller
      this.controller = undefined
      try {
        if (error === undefined) controller?.close()
        else controller?.error(error)
      } catch { /* Already closed or cancelled. */ }
    }
  }

  private pull(): void {
    if (this.isClosed || !this.controller) return
    this.lastProgressAt = Date.now()
    this.stalledSince = undefined
    try {
      const frame = this.nextInitial
      if (frame !== undefined) {
        if (!canFit(frame, this.options.maxPendingBytes)) {
          this.close(new HelmxError('event_frame_too_large', 'An SSE initial frame exceeds the configured frame budget', 413))
          return
        }
        const next = this.initial!.next()
        this.nextInitial = next.done ? undefined : next.value
        if (next.done) this.initial = undefined
        this.controller.enqueue(encodeSseFrame(frame))
        return
      }
      const entry = this.pending.values().next().value
      if (entry === undefined) return
      this.pending.delete(entry)
      if (entry.coalesceKey !== undefined) this.pendingCoalesce.delete(entry.coalesceKey)
      this.pendingCost -= frameCost(entry.chunk)
      this.controller.enqueue(entry.chunk)
    } catch (error) { this.close(error) }
  }

  private startTimer(): void {
    const { keepaliveMs } = this.options
    const stallMs = this.options.stallMs ?? DEFAULT_STREAM_STALL_MS
    const interval = keepaliveMs > 0 ? Math.min(keepaliveMs, stallMs) : stallMs
    let heartbeatAt = Date.now()
    this.timer = setInterval(() => {
      const now = Date.now()
      const unreadCost = this.unreadCost
      const consumedCost = this.writtenCost - unreadCost
      if (consumedCost > this.consumedCost) {
        this.lastProgressAt = now
        this.stalledSince = undefined
      }
      this.consumedCost = consumedCost
      if (this.flushing || unreadCost > 0) {
        this.stalledSince ??= Math.max(this.lastProgressAt, now - interval)
        if (now - this.stalledSince >= stallMs) { this.close(new Error('SSE consumer stopped reading')); return }
      } else this.stalledSince = undefined
      if (!this.flushing && keepaliveMs > 0 && now - heartbeatAt >= keepaliveMs) {
        heartbeatAt = now
        if (!this.write(keepalive)) this.close()
      }
    }, interval)
    this.timer.unref?.()
  }

  toResponse(onStart: (() => void) | undefined): Response {
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const start = onStart
        onStart = undefined
        if (this.isClosed) { controller.close(); return }
        this.controller = controller
        if (this.signal.aborted) { this.close(); return }
        this.signal.addEventListener('abort', this.onAbort, { once: true })
        start?.()
        if (!this.isClosed) this.startTimer()
      },
      pull: () => this.pull(),
      cancel: () => this.close(),
    }, { highWaterMark: 0, size: frameCost })
    return new Response(stream, { headers })
  }
}

function* initialAfterFirst(handshake: Iterator<EventStreamFrame>, replay: readonly EventStreamFrame[]): Generator<EventStreamFrame> {
  let current = handshake.next()
  while (!current.done) { yield current.value; current = handshake.next() }
  yield* replay
}

export function eventStreamResponse(
  open: (sink: EventStreamSink) => EventStreamHandle,
  options: { readonly request: Request } & SseTransportOptions,
): Response {
  const release = options.admit?.()
  let closeHandle: (() => void) | undefined
  const stream = new SseStreamController({
    ...options,
    onClose: () => {
      const close = closeHandle
      closeHandle = undefined
      try { close?.() } finally { release?.() }
    },
  })
  if (options.request.signal.aborted) {
    stream.close()
    return stream.toResponse(undefined)
  }
  try {
    const { handshake, replay, goLive, close } = open(stream)
    if (stream.closed) { close(); return stream.toResponse(undefined) }
    closeHandle = close
    const iterator = handshake[Symbol.iterator]()
    const first = iterator.next().value as EventStreamFrame | undefined
    if (first !== undefined && !canFit(first, options.maxPendingBytes)) {
      throw new HelmxError('event_frame_too_large', 'The first SSE frame exceeds the configured frame budget', 413)
    }
    const rest = initialAfterFirst(iterator, replay)
    const next = rest.next()
    return stream.toResponse(() => {
      if (first !== undefined && !stream.write(encodeSseFrame(first))) { stream.close(); return }
      if (!next.done) stream.stage(rest, next.value)
      goLive()
    })
  } catch (error) {
    stream.close()
    throw error
  }
}
