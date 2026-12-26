import { EventEmitter } from 'node:events'
import type { WebSocket } from 'ws'

/** In-process socket for NodeRegistry tests. Wire tests use openNodeWsConnection. */
export class RegistrySocket extends EventEmitter {
  OPEN = 1
  CLOSED = 3
  readyState = 1
  get connection(): WebSocket { return this as unknown as WebSocket }
  close(): void { this.readyState = 3; this.emit('close') }
}
