import type { HelmxSnapshot } from '@helmx/protocol'
import { makeSnapshotFrame } from './fixtures.js'
import { eventStreamResponse, hangingEventStream, type HangingEventStreamOptions, type SseFrameSender } from './sse-stream.js'

const encoder = new TextEncoder()
export function eventFrame(seq: number, event: { type: string } & Record<string, unknown>) {
  return `event: ${event.type}\ndata: ${JSON.stringify({ seq, event })}\n\n`
}

export function sendEvent(send: SseFrameSender | undefined, seq: number, event: Parameters<typeof eventFrame>[1]) {
  if (!send) throw new Error(`Cannot send ${event.type} before the SSE stream opens`)
  send(encoder.encode(eventFrame(seq, event)))
}

export function snapshotStream(snapshot: Partial<HelmxSnapshot>, options: HangingEventStreamOptions, onOpen?: (send: SseFrameSender) => void) {
  return hangingEventStream(send => {
    onOpen?.(send)
    send(encoder.encode(makeSnapshotFrame(snapshot)))
  }, options)
}

export function snapshotRoute(snapshot: Partial<HelmxSnapshot>, onOpen?: (send: SseFrameSender) => void, onTeardown?: () => void) {
  return {
    match: '/api/events',
    respond: ({ signal }: { signal?: AbortSignal | null }) => eventStreamResponse(snapshotStream(snapshot, { signal, onTeardown }, onOpen)),
  }
}

export const modelRoutes = [
  { match: '/api/models', respond: {
    models: [{ id: 'faux/model', provider: 'faux', modelId: 'model', available: true, thinkingLevels: ['off', 'high'] }],
    thinkingLevels: ['off', 'high'], defaultModel: 'faux/model',
  } },
  { match: '/api/nodes', respond: [{ id: 'local', kind: 'local', online: true }] },
]
