/**
 * Event stream transport port (kernel side of the SSE boundary).
 *
 * The event hubs own event semantics — validation, redaction, seq/epoch, snapshot + replay ring, publish/subscribe
 * and the atomic subscribe -> sync snapshot / replay range -> goLive window — and hand the HTTP layer
 * (`@helmx/hub-http`) wire-neutral frames over this port. The transport owns SSE framing, response headers,
 * keepalive, abort binding, stream byte budgets and backpressure. Nothing here references `Request` / `Response` /
 * Web `ReadableStream`, so the kernel never encodes transport concerns.
 */

import type { PublicPluginDoc } from '@helmx/protocol'

export type CaptureDocument = (doc: PublicPluginDoc) => () => boolean

/** Wire-neutral frame: event name plus UTF-8 JSON payload bytes serialized once (ring replay and every subscriber share the same bytes). */
export interface EventStreamFrame {
  readonly name: string
  readonly data: Uint8Array
  /** Process-local guard for the registrations sampled with this frame's documents. */
  readonly documentsCurrent?: () => boolean
  /** Optional latest-value coalescing key: while the transport sink is backpressured, a newer frame with the same key supersedes the unsent frame in place. */
  readonly coalesceKey?: string
}

/**
 * Per-stream sink implemented by the transport. `send` returns `false` when the sink is closed or over its byte
 * budget (it closes itself); the hub then stops that subscription. `close` is idempotent and is invoked by the hub
 * when the stream must end (runtime shutdown, plugin/conversation teardown or a failed handshake). A
 * transport-initiated close calls back into `EventStreamHandle.close()` so both sides tear down exactly once.
 */
export interface EventStreamSink {
  send(frame: EventStreamFrame): boolean
  close(error?: unknown): void
}

/** Short-disconnect resume credentials (`?afterSeq` + `?bootId`); the transport validates their shape, the hub decides eligibility. */
export interface EventResumeCredentials {
  readonly afterSeq: number
  readonly bootId: string
}

/** One open event stream: the kernel subscribed and sampled synchronously before returning, so no frame in between is lost or duplicated. */
export interface EventStreamHandle {
  /** Frames to write first, in order: the `snapshot` handshake (one per multiplexed session-doc target) or `resumed` (ring replay follows). */
  readonly handshake: Iterable<EventStreamFrame>
  /** Ring replay frames (`seq > afterSeq`) for the transport to drain at consumer pace before live frames; empty unless resumed. */
  readonly replay: readonly EventStreamFrame[]
  /**
   * Go live: flush buffered frames newer than the handshake watermark (the sink may reject them and close),
   * then deliver live frames. `false` = the stream is closed and nothing more will be delivered.
   * Idempotent while live: a second call returns `true` without re-attaching anything (every frame is still
   * delivered exactly once). After `close()` — explicit, transport-initiated, caused by a rejected frame, or after
   * the subscription stopped underneath (hub shutdown) — it returns `false` and never re-attaches.
   * Call it synchronously after the handle was opened (as the HTTP transport's stream `start` does): the handshake
   * snapshot carries the transient live baseline, and the transient senders join here, so no transient frame may be
   * published in between.
   */
  goLive(): boolean
  /** Idempotent teardown: unsubscribe, detach transient senders and close the sink. */
  close(): void
}

const ENCODER = new TextEncoder()

/** Serialize an event frame once (name + JSON payload bytes); the transport adds wire framing. */
export function serializeEventFrame(name: string, payload: unknown, coalesceKey?: string): EventStreamFrame {
  const data = ENCODER.encode(JSON.stringify(payload))
  return coalesceKey === undefined ? { name, data } : { name, data, coalesceKey }
}

/** Byte size of a serialized frame (name + payload) as accounted by the resume ring budget. */
export function eventStreamFrameBytes(frame: EventStreamFrame): number {
  return frame.data.byteLength + ENCODER.encode(frame.name).byteLength
}
