import { AsyncLocalStorage } from 'node:async_hooks'
import { HelmxError } from '@helmx/protocol'
import type { ProjectStore } from './ports.js'

// A host callback (input hook, deletion subscriber) must not await the transaction that invoked it.
// Unrelated writers and asynchronous event consumers still join the normal queue.
const owner = new AsyncLocalStorage<{ store: ProjectStore; running: boolean }>()
export async function withProjectWrite<T>(store: ProjectStore, run: () => Promise<T>): Promise<T> {
  const token = { store, running: true }
  try { return await owner.run(token, run) } finally { token.running = false }
}

export function projectAction<T>(store: ProjectStore, run: () => Promise<T>): Promise<T> {
  const transaction = owner.getStore()
  if (transaction?.running && transaction.store === store) {
    throw new HelmxError('project_write_reentrant', 'Cannot change a project from a hook invoked by its own write. Retry after the hook returns.', 409)
  }
  return store.exclusive(run)
}
