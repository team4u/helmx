import { AsyncLocalStorage } from 'node:async_hooks'
import { HelmxError } from '@helmx/protocol'
import { createSerialQueue } from './shared-helpers.js'

// Each owner serializes its writes independently. A callback must reject before it tries to
// acquire an outer scope lock, but detached listeners may enqueue once the write has ended.
export function createScopeWriter(code: string, message: string) {
  const owner = new AsyncLocalStorage<{ running: boolean }>()
  const queue = createSerialQueue()
  const writing = () => owner.getStore()?.running === true
  function assertIdle() {
    if (writing()) throw new HelmxError(code, message, 409)
  }
  function enqueue<T>(run: () => Promise<T>) {
    return queue.enqueue(async () => {
      const token = { running: true }
      try { return await owner.run(token, run) } finally { token.running = false }
    })
  }
  return { writing, assertIdle, enqueue, drain: queue.drain }
}
