/**
 * Facade for the kernel event hubs (implementation split under `./events/`):
 * `EventHub` (global persisted-seq bus + live streams) and `SessionDocEventHub` (per-tuple conversation doc streams),
 * plus the transport-neutral stream port both expose to `@helmx/hub-http` (SSE framing/headers/keepalive/abort/byte
 * budgets live in the transport). Kept as the import path for the runtime barrel, kernel services, and tests.
 */
export { EventHub, type HostDispatchedEvent, type SseFrame, type SnapshotProvider } from './events/event-hub.js'
export {
  SessionDocEventHub,
  type SessionDocSnapshot,
  type SessionDocTarget,
} from './events/session-doc-event-hub.js'
export {
  serializeEventFrame,
  type EventResumeCredentials,
  type EventStreamFrame,
  type EventStreamHandle,
  type EventStreamSink,
} from './events/event-stream-port.js'
