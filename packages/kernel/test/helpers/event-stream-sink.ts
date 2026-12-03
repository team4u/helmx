/**
 * Test sink for the kernel event stream port (`EventHub.openStream` / `SessionDocEventHub.openStream|openMultiplexStream`).
 *
 * Drives handles exactly like the HTTP transport does — handshake frames, then replay, then `goLive()` — while recording
 * frames in delivery order. No SSE bytes here: framing, headers, keepalive and byte budgets belong to `@helmx/hub-http`
 * (covered by its own transport tests); these helpers only assert kernel stream semantics.
 */
import type { EventStreamFrame, EventStreamHandle, EventStreamSink } from '../../src/runtime/events.js'

export interface RecordedFrame {
  readonly name: string
  /** Parsed JSON payload. */
  readonly data: unknown
  readonly bytes: Uint8Array
}

export class RecordingEventSink implements EventStreamSink {
  readonly frames: RecordedFrame[] = []
  closed = false
  closeCount = 0
  /** Every `send` call, including those on a closed sink (proves no delivery attempts after teardown). */
  sendAttempts = 0

  send(frame: EventStreamFrame): boolean {
    this.sendAttempts += 1
    if (this.closed) return false
    this.frames.push({ name: frame.name, data: JSON.parse(new TextDecoder().decode(frame.data)), bytes: frame.data })
    return true
  }

  close(): void {
    this.closed = true
    this.closeCount += 1
  }

  names(): string[] {
    return this.frames.map((f) => f.name)
  }

  find(name: string): RecordedFrame | undefined {
    return this.frames.find((f) => f.name === name)
  }
}

/** Sink that accepts the handshake but rejects the first live frame (simulates a transport over its byte budget). */
export class RejectingLiveSink extends RecordingEventSink {
  liveSends = 0
  override send(frame: EventStreamFrame): boolean {
    if (this.frames.length === 0) return super.send(frame) // handshake
    this.liveSends += 1
    return false
  }
}

/**
 * Drive a handle like `eventStreamResponse` in `@helmx/hub-http`: write every handshake frame, then the replay, then go
 * live. Returns `false` when the stream closed before going live (the handle is closed in that case).
 */
export function startStream(handle: EventStreamHandle, sink: RecordingEventSink): boolean {
  for (const frame of handle.handshake) {
    if (!sink.send(frame)) {
      handle.close()
      return false
    }
  }
  for (const frame of handle.replay) {
    if (!sink.send(frame)) {
      handle.close()
      return false
    }
  }
  return handle.goLive()
}
