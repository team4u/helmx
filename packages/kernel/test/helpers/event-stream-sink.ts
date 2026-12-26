/**
 * Test sink for the kernel event stream port (`EventHub.openStream` / `SessionDocEventHub.openStream|openMultiplexStream`).
 *
 * Drives handles exactly like the HTTP transport does — handshake frames, then replay, then `goLive()` — while recording
 * frames in delivery order. No SSE bytes here: framing, headers, keepalive and byte budgets belong to `@helmx/hub-http`
 * (covered by its own transport tests); these helpers only assert kernel stream semantics.
 */
import { EventHub, type EventStreamFrame, type EventStreamHandle, type EventStreamSink, type SnapshotProvider } from '../../src/runtime/events.js'

export function emptySnapshot(seq = 0): ReturnType<SnapshotProvider> {
  return { seq, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] }
}

/** Tests that mutate a snapshot between publications provide a stable snapshot object. */
export function makeEventHub(options: Partial<ConstructorParameters<typeof EventHub>[0]> = {}) {
  const persistedSeqs: number[] = []
  const { initialSeq = 0, snapshot = () => emptySnapshot(initialSeq), persistSeq, ...rest } = options
  const hub = new EventHub({
    ...rest,
    initialSeq,
    snapshot,
    persistSeq: persistSeq ?? ((seq) => persistedSeqs.push(seq)),
  })
  return { hub, persistedSeqs }
}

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
  for (const frames of [handle.handshake, handle.replay]) {
    for (const frame of frames) {
      if (!sink.send(frame)) {
        handle.close()
        return false
      }
    }
  }
  return handle.goLive()
}
