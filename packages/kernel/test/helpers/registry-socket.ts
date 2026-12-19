import type { WebSocket } from 'ws'

/** In-process socket for NodeRegistry tests. Wire tests use openNodeWsConnection. */
export class RegistrySocket {
  readonly #listeners = new Map<string, Set<() => void>>()
  OPEN = 1
  CLOSED = 3
  readyState = 1
  on(event: string, listener: () => void): void {
    let set = this.#listeners.get(event)
    if (!set) this.#listeners.set(event, (set = new Set()))
    set.add(listener)
  }
  once(event: string, listener: () => void): void {
    const wrapped = () => { this.#listeners.get(event)?.delete(wrapped); listener() }
    this.on(event, wrapped)
  }
  get connection(): WebSocket { return this as unknown as WebSocket }
  private emit(event: string): void { for (const fn of [...(this.#listeners.get(event) ?? [])]) fn() }
  close(): void { this.readyState = 3; this.emit('close') }
}
