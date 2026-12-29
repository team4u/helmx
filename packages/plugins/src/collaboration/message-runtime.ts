import { AsyncLocalStorage } from 'node:async_hooks'
import { HelmxError, type HelmxPluginContext } from '@helmx/protocol'
import { createScopeWriter } from '../scope-writes.js'
import { reportPluginError } from '../shared-helpers.js'
import { scopeProvider } from './contracts.js'
import { scopeChanged } from './message-target.js'

export function createMessageRuntime(ctx: HelmxPluginContext) {
  const { host } = ctx
  // Keep a single message writer even when the scope owner is disabled or reloaded.
  const writes = createScopeWriter('message_write_reentrant', 'Cannot change messages from a hook invoked by their own write')
  const scopeReplaced = Symbol('scope replaced while waiting')
  async function exclusive<T>(fn: () => Promise<T>, recovery = false): Promise<T> {
    writes.assertIdle()
    for (;;) {
      const provider = scopeProvider(ctx)?.impl
      const run = () => writes.enqueue(async (): Promise<T | typeof scopeReplaced> => {
        if (provider !== scopeProvider(ctx)?.impl) return scopeReplaced
        return fn()
      })
      const result = await (provider ? provider.exclusive(run) : run())
      if (result !== scopeReplaced) return result
      // Reacquire the new owner's lock only for a recovery job that has not started.
      if (!recovery || host.isClosing) throw scopeChanged()
    }
  }

  // Notifications can originate inside a scope write. Queue their work outside that write's async context.
  const outsideWrite = AsyncLocalStorage.snapshot()
  const live = new Set<Promise<void>>()
  let running = false
  function background(fn: () => Promise<void>) {
    if (!running || host.isClosing) return
    const job = outsideWrite(() => exclusive(fn, true)).catch(detail => {
      reportPluginError(host, { logTag: 'collaboration', title: 'Message recovery failed', detail })
    }).finally(() => live.delete(job))
    live.add(job)
    if (!writes.writing()) return job
  }
  const assertRunning = () => {
    if (!running) throw new HelmxError('plugin_context_expired', 'This collaboration instance is no longer active.', 409)
  }
  return {
    exclusive, background, assertRunning, running: () => running,
    start() { running = true },
    stop() { running = false },
    liveTasks: () => live.size ? [`collaboration-message:${live.size}`] : [],
    drain: () => Promise.all(live),
  }
}
