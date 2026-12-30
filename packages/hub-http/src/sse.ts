/** Adapts kernel event streams to SSE with bounded live buffering and pull-driven initial frames. */
import type { EventStreamFrame, EventStreamHandle, EventStreamSink } from '@helmx/kernel'
import { HelmxError } from '@helmx/protocol'
import { StreamOutput } from './stream-output.js'

export const DEFAULT_MAX_PENDING_BYTES = 4 * 1024 * 1024
export const DEFAULT_KEEPALIVE_MS = 15_000
export const DEFAULT_STREAM_STALL_MS = 30_000
export const DEFAULT_MAX_ACTIVE_STREAMS = 64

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

export function resolveMaxPendingBytes(value = DEFAULT_MAX_PENDING_BYTES): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError('maxPendingBytes must be a positive safe integer')
  return value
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

interface SseResponseOptions extends SseTransportOptions {
  readonly request: Request
  readonly guardFor: (frame?: EventStreamFrame) => () => void
  readonly project?: (frame: EventStreamFrame) => EventStreamFrame
}

export interface SseStreamControllerOptions extends SseResponseOptions {
  readonly onClose: () => void
}

export class SseStreamController implements EventStreamSink {
  private readonly output: StreamOutput
  private readonly options: Omit<SseResponseOptions, 'request'>
  private initial?: Iterator<EventStreamFrame>
  private nextInitial?: { frame: EventStreamFrame; check: () => void }
  private lastProgressAt = Date.now()
  private timer?: ReturnType<typeof setInterval>

  constructor({ request, onClose, ...options }: SseStreamControllerOptions) {
    this.options = { ...options, maxPendingBytes: resolveMaxPendingBytes(options.maxPendingBytes) }
    this.output = new StreamOutput(request.signal, this.options.maxPendingBytes, () => {
      this.initial = this.nextInitial = undefined
      clearInterval(this.timer)
      onClose()
    }, 'close')
  }

  get closed(): boolean { return this.output.closed }
  private get hasUnread(): boolean { return this.nextInitial !== undefined || this.output.unread }

  canFit(frame: EventStreamFrame): boolean {
    return frame.data.byteLength + Buffer.byteLength(frame.name) + 16 <= this.options.maxPendingBytes
  }

  send(frame: EventStreamFrame): boolean {
    if (this.closed || !this.canFit(frame)) return false
    try {
      // Keep the shared frame until pull. A queued document may lose part of its audience in the meantime.
      if (!this.hasUnread) this.lastProgressAt = Date.now()
      return this.output.write({ byteLength: frame.data.byteLength + Buffer.byteLength(frame.name) + 16,
        encode: () => this.encode(frame) }, frame.coalesceKey, this.options.guardFor(frame))
    }
    catch (error) { this.close(error); return false }
  }

  private encode(frame: EventStreamFrame) {
    const projected = this.options.project ? this.options.project(frame) : frame
    if (!this.canFit(projected)) throw new HelmxError('event_frame_too_large', 'Projected SSE frame exceeds budget', 413)
    return encodeSseFrame(projected)
  }

  stage(iterator: Iterator<EventStreamFrame>, first: EventStreamFrame): void {
    this.initial = iterator
    const check = this.options.guardFor(first)
    check()
    this.nextInitial = { frame: first, check }
    this.lastProgressAt = Date.now()
  }

  close(error?: unknown): void { this.output.close(error) }

  private pullInitial(out: ReadableStreamDefaultController<Uint8Array>): boolean {
    if (!this.nextInitial) return false
    const { frame, check } = this.nextInitial
    this.lastProgressAt = Date.now()
    if (!this.canFit(frame)) {
      throw new HelmxError('event_frame_too_large', 'An SSE initial frame exceeds the configured frame budget', 413)
    }
    check()
    out.enqueue(this.encode(frame))
    const next = this.initial!.next()
    this.nextInitial = next.done ? undefined : { frame: next.value, check: this.options.guardFor(next.value) }
    if (next.done) this.initial = undefined
    return true
  }

  private startTimer(): void {
    const { keepaliveMs } = this.options
    const stallMs = this.options.stallMs ?? DEFAULT_STREAM_STALL_MS
    const interval = keepaliveMs > 0 ? Math.min(keepaliveMs, stallMs) : stallMs
    let heartbeatAt = Date.now()
    this.timer = setInterval(() => {
      const now = Date.now()
      if (this.hasUnread) {
        if (now - this.lastProgressAt >= stallMs) this.close(new Error('SSE consumer stopped reading'))
      } else if (keepaliveMs > 0 && now - heartbeatAt >= keepaliveMs) {
        heartbeatAt = now
        this.lastProgressAt = now
        if (!this.output.write(keepalive, undefined, this.options.guardFor())) this.close()
      }
    }, interval)
    this.timer.unref?.()
  }

  toResponse(onStart: (() => void) | undefined): Response {
    return this.output.response(headers, () => {
      const start = onStart
      onStart = undefined
      start?.()
      if (!this.closed) this.startTimer()
    }, () => { this.lastProgressAt = Date.now() }, (out) => this.pullInitial(out))
  }
}

function* initialAfterFirst(handshake: Iterator<EventStreamFrame>, replay: readonly EventStreamFrame[]): Generator<EventStreamFrame, void> {
  let current = handshake.next()
  while (!current.done) { yield current.value; current = handshake.next() }
  yield* replay
}

export function eventStreamResponse(
  open: (sink: EventStreamSink) => EventStreamHandle,
  options: SseResponseOptions,
): Response {
  let closeHandle: (() => void) | undefined
  const stream = new SseStreamController({
    ...options,
    onClose: () => {
      const close = closeHandle
      closeHandle = undefined
      try { close?.() } finally { release?.() }
    },
  })
  const release = options.admit?.()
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
    if (first !== undefined && !stream.canFit(first)) {
      throw new HelmxError('event_frame_too_large', 'The first SSE frame exceeds the configured frame budget', 413)
    }
    const rest = initialAfterFirst(iterator, replay)
    const initial = first === undefined ? rest.next().value : first
    if (initial !== undefined) stream.stage(rest, initial)
    return stream.toResponse(() => { goLive() })
  } catch (error) {
    stream.close()
    throw error
  }
}
