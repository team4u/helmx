import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { FileError, err, ok, type ExecutionEnv, type FileChange, type FileWatcher, type Result } from '@earendil-works/pi-durable/env'

type Listener = (event: FileChange) => void
interface Entry {
  listeners: Set<Listener>
  controller: AbortController
  backend: ExecutionEnv
  opening: Promise<Result<FileWatcher, FileError>>
}

/** A watch belongs to the fabric, not to the first document or RPC caller.
 * Keep each subscriber's cancellation independent, including during startup. */
export function createWatchPool(report: (msg: string) => void, createBackend: (nodeId: string, cwd: string) => ExecutionEnv) {
  const entries = new Map<string, Entry>()
  const closing = new Set<Promise<void>>()
  let disposed = false

  function release(key: string, entry: Entry): Promise<void> {
    if (entry.controller.signal.aborted) return Promise.resolve()
    if (entries.get(key) === entry) entries.delete(key)
    entry.listeners.clear()
    entry.controller.abort()
    const task = entry.opening.then(async result => {
      if (result.ok) await result.value.stop(BACKGROUND_CONTEXT)
    }).finally(() => entry.backend.cleanup(BACKGROUND_CONTEXT))
      .catch((e: unknown) => report(`file watch cleanup failed: ${String(e)}`))
    closing.add(task)
    void task.finally(() => closing.delete(task))
    return task
  }

  function bind(nodeId: string, env: ExecutionEnv): ExecutionEnv {
    const cleanup = env.cleanup.bind(env)
    const leases = new Set<() => Promise<void>>()
    env.watch = async (targets, listener, context) => {
      const signal = context.abortSignal
      if (disposed || signal?.aborted) return err(new FileError('aborted', 'Watch cancelled'))
      // Snapshot caller-owned arrays before sharing an asynchronous open.
      const copy = targets.map(({ path, recursive, exclude }) => ({ path, recursive: recursive === true,
        exclude: { hidden: exclude?.hidden === true, names: [...new Set(exclude?.names ?? [])].sort() },
      }))
      const cwd = env.cwd
      const key = JSON.stringify([nodeId, cwd, copy])
      let entry = entries.get(key)
      if (!entry) {
        if (entries.size >= 256) return err(new FileError('invalid', 'Hub file watch capacity reached'))
        const controller = new AbortController()
        const listeners = new Set<Listener>()
        const publish = (change: FileChange) => {
          // A listener may synchronously resubscribe in its terminal callback.
          if (change.kind === 'failed' && entries.get(key)?.listeners === listeners) entries.delete(key)
          for (const notify of [...listeners]) {
            try { notify(change) } catch (e) { report(`file watch listener failed: ${String(e)}`) }
          }
        }
        // Remote cleanup stops every watch opened by its backend. Only the pool owns this one.
        const backend = createBackend(nodeId, cwd)
        const opening = Promise.resolve().then(() => backend.watch(copy, publish, withAbortSignal(controller.signal, BACKGROUND_CONTEXT)))
        entry = { controller, listeners, backend, opening }
        entries.set(key, entry)
      }
      const shared = entry
      const notify = (change: FileChange) => {
        if (!shared.listeners.has(notify)) return
        if (change.kind === 'failed') void stop()
        listener(change.kind === 'paths' ? { kind: 'paths', paths: [...change.paths] } : change)
      }
      let cancel!: () => void
      const cancelled = new Promise<void>(resolve => { cancel = resolve })
      let stopped: Promise<void> | undefined
      const stop = () => {
        if (stopped) return stopped
        signal?.removeEventListener('abort', abort)
        cancel()
        leases.delete(stop)
        shared.listeners.delete(notify)
        stopped = shared.listeners.size === 0 ? release(key, shared) : Promise.resolve()
        return stopped
      }
      const abort = () => { void stop() }
      leases.add(stop)
      shared.listeners.add(notify)
      signal?.addEventListener('abort', abort, { once: true })
      try {
        const result = await Promise.race([shared.opening, cancelled])
        if (!result) return err(new FileError('aborted', 'Watch cancelled during setup'))
        if (!result.ok) { await stop(); return result }
        if (stopped || disposed) return err(new FileError('aborted', 'Watch closed during setup'))
        return ok({ get mode() { return result.value.mode }, stop })
      } catch (error) {
        await stop()
        throw error
      }
    }
    env.cleanup = async context => {
      await Promise.all([...leases].map(stop => stop()))
      await cleanup(context)
    }
    return env
  }

  return {
    bind,
    async dispose() {
      disposed = true
      for (const [key, entry] of entries) {
        for (const notify of [...entry.listeners]) {
          try { notify({ kind: 'failed', error: new FileError('aborted', 'Environment disposed') }) } catch (e) { report(String(e)) }
        }
        void release(key, entry)
      }
      await Promise.all(closing)
    },
  }
}
